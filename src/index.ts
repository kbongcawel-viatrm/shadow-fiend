import { policy, findRule, findRateRule, findAllRules, findAllRate, tlsBelow, isTrustedIp, type RequestCtx } from "./config";

export interface Env {
  O2_BASE: string;
  O2_AUTH: string; // "Basic <base64(user:pass)>"
  ACCESS_CLIENT_ID: string;
  ACCESS_CLIENT_SECRET: string;
  DEBUG_KEY?: string; // shared secret for /debug/o2 query passthrough
  MODE?: string; // legacy override; rules.yaml `mode` is authoritative
  RATE_LIMITS?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  BANLIST?: { get(key: string): Promise<string | null>; put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> };
  BLOCKLIST?: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
  GONDAR?: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
  BIO?: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
  V2?: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
}

// Hostname -> service binding that serves the real app. shadow-fiend holds the
// custom domain; the binding forwards the untouched request worker-to-worker.
const BACKENDS: Record<string, "GONDAR" | "BIO" | "V2"> = {
  "gondar.home-security.uk": "GONDAR",
  "bio.home-security.uk": "BIO",
  "v2.home-security.uk": "V2",
};

type Decision = "allow" | "block" | "challenge" | "rate_limited";

interface RuleHit {
  rule_id: string;
  decision: Decision;
  reason: string;
}

function requestCtx(request: Request): RequestCtx {
  const url = new URL(request.url);
  const cf = (request as any).cf ?? {};
  const len = Number(request.headers.get("content-length"));
  return {
    host: url.hostname,
    path: url.pathname,
    method: request.method,
    query: url.search,
    country: cf.country,
    asn: cf.asn,
    asnOrg: cf.asOrganization,
    ua: request.headers.get("user-agent") ?? "",
    tlsVersion: cf.tlsVersion,
    httpProtocol: cf.httpProtocol,
    contentType: request.headers.get("content-type") ?? "",
    contentLength: Number.isFinite(len) ? len : null,
    ip: clientIp(request) ?? undefined,
    headers: request.headers,
  };
}

let suspiciousOrgRe: RegExp | null = null;

// network_intelligence: deny-lists enforce before allow; log-actions surface as
// allow decisions with a "net:monitor:*" rule_id so O2 can filter them.
function evalNetwork(ctx: RequestCtx): { deny: RuleHit | null; monitor: RuleHit | null } {
  const ni = policy.network_intelligence;
  if (!ni?.enabled) return { deny: null, monitor: null };

  // trusted_ips (us): net-intel hits are still logged but never denied —
  // e.g. our own TLS 1.2 clients survive the TLSv1.3 floor at enforce.
  const trusted = isTrustedIp(ctx.ip, ni.trusted_ips);
  // Downgraded hits must carry decision "allow" — evaluate() treats any
  // returned hit.decision==="block" as a real deny, monitor flag or not.
  const denyOrMonitor = (hit: RuleHit) =>
    trusted
      ? { deny: null, monitor: { ...hit, decision: "allow" as Decision, reason: `trusted-ip would-deny: ${hit.reason}` } }
      : { deny: hit, monitor: null };

  if (ni.denied_asns?.length && ctx.asn !== undefined && ni.denied_asns.includes(ctx.asn)) {
    return denyOrMonitor({ rule_id: "net:denied_asn", decision: "block", reason: `asn ${ctx.asn} denied` });
  }
  if (ni.denied_countries?.length && ctx.country && ni.denied_countries.includes(ctx.country)) {
    return denyOrMonitor({ rule_id: "net:denied_country", decision: "block", reason: `country ${ctx.country} denied` });
  }
  if (ni.denied_organizations?.length && ni.denied_organizations.some((o) => (ctx.asnOrg ?? "").toLowerCase().includes(o.toLowerCase()))) {
    return denyOrMonitor({ rule_id: "net:denied_org", decision: "block", reason: `asn org ${ctx.asnOrg} denied` });
  }
  if (ni.tls?.minimum_version && tlsBelow(ctx.tlsVersion, ni.tls.minimum_version)) {
    const action = ni.tls.action ?? "log";
    const hit: RuleHit = { rule_id: "net:tls_below_min", decision: action === "block" ? "block" : action === "challenge" ? "challenge" : "allow", reason: `tls ${ctx.tlsVersion} < ${ni.tls.minimum_version}` };
    if (action !== "log") return denyOrMonitor(hit);
    return { deny: null, monitor: hit };
  }
  if (ni.unexpected_protocol?.allowed?.length && ctx.httpProtocol && !ni.unexpected_protocol.allowed.includes(ctx.httpProtocol)) {
    const action = ni.unexpected_protocol.action ?? "log";
    const hit: RuleHit = { rule_id: "net:unexpected_protocol", decision: action === "block" ? "block" : action === "challenge" ? "challenge" : "allow", reason: `protocol ${ctx.httpProtocol}` };
    if (action !== "log") return denyOrMonitor(hit);
    return { deny: null, monitor: hit };
  }
  if (ni.suspicious_networks?.asn_org_regex) {
    suspiciousOrgRe ??= new RegExp(ni.suspicious_networks.asn_org_regex, "i");
    const re = suspiciousOrgRe;
    if (re.test(ctx.asnOrg ?? "")) {
      const action = ni.suspicious_networks.action ?? "log";
      const hit: RuleHit = { rule_id: "net:suspicious_network", decision: action === "block" ? "block" : action === "challenge" ? "challenge" : "allow", reason: `suspicious asn org ${ctx.asnOrg}` };
      if (action !== "log") return denyOrMonitor(hit);
      return { deny: null, monitor: hit };
    }
  }
  return { deny: null, monitor: null };
}

