#!/usr/bin/env node
// sigma2rules.mjs — convert applicable Sigma detection rules into
// shadow-fiend rules.yaml `block:` entries. Logic-only translation:
// Sigma field|modifier semantics -> shadow-fiend match fields.
//
// Usage: node scripts/sigma2rules.mjs [sigma-rules-dir] [out.yaml]
// Default in:  rules/sigma_all_rules/rules/web
// Default out: rules/sigma-generated.yaml  (fragment — review, then merge
//              the `block:` entries into rules.yaml)

import { readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import YAML from "yaml";

// A rule needs at least one discriminating matcher — method(s) alone would
// match every request using that method (seen: keywords dropped from AND
// leaving methods:[GET] = match-all-GET).
const METHOD_ONLY = new Set(["method", "methods", "method_not_in"]);
function hasRealMatcher(fields) {
  return Object.keys(fields).some((k) => !METHOD_ONLY.has(k));
}

const IN_DIR = process.argv[2] ?? "rules/sigma_all_rules/rules/web";
const OUT = process.argv[3] ?? "rules/sigma-generated.yaml";

// ---- Sigma field -> shadow-fiend match field --------------------------
const FIELD_MAP = {
  "c-useragent": "ua", "cs-useragent": "ua", "cs-user-agent": "ua",
  "user-agent": "ua", "useragent": "ua", "user_agent": "ua", "ua": "ua",
  "cs-method": "method", "method": "method", "http-method": "method",
  "http_method": "method",
  "cs-uri-stem": "path", "uri": "path", "url": "path", "path": "path",
  "cs-uri": "pathquery", "c-uri": "pathquery", "c-uri-extension": "path",
  "cs-uri-query": "query", "c-uri-query": "query", "query": "query",
  "cs-uri-querystring": "query",
  "cs-host": "host", "c-host": "host", "host": "host",
  "src_country": "country", "country": "country", "geo_country": "country",
  "src_asn": "asn", "asn": "asn",
  "src_as_org": "asn_org", "asn_org": "asn_org",
};

const UNSUPPORTED_REASON = {
  ip: "no client-IP match field in shadow-fiend",
  response: "response-side field — shadow-fiend evaluates requests only",
  dst: "destination/server field — not a client property",
};

// ---- regex helpers -----------------------------------------------------
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const asList = (v) => (Array.isArray(v) ? v : [v]).map(String);

// Build a JS regex source for one sigma field|mod clause.
// Returns { field, regex } | { field, values } | { skip: reason }
function clauseToMatcher(field, mods, value) {
  const sf = FIELD_MAP[field];
  if (!sf) {
    const low = field.toLowerCase();
    if (/ip|addr/.test(low)) return { skip: UNSUPPORTED_REASON.ip };
    if (/^(sc-|status|bytes|rs-)/.test(low)) return { skip: UNSUPPORTED_REASON.response };
    if (/^(dst|c-dst|server|url_host)/.test(low)) return { skip: UNSUPPORTED_REASON.dst };
    return { skip: `unmapped field '${field}'` };
  }
  const vals = asList(value);
  const containsAll = mods.has("contains") && mods.has("all");
  const hasContains = mods.has("contains");
  const hasStarts = mods.has("startswith");
  const hasEnds = mods.has("endswith");
  const hasRe = mods.has("re");
  const hasExists = mods.has("exists");

  if (hasExists) return { field: sf, regex: ".+" };

  if (hasRe) {
    // sigma |re values are already regexes
    if (mods.has("all") && vals.length > 1) return { field: sf, regex: lookAll(vals.map(String)) };
    return { field: sf, regex: `(?:${vals.map(String).join("|")})` };
  }

  const lit = (v, mode) => {
    const e = esc(v);
    if (mode === "contains") return e;
    if (mode === "startswith") return `^${e}`;
    if (mode === "endswith") return `${e}$`;
    return `^${e}$`; // sigma default = exact match
  };

  // 'all' modifier: every value must match -> lookahead conjunction
  if (mods.has("all") && vals.length > 1) {
    const parts = vals.map((v) => `(?=[\\s\\S]*${lit(v, hasContains ? "contains" : hasStarts ? "startswith" : hasEnds ? "endswith" : "eq")})`);
    return { field: sf, regex: parts.join("") };
  }

  const mode = hasContains ? "contains" : hasStarts ? "startswith" : hasEnds ? "endswith" : "eq";
  if (vals.length === 1) return { field: sf, regex: lit(vals[0], mode) };
  // OR across list values
  return { field: sf, regex: `(?:${vals.map((v) => lit(v, mode)).join("|")})` };
}

function lookAll(vals) {
  return vals.map((v) => `(?=[\\s\\S]*${v})`).join("");
}

// Split a pathquery (cs-uri / c-uri) value on '?' into path/query parts
function splitPathQuery(v) {
  const s = String(v);
  const i = s.indexOf("?");
  return i === -1 ? { path: s, query: null } : { path: s.slice(0, i), query: s.slice(i + 1) };
}

// ---- condition parsing -------------------------------------------------
// Returns { kind: 'single' } | { kind: 'or', sels: [...] } |
//         { kind: 'and', sels: [...] } | { kind: 'skip', why }
function parseCondition(cond, selNames) {
  const c = String(cond ?? "").trim();
  const hasNot = /\band not\b/.test(c);
  // strip trailing 'and not <anything>' — FP filters can't be expressed;
  // flagged via fp and emitted as comments
  const bare = c.replace(/\s+and\s+not\s+.*$/i, "").trim();

  const expandPrefix = (tok) => {
    // 'selection*' / 'selection_*' / 'them' -> matching selection names
    if (/^them$/i.test(tok)) return selNames;
    const prefix = tok.replace(/[*_]+$/, "").toLowerCase();
    const names = selNames.filter((n) => n.toLowerCase().startsWith(prefix));
    return names.length ? names : null;
  };

  let m;
  if ((m = bare.match(/^(\d+|all) of (\S+)$/i))) {
    const names = expandPrefix(m[2]);
    if (!names) return { kind: "skip", why: `unhandled condition '${c}'` };
    return { kind: m[1].toLowerCase() === "1" ? "or" : "and", sels: names, fp: hasNot };
  }
  if (/^selection[\w]*$/.test(bare) || selNames.includes(bare)) {
    return { kind: "single", sels: [bare], fp: hasNot };
  }
  const andM = bare.match(/^(.+?)\s+and\s+(.+)$/i);
  if (andM) {
    const a = selNames.includes(andM[1]) ? andM[1] : null;
    const b = selNames.includes(andM[2]) ? andM[2] : null;
    if (a && b) return { kind: "and", sels: [a, b], fp: hasNot };
  }
  if (/\bor\b/i.test(bare)) {
    const sels = bare.split(/\s+or\s+/i).filter((s) => selNames.includes(s));
    if (sels.length) return { kind: "or", sels, fp: hasNot };
  }
  return { kind: "skip", why: `unhandled condition '${c}'` };
}

// ---- selection -> match fields -----------------------------------------
// Returns { fields: {...}, warnings: [...] } | { skip: reason }
function selectionToFields(sel) {
  const fields = {};
  const warnings = [];
  for (const [rawKey, rawVal] of Object.entries(sel)) {
    const [field, ...mods] = rawKey.split("|");
    const modSet = new Set(mods.map((m) => m.toLowerCase()));
    // sub-selection dicts (nested field maps) — flatten one level
    const clauses = [];
    if (typeof rawVal === "object" && rawVal !== null && !Array.isArray(rawVal)) {
      for (const [k2, v2] of Object.entries(rawVal)) {
        const [f2, ...m2] = k2.split("|");
        clauses.push([f2, new Set(m2.map((x) => x.toLowerCase())), v2]);
      }
    } else {
      clauses.push([field, modSet, rawVal]);
    }
    for (const [f, m, v] of clauses) {
      const r = clauseToMatcher(f, m, v);
      if (r.skip) { warnings.push(`${rawKey}: ${r.skip}`); continue; }
      if (r.field === "pathquery") {
        // split cs-uri/c-uri values on '?'
        for (const val of asList(v)) {
          const { path, query } = splitPathQuery(val);
          if (path && path !== "*") {
            const pr = clauseToMatcher("cs-uri-stem", m, path);
            if (pr.skip) { warnings.push(`${rawKey}: ${pr.skip}`); continue; }
            mergeRegex(fields, "path_regex", pr.regex, pr.field);
          }
          if (query != null) {
            const qr = clauseToMatcher("cs-uri-query", m, query);
            if (qr.skip) { warnings.push(`${rawKey}: ${qr.skip}`); continue; }
            mergeRegex(fields, "query_regex", qr.regex, qr.field);
          }
        }
        continue;
      }
      if (r.field === "method") {
        const vals = asList(v).map((x) => String(x).toUpperCase());
        fields.methods = [...new Set([...(fields.methods ?? []), ...vals])];
        continue;
      }
      if (r.field === "host") {
        // shadow-fiend host is exact-match only
        const vals = asList(v);
        if (vals.length === 1 && !m.has("contains") && !m.has("startswith") && !m.has("endswith") && !m.has("re")) {
          fields.host = vals[0];
        } else {
          warnings.push(`${rawKey}: host with modifiers unsupported (exact match only)`);
        }
        continue;
      }
      if (r.field === "country") {
        const vals = asList(v).map((x) => String(x).toUpperCase());
        fields.countries = [...new Set([...(fields.countries ?? []), ...vals])];
        continue;
      }
      if (r.field === "asn" || r.field === "asn_org") {
        const k = r.field === "asn" ? "asns" : "asn_orgs";
        fields[k] = [...new Set([...(fields[k] ?? []), ...asList(v)])];
        continue;
      }
      // regex-carrying fields
      mergeRegex(fields, r.field === "ua" ? "ua_regex" : r.field === "path" ? "path_regex" : r.field === "query" ? "query_regex" : `${r.field}_regex`, r.regex, r.field);
    }
  }
  return { fields, warnings };
}

// merge multiple clauses on the same regex field via lookahead AND
function mergeRegex(fields, key, regex, _f) {
  if (!fields[key]) { fields[key] = regex; return; }
  // combine as lookahead conjunction (both must match somewhere)
  fields[key] = `(?=[\\s\\S]*${fields[key]})(?=[\\s\\S]*${regex})`;
}

// ---- main ---------------------------------------------------------------
function* walk(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.ya?ml$/i.test(e)) yield p;
  }
}

