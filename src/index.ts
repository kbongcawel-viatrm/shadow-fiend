import wallpaper from "../wallpaper.jpg";
import authorLogo from "../background-3-badge-card.png";
import { evalRequest, evalResponse, type AgenticHit } from "./agentic";
import { policy, findRule, findRateRule, findAllRules, findAllRate, tlsBelow, isTrustedIp, type RequestCtx } from "./config";

export interface Env {
  O2_BASE?: string; // public O2 base (secret); fallback only
  O2_VPC_BASE?: string; // private LAN O2 base used when VPC binding is present
  O2_AUTH: string; // "Basic <base64(user:pass)>"
  ACCESS_CLIENT_ID: string;
  ACCESS_CLIENT_SECRET: string;
  DEBUG_KEY?: string; // shared secret for /debug/o2 query passthrough
  MODE?: string; // legacy override; rules.yaml `mode` is authoritative
  RATE_LIMITS?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  GLOBAL_RATE_LIMITS?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  BANLIST?: { get(key: string): Promise<string | null>; put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> };
  BLOCKLIST?: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
  // invoker: Python Worker enforcing agentic-attack-detections rules via RPC.
  INVOKER?: {
    check(payload: unknown): Promise<AgenticHit[]>;
    check_response(payload: unknown): Promise<AgenticHit[]>;
    vpc_fetch?(payload: unknown): Promise<{ status?: number; body?: string; error?: string }>;
  };
  // Workers VPC network binding — fetch() reaches private LAN hosts via tunnel.
  VPC?: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
  // VPC service binding — registered private service (o2-gate shim / O2).
  o2?: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
}

type Decision = "allow" | "block" | "challenge" | "rate_limited";