async function postO2(env: Env, stream: string, records: unknown[]) {
  try {
    await fetch(`${env.O2_BASE}/${stream}/_json`, {
      method: "POST",
      headers: {
        Authorization: env.O2_AUTH,
        "CF-Access-Client-Id": env.ACCESS_CLIENT_ID,
        "CF-Access-Client-Secret": env.ACCESS_CLIENT_SECRET,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(records),
    });
  } catch {
    // never break traffic for logging
  }
}

// Persistent ban mirror: KV banlist is the fast enforcement layer; the CF
// List (via ip-blocklist-adder service binding) is the consolidated record
// all ban sources write to. Fire-and-forget — never blocks the request path.
// Every push emits one `decision: "banned"` record to the dedicated
// suricata_ip_blocklist stream (kept separate from request telemetry;
// mirrors the Gateway list name — the consolidated ban record).
function pushBan(
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  ip: string,
  comment: string,
) {
  if (!env.BLOCKLIST || ip === "unknown") return;
  ctx.waitUntil(
    env.BLOCKLIST.fetch("https://blocklist/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip, comment }),
    }).then(async (res) => {
      if (!res.ok) console.warn(`blocklist push failed: ${res.status}`);
      await postO2(env, "suricata_ip_blocklist", [{
        _timestamp: Date.now() * 1000,
        datetime: new Date().toISOString(),
        layer: "worker",
        decision: "banned",
        reason: comment,
        mode: policy.mode,
        ip,
        blocklist_push_status: res.status,
      }]);
    }).catch(() => {}),
  );
}

// Client IP: this zone does not emit cf-connecting-ip/x-forwarded-for at the
// Worker layer (verified via /debug/headers); x-real-ip carries the real IP.
function clientIp(request: Request): string | null {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-real-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    null
  );
}

// Debug helper: push an explicit IP (or the requester's own) — the same target
// pushBan would ban — without needing a rate-limit trip or enforce mode.
function pushBan02(
  env: Env,
  execCtx: { waitUntil(promise: Promise<unknown>): void },
  ip: string | null,
) {
  pushBan(env, execCtx, ip ?? "unknown", "shadow-fiend debug self-ban");
}

