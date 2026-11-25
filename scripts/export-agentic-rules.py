#!/usr/bin/env python3
"""Export agentic-attack-detections Suricata rules to src/agentic-rules.json
for the shadow-fiend Worker's src/agentic.ts matcher.

Reuses retrohunt.py's rule parser (agentic/devin/) so semantics match the
retro-hunt. Direction comes from the rule's flow: option — to_client rules
(response inspection) are split from to_server/both (request inspection).

Run from anywhere:
  python3 scripts/export-agentic-rules.py
Env:
  AAD_REPO    rules repo root (default: sibling suricata checkout guess)
  AAD_DEVIN   dir containing retrohunt.py (default: AAD_REPO/../agentic/devin
              or the known workspace path)
"""
import json
import os
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / "src" / "agentic-rules.json"

DEFAULT_REPO = Path(
    "/var/home/kim/workspace/suricata-containerized-rootful/agentic-attack-detections")
DEFAULT_DEVIN = Path(
    "/var/home/kim/workspace/suricata-containerized-rootful/agentic/devin")

REPO = Path(os.environ.get("AAD_REPO", DEFAULT_REPO))
DEVIN = Path(os.environ.get("AAD_DEVIN", DEFAULT_DEVIN))
sys.path.insert(0, str(DEVIN))
import retrohunt  # noqa: E402

# fields the Worker can populate per phase
REQUEST_FIELDS = {
    "http.uri", "http.user_agent", "http.host", "http.method",
    "http.request_body", "http.header", "http.header_names", "http.cookie",
}
RESPONSE_FIELDS = {
    "http.stat_code", "http.server", "http.response_body",
    "http.header", "http.header_names",
}
IP_RULE_MAX = 4096  # sanity cap on exported IP literals


def direction(rule):
    m = re.search(r"\bflow:([^;)]*)", rule.raw)
    if not m:
        return "request"
    f = m.group(1)
    if "to_client" in f and "to_server" not in f:
        return "response"
    return "request"


def export():
    retrohunt.RULE_FILES = sorted(REPO.glob("behaviors/suricata/*.rules")) + \
        sorted(REPO.glob("frameworks/*/suricata/*.rules"))
    content, ip_out, ip_in, ip_other = retrohunt.load_rules()

    request_rules, response_rules = [], []
    skipped = {"field": 0, "empty": 0}
    for r in content:
        if r.proto != "http":
            continue
        direction_ = direction(r)
        allowed = REQUEST_FIELDS if direction_ == "request" else RESPONSE_FIELDS
        conds = []
        bad = False
        for c in r.conds:
            if c.field not in allowed:
                bad = True
                break
            fl = c.flags
            if isinstance(fl, str):  # pcre flag string e.g. "i" -> ["i","s",...]
                fl = list(fl)
            conds.append({
                "f": c.field,
                "v": c.value,
                "fl": fl,
                "p": c.pcre,
            })
        if bad:
            skipped["field"] += 1
            continue
        if not conds:
            skipped["empty"] += 1
            continue
        rec = {
            "sid": r.sid,
            "msg": r.msg,
            "confidence": (r.confidence or "").lower(),
            "source": r.source,
            "saddr": r.saddr,
            "daddr": r.daddr,
            "dport": r.dport,
            "conds": conds,
        }
        (response_rules if direction_ == "response" else request_rules).append(rec)

    # inbound ip rules only: literal IPs on the source side hitting $HOME_NET
    ip_rules = []
    for ip, rules in ip_in.items():
        for ir in rules:
            rec = next((x for x in ip_rules if x["sid"] == ir.sid), None)
            if rec is None:
                rec = {"sid": ir.sid, "msg": ir.msg,
                       "confidence": (ir.confidence or "").lower(),
                       "source": ir.source, "ips": []}
                ip_rules.append(rec)
            if ip not in rec["ips"] and len(rec["ips"]) < IP_RULE_MAX:
                rec["ips"].append(ip)

    out = {
        "version": 1,
        "generated_from": f"{REPO} (rules files: {len(retrohunt.RULE_FILES)})",
        "request": request_rules,
        "response": response_rules,
        "ip": ip_rules,
    }
    OUT.write_text(json.dumps(out, separators=(",", ":")))
    print(f"request rules: {len(request_rules)}  response rules: {len(response_rules)}  "
          f"ip rules: {len(ip_rules)}  skipped(field)={skipped['field']} skipped(empty)={skipped['empty']}")
    print(f"-> {OUT} ({OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    export()
