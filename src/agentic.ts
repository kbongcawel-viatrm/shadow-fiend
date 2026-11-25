// agentic-attack-detections matcher — evaluates ThreatDefence Suricata rules
// (exported to agentic-rules.json by scripts/export-agentic-rules.py) against
// live requests/responses. Semantics mirror agentic/devin/retrohunt.py.
import rulesJson from "./agentic-rules.json";

interface Cond {
  f: string; // sticky-buffer field, e.g. "http.uri"
  v: string;
  fl: string[]; // nocase | startswith | endswith | distance | within | ...
  p: boolean; // PCRE -> JS RegExp
}

interface AgenticRule {
  sid: string;
  msg: string;
  confidence: string; // high | medium | low | ""
  source: string;
  saddr?: string;
  daddr?: string;
  dport?: string;
  conds: Cond[];
}

interface IpRule {
  sid: string;
  msg: string;
  confidence: string;
  source: string;
  ips: string[];
}

interface RulesFile {
  request: AgenticRule[];
  response: AgenticRule[];
  ip: IpRule[];
}

const RULES = rulesJson as unknown as RulesFile;

// ------------------------------------------------------------------ helpers

const PRIVATE_NETS = [
  "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
  "127.0.0.0/8", "169.254.0.0/16", "::1/128", "fc00::/7", "fe80::/10",
];

// IPv4-only fast path is enough: CF client IPs and our listeners are v4 here.
function isPrivateIp(ip: string): boolean {
  if (ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
  if (ip.startsWith("169.254.")) return true;
  if (ip === "127.0.0.1" || ip === "::1") return true;
  const m = ip.match(/^172\.(\d+)\./);
  if (m && +m[1] >= 16 && +m[1] <= 31) return true;
  return false;
}

function addrSpecOk(spec: string | undefined, ip: string, isSource: boolean): boolean {
  if (!spec || spec === "any") return true;
  if (spec === "$HOME_NET") return isPrivateIp(ip);
  if (spec === "$EXTERNAL_NET") return !isPrivateIp(ip);
  if (spec === "$HTTP_SERVERS") return true; // requests are already web traffic
  return spec === ip;
}

function portSpecOk(spec: string | undefined, port: number): boolean {
  if (!spec || spec === "any") return true;
  if (spec.includes(":")) {
    const [lo, hi] = spec.split(":");
    return port >= +lo && port <= +hi;
  }
  return spec === String(port);
}

interface CompiledCond extends Cond {
  re?: RegExp;
}

function compileCond(c: Cond): CompiledCond {
  const out: CompiledCond = { ...c };
  if (c.p) {
    try {
      out.re = new RegExp(c.v, c.fl.includes("i") ? "i" : "");
    } catch {
      // unparseable PCRE -> can never match (same as retrohunt skip)
      out.re = /(?!)/;
    }
  }
  return out;
}

interface CompiledRule extends AgenticRule {
  groups: Map<string, CompiledCond[]>;
  ordered: boolean;
}

function compileRule(r: AgenticRule): CompiledRule {
  const groups = new Map<string, CompiledCond[]>();
  for (const c of r.conds) {
    const cc = compileCond(c);
    const list = groups.get(c.f) ?? [];
    list.push(cc);
    groups.set(c.f, list);
  }
  const ordered = [...groups.values()].some((cs) =>
    cs.some((c) => c.fl.includes("distance") || c.fl.includes("within")));
  return { ...r, groups, ordered };
}

const COMPILED_REQ: CompiledRule[] = RULES.request.map(compileRule);
const COMPILED_RESP: CompiledRule[] = RULES.response.map(compileRule);
const IP_LOOKUP = new Map<string, IpRule[]>();
for (const r of RULES.ip) for (const ip of r.ips) {
  const l = IP_LOOKUP.get(ip) ?? [];
  l.push(r);
  IP_LOOKUP.set(ip, l);
}

// ------------------------------------------------------------------ matching

function condTest(c: CompiledCond, buf: string): boolean {
  const fl = c.fl;
  if (c.p) return c.re ? c.re.test(buf) : false;
  const v = c.v;
  const nocase = fl.includes("nocase");
  const b = nocase ? buf.toLowerCase() : buf;
  const needle = nocase ? v.toLowerCase() : v;
  const starts = fl.includes("startswith");
  const ends = fl.includes("endswith");
  if (starts && ends) return b === needle;
  if (starts) return b.startsWith(needle);
  if (ends) return b.endsWith(needle);
  return b.includes(needle);
}

function matchGroup(bufs: string[], conds: CompiledCond[], ordered: boolean): boolean {
  const orderedConds = ordered
    ? conds.filter((c) => c.fl.includes("distance") || c.fl.includes("within"))
    : [];
  for (const c of conds) {
    if (ordered && (c.fl.includes("distance") || c.fl.includes("within"))) continue;
    if (!bufs.some((b) => condTest(c, b))) return false;
  }
  if (!orderedConds.length) return true;
  // ordered pass: all conds must match in sequence within one buffer
  for (const buf of bufs) {
    let pos = 0;
    let good = true;
    for (const c of conds) {
      if (c.p) {
        c.re!.lastIndex = 0;
        const m = new RegExp(c.re!.source, c.re!.flags).exec(buf.slice(pos));
        if (!m) { good = false; break; }
        pos += m.index + m[0].length;
        continue;
      }
      const hay = c.fl.includes("nocase") ? buf.toLowerCase() : buf;
      const needle = c.fl.includes("nocase") ? c.v.toLowerCase() : c.v;
      const idx = hay.indexOf(needle, pos);
      if (idx < 0) { good = false; break; }
      pos = idx + needle.length;
    }
    if (good) return true;
  }
  return false;
}

function evalRule(r: CompiledRule, ev: Record<string, string[]>, ip: string, port: number): boolean {
  if (!addrSpecOk(r.saddr, ip, true) || !addrSpecOk(r.daddr, "127.0.0.1", false)) return false;
  if (!portSpecOk(r.dport, port)) return false;
  for (const [field, conds] of r.groups) {
    const bufs = ev[field];
    if (!bufs || !bufs.length) return false;
    if (!matchGroup(bufs, conds, r.ordered)) return false;
  }
  return true;
}

// ------------------------------------------------------------------ public API

export interface AgenticHit {
  sid: string;
  msg: string;
  confidence: string;
  source: string;
}

// ev keys must match the sticky-buffer names used in the rules
// ("http.uri", "http.user_agent", ...). Values are candidate buffers.
export function evalRequest(
  ev: Record<string, string[]>,
  ip: string,
  port: number,
): AgenticHit[] {
  const hits: AgenticHit[] = [];
  for (const r of COMPILED_REQ) {
    if (evalRule(r, ev, ip, port))
      hits.push({ sid: r.sid, msg: r.msg, confidence: r.confidence, source: r.source });
  }
  for (const r of IP_LOOKUP.get(ip) ?? [])
    hits.push({ sid: r.sid, msg: r.msg, confidence: r.confidence, source: r.source });
  return hits;
}

export function evalResponse(
  ev: Record<string, string[]>,
  ip: string,
  port: number,
): AgenticHit[] {
  const hits: AgenticHit[] = [];
  for (const r of COMPILED_RESP) {
    if (evalRule(r, ev, ip, port))
      hits.push({ sid: r.sid, msg: r.msg, confidence: r.confidence, source: r.source });
  }
  return hits;
}

export const AGENTIC_RULE_COUNT = {
  request: COMPILED_REQ.length,
  response: COMPILED_RESP.length,
  ip: IP_LOOKUP.size,
};
