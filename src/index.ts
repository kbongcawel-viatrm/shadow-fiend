import { policy, findRule, findRateRule, tlsBelow, type RequestCtx } from "./config";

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
}

// Hostname -> service binding that serves the real app. shadow-fiend holds the
// custom domain; the binding forwards the untouched request worker-to-worker.
const BACKENDS: Record<string, "GONDAR"> = {
  "gondar.home-security.uk": "GONDAR",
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
    headers: request.headers,
  };
}

let suspiciousOrgRe: RegExp | null = null;

// network_intelligence: deny-lists enforce before allow; log-actions surface as
// allow decisions with a "net:monitor:*" rule_id so O2 can filter them.
function evalNetwork(ctx: RequestCtx): { deny: RuleHit | null; monitor: RuleHit | null } {
  const ni = policy.network_intelligence;
  if (!ni?.enabled) return { deny: null, monitor: null };

  if (ni.denied_asns?.length && ctx.asn !== undefined && ni.denied_asns.includes(ctx.asn)) {
    return { deny: { rule_id: "net:denied_asn", decision: "block", reason: `asn ${ctx.asn} denied` }, monitor: null };
  }
  if (ni.denied_countries?.length && ctx.country && ni.denied_countries.includes(ctx.country)) {
    return { deny: { rule_id: "net:denied_country", decision: "block", reason: `country ${ctx.country} denied` }, monitor: null };
  }
  if (ni.denied_organizations?.length && ni.denied_organizations.some((o) => (ctx.asnOrg ?? "").toLowerCase().includes(o.toLowerCase()))) {
    return { deny: { rule_id: "net:denied_org", decision: "block", reason: `asn org ${ctx.asnOrg} denied` }, monitor: null };
  }
  if (ni.tls?.minimum_version && tlsBelow(ctx.tlsVersion, ni.tls.minimum_version)) {
    const action = ni.tls.action ?? "log";
    const hit: RuleHit = { rule_id: "net:tls_below_min", decision: action === "block" ? "block" : action === "challenge" ? "challenge" : "allow", reason: `tls ${ctx.tlsVersion} < ${ni.tls.minimum_version}` };
    if (action !== "log") return { deny: hit, monitor: null };
    return { deny: null, monitor: hit };
  }
  if (ni.unexpected_protocol?.allowed?.length && ctx.httpProtocol && !ni.unexpected_protocol.allowed.includes(ctx.httpProtocol)) {
    const action = ni.unexpected_protocol.action ?? "log";
    const hit: RuleHit = { rule_id: "net:unexpected_protocol", decision: action === "block" ? "block" : action === "challenge" ? "challenge" : "allow", reason: `protocol ${ctx.httpProtocol}` };
    if (action !== "log") return { deny: hit, monitor: null };
    return { deny: null, monitor: hit };
  }
  if (ni.suspicious_networks?.asn_org_regex) {
    suspiciousOrgRe ??= new RegExp(ni.suspicious_networks.asn_org_regex, "i");
    const re = suspiciousOrgRe;
    if (re.test(ctx.asnOrg ?? "")) {
      const action = ni.suspicious_networks.action ?? "log";
      const hit: RuleHit = { rule_id: "net:suspicious_network", decision: action === "block" ? "block" : action === "challenge" ? "challenge" : "allow", reason: `suspicious asn org ${ctx.asnOrg}` };
      if (action !== "log") return { deny: hit, monitor: null };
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

async function logDecision(env: Env, request: Request, hit: RuleHit) {
  if (!policy.telemetry.log_all && Math.random() > policy.telemetry.sample_rate) return;
  const url = new URL(request.url);
  const record: Record<string, unknown> = {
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
    cf: cfSignals(request),
  };
  await postO2(env, "shadow_fiend", [record]);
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
    const hit = await evaluate(env, request, ctx, enforce);
    ctx.waitUntil(logDecision(env, request, hit));

    if (enforce) {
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
    }
    if (url.hostname === "shadow-fiend.home-security.uk") {
      return new Response("shadow-fiend: policy engine active\n", {
        headers: { "content-type": "text/plain" },
      });
    }
    const backend = BACKENDS[url.hostname] ? env[BACKENDS[url.hostname]] : undefined;
    return backend ? backend.fetch(request) : fetch(request);
  },
};
