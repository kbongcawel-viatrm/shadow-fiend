import { parse } from "yaml";
// @ts-expect-error - Text module import (wrangler rules: type Text, **/*.yaml)
import rulesYaml from "../rules.yaml";

export interface Rule {
  id: string;
  description?: string;
  enabled?: boolean; // false = parsed but skipped — per-rule rollout switch
  mandatory?: boolean; // true = evaluated before allow; cannot be bypassed
  host?: string;
  path?: string;
  path_prefix?: string;
  path_not_prefix?: string;
  path_regex?: string;
  path_not_regex?: string;
  method?: string;
  methods?: string[];
  method_not_in?: string[]; // matches when request method is NOT in this list
  country?: string;
  countries?: string[];
  asn?: number;
  asns?: number[];
  asn_org?: string;
  asn_orgs?: string[]; // substring match, any-of
  asn_org_regex?: string;
  ua_contains?: string;
  ua_regex?: string;
  require_headers?: string[];
  forbid_headers?: string[];
  content_type_contains?: string;
  content_type_regex?: string;
  max_content_length?: number; // ADVERTISED Content-Length only — chunked bodies bypass; see notes
  query_regex?: string;
  tls_below?: string; // e.g. "TLSv1.2" — matches tlsVersion older than this
}

export interface RateLimitRule {
  id: string;
  description?: string;
  enabled?: boolean;
  host?: string;
  path_prefix?: string;
  path_regex?: string;
  limit: number;
  period: 10 | 60;
  ban_ttl?: number;
}

export interface NetworkIntelligence {
  enabled?: boolean;
  denied_asns?: number[];
  denied_countries?: string[];
  denied_organizations?: string[]; // substring match on asOrganization
  trusted_ips?: string[]; // exact IPv4 or CIDR — net-intel denies become monitor-only for these
  tls?: { minimum_version?: string; action?: "block" | "challenge" | "log" };
  suspicious_networks?: { action?: "block" | "challenge" | "log"; asn_org_regex?: string };
  unexpected_protocol?: { allowed?: string[]; action?: "block" | "challenge" | "log" };
}

// Reserved for Phase B — parsed but not yet enforced.
export type BehaviorConfig = Record<string, unknown>;

export interface Policy {
  version: number;
  mode: "monitor" | "enforce";
  telemetry: { log_all: boolean; sample_rate: number };
  allow: Rule[];
  block: Rule[];
  challenge: Rule[];
  rate_limits: RateLimitRule[];
  network_intelligence?: NetworkIntelligence;
  behavior?: BehaviorConfig;
}

interface CompiledRule extends Rule {
  _pathRe?: RegExp;
  _pathNotRe?: RegExp;
  _uaRe?: RegExp;
  _asnOrgRe?: RegExp;
  _ctRe?: RegExp;
  _queryRe?: RegExp;
}

type CompiledRate = RateLimitRule & { _pathRe?: RegExp };

function compile(rules: Rule[] = []): CompiledRule[] {
  return rules.map((r) => ({
    ...r,
    _pathRe: r.path_regex ? new RegExp(r.path_regex) : undefined,
    _pathNotRe: r.path_not_regex ? new RegExp(r.path_not_regex) : undefined,
    _uaRe: r.ua_regex ? new RegExp(r.ua_regex, "i") : undefined,
    _asnOrgRe: r.asn_org_regex ? new RegExp(r.asn_org_regex, "i") : undefined,
    _ctRe: r.content_type_regex ? new RegExp(r.content_type_regex, "i") : undefined,
    _queryRe: r.query_regex ? new RegExp(r.query_regex) : undefined,
  }));
}

function compileRate(rules: RateLimitRule[] = []): CompiledRate[] {
  return rules.map((r) => ({ ...r, _pathRe: r.path_regex ? new RegExp(r.path_regex) : undefined }));
}

export interface RequestCtx {
  host: string;
  path: string;
  method: string;
  query: string;
  country?: string;
  asn?: number;
  asnOrg?: string;
  ua: string;
  tlsVersion?: string;
  httpProtocol?: string;
  contentType: string;
  contentLength: number | null;
  ip?: string;
  headers: Headers;
}

// Explicit TLS version ordering — never lexicographic string compare.
const TLS_ORDER: Record<string, number> = {
  SSLv3: 0,
  "TLSv1": 1,
  "TLSv1.0": 1,
  "TLSv1.1": 2,
  "TLSv1.2": 3,
  "TLSv1.3": 4,
};

export function tlsBelow(version: string | undefined, min: string): boolean {
  if (!version) return false;
  const v = TLS_ORDER[version];
  const m = TLS_ORDER[min];
  if (v === undefined || m === undefined) return false; // unknown -> don't match
  return v < m;
}

function ipv4ToLong(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const n = m.slice(1).reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
  return n <= 0xffffffff ? n : null;
}

// Exact IP and CIDR matching for trusted sources. Supports IPv4 and IPv6.
function ipv6ToBigInt(ip: string): bigint | null {
  let value = ip.toLowerCase().split("%")[0];
  if (!value || (value.match(/::/g) ?? []).length > 1) return null;
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = ipv4ToLong(value.slice(lastColon + 1));
    if (v4 === null) return null;
    value = value.slice(0, lastColon + 1) +
      ((v4 >>> 16) & 0xffff).toString(16) + ":" + (v4 & 0xffff).toString(16);
  }
  const halves = value.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 2 && missing < 1)) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8 || groups.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n);
}

