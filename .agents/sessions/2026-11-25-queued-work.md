# Session plan: shadow-fiend queued work

- Date: 2026-11-25
- Issue: none
- Branch: main (local commits pending)
- Owner: devin + operator
- Status: planned

## Goal
Close the remaining gaps between the deployed monitor-mode shadow-fiend
Worker and the target architecture: correlated O2 reporting, CI policy
guardrails, and the monitor→enforce flip.

## Context
shadow-fiend is LIVE in monitor mode on `gondar.home-security.uk` +
`shadow-fiend.home-security.uk`. Policy engine, telemetry → O2
`shadow_fiend`, ban chain (pushBan → ip-blocklist-adder → Gateway list
`suricata_ip_blocklist` + O2 stream `suricata_ip_blocklist`) all verified
end-to-end with doc-range test IPs (192.0.0.200–203 still in the list —
decide keep/remove).

Operator's correlation rule for cross-stream reports: **common denominator
= client IP, ordered chronologically by _timestamp**. Works today for
suricata_* ↔ shadow_fiend ↔ suricata_ip_blocklist. CF-edge leg blocked on
shipper not extracting client IP into cloudflare_firewall_events.

## Queued tasks (priority order TBD by operator)

1. ~~YAML schema + CI validation~~ DONE (operator closed 2026-11-25):
   `scripts/validate-rules.mjs` bundles config.ts and runs the real parser
   (syntax + regex + structure) — wired into `npm run validate` /
   deploy.yml. Operator decision: NO automated unit tests or explain
   simulator — rules.yaml is declarative, reviewed consciously in Git;
   automation covers lint/syntax only.
2. **Shipper insights stall** — `cloudflare_security_insights` has no rows
   after 06:01 UTC while http/fw streams stay current; `fetchInsights`
   likely returning []. `wrangler tail` shipper at next cron (0 * * * *) to
   confirm; likely scoped `CF_INSIGHTS_TOKEN` issue.
3. **Cross-stream correlation / standardized streams** — add client IP to
   shipper GraphQL dimensions → cloudflare_firewall_events; standardize
   envelope fields (ip, source, activity_type, severity) across streams;
   then meaningful dashboards (suricata → shadow-fiend → blocklist → CF
   edge). Dashboard definition-of-done = correlated reports, not raw
   stream views.
4. **arpwatch → O2 transform** — operator will set up O2 storage first;
   false positives in raw arpwatch reports need transforming into real
   data (device inventory + anomaly signals).
5. ~~Rate limit + KV banlist~~ DONE (operator closed 2026-11-25):
   `api-abuse` rule = 20 req/60s per IP on `/api/`, ban_ttl 24h;
   `RATE_LIMITS` + `BANLIST` bindings live. Caveat: single binding
   namespace = all rate rules share 20/60; per-rule limits need
   additional namespaces or `unsafe` binding.
6. **Challenge action** — real challenge (403 placeholder today).
7. **behavior section** — reserved, Phase B. Open design question:
   threshold-only vs per-IP score (KV/DO state needed for scoring;
   rate_limits is the crude v0). `application_security`
   REMOVED 2026-11-25 (operator decision): single auth layer = Cloudflare
   Access SSO; totp worker is for future worker-to-worker mTLS trust
   (VPC+Route plan), not user auth. App-layer owns JWT/authz.
8. **Housekeeping** — commit pending local changes (debug endpoints,
   clientIp fix, ban→O2 logging, /debug/o2api, suricata_ip_blocklist
   stream, validate-rules.mjs, application_security removal); decide
   fate of test IPs in Gateway list; decide whether /debug/* endpoints
   stay deployed.
9. **monitor → enforce flip** — LAST, by operator decision 2026-11-25:
   the flip means everything else is implemented and proven in monitor.
   Review shadow_fiend decisions distribution first (~3 days baseline),
   then flip `mode: enforce` in rules.yaml.

## Resolved decisions
- **WAF `no_ip_list` insight** — CLOSED 2026-11-25 (removed from queue).
  The literal CIDR `103.65.116.0/23` in the static-sites rule is an
  intentional negated allowlist gating Access-bypassed gondar
  /api/status + /api/ingest — the only IP restriction on those paths.
  Insight = accepted Low-severity hygiene note. Do NOT remove the clause
  without replacing the gate (shadow-fiend has no source-CIDR match
  field today). Stale bio/v2 clause in same rule is dead config —
  cleanup optional next time the rule set is touched.

## Risks / dependencies
- Enforce flip is the point of no easy return for false positives —
  review shadow_fiend decisions distribution first.
- Gateway list entries are permanent (no TTL) — rate-limit bans push
  forever; repeat-offender threshold undecided.
- block decisions do NOT append to blocklist (bans only) — intentional,
  revisit if desired.

## Validation
- Commands: `npm run typecheck`, `npm run validate`, live /debug/o2 queries
- Results: pending per task