// Public IPv4/IPv6 ranges from the Cloudflare account-level $oreo list.
// The private 192.168.1.0/24 entry is intentionally excluded.
const OREO_TRUSTED_IPS = [
  "103.65.116.0/23",
  "2400:d120::/36",
  "2400:d120:1000::/36",
];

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
  const base = env.O2_VPC_BASE ?? env.O2_BASE;
  if (!base) {
    console.warn(`o2 post ${stream}: no O2 base configured`);
    return;
  }
  try {
    const url = `${base}/${stream}/_json`;
    const init: RequestInit = {
      method: "POST",
      headers: {
        Authorization: env.O2_AUTH,
        "CF-Access-Client-Id": env.ACCESS_CLIENT_ID,
        "CF-Access-Client-Secret": env.ACCESS_CLIENT_SECRET,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(records),
    };
    const useVpc = !!env.VPC && !!env.O2_VPC_BASE && base === env.O2_VPC_BASE;
    let res = useVpc ? await env.VPC!.fetch(url, init) : await fetch(url, init);
    // Fallback: if the private path fails, retry via the public route so
    // telemetry is never silently dropped.
    if (!res.ok && useVpc && env.O2_BASE) {
      res = await fetch(`${env.O2_BASE}/${stream}/_json`, init);
    }
    if (!res.ok) console.warn(`o2 post ${stream} failed: ${res.status}`);
  } catch (e) {
    // never break traffic for logging
    console.warn(`o2 post ${stream} error: ${e}`);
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

  // 2. Determine whether this request comes from an Oreo trusted source.
  // The exemption applies only to Worker rate limiting and automatic bans.
  const trustedSource = isTrustedIp(ip, [...OREO_TRUSTED_IPS]);

  // 3. network_intelligence deny-lists (explicit denies also precede allow).
  // evalNetwork separately honors trusted_ips for Network Intelligence signals.
  const net = evalNetwork(ctx);
  if (net.deny) return net.deny;

  // 4. allow — bypasses optional checks below
  const allow = findRule(policy._allow, ctx);
  if (allow) return { rule_id: allow.id, decision: "allow", reason: allow.description ?? "allowlisted" };

  // 4. block — optional hard stops
  const block = findRule(policy._block, ctx);
  if (block) return { rule_id: block.id, decision: "block", reason: block.description ?? "blocked" };

  // 5. challenge — soft stop (currently 403 placeholder in enforce mode)
  const challenge = findRule(policy._challenge, ctx);
  if (challenge) return { rule_id: challenge.id, decision: "challenge", reason: challenge.description ?? "challenged" };

  // 6. Rate limits — Oreo trusted sources bypass Worker counters, existing
  // KV rate-limit bans, and automatic blocklist pushes. Security rules above
  // continue to run for these requests.
  const rate = trustedSource ? null : findRateRule(policy._rates, ctx);
  const rateBinding = rate?.id === "global-baseline" ? env.GLOBAL_RATE_LIMITS : env.RATE_LIMITS;
  if (rate && rateBinding) {
    if (rate.ban_ttl && env.BANLIST) {
      const banned = await env.BANLIST.get(`ban:${ip}`);
      if (banned) return { rule_id: `${rate.id}:banned`, decision: "rate_limited", reason: `banned until ${banned}` };
    }
    const { success } = await rateBinding.limit({ key: `${rate.id}:${ip}` });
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

  // Monitor mode also excludes trusted Oreo sources from Worker rate
  // counters and ban checks, matching enforce-mode behavior.
  const trustedSource = isTrustedIp(ip, [...OREO_TRUSTED_IPS]);
  if (!trustedSource && (env.RATE_LIMITS || env.GLOBAL_RATE_LIMITS)) {
    for (const rate of findAllRate(policy._rates, ctx)) {
      const rateBinding = rate.id === "global-baseline" ? env.GLOBAL_RATE_LIMITS : env.RATE_LIMITS;
      if (!rateBinding) continue;
      if (rate.ban_ttl && env.BANLIST) {
        const banned = await env.BANLIST.get(`ban:${ip}`);
        if (banned) {
          hits.push({ rule_id: `${rate.id}:banned`, decision: "rate_limited", reason: `banned until ${banned}` });
          continue;
        }
      }
      const { success } = await rateBinding.limit({ key: `${rate.id}:${ip}` });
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
  const ip = clientIp(request);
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
    ip,
    src_ip: ip,
    public_ip: ip,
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

// ---------------------------------------------------------------- agentic rules
// ThreatDefence agentic-attack-detections (src/agentic-rules.json). Request
// hits map confidence -> decision (high=block, medium=challenge, low=log).
// Response hits are intel only (e.g. framework indicators leaking in OUR
// responses) — logged, never enforced.

const BODY_CAP = 256 * 1024;
const RESP_CAP = 512 * 1024;

async function readBodyCapped(request: Request, cap: number): Promise<string> {
  if (!request.body || ["GET", "HEAD"].includes(request.method)) return "";
  const len = Number(request.headers.get("content-length") ?? 0);
  if (len > cap) return ""; // too big to buffer — skip body matching
  try {
    const buf = await request.clone().arrayBuffer();
    if (buf.byteLength > cap) return "";
    return new TextDecoder("utf-8", { fatal: false }).decode(buf);
  } catch {
    return "";
  }
}

function headersObj(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => { out[k] = v; });
  return out;
}

function headersBuf(headers: Headers, namesOnly: boolean): string[] {
  const out: string[] = [];
  headers.forEach((v, k) => {
    out.push(namesOnly ? k : `${k}: ${v}`);
  });
  return out;
}

async function agenticRequestHits(request: Request, env: Env): Promise<AgenticHit[]> {
  const url = new URL(request.url);
  const body = await readBodyCapped(request, BODY_CAP);
  const ip = clientIp(request) ?? "unknown";
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  // Prefer the invoker Python Worker (single source of truth for rules);
  // fall back to the bundled matcher when the binding is absent (local dev).
  if (env.INVOKER?.check) {
    try {
      return await env.INVOKER.check({
        method: request.method,
        path: url.pathname,
        query: url.search.replace(/^\?/, ""),
        host: url.hostname,
        headers: headersObj(request.headers),
        body,
        ip,
        port,
      });
    } catch (e) {
      console.log("invoker check failed, falling back to local matcher", e);
    }
  }
  const ev: Record<string, string[]> = {
    "http.uri": [url.pathname + url.search],
    "http.user_agent": request.headers.get("user-agent") ? [request.headers.get("user-agent")!] : [],
    "http.host": [url.hostname],
    "http.method": [request.method],
    "http.request_body": body ? [body] : [],
    "http.header": headersBuf(request.headers, false),
    "http.header_names": headersBuf(request.headers, true),
    "http.cookie": request.headers.get("cookie") ? [request.headers.get("cookie")!] : [],
  };
  return evalRequest(ev, ip, port);
}

function agenticDecision(hits: AgenticHit[]): RuleHit | null {
  if (hits.some((h) => h.confidence === "high")) {
    const h = hits.find((x) => x.confidence === "high")!;
    return { rule_id: `agentic:${h.sid}`, decision: "block", reason: h.msg };
  }
  if (hits.some((h) => h.confidence === "medium")) {
    const h = hits.find((x) => x.confidence === "medium")!;
    return { rule_id: `agentic:${h.sid}`, decision: "challenge", reason: h.msg };
  }
  return null;
}

async function logAgentic(env: Env, request: Request, hits: AgenticHit[], phase: "request" | "response") {
  if (!hits.length) return;
  const url = new URL(request.url);
  const ip = clientIp(request);
  await postO2(env, "shadow_fiend", hits.map((h) => ({
    _timestamp: Date.now() * 1000,
    datetime: new Date().toISOString(),
    layer: "worker",
    rule_id: `agentic:${phase}:${h.sid}`,
    decision: "allow",
    reason: `${phase} hit (${h.confidence || "?"}): ${h.msg}`,
    mode: policy.mode,
    host: url.hostname,
    path: url.pathname,
    method: request.method,
    ray_id: request.headers.get("cf-ray"),
    ip,
    src_ip: ip,
    public_ip: ip,
    ua: request.headers.get("user-agent")?.slice(0, 256) ?? null,
    agentic_source: h.source,
  })));
}

async function inspectResponse(env: Env, request: Request, res: Response, ctx: { waitUntil(p: Promise<unknown>): void }) {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > RESP_CAP) return res;
  // Inspect a clone so the original response stream stays intact; bail out
  // (cancel clone) if the body exceeds the cap.
  const clone = res.clone();
  let body = "";
  try {
    const reader = clone.body?.getReader();
    if (!reader) return res;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > RESP_CAP) { await reader.cancel(); return res; }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    body = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  } catch {
    return res;
  }
  const url = new URL(request.url);
  const ip = clientIp(request) ?? "unknown";
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  let hits: AgenticHit[];
  if (env.INVOKER?.check_response) {
    try {
      hits = await env.INVOKER.check_response({
        status: res.status,
        headers: headersObj(res.headers),
        body,
        ip,
        port,
        path: url.pathname,
      });
    } catch (e) {
      console.log("invoker check_response failed, falling back", e);
      hits = evalResponse({
        "http.stat_code": [String(res.status)],
        "http.server": res.headers.get("server") ? [res.headers.get("server")!] : [],
        "http.response_body": body ? [body] : [],
        "http.header": headersBuf(res.headers, false),
        "http.header_names": headersBuf(res.headers, true),
      }, ip, port);
    }
  } else {
    const ev: Record<string, string[]> = {
      "http.stat_code": [String(res.status)],
      "http.server": res.headers.get("server") ? [res.headers.get("server")!] : [],
      "http.response_body": body ? [body] : [],
      "http.header": headersBuf(res.headers, false),
      "http.header_names": headersBuf(res.headers, true),
    };
    hits = evalResponse(ev, ip, port);
  }
  if (hits.length) ctx.waitUntil(logAgentic(env, request, hits, "response"));
  return res;
}

// ---------------------------------------------------------------------------
// Hourly aggregation: cron at :12 past each hour summarizes the previous
// clock hour of shadow_fiend decision docs into shadow_fiend_hourly.
// ---------------------------------------------------------------------------
async function aggregateHourly(env: Env) {
  const now = new Date();
  const hourEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
  const hourStart = new Date(hourEnd.getTime() - 3600_000);
  const startUs = hourStart.getTime() * 1000;
  const endUs = hourEnd.getTime() * 1000;

  const o2Base = env.O2_VPC_BASE ?? env.O2_BASE;
  if (!o2Base) {
    console.warn("o2 aggregate: no O2 base configured");
    return;
  }
  const searchUrl = `${o2Base}/_search?type=logs`;
  const searchInit: RequestInit = {
    method: "POST",
    headers: {
      Authorization: env.O2_AUTH,
      "CF-Access-Client-Id": env.ACCESS_CLIENT_ID,
      "CF-Access-Client-Secret": env.ACCESS_CLIENT_SECRET,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: {
        sql: 'SELECT decision, host, rule_id, reason, '
          + 'COALESCE(public_ip, src_ip, ip) AS client_ip, '
          + 'cf_country, path, method FROM "shadow_fiend"',
        start_time: startUs,
        end_time: endUs,
      },
      from: 0,
      size: 10000,
    }),
  };
  const useVpc = !!env.VPC && !!env.O2_VPC_BASE && o2Base === env.O2_VPC_BASE;
  const res = useVpc ? await env.VPC!.fetch(searchUrl, searchInit) : await fetch(searchUrl, searchInit);
  if (!res.ok) {
    console.warn(`o2 aggregate search failed: ${res.status}`);
    return;
  }
  const data = (await res.json()) as { hits?: Array<Record<string, unknown>> };
  const hits = data.hits ?? [];
  if (!hits.length) return;

  const bump = (m: Record<string, number>, k: unknown) => {
    const key = String(k ?? "unknown");
    m[key] = (m[key] ?? 0) + 1;
  };
  const byDecision: Record<string, number> = {};
  const byHost: Record<string, number> = {};
  const byRule: Record<string, number> = {};
  const byReason: Record<string, number> = {};
  const byIp: Record<string, number> = {};
  const byCountry: Record<string, number> = {};
  const byPath: Record<string, number> = {};
  for (const h of hits) {
    bump(byDecision, h.decision);
    bump(byHost, h.host);
    bump(byRule, h.rule_id);
    bump(byReason, h.reason);
    bump(byIp, h.client_ip);
    bump(byCountry, h.cf_country);
    bump(byPath, h.path);
  }
  const top = (m: Record<string, number>, n = 10) =>
    Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n);

  await postO2(env, "shadow_fiend_hourly", [{
    _timestamp: Date.now() * 1000,
    window_start: hourStart.toISOString(),
    window_end: hourEnd.toISOString(),
    total: hits.length,
    by_decision: byDecision,
    by_host: Object.fromEntries(top(byHost)),
    by_ip: Object.fromEntries(top(byIp, 20)),
    by_country: byCountry,
    by_method: (() => {
      const m: Record<string, number> = {};
      for (const h of hits) bump(m, h.method);
      return m;
    })(),
    top_rules: top(byRule),
    top_reasons: top(byReason, 5),
    top_paths: top(byPath, 10),
  }]);
}

