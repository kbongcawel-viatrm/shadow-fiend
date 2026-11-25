# CF support guide: "well-accepted" HTTP request validation (reference)

Shared by Cloudflare support 2026-11-25. Learning material only — NOT adopted
as our design. Our own endpoint-contract spec is still being drafted by the
operator; this doc is the baseline to compare against.

## Check ordering (their recommendation)

1. Method allowlist per path
2. Content-Type exact match for body methods (no wildcards)
3. Size BEFORE parsing: check Content-Length, then hard cap while reading
   (header can lie; chunked has no header). Reference impl: `readCapped()`
   reader loop that cancels and returns null past MAX bytes.
4. Parse — JSON.parse try/catch; malformed = 400 not 500
5. Schema validate — additionalProperties:false (blocks mass-assignment)
6. Authorize — schema ≠ permission; JWT/mTLS/API-key + rate limit still needed

## API Shield / OpenAPI constraints (if ever used at edge)

- OpenAPI v3.0.x only (v3.1 processed as v3.0; v2 unsupported)
- YAML/JSON; unique operationId per method+path; under Schema Validation 2.0
  operations must exist as saved operations in Web Assets
- Unsupported: response schemas, external $refs, non-basic path templating,
  uniqueItems
- Validates bodies only for application/json and
  application/x-www-form-urlencoded; XML/multipart/GraphQL pass unchecked
- Form bodies: top-level only, no nesting, max 8,192 kv pairs, UTF-8
- Body size inspected: 1 KiB Free / 8 KiB Pro-Business / 128 KiB Enterprise —
  larger = body-size violation, not structural check
- Detection-only until a WAF custom rule references the schema

## Worker-side validation options (their notes)

- ajv: `new Ajv().compile()` uses new Function — only OK at module/startup
  scope (allow_eval_during_startup); fragile across compat dates. Robust
  alt: `ajv-cli compile` → standalone .mjs at build time, or
  `@cfworker/json-schema` (pure interpreter, no codegen, slower but fine)
- OpenAPI doc nests body schemas under paths/operations — must extract
  per-operation JSON schema before handing to ajv

## Their architectural point (we already follow)

- workers.dev bypasses zone WAF/API Shield → custom domains for public,
  service bindings for internal, tunnel ingress counts as #1
- gondar-v2 migration to static+tunnel aligns with this

## Mapping to shadow-fiend scope

- IN scope (L7 policy): method allowlist, content-type check,
  advertised Content-Length cap, and eventually bounded actual-body read
  (readCapped pattern) for declared inspect_body endpoints
- OUT of scope (endpoint protection): JSON schema validation,
  additionalProperties, payload semantics, authN/Z — app owns these
