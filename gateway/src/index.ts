import { WorkerEntrypoint, DurableObject } from 'cloudflare:workers';
import type { GatewayMiddlewareContext, GatewayMiddlewareNext } from '@cloudflare/zt-types';
import { evaluateRequest, validatePolicy } from './policy.js';

interface Env {
  POLICIES: KVNamespace;
  RATE_LIMITER: DurableObjectNamespace<RateLimiter>;
  EVENTS: AnalyticsEngineDataset;
  AUDIT_DB: D1Database;
  ADMIN_TOKEN: string;
  RATE_LIMIT_MAX?: string;
  RATE_LIMIT_WINDOW_SECONDS?: string;
  MAX_REQUEST_BYTES?: string;
}

interface SecurityEvent {
  timestamp: string;
  requestId: string;
  action: 'allow' | 'block' | 'error' | 'rate_limited';
  reason: string;
  method: string;
  host: string;
  path: string;
  clientIp: string;
}

const json = (data: unknown, status = 200): Response => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});

function safePath(url: URL): string {
  // Never persist query strings: they often contain credentials or personal data.
  return url.pathname.slice(0, 512);
}

function makeEvent(request: Request, action: SecurityEvent['action'], reason: string, ip: string): SecurityEvent {
  const url = new URL(request.url);
  return {
    timestamp: new Date().toISOString(),
    requestId: request.headers.get('cf-ray') ?? crypto.randomUUID(),
    action,
    reason,
    method: request.method.toUpperCase().slice(0, 16),
    host: url.hostname.toLowerCase().slice(0, 253),
    path: safePath(url),
    clientIp: ip,
  };
}

