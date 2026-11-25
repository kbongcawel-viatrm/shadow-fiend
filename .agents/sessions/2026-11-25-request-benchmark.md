# Benchmark: "Well-Accepted" HTTP Request

Position in the request path: **post-WAF custom rules → shadow-fiend → pre-origin**
(i.e., after edge firewall rules, before the request reaches Access/gateway/tunnel
origin). This is the contract shadow-fiend enforces in Phase B.

Status: DRAFT — operator review pending. Supersedes nothing yet; rules.yaml
`request_validation` section is not implemented.

## 1. Scope boundary

shadow-fiend validates **transport + contract shape only**:

- IN: method allowlist, content-type, declared + actual body size,
  OpenAPI operation existence, JSON parse, JSON-schema body validation
- OUT: authentication/authz semantics (Access SSO + app auth own these),
  payload content inspection beyond schema, rate limiting (separate section)

## 2. OpenAPI version policy (operator decision)

- **OpenAPI 3.x accepted** — 3.0.x preferred (CF API Shield parity);
  3.1 acceptable for Worker-local validation only
- **OpenAPI 2.0 / Swagger rejected** — unsupported by CF schema validation
  and lacks JSON-Schema body semantics we rely on
- Each method+path pair needs a unique `operationId`
- Per-endpoint schemas bundled into the Worker (no network fetch);
  validator choice pending: `@cfworker/json-schema` (no codegen) vs
  ajv standalone (build-time compile) — decide at implementation

## 3. Check ordering (per request)

```
L0  route match      path+method must exist as an OpenAPI operation
                    (undeclared path → fall through to transport rules only)
L1  method           in the operation's allowed methods
L2  content-type     body methods require exact declared media type
                    (application/json etc. — no wildcards)
L3  size             Content-Length ≤ cap; then bounded actual-body read
                    (readCapped pattern — chunked/lying-header safe)
L4  parse            body must parse (JSON.parse try/catch → 400-class)
L5  schema           JSON-schema validate; additionalProperties:false
L6  decision         monitor → log "invalid_request"; enforce → reject
```

Reject semantics: transport violations → 403 (firewall decision);
contract violations on declared endpoints → 422 with error detail
(monitor mode logs only).

## 3b. Trusted-header rules (anti-spoofing)

`Cf-Connecting-IP`, `CF-Ray`, `Cf-Visitor`, `Cf-Access-Jwt-Assertion` are
trustworthy ONLY because nothing but Cloudflare's edge can reach the Worker.
On any path where the origin/proxy is LAN-reachable, they are
attacker-controlled strings.

- **Presence ≠ authentication** — `Cf-Access-Jwt-Assertion` must be
  cryptographically verified against the team JWKS
  (`https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`) with
  `exp`, `aud`, `iss` checked. (Same rule applies to our own totp JWT:
  signature + exp + scope claims, never header presence.)
- **Strip and re-set at the proxy** — for any non-tunnel ingress path,
  inbound `Cf-*`/auth headers are deleted and re-populated from verified
  values, so a LAN/direct client cannot inject them.
- shadow-fiend implication: when proxying via service bindings or marker-
  header fetch, it MUST sanitize inbound `cf-access-*`, `x-shadow-fiend-*`,
  and client-supplied identity headers before forwarding.

## 3c. OpenAPI/schema validation caveats

- **Default-deny path allowlisting** — only documented routes pass;
  everything else 404s before touching the gateway. Keep it an
  allowlist, never a denylist.
- **Schema validates the contract, not the logic** — catches malformed
  requests, NOT authorization flaws or business-logic abuse. AuthZ
  remains Access/totp/app responsibility.
- **Complex schemas are a DoS surface** — deep nesting, oneOf/anyOf
  fan-out, and regex `pattern` fields can go quadratic. Cap body size,
  depth, and array lengths BEFORE the validator runs (pre-validation
  limits in the endpoint contract).
- **API Shield overlap** — if adopted later, both can run as
  defence-in-depth, but neither covers the other's gaps; our Worker-side
  validation stays authoritative for our contracts.

## 4. Benchmark test vectors

Each vector = {request, expected verdict, expected stage}. Used to validate
any implementation of this contract.

| # | Request | Expected | Stage |
|---|---------|----------|-------|
| 1 | `GET /api/status` (declared GET op, no body) | ACCEPT | L0 |
| 2 | `POST /api/ingest` valid JSON per schema | ACCEPT | L5 |
| 3 | `DELETE /api/status` (op not declared) | REJECT 403 | L0/L1 |
| 4 | `POST /api/ingest` with `text/plain` body | REJECT 403 | L2 |
| 5 | `POST /api/ingest` `Content-Length: 999999` (>cap) | REJECT 403 | L3 |
| 6 | `POST /api/ingest` chunked, no Content-Length, body >cap | REJECT 403 | L3 (actual read) |
| 7 | `POST /api/ingest` `Content-Length: 10` but 1MB body | REJECT 403 | L3 (actual read) |
| 8 | `POST /api/ingest` malformed JSON `{bad` | REJECT 400/422 | L4 |
| 9 | `POST /api/ingest` valid JSON + unknown field (addProps:false) | REJECT 422 | L5 |
| 10 | `POST /api/ingest` valid JSON per schema | ACCEPT | L5 |
| 11 | `GET /undeclared-path` | transport rules only | L0 pass-through |
| 12 | `POST /api/ingest` OpenAPI 2.0-style schema doc | N/A — schema version rejected at authoring time | — |

## 5. Open items

- [ ] Per-endpoint contract format in rules.yaml (`endpoints:` section?)
      vs bundled OpenAPI file per endpoint
- [ ] Validator lib choice: `@cfworker/json-schema` vs ajv-standalone
- [ ] Body size caps per endpoint (default? per-contract?)
- [ ] Monitor-mode telemetry field names (`invalid_request` decision shape)
- [ ] Does contract validation apply to Access-bypassed paths only, or
      all declared endpoints regardless of auth layer?
