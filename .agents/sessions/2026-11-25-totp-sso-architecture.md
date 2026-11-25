# Architecture: shadow-fiend → totp → *.home-security.uk

Status: APPROVED direction (operator, 2026-11-25). Replaces Cloudflare Access
SSO with self-owned short-lived-token auth. Phase B+ work — not implemented.

## Model

```
client ──► shadow-fiend (all *.home-security.uk routes)
              │ 1. WAF already passed (edge rules unchanged)
              │ 2. AUTH: verify session token (continuous, every request)
              │      absent/expired → 302 totp.home-security.uk/login?next=…
              │ 3. POLICY: rules.yaml evaluate → allow/block/ban
              ▼
        totp-gate (IdP, service binding or public login host)
              TOTP verify → issue short-lived signed token
              Domain=.home-security.uk
              ▼
        backends: service bindings (Workers) / marker-header fetch (tunnel origins)
```

## Design principles (operator, 2026-11-25)

- **Just-in-time access** — credentials exist only when needed: short TTL,
  issued on-demand after TOTP, no long-lived sessions, no standing access
- **Least privilege** — token carries explicit scope (allowed hosts/paths);
  shadow-fiend checks claims, not just signature validity. A token minted
  for `status.` must not unlock `files.`. Machine paths get separate
  minimal credentials — never user tokens.

## Token design (operator decision)

- **Short-lived access** — small TTL (proposal: 5–15 min), continuous
  verification on every request by shadow-fiend; refresh only via
  re-validation, never silent long-lived renewal
- **Continuous verification** — stateless check per request; no session store
- Token claims (minimum): `sub` (identity), `scope` (host/path allowlist),
  `iat`, `exp`, `jti` (replay guard optional)
- Signing: HMAC-SHA256 with shared `SESSION_KEY` (current `__Host-jit`
  scheme generalized) OR proper JWT — decide at implementation.
  JWT preferred now that scope claims matter — standard claim structure,
  `aud`/`scope` fields map directly to least-privilege checks.
- Cookie scope: `Domain=.home-security.uk; Secure; HttpOnly; SameSite=Lax`
  (drops `__Host-` prefix requirement — needed for cross-subdomain)

## totp-gate changes required

1. Standalone mode — drop CF Access JWT dependency (TOTP-only login;
   single-user acceptable)
2. Issue cross-subdomain cookie (`Domain=.home-security.uk`) + longer TTL
   or sliding re-issue on activity
3. Optional `/validate` endpoint for shadow-fiend binding checks
   (or shadow-fiend verifies locally with shared SESSION_KEY — preferred,
   zero per-request hop)
4. Keep host-only mode for its current `files.` route until cutover

## shadow-fiend changes required

1. New `auth:` section in rules.yaml (per-host or global policy)
2. Token verification in `evaluate()` path — before rules, after clientIp
3. Login redirect: 302 → `https://totp.home-security.uk/login?next=<orig>`
4. Public-path exemptions (bio/v2 static, `/api/*` machine paths use
   service credentials NOT user tokens — separate `auth: none`/`service`)
5. Marker-header passthrough for tunnel origins (strip inbound marker,
   set on outbound fetch) — prevents routing loops

## Migration phases

- [ ] P1: totp-gate standalone + domain cookie (parallel-run with Access)
- [ ] P2: shadow-fiend auth verify + redirect (shadow-fiend.home-security.uk first)
- [ ] P3: route hostnames to shadow-fiend one at a time; verify token flow
- [ ] P4: remove Access apps per hostname → insights class eliminated
- [ ] P5: enforce flip (existing gate — everything proven in monitor first)

## Open questions

- [ ] Scope granularity: per-host claims vs per-host+path claims
      (e.g., `status.home-security.uk` read-only vs `files.` write?)
- [ ] Step-up auth: sensitive paths require fresh TOTP (JIT re-prompt)
      vs same token everywhere?
- [ ] Refresh strategy: sliding cookie re-issue vs refresh token vs re-TOTP
- [ ] TTL values: access token / idle timeout / absolute session cap
- [ ] Machine paths: `/api/*` auth = shared secret header? mTLS (future)?
- [ ] totp-gate public exposure: keep SSO on its hostname or open login page?
- [ ] Logout: cookie clear on .home-security.uk domain