const rules = [];
const skipped = [];
let files = 0;

for (const file of walk(IN_DIR)) {
  files++;
  let doc;
  try { doc = YAML.parse(readFileSync(file, "utf8")); }
  catch { skipped.push([file, "yaml parse error"]); continue; }
  if (!doc?.detection) { skipped.push([file, "no detection block"]); continue; }

  const det = doc.detection;
  const selNames = Object.keys(det).filter((k) => k !== "condition");
  const cond = parseCondition(det.condition, selNames);
  if (cond.kind === "skip") { skipped.push([file, cond.why]); continue; }

  const sels = cond.sels.map((n) => det[n]).filter(Boolean);
  if (!sels.length) { skipped.push([file, "empty selections"]); continue; }

  const fpNote = cond.fp ? " /* FP filter present — NOT translated, review manually */" : "";
  const meta = `sigma:${doc.id ?? "?"} level:${doc.level ?? "?"} src:${relative(IN_DIR, file)}`;

  if (cond.kind === "and") {
    // AND across selections: merge all fields into one rule
    const merged = {};
    const warns = [];
    for (const s of sels) {
      if (Array.isArray(s)) { warns.push("keywords selection dropped from AND (cannot express OR-anywhere)"); continue; }
      const r = selectionToFields(s);
      for (const [k, v] of Object.entries(r.fields)) {
        if (merged[k] && Array.isArray(merged[k]) && Array.isArray(v)) merged[k] = [...new Set([...merged[k], ...v])];
        else merged[k] = v;
      }
      warns.push(...r.warnings);
    }
    if (hasRealMatcher(merged)) rules.push(makeRule(doc, merged, warns, meta + fpNote, "and"));
    else skipped.push([file, "AND-selection reduced to method-only (dropped keywords) — no discriminating matcher"]);
  } else {
    // single or OR: one rule per selection
    for (const s of sels) {
      if (Array.isArray(s)) {
        // sigma 'keywords' = match-anywhere list -> approximate as
        // path_regex OR query_regex (two rules; UA/headers not covered)
        const alt = `(?:${s.map((k) => esc(k)).join("|")})`;
        const kwMeta = meta + " approx:keywords->path|query" + fpNote;
        rules.push(makeRule(doc, { path_regex: alt },
          ["approximation: keywords->path only (query covered by sibling rule)"],
          kwMeta, cond.kind, "-path"));
        rules.push(makeRule(doc, { query_regex: alt },
          ["approximation: keywords->query only"],
          kwMeta, cond.kind, "-query"));
        continue;
      }
      const r = selectionToFields(s);
      if (!hasRealMatcher(r.fields)) {
        skipped.push([file, `selection produced no discriminating fields (${r.warnings.join("; ")})`]);
        continue;
      }
      rules.push(makeRule(doc, r.fields, r.warnings, meta + fpNote, cond.kind));
    }
  }
}