export function isTrustedIp(ip: string | undefined, list?: string[]): boolean {
  if (!ip || !list?.length) return false;
  const cleanIp = ip.trim().replace(/^\\[|\\]$/g, "");
  const ipNum4 = ipv4ToLong(cleanIp);
  const ipNum6 = ipv6ToBigInt(cleanIp);
  for (const entry of list) {
    const slash = entry.indexOf("/");
    const rawBase = slash < 0 ? entry : entry.slice(0, slash);
    const bits = slash < 0 ? (rawBase.includes(":") ? 128 : 32) : Number(entry.slice(slash + 1));
    if (rawBase.includes(":")) {
      const base = ipv6ToBigInt(rawBase);
      if (base === null || ipNum6 === null || !Number.isInteger(bits) || bits < 0 || bits > 128) continue;
      const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits);
      if ((ipNum6 & mask) === (base & mask)) return true;
    } else {
      const base = ipv4ToLong(rawBase);
      if (base === null || ipNum4 === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if (((ipNum4 & mask) >>> 0) === ((base & mask) >>> 0)) return true;
    }
  }
  return false;
}

function matchRule(rule: CompiledRule, ctx: RequestCtx): boolean {
  if (rule.enabled === false) return false;
  if (rule.host && rule.host !== ctx.host) return false;
  if (rule.path && rule.path !== ctx.path) return false;
  if (rule.path_prefix && !ctx.path.startsWith(rule.path_prefix)) return false;
  if (rule.path_not_prefix && ctx.path.startsWith(rule.path_not_prefix)) return false;
  if (rule._pathRe && !rule._pathRe.test(ctx.path)) return false;
  if (rule._pathNotRe && rule._pathNotRe.test(ctx.path)) return false;
  if (rule.method && rule.method !== ctx.method) return false;
  if (rule.methods && !rule.methods.includes(ctx.method)) return false;
  if (rule.method_not_in && rule.method_not_in.includes(ctx.method)) return false;
  if (rule.country && rule.country !== ctx.country) return false;
  if (rule.countries && !rule.countries.includes(ctx.country ?? "")) return false;
  if (rule.asn !== undefined && rule.asn !== ctx.asn) return false;
  if (rule.asns && !rule.asns.includes(ctx.asn ?? -1)) return false;
  if (rule.asn_org && !(ctx.asnOrg ?? "").toLowerCase().includes(rule.asn_org.toLowerCase())) return false;
  if (rule.asn_orgs?.length && !rule.asn_orgs.some((o) => (ctx.asnOrg ?? "").toLowerCase().includes(o.toLowerCase()))) return false;
  if (rule._asnOrgRe && !rule._asnOrgRe.test(ctx.asnOrg ?? "")) return false;
  if (rule.ua_contains && !ctx.ua.toLowerCase().includes(rule.ua_contains.toLowerCase())) return false;
  if (rule._uaRe && !rule._uaRe.test(ctx.ua)) return false;
  if (rule.require_headers?.some((h) => !ctx.headers.get(h))) return false;
  if (rule.forbid_headers?.some((h) => ctx.headers.get(h))) return false;
  if (rule.content_type_contains && !ctx.contentType.toLowerCase().includes(rule.content_type_contains.toLowerCase())) return false;
  if (rule._ctRe && !rule._ctRe.test(ctx.contentType)) return false;
  if (rule.max_content_length !== undefined && (ctx.contentLength ?? 0) > rule.max_content_length) return false;
  if (rule._queryRe && !rule._queryRe.test(ctx.query)) return false;
  if (rule.tls_below && !tlsBelow(ctx.tlsVersion, rule.tls_below)) return false;
  return true;
}

function matchRate(rule: CompiledRate, ctx: RequestCtx): boolean {
  if (rule.enabled === false) return false;
  if (rule.host && rule.host !== ctx.host) return false;
  if (rule.path_prefix && !ctx.path.startsWith(rule.path_prefix)) return false;
  if (rule._pathRe && !rule._pathRe.test(ctx.path)) return false;
  return true;
}

const raw = parse(rulesYaml) as Policy;

export const policy: Policy & {
  _allow: CompiledRule[];
  _block: CompiledRule[];
  _mandatory: CompiledRule[];
  _challenge: CompiledRule[];
  _rates: CompiledRate[];
} = {
  ...raw,
  _allow: compile(raw.allow),
  _block: compile((raw.block ?? []).filter((r) => !r.mandatory)),
  _mandatory: compile((raw.block ?? []).filter((r) => r.mandatory)),
  _challenge: compile(raw.challenge),
  _rates: compileRate(raw.rate_limits),
};

export function findRule(rules: CompiledRule[], ctx: RequestCtx): CompiledRule | null {
  return rules.find((r) => matchRule(r, ctx)) ?? null;
}

// Monitor mode: collect EVERY matching rule, not just the first — otherwise
// overlapping hits are invisible during the FP-baseline phase.
export function findAllRules(rules: CompiledRule[], ctx: RequestCtx): CompiledRule[] {
  return rules.filter((r) => matchRule(r, ctx));
}

export function findAllRate(rules: CompiledRate[], ctx: RequestCtx): CompiledRate[] {
  return rules.filter((r) => matchRate(r, ctx));
}

export function findRateRule(rules: CompiledRate[], ctx: RequestCtx): CompiledRate | null {
  return rules.find((r) => matchRate(r, ctx)) ?? null;
}