async function recordEvent(env: Env, event: SecurityEvent): Promise<void> {
  // Analytics Engine is for aggregate analysis; D1 is the durable audit record.
  env.EVENTS.writeDataPoint({
    indexes: [event.host],
    blobs: [event.action, event.reason, event.method, event.path, event.requestId],
    doubles: [1],
  });
  await env.AUDIT_DB.prepare(
    `INSERT INTO security_events (timestamp, request_id, action, reason, method, host, path, client_ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(event.timestamp, event.requestId, event.action, event.reason, event.method, event.host, event.path, event.clientIp).run();
}

function withSecurityHeaders(response: Response, requestId: string): Response {
  const headers = new Headers(response.headers);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('x-shadow-fiend-request-id', requestId);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Gateway Forward entrypoint. Cloudflare invokes this named class over RPC. */
export class GatewayMiddleware extends WorkerEntrypoint<Env> {
  async handle(request: Request, _context: GatewayMiddlewareContext, next: GatewayMiddlewareNext): Promise<Response> {
    const ip = request.headers.get('cf-connecting-ip') ?? '';
    const requestId = request.headers.get('cf-ray') ?? crypto.randomUUID();

    try {
      const policyText = await this.env.POLICIES.get('active');
      if (!policyText) {
        const event = makeEvent(request, 'error', 'policy_missing', ip);
        this.ctx.waitUntil(recordEvent(this.env, event).catch(() => undefined));
        return json({ error: 'security_policy_unavailable', requestId }, 503);
      }
      let policy: unknown;
      try { policy = JSON.parse(policyText); } catch {
        const event = makeEvent(request, 'error', 'policy_invalid_json', ip);
        this.ctx.waitUntil(recordEvent(this.env, event).catch(() => undefined));
        return json({ error: 'security_policy_invalid', requestId }, 503);
      }
      const validationError = validatePolicy(policy);
      if (validationError) {
        const event = makeEvent(request, 'error', 'policy_invalid_schema', ip);
        this.ctx.waitUntil(recordEvent(this.env, event).catch(() => undefined));
        return json({ error: 'security_policy_invalid', requestId }, 503);
      }

      const decision = evaluateRequest(request, policy);
      if (decision.action === 'block') {
        this.ctx.waitUntil(recordEvent(this.env, makeEvent(request, 'block', decision.reason, ip)).catch(() => undefined));
        return json({ error: 'request_blocked', reason: decision.reason, requestId }, 403);
      }

      const max = Math.max(1, Number(this.env.RATE_LIMIT_MAX ?? 120));
      const windowSeconds = Math.max(1, Number(this.env.RATE_LIMIT_WINDOW_SECONDS ?? 60));
      if (ip) {
        const id = this.env.RATE_LIMITER.idFromName(ip);
        const limiter = this.env.RATE_LIMITER.get(id);
        const limitResponse = await limiter.fetch('https://rate-limit/check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ max, windowSeconds }),
        });
        if (!limitResponse.ok) {
          this.ctx.waitUntil(recordEvent(this.env, makeEvent(request, 'error', 'rate_limiter_unavailable', ip)).catch(() => undefined));
          return json({ error: 'rate_limiter_unavailable', requestId }, 503);
        }
        const limit = await limitResponse.json<{ allowed: boolean; retryAfter: number }>();
        if (!limit.allowed) {
          const event = makeEvent(request, 'rate_limited', 'client_rate_limit', ip);
          this.ctx.waitUntil(recordEvent(this.env, event).catch(() => undefined));
          return new Response(JSON.stringify({ error: 'rate_limited', requestId }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': String(limit.retryAfter) },
          });
        }
      }

      const response = await next(request);
      this.ctx.waitUntil(recordEvent(this.env, makeEvent(request, 'allow', 'policy_allow', ip)).catch(() => undefined));
      return withSecurityHeaders(response, requestId);
    } catch {
      // Never bypass enforcement when policy, limiter, or audit dependencies fail.
      const event = makeEvent(request, 'error', 'middleware_internal_error', ip);
      this.ctx.waitUntil(recordEvent(this.env, event).catch(() => undefined));
      return json({ error: 'security_gateway_unavailable', requestId }, 503);
    }
  }
}

/** Optional admin HTTP entrypoint. Publish only behind Cloudflare Access. */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz' && request.method === 'GET') return json({ status: 'ok', service: 'shadow-fiend' });
    if (url.pathname !== '/admin/policies' || request.method !== 'PUT') return json({ error: 'not_found' }, 404);

    const auth = request.headers.get('authorization') ?? '';
    if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) return json({ error: 'unauthorized' }, 401);
    const length = Number(request.headers.get('content-length') ?? 0);
    const maxBytes = Math.max(1024, Number(env.MAX_REQUEST_BYTES ?? 32768));
    if (length > maxBytes) return json({ error: 'payload_too_large' }, 413);

    let body: unknown;
    try {
      if (!request.body) return json({ error: 'invalid_json' }, 400);
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return json({ error: 'payload_too_large' }, 413);
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch { return json({ error: 'invalid_json' }, 400); }

    const validationError = validatePolicy(body);
    if (validationError) return json({ error: 'invalid_policy', detail: validationError }, 400);

    const policy = { ...(body as Record<string, unknown>), version: new Date().toISOString() };
    await env.POLICIES.put('active', JSON.stringify(policy));
    ctx.waitUntil(env.AUDIT_DB.prepare(
      `INSERT INTO admin_audit (timestamp, action, policy_version) VALUES (?, ?, ?)`,
    ).bind(new Date().toISOString(), 'policy_updated', String(policy.version)).run().catch(() => undefined));
    return json({ status: 'updated', version: policy.version });
  },
};

/** Durable per-client fixed-window rate limiter. */
export class RateLimiter extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const input = await request.json<{ max: number; windowSeconds: number }>();
    const max = Math.max(1, Math.min(10000, Math.floor(input.max)));
    const windowSeconds = Math.max(1, Math.min(3600, Math.floor(input.windowSeconds)));
    const now = Math.floor(Date.now() / 1000);
    const windowId = Math.floor(now / windowSeconds);
    const result = await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<{ windowId: number; count: number; }>('counter');
      const count = current?.windowId === windowId ? current.count : 0;
      if (count >= max) return { allowed: false, retryAfter: windowSeconds - (now % windowSeconds) };
      await txn.put('counter', { windowId, count: count + 1 });
      return { allowed: true, retryAfter: 0 };
    });
    return json(result);
  }
}
