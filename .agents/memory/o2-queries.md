# OpenObserve queries — shadow_fiend stream

Stream: `shadow_fiend` (auto-created by the Worker's `postO2` calls).
Each record = one rule hit: `rule_id`, `decision`, `reason`, `mode`,
`host`, `path`, `method`, `ray_id`, `ip`, `ua`, `referer`, `cf` (full
request.cf signal block). Monitor mode logs EVERY matching rule per
request (all-matches, no short-circuit).

Replace `<window>` with epoch-microseconds, e.g. last 24h:
`(extract(epoch from now())*1000000 - 86400*1000000)::bigint`
or use O2's relative range picker in the UI instead of SQL time math.

## Per-host coverage (bio canary)

```sql
SELECT rule_id, decision, COUNT(*) AS hits
FROM "shadow_fiend"
WHERE host = 'bio.home-security.uk'
GROUP BY rule_id, decision
ORDER BY hits DESC
```

Swap `bio.home-security.uk` for `v2.`, `gondar.`, etc.

## FP review — hits per rule group (enforce-readiness)

```sql
SELECT
  CASE
    WHEN rule_id IN ('secret-files','attack-tool-ua') THEN 'mandatory-core'
    WHEN rule_id IN ('unexpected-method','oversized-nonapi-body','backup-dumps','php-info','framework-admin') THEN 'hand-written'
    WHEN rule_id LIKE 'sigma-%' AND rule_id ~ '(^|-)ua' THEN 'sigma-ua-ish'
    WHEN rule_id LIKE 'sigma-%' THEN 'sigma-other'
    ELSE 'net/rate'
  END AS grp,
  decision, COUNT(*) AS hits
FROM "shadow_fiend"
GROUP BY grp, decision
ORDER BY grp, hits DESC
```

NOTE: exact groups live in rules.yaml `group:` field but are NOT yet
emitted into O2 records — rule_id prefix is the join key until then.

## Would-be blocks (monitor mode preview of enforce)

```sql
SELECT host, path, method, ip, ua, rule_id, reason, datetime
FROM "shadow_fiend"
WHERE decision = 'block' AND mode = 'monitor'
ORDER BY _timestamp DESC
LIMIT 100
```

This is THE list to review before flipping `mode: enforce`.

## Rate-limit violations

```sql
SELECT ip, host, path, rule_id, COUNT(*) AS violations
FROM "shadow_fiend"
WHERE decision = 'rate_limited'
GROUP BY ip, host, path, rule_id
ORDER BY violations DESC
```

## TLS / protocol anomalies

```sql
SELECT rule_id, reason, COUNT(*) AS hits
FROM "shadow_fiend"
WHERE rule_id LIKE 'net:%'
GROUP BY rule_id, reason
ORDER BY hits DESC
```

Covers `net:tls_below_min` (TLS<1.3 clients) and `net:unexpected_protocol`.

## Scanner/probe detection on bio specifically

```sql
SELECT ip, ua, path, rule_id, datetime
FROM "shadow_fiend"
WHERE host = 'bio.home-security.uk'
  AND decision = 'block'
ORDER BY _timestamp DESC
LIMIT 50
```