async function evaluate(
  env: Env,
  request: Request,
  execCtx: { waitUntil(promise: Promise<unknown>): void },
  enforce: boolean,
): Promise<RuleHit> {
  const ctx = requestCtx(request);
  const ip = clientIp(request) ?? "unknown";

  // 1. mandatory blocks — cannot be bypassed by allow rules
  const mandatory = findRule(policy._mandatory, ctx);
  if (mandatory) return { rule_id: mandatory.id, decision: "block", reason: mandatory.description ?? "mandatory block" };

  // 2. network_intelligence deny-lists (explicit denies also precede allow)
  const net = evalNetwork(ctx);
  if (net.deny) return net.deny;

  // 3. allow — bypasses optional checks below
  const allow = findRule(policy._allow, ctx);
  if (allow) return { rule_id: allow.id, decision: "allow", reason: allow.description ?? "allowlisted" };

  // 4. block — optional hard stops
  const block = findRule(policy._block, ctx);
  if (block) return { rule_id: block.id, decision: "block", reason: block.description ?? "blocked" };

  // 5. challenge — soft stop (currently 403 placeholder in enforce mode)
  const challenge = findRule(policy._challenge, ctx);
  if (challenge) return { rule_id: challenge.id, decision: "challenge", reason: challenge.description ?? "challenged" };

  // 6. rate limits — per-IP via Workers ratelimits binding; optional KV banlist
  const rate = findRateRule(policy._rates, ctx);
  if (rate && env.RATE_LIMITS) {
    if (rate.ban_ttl && env.BANLIST) {
      const banned = await env.BANLIST.get(`ban:${ip}`);
      if (banned) return { rule_id: `${rate.id}:banned`, decision: "rate_limited", reason: `banned until ${banned}` };
    }
    const { success } = await env.RATE_LIMITS.limit({ key: `${rate.id}:${ip}` });
    if (!success) {
      // Ban side-effects only in enforce mode — monitor mode must not write
      // KV bans or push IPs to the blocklist for would-be violations.
      if (enforce && rate.ban_ttl && env.BANLIST) {
        const until = new Date(Date.now() + rate.ban_ttl * 1000).toISOString();
        await env.BANLIST.put(`ban:${ip}`, until, { expirationTtl: rate.ban_ttl }).catch(() => {});
        pushBan(env, execCtx, ip, `shadow-fiend rate-limit ban (${rate.id})`);
      }
      return { rule_id: rate.id, decision: "rate_limited", reason: `over ${rate.limit}/${rate.period}s` };
    }
  }

  // 7. network log-signals — lowest priority, only when nothing else matched
  if (net.monitor) return net.monitor;

  return { rule_id: "default-allow", decision: "allow", reason: "no rule matched" };
}

// Monitor mode: collect EVERY matching rule across all sections (no
// short-circuit) so overlapping hits are all visible in O2 during the
// FP-baseline phase. Never writes bans or blocks — pure telemetry.
async function evaluateAll(env: Env, request: Request): Promise<RuleHit[]> {
  const ctx = requestCtx(request);
  const ip = clientIp(request) ?? "unknown";
  const hits: RuleHit[] = [];

  for (const r of findAllRules(policy._mandatory, ctx))
    hits.push({ rule_id: r.id, decision: "block", reason: r.description ?? "mandatory block" });

  const net = evalNetwork(ctx);
  if (net.deny) hits.push(net.deny);
  if (net.monitor) hits.push(net.monitor);

  for (const r of findAllRules(policy._allow, ctx))
    hits.push({ rule_id: r.id, decision: "allow", reason: r.description ?? "allowlisted" });
  for (const r of findAllRules(policy._block, ctx))
    hits.push({ rule_id: r.id, decision: "block", reason: r.description ?? "blocked" });
  for (const r of findAllRules(policy._challenge, ctx))
    hits.push({ rule_id: r.id, decision: "challenge", reason: r.description ?? "challenged" });

  // rate limits: still consume the binding counter (parity with evaluate)
  // but only record violations — success is silent, same as today.
  if (env.RATE_LIMITS) {
    for (const rate of findAllRate(policy._rates, ctx)) {
      if (rate.ban_ttl && env.BANLIST) {
        const banned = await env.BANLIST.get(`ban:${ip}`);
        if (banned) {
          hits.push({ rule_id: `${rate.id}:banned`, decision: "rate_limited", reason: `banned until ${banned}` });
          continue;
        }
      }
      const { success } = await env.RATE_LIMITS.limit({ key: `${rate.id}:${ip}` });
      if (!success)
        hits.push({ rule_id: rate.id, decision: "rate_limited", reason: `over ${rate.limit}/${rate.period}s` });
    }
  }

  if (hits.length === 0)
    hits.push({ rule_id: "default-allow", decision: "allow", reason: "no rule matched" });
  return hits;
}