export default {
  async scheduled(_controller: unknown, env: Env, _ctx: { waitUntil(p: Promise<unknown>): void }) {
    await aggregateHourly(env);
  },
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
      const o2Base = env.O2_VPC_BASE ?? env.O2_BASE;
      if (!o2Base) return new Response("no O2 base configured", { status: 503 });
      const useVpc = !!env.VPC && !!env.O2_VPC_BASE && o2Base === env.O2_VPC_BASE;
      const o2Fetch = useVpc ? env.VPC!.fetch.bind(env.VPC) : fetch;
      const res = await o2Fetch(`${o2Base}/_search?type=logs`, {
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
      const o2Base = env.O2_VPC_BASE ?? env.O2_BASE;
      if (!o2Base) return new Response("no O2 base configured", { status: 503 });
      const useVpc = !!env.VPC && !!env.O2_VPC_BASE && o2Base === env.O2_VPC_BASE;
      const o2Fetch = useVpc ? env.VPC!.fetch.bind(env.VPC) : fetch;
      const res = await o2Fetch(`${o2Base}${path}`, {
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
    // Debug VPC probe: GET /debug/vpc?url=<private-target>[&key=<debug_key>]
    // — fetches a private LAN host through the VPC_SERVICE binding.
    // Guarded by DEBUG_KEY (header x-debug-key or ?key= for headerless clients).
    if (url.pathname === "/debug/vpc") {
      const key = request.headers.get("x-debug-key") ?? url.searchParams.get("key");
      if (!env.DEBUG_KEY || key !== env.DEBUG_KEY) {
        return new Response("Forbidden", { status: 403 });
      }
      const target = url.searchParams.get("url");
      const viaInvoker = url.searchParams.get("via") === "invoker";
      if (!target || (!viaInvoker && !env.VPC)) {
        return new Response("missing url param or VPC binding", { status: 400 });
      }
      let parsed: URL;
      try { parsed = new URL(target); } catch { return new Response("bad url", { status: 400 }); }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return new Response("only http/https", { status: 400 });
      }
      // ?via=invoker routes through invoker's VPC network binding instead.
      if (viaInvoker) {
        if (!env.INVOKER?.vpc_fetch) {
          return new Response("invoker vpc_fetch unavailable", { status: 400 });
        }
        return Response.json(await env.INVOKER.vpc_fetch({ url: target }));
      }
      try {
        const res = await env.VPC!.fetch(target);
        const body = await res.text();
        return Response.json({
          status: res.status,
          statusText: res.statusText,
          body: body.slice(0, 2000),
          truncated: body.length > 2000,
        });
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 502 });
      }
    }
    // Debug VPC ingest test: GET /debug/vpc-ingest?stream=<name>[&key=<k>]
    // — POSTs one test doc to O2 on the LAN host via the VPC binding.
    if (url.pathname === "/debug/vpc-ingest") {
      const key = request.headers.get("x-debug-key") ?? url.searchParams.get("key");
      if (!env.DEBUG_KEY || key !== env.DEBUG_KEY) {
        return new Response("Forbidden", { status: 403 });
      }
      if (!env.VPC) return new Response("VPC binding not configured", { status: 400 });
      const stream = (url.searchParams.get("stream") ?? "vpc_test").replace(/[^a-z0-9_]/g, "");
      if (!stream) return new Response("bad stream", { status: 400 });
      // &ip= override: 127.0.0.1 (host loopback via tunnel) or LAN IP.
      const ip = url.searchParams.get("ip") ?? "192.168.1.53";
      if (!/^[0-9a-fA-F.:]+$/.test(ip)) return new Response("bad ip", { status: 400 });
      const target = `http://${ip}:5080/api/default/${stream}/_json`;
      try {
        const res = await env.VPC.fetch(target, {
          method: "POST",
          headers: {
            Authorization: env.O2_AUTH,
            "Content-Type": "application/json",
          },
          body: JSON.stringify([{
            _timestamp: Date.now() * 1000,
            src: "shadow-fiend-vpc-test",
            msg: "worker -> LAN O2 ingest via workers-vpc tunnel",
          }]),
        });
        return Response.json({ target, status: res.status, body: (await res.text()).slice(0, 500) });
      } catch (e) {
        return Response.json({ target, error: String(e) }, { status: 502 });
      }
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

    // agentic-attack-detections: signature hits act before the policy
    // pipeline — high confidence always blocks; medium challenges only in
    // enforce mode; low logs only. Independent of rules.yaml `mode` so the
    // agentic layer can enforce while the YAML policy stays in monitor.
    const aHits = await agenticRequestHits(request, env);
    if (aHits.length) ctx.waitUntil(logAgentic(env, request, aHits, "request"));
    const aDecision = agenticDecision(aHits);
    if (aDecision) {
      ctx.waitUntil(logDecision(env, request, aDecision));
      if (aDecision.decision === "block" || enforce) {
        return new Response(aDecision.decision === "block" ? "Forbidden" : "Challenge required", { status: 403 });
      }
    }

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
      if (url.pathname === "/logo.png") {
        return new Response(authorLogo, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400, immutable", "x-content-type-options": "nosniff" } });
      }
      if (url.pathname === "/wallpaper.jpg") {
        return new Response(wallpaper, {
          headers: {
            "content-type": "image/jpeg",
            "cache-control": "public, max-age=86400, immutable",
            "x-content-type-options": "nosniff"
          }
        });
      }
      return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Author — Protected Domain</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}html,body{min-height:100%;margin:0}
body{min-height:100vh;background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:clamp(1.25rem,5vw,3rem);position:relative;isolation:isolate}
.wallpaper{position:fixed;inset:0;z-index:-2;width:100%;height:100%;object-fit:cover;object-position:center;opacity:.52}
body:before{content:"";position:fixed;inset:0;z-index:-1;background:linear-gradient(90deg,rgba(13,17,23,.96) 0%,rgba(13,17,23,.84) 48%,rgba(13,17,23,.52) 100%),linear-gradient(0deg,rgba(13,17,23,.48),rgba(13,17,23,.18))}
main{position:relative;width:min(100%,900px);margin:0 auto}
h1{font-size:clamp(2rem,5vw,3rem);line-height:1.15;margin:0 0 1.5rem;font-weight:750;letter-spacing:-.035em}
.rule{height:1px;background:#30363d;margin-bottom:1.5rem}
.warning{border-left:6px solid #d29922;padding:.8rem 1.5rem 1rem;margin:0 0 1.5rem}
.warning h2{font-size:1.35rem;color:#d29922;margin:0 0 1rem;font-weight:650}
.warning h2 span{font-size:1.2em;margin-right:.45rem}
blockquote{margin:1.5rem 0 0;font-size:clamp(1.05rem,2.5vw,1.4rem);font-style:italic;line-height:1.5;color:#e6edf3}
.logo{display:block;width:min(100%,300px);height:auto;max-height:180px;object-fit:contain;object-position:left center;margin:1.25rem 0 0}
@media(max-width:520px){body{padding:1.25rem}.wallpaper{object-position:62% center;opacity:.38}body:before{background:linear-gradient(90deg,rgba(13,17,23,.91),rgba(13,17,23,.68)),linear-gradient(0deg,rgba(13,17,23,.55),rgba(13,17,23,.2))}.warning{padding-left:1rem}.logo{width:min(100%,260px)}}
</style></head><body><img class="wallpaper" src="/wallpaper.jpg" alt="" aria-hidden="true" fetchpriority="high"><main><h1>୧(๑•̀ᗝ•́)૭ Exclusive domain visitors only.</h1><div class="rule"></div><section class="warning" aria-label="Warning"><h2><span aria-hidden="true">⚠</span>Warning</h2><blockquote>"This is a protected domain. Persist and you shall be banned." — Tinker</blockquote></section><img class="logo" src="/logo.png" alt="Author badge logo" loading="eager"></main></body></html>`, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
          "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
          "cache-control": "public, max-age=300", "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin"
        }
      });
    }
    const res = await fetch(request);
    return inspectResponse(env, request, res, ctx);
  },
};
