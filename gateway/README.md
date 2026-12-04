# Shadow Fiend Unified Security Gateway

Cloudflare Gateway Forward middleware with hybrid policy enforcement, Durable Object rate limiting, KV policy storage, D1 audit records, and Analytics Engine telemetry.

## Architecture boundaries

- Cloudflare Gateway remains the DNS-over-TLS/HTTPS resolver and DNS policy enforcement point. Use the DoT hostname assigned to your Gateway DNS location; do not CNAME it to this Worker.
- `GatewayMiddleware.handle()` is the HTTP Forward entrypoint. It is not a DNS/DoT listener.
- The default `fetch()` entrypoint exposes `/healthz` and a bearer-token-protected `/admin/policies` PUT endpoint. Publish that path only behind Cloudflare Access, or leave it unpublished and update KV through a controlled deployment workflow.
- Gateway's own DNS and HTTP policies remain independently enforced. A Gateway Block policy takes precedence over Forward.

## Prerequisites

1. A Cloudflare account with Workers and Gateway in the same account.
2. A Gateway DNS location with its assigned DoT/DoH resolver hostname.
3. A Gateway HTTP policy scoped initially to a test host and test device/user group.
4. TLS decryption and a trusted Gateway root certificate on test devices if HTTPS request inspection is required.
5. Node.js 20+ and npm.

## Setup

```bash
npm install
npm test
npm run types
```

Create the resources and replace the IDs in `wrangler.jsonc`:

```bash
npx wrangler kv namespace create POLICIES
npx wrangler d1 create shadow-fiend-audit
npx wrangler d1 execute shadow-fiend-audit --remote --file=./schema.sql
```

Create the initial policy:

```bash
npx wrangler kv key put --binding=POLICIES active '{"version":"initial","blockedHosts":["malware.example"],"allowedHosts":[],"blockedMethods":["TRACE"],"blockedPaths":["/.git","/.env"]}'
```

Set the admin secret (only needed if publishing the admin route):

```bash
npx wrangler secret put ADMIN_TOKEN
```

Dry-run and deploy:

```bash
npx wrangler deploy --dry-run
npx wrangler deploy
```

## Gateway configuration

1. In Cloudflare One, create/confirm a DNS location. Configure clients with the exact DoT hostname Cloudflare assigns to that location (TCP 853) or its assigned DoH endpoint.
2. Create DNS policies in Gateway for malware, phishing, newly observed domains, and custom domain lists. Keep allow exceptions narrowly scoped and documented.
3. Create an HTTP Gateway policy scoped to a test hostname and a test user/device group.
4. Enable TLS decryption only after deploying the Gateway root CA to managed test devices and defining Do Not Inspect exceptions for pinned applications.
5. Set action to **Forward**, choose this deployed Worker, and save. Gateway invokes the named `GatewayMiddleware` class.
6. Verify the response includes `x-shadow-fiend-request-id` for allowed requests. A matching Gateway Block rule should still block before Forward.

## Admin API

If you publish `/admin/*`, put a Cloudflare Access application and restrictive identity policy in front of it. The Worker also requires `Authorization: Bearer <ADMIN_TOKEN>` for `PUT /admin/policies`. Do not expose the endpoint publicly without Access. The policy API is not intended for end-user clients.

Example update:

```bash
curl --fail-with-body -X PUT 'https://shadow-fiend.home-security.uk/admin/policies' \
  -H 'Authorization: Bearer YOUR_ADMIN_TOKEN' \
  -H 'Content-Type: application/json' \
  --data '{"blockedHosts":["malware.example"],"blockedMethods":["TRACE"],"blockedPaths":["/.git","/.env"]}'
```

## Policy format

```json
{
  "version": "optional-label",
  "blockedHosts": ["malware.example"],
  "allowedHosts": [],
  "blockedMethods": ["TRACE"],
  "blockedPaths": ["/.git", "/.env"]
}
```

Host rules match the exact host and its subdomains. `allowedHosts` is an optional global allowlist: when non-empty, every other host is blocked. Use this carefully with a Gateway Forward rule that may cover many unrelated domains.

## Security notes and limitations

- The middleware evaluates URL host, method, and path. It does not inspect request bodies, TLS internals, DNS packets, or arbitrary TCP.
- Query strings and request headers are deliberately excluded from persisted telemetry to reduce secret leakage.
- `cf-connecting-ip` is used as the rate-limit key only when present. Do not replace it with an untrusted client-supplied header.
- Rate limiting is per source IP and fixed-window; NAT users share a bucket. Tune thresholds and consider identity-aware Gateway rules for shared networks.
- D1 and Analytics Engine are separate asynchronous telemetry sinks. A telemetry write failure does not change the HTTP decision; monitor Worker errors and D1 capacity, and use a durable queue/export pipeline if audit-write guarantees are required.
- The example attempts one audit row per request. For high volume or compliance-grade audit guarantees, put events through a durable Queue with retries and dead-letter handling; the current implementation is operational telemetry, not a tamper-proof audit ledger.
- This implementation does not automatically ingest Gateway DNS logs. Configure Gateway log export separately to your central event pipeline and normalize those records to the same event schema.
- Test TLS inspection, privacy obligations, certificate-pinned application exceptions, and false positives before broad rollout.