// Phase A telemetry: dump every documented request.cf signal so we can baseline
// what is populated on this plan before writing enforcement rules.
function cfSignals(request: Request) {
  const cf = (request as any).cf ?? {};
  return {
    asn: cf.asn ?? null,
    asOrganization: cf.asOrganization ?? null,
    country: cf.country ?? null,
    city: cf.city ?? null,
    region: cf.region ?? null,
    regionCode: cf.regionCode ?? null,
    colo: cf.colo ?? null,
    timezone: cf.timezone ?? null,
    continent: cf.continent ?? null,
    isEUCountry: cf.isEUCountry ?? null,
    httpProtocol: cf.httpProtocol ?? null,
    tlsVersion: cf.tlsVersion ?? null,
    tlsCipher: cf.tlsCipher ?? null,
    tlsClientHelloLength: cf.tlsClientHelloLength ?? null,
    tlsClientCiphersSha1: cf.tlsClientCiphersSha1 ?? null,
    tlsClientExtensionsSha1: cf.tlsClientExtensionsSha1 ?? null,
    tlsClientExtensionsSha1Le: cf.tlsClientExtensionsSha1Le ?? null,
    tlsClientRandom: cf.tlsClientRandom ?? null,
    requestPriority: cf.requestPriority ?? null,
    clientAcceptEncoding: cf.clientAcceptEncoding ?? null,
    clientTcpRtt: cf.clientTcpRtt ?? null,
    clientQuicRtt: cf.clientQuicRtt ?? null,
    edgeL4_deliveryRate: cf.edgeL4?.deliveryRate ?? null,
    verifiedBotCategory: cf.verifiedBotCategory ?? null,
    botManagement: cf.botManagement
      ? {
          score: cf.botManagement.score ?? null,
          ja3Hash: cf.botManagement.ja3Hash ?? null,
          ja4: cf.botManagement.ja4 ?? null,
          verifiedBot: cf.botManagement.verifiedBot ?? null,
        }
      : null,
  };
}

// Headers safe to persist in O2 — credential-bearing ones are dropped so
// session tokens never land in the log store.
const SENSITIVE_HEADERS = new Set(["cookie", "authorization", "proxy-authorization", "x-debug-key"]);

function loggedHeaders(request: Request): Record<string, string> {
  const out: Record<string, string> = {};
  request.headers.forEach((v, k) => {
    if (!SENSITIVE_HEADERS.has(k.toLowerCase())) out[k] = v.slice(0, 256);
  });
  return out;
}

function decisionRecord(request: Request, hit: RuleHit): Record<string, unknown> {
  const url = new URL(request.url);
  return {
    _timestamp: Date.now() * 1000,
    datetime: new Date().toISOString(),
    layer: "worker",
    rule_id: hit.rule_id,
    decision: hit.decision,
    reason: hit.reason,
    mode: policy.mode,
    host: url.hostname,
    path: url.pathname,
    method: request.method,
    ray_id: request.headers.get("cf-ray"),
    ip: clientIp(request),
    ua: request.headers.get("user-agent")?.slice(0, 256) ?? null,
    referer: request.headers.get("referer")?.slice(0, 256) ?? null,
    headers: loggedHeaders(request),
    cf: cfSignals(request),
  };
}

async function logDecisions(env: Env, request: Request, hits: RuleHit[]) {
  if (!policy.telemetry.log_all && Math.random() > policy.telemetry.sample_rate) return;
  await postO2(env, "shadow_fiend", hits.map((h) => decisionRecord(request, h)));
}

