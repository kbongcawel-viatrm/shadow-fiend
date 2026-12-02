import wallpaper from "../wallpaper.jpg";
import authorLogo from "../background-3-badge-card.png";
import { evalRequest, evalResponse, type AgenticHit } from "./agentic";
import { policy, findRule, findRateRule, tlsBelow, isTrustedIp, type RequestCtx } from "./config";

export interface Env {
  MODE?: string; // legacy override; rules.yaml `mode` is authoritative
  RATE_LIMITS?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  GLOBAL_RATE_LIMITS?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  BANLIST?: { get(key: string): Promise<string | null>; put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> };
  BLOCKLIST?: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
  V2_SITE: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
  BIO_SITE: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
  // invoker: Python Worker enforcing agentic-attack-detections rules via RPC.
  INVOKER?: {
    check(payload: unknown): Promise<AgenticHit[]>;
    check_response(payload: unknown): Promise<AgenticHit[]>;
  };
}

type Decision = "allow" | "block" | "challenge" | "rate_limited";

// Public IPv4/IPv6 ranges from the Cloudflare account-level $oreo list.
// The private 192.168.1.0/24 entry is intentionally excluded.
const OREO_TRUSTED_IPS = [
  "103.65.116.0/23",
  "2400:d120::/36",
  "2400:d120:1000::/36",
];

// Static subresources never carry a useful agentic signal, and routing them
// through the Python invoker blows the 10ms CPU budget on the free plan.
// Matched against the pathname only — query strings are ignored.
const ASSET_EXT =
  /\.(?:css|js|mjs|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|ogg|mp3|wav|flac|pdf|zip|gz)$/i;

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
// allow decisions with a net:monitor rule_id for later classification.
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

// Persistent ban mirror: KV banlist is the fast enforcement layer; the CF
// List (via ip-blocklist-adder service binding) is the consolidated record
// all ban sources write to. Fire-and-forget — never blocks the request path.
// The Cloudflare IP List is the consolidated ban record.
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
    }).catch(() => {}),
  );
}

// Client IP: prefer Cloudflare's connecting IP, then the configured proxy headers.
function clientIp(request: Request): string | null {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-real-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    null
  );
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

async function inspectResponse(env: Env, request: Request, res: Response) {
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
  return res;
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response> {
    const url = new URL(request.url);
    const enforce = policy.mode === "enforce" || env.MODE === "enforce";

    const isHomeApex =
      url.hostname === "home-security.uk" || url.hostname === "www.home-security.uk";
    const isAsset = ASSET_EXT.test(url.pathname);

    // agentic-attack-detections: signature hits act before the policy
    // pipeline — high confidence always blocks; medium challenges only in
    // enforce mode; low logs only. Independent of rules.yaml `mode` so the
    // agentic layer can enforce while the YAML policy stays in monitor.
    //
    // Scoped to the apex and to non-asset paths: bio/v2 have their own engines
    // (meepo-1/meepo-2), and static subresources would burn the CPU budget.
    if (isHomeApex && !isAsset) {
      const aHits = await agenticRequestHits(request, env);
      const aDecision = agenticDecision(aHits);
      if (aDecision) {
        if (aDecision.decision === "block" || (aDecision.decision === "challenge" && enforce)) {
          return new Response(aDecision.decision === "block" ? "Forbidden" : "Challenge required", { status: 403 });
        }
      }
    }

    if (enforce) {
      const hit = await evaluate(env, request, ctx, true);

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
      // Policy monitor mode is intentionally passive while O2 telemetry is disabled.
      await evaluate(env, request, ctx, false);
    }

    // ── front the static sites (after all decisions, in both modes) ──
    if (url.hostname === "v2.home-security.uk") return env.V2_SITE.fetch(request);
    if (url.hostname === "bio.home-security.uk") return env.BIO_SITE.fetch(request);

    if (url.hostname === "shadow-fiend.home-security.uk") {
      if (url.pathname === "/logo.png") {
        return new Response(authorLogo, { headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
      }
      if (url.pathname === "/wallpaper.jpg") {
        return new Response(wallpaper, {
          headers: {
            "content-type": "image/jpeg",
            "cache-control": "public, max-age=31536000, immutable",
            "x-content-type-options": "nosniff"
          }
        });
      }
      return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Author — Protected Domain</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}html,body{min-height:100%;margin:0}
body{min-height:100vh;background-color:#0d1117;background-image:linear-gradient(90deg,rgba(13,17,23,.86) 0%,rgba(13,17,23,.70) 48%,rgba(13,17,23,.38) 100%),linear-gradient(0deg,rgba(13,17,23,.35),rgba(13,17,23,.12)),url("/wallpaper.jpg?v=a198163f");background-size:cover;background-position:center;background-attachment:fixed;color:#e6edf3;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:clamp(1.25rem,5vw,3rem)}
main{width:min(100%,900px);margin:0 auto}
h1{font-size:clamp(2rem,5vw,3rem);line-height:1.15;margin:0 0 1.5rem;font-weight:750;letter-spacing:-.035em}
.rule{height:1px;background:#30363d;margin-bottom:1.5rem}
.warning{border-left:6px solid #d29922;padding:.8rem 1.5rem 1rem;margin:0 0 1.5rem}
.warning h2{font-size:1.35rem;color:#d29922;margin:0 0 1rem;font-weight:650}
.warning h2 span{font-size:1.2em;margin-right:.45rem}
blockquote{margin:1.5rem 0 0;font-size:clamp(1.05rem,2.5vw,1.4rem);font-style:italic;line-height:1.5;color:#e6edf3}
.logo{display:block;width:min(100%,300px);height:auto;max-height:180px;object-fit:contain;object-position:left center;margin:1.25rem 0 0}
@media(max-width:520px){body{padding:1.25rem}body{background-position:62% center;background-attachment:scroll}.warning{padding-left:1rem}.logo{width:min(100%,260px)}}
</style></head><body><main><h1>୧(๑•̀ᗝ•́)૭ Exclusive domain visitors only.</h1><div class="rule"></div><section class="warning" aria-label="Warning"><h2><span aria-hidden="true">⚠</span>Warning</h2><blockquote>"This is a protected domain. Persist and you shall be banned." — Tinker</blockquote></section><img class="logo" src="/logo.png?v=b4d43ac5" alt="Author badge logo" loading="eager"></main></body></html>`, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
          "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
          "cache-control": "public, max-age=300", "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin"
        }
      });
    }

const res = await fetch(request, {
  cf: {
    cacheTtlByStatus: isAsset
      ? { "200-299": 86400, "404": 60, "500-599": 0 }
      : {
          "200-299": 300,
          "301": 86400,
          "308": 86400,
          "404": 60,
          "500-599": 0,
        },
  },
});

// Response inspection is a second Pyodide round-trip.
// Skip it for assets, and for responses that were already inspected when cached.
if (isAsset) return res;
if (res.headers.get("cf-cache-status") === "HIT") return res;
return inspectResponse(env, request, res);


  },
};