function makeRule(doc, fields, warnings, meta, combinator, suffix = "") {
  const slug = String(doc.title ?? "rule").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
  const entry = {
    id: `sigma-${slug}${suffix}`,
    description: `${doc.title} [${meta}]`,
    ...fields,
  };
  const warnLines = warnings.length ? `\n    # warnings: ${warnings.join(" | ")}` : "";
  return { entry, warnLines, combinator };
}

// emit YAML fragment
const out = [];
out.push("# GENERATED by scripts/sigma2rules.mjs — REVIEW BEFORE MERGING INTO rules.yaml");
out.push(`# source dir: ${IN_DIR} | files scanned: ${files} | rules emitted: ${rules.length} | skipped: ${skipped.length}`);
out.push("# Each entry maps to a `block:` rule. Sigma level is informational only.");
out.push("block:");
for (const { entry, warnLines } of rules) {
  const y = YAML.stringify(entry, { indent: 2 }).trimEnd().split("\n").map((l, i) => (i === 0 ? "  - " + l : "    " + l)).join("\n");
  out.push(y + warnLines);
}
writeFileSync(OUT, out.join("\n") + "\n");

console.log(`files=${files} emitted=${rules.length} skipped=${skipped.length}`);
const reasons = {};
for (const [, why] of skipped) reasons[why.split(":")[0].slice(0, 60)] = (reasons[why.split(":")[0].slice(0, 60)] ?? 0) + 1;
console.log("skip reasons:", reasons);
for (const [f, w] of skipped.slice(0, 25)) console.log("  SKIP", f, "—", w);