async function logDecision(env: Env, request: Request, hit: RuleHit) {
  await logDecisions(env, request, [hit]);
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response> {
    const url = new URL(request.url);
    // Debug passthrough: GET /debug/o2?sql=<urlencoded> — proxies O2 _search
    // using the same creds/egress as logDecision. Guarded by DEBUG_KEY secret.
    if (url.pathname === "/debug/o2") {
      if (!env.DEBUG_KEY || request.headers.get("x-debug-key") !== env.DEBUG_KEY) {
        return new Response("Forbidden", { status: 403 });
      }
      const sql = url.searchParams.get("sql") ?? "SELECT * FROM \"shadow_fiend\" ORDER BY _timestamp DESC LIMIT 10";
      const now = Date.now() * 1000;
      const day = now - 24 * 3600 * 1_000_000;
      const res = await fetch(`${env.O2_BASE}/_search?type=logs`, {
        method: "POST",
        headers: {
          Authorization: env.O2_AUTH,
          "CF-Access-Client-Id": env.ACCESS_CLIENT_ID,
          "CF-Access-Client-Secret": env.ACCESS_CLIENT_SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: { sql, start_time: day, end_time: now, from: 0, size: 50 },
          search_type: "ui",
        }),
      });
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
    }
    // Debug O2 API passthrough: /debug/o2api?path=/dashboards[&method=POST]
    // — proxies arbitrary O2 API calls (same creds/egress as logDecision).
    // Body is forwarded verbatim. Guarded by DEBUG_KEY secret.
    if (url.pathname === "/debug/o2api") {
      if (!env.DEBUG_KEY || request.headers.get("x-debug-key") !== env.DEBUG_KEY) {
        return new Response("Forbidden", { status: 403 });
      }
      const path = url.searchParams.get("path");
      if (!path || !path.startsWith("/") || path.includes("..")) {
        return new Response("bad path", { status: 400 });
      }
      const method = url.searchParams.get("method") ?? "GET";
      const res = await fetch(`${env.O2_BASE}${path}`, {
        method,
        headers: {
          Authorization: env.O2_AUTH,
          "CF-Access-Client-Id": env.ACCESS_CLIENT_ID,
          "CF-Access-Client-Secret": env.ACCESS_CLIENT_SECRET,
          "Content-Type": "application/json",
        },
        body: method === "GET" || method === "HEAD" ? undefined : await request.text(),
      });
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
    }
    // Debug header echo: GET /debug/headers — dumps all request headers.
    if (url.pathname === "/debug/headers") {
      if (!env.DEBUG_KEY || request.headers.get("x-debug-key") !== env.DEBUG_KEY) {
        return new Response("Forbidden", { status: 403 });
      }
      const headers: Record<string, string> = {};
      request.headers.forEach((v, k) => { headers[k] = v; });
      return Response.json(headers);
    }
    // Debug self-ban: GET /debug/ban — pushes the caller's own IP to the
    // blocklist via the same path a real rate-limit ban would take.
    if (url.pathname === "/debug/ban") {
      if (!env.DEBUG_KEY || request.headers.get("x-debug-key") !== env.DEBUG_KEY) {
        return new Response("Forbidden", { status: 403 });
      }
      const target = url.searchParams.get("ip") ?? clientIp(request);
      pushBan02(env, ctx, target);
      return Response.json({ ok: true, ip: target });
    }
    const enforce = policy.mode === "enforce" || env.MODE === "enforce";
    if (enforce) {
      const hit = await evaluate(env, request, ctx, true);
      ctx.waitUntil(logDecision(env, request, hit));
      if (hit.decision === "block") {
        return new Response("Forbidden", { status: 403 });
      }
      if (hit.decision === "challenge") {
        // TODO: real managed challenge is not available inside a Worker;
        // enforce mode currently denies. Revisit with a challenge page or
        // WAF-managed-challenge handoff if needed.
        return new Response("Challenge required", { status: 403 });
      }
      if (hit.decision === "rate_limited") {
        return new Response("Too Many Requests", { status: 429 });
      }
    } else {
      // monitor: log every matching rule, never block
      const hits = await evaluateAll(env, request);
      ctx.waitUntil(logDecisions(env, request, hits));
    }
    if (url.hostname === "shadow-fiend.home-security.uk") {
      return new Response(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>shadow-fiend</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#000;color:#e6edf3;font:15px/1.6 ui-monospace,monospace}main{text-align:center}.logo{width:77px;height:77px;margin:0 auto 1.4rem;display:block;filter:drop-shadow(0 0 14px rgba(110,168,255,.35))}.sig{margin-top:2.2rem;font-size:1.5rem;opacity:.6;letter-spacing:.06em}.creators{display:flex;gap:.7rem;justify-content:center;align-items:center;margin-top:1.4rem}.creators .av{width:52px;height:52px;border-radius:50%;display:inline-grid;place-items:center;background:#161b22;color:#e6edf3;font-size:20px;font-weight:600;text-decoration:none;border:1px solid #30363d;box-shadow:0 0 18px rgba(110,168,255,.18)}.creators .av img{width:100%;height:100%;border-radius:50%;object-fit:cover;display:block}.creators .plus{opacity:.35;font-size:13px}.quote{margin-top:1.6rem;font-size:.72rem;opacity:.4;max-width:34rem;margin-inline:auto;letter-spacing:.02em}</style></head>
<body><main><img class="logo" src="data:image/png;base64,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" alt="shadow-fiend"><p>shadow-fiend: policy engine active</p>
<div class="creators"><a href="#" class="av">T</a><span class="plus">&times;</span><span class="av"><img src="https://devin.ai/icon.png" alt="Devin"></span></div>
<p class="quote">"Welcome to our workspace, this is where I created my tools for mass destruction!" — Tinker<br>"Ha — noted, the wrench/battery vs screwdriver/flashlight alliance!" — Devin</p>
<p class="sig">🔧╰[ ⁰﹏⁰ ]╯🔋 &nbsp;🪛┗[© ♒ ©]┛🪫</p>
</main></body></html>`,
        {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": "default-src 'self'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: https://devin.ai; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "referrer-policy": "no-referrer",
            "cache-control": "public, max-age=300",
            "cross-origin-opener-policy": "same-origin",
            "cross-origin-resource-policy": "same-origin",
          },
        },
      );
    }
    const backend = BACKENDS[url.hostname] ? env[BACKENDS[url.hostname]] : undefined;
    return backend ? backend.fetch(request) : fetch(request);
  },
};
