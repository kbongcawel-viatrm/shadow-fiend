export interface Env {
  O2_BASE: string;
  O2_AUTH: string; // "Basic <base64(user:pass)>"
  ACCESS_CLIENT_ID: string;
  ACCESS_CLIENT_SECRET: string;
  MODE: string; // "monitor" | "enforce"
}

type Decision = "allow" | "block" | "challenge" | "rate_limited";

interface RuleHit {
  rule_id: string;
  decision: Decision;
  reason: string;
}

// Ordered rule pipeline. Monitor mode logs decisions but always allows;
// enforce mode acts on block/challenge/rate_limited.
const RULES: Array<(req: Request) => RuleHit | null> = [
  // TODO: allowlist (CF service tokens, health checks, ingest endpoints)
  // TODO: hard blocks (exploit path regexes, threat_score >= 50)
  // TODO: challenge zone (threat_score 25-49, suspicious UA + unknown path)
  // TODO: rate limits (Workers ratelimits binding — no KV needed)
];

function evaluate(request: Request): RuleHit {
  for (const rule of RULES) {
    const hit = rule(request);
    if (hit) return hit;
  }
  return { rule_id: "default-allow", decision: "allow", reason: "no rule matched" };
}

async function logDecision(env: Env, request: Request, hit: RuleHit) {
  const url = new URL(request.url);
  const cf = (request as any).cf || {};
  const record = {
    _timestamp: Date.now() * 1000,
    datetime: new Date().toISOString(),
    layer: "worker",
    rule_id: hit.rule_id,
    decision: hit.decision,
    reason: hit.reason,
    mode: env.MODE,
    host: url.hostname,
    path: url.pathname,
    method: request.method,
    country: cf.country,
    asn: cf.asn,
    threat_score: cf.threat_score,
    ua: request.headers.get("user-agent")?.slice(0, 256) ?? null,
    ray_id: request.headers.get("cf-ray"),
    ip: request.headers.get("cf-connecting-ip"),
  };
  try {
    await fetch(`${env.O2_BASE}/shadow_fiend/_json`, {
      method: "POST",
      headers: {
        Authorization: env.O2_AUTH,
        "CF-Access-Client-Id": env.ACCESS_CLIENT_ID,
        "CF-Access-Client-Secret": env.ACCESS_CLIENT_SECRET,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([record]),
    });
  } catch {
    // never break traffic for logging
  }
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response> {
    const hit = evaluate(request);
    ctx.waitUntil(logDecision(env, request, hit));

    if (env.MODE === "enforce") {
      if (hit.decision === "block") {
        return new Response("Forbidden", { status: 403 });
      }
      if (hit.decision === "challenge") {
        // TODO: real managed challenge needs an origin/WAF path; for now deny
        return new Response("Challenge required", { status: 403 });
      }
      if (hit.decision === "rate_limited") {
        return new Response("Too Many Requests", { status: 429 });
      }
    }
    return fetch(request);
  },
};
