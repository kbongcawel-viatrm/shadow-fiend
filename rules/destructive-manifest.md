# Destructive-rule manifest — enforce-flip rollback aid

Rollback levels:
1. FULL: git checkout <prev-commit> -- rules.yaml  (or git revert)
2. SECTION: delete/comment the YAML block for the failing group below
3. RULE: set enabled: false on the entry (per-rule switch, no code change)

## MANDATORY blocks (unbypassable)

| id | mandatory | match |
|---|---|---|
| `secret-files` | YES | path~ |
| `attack-tool-ua` | YES | ua~ |

## Optional block rules — hand-written

| id | mandatory | match |
|---|---|---|
| `unexpected-method` | no | m!:GET/HEAD/OPTIONS/POST !prefix=/api/ |
| `oversized-nonapi-body` | no | m:POST !prefix=/api/ len>1048576 |
| `backup-dumps` | no | path~ |
| `php-info` | no | path~ |
| `framework-admin` | no | path~ |

## Optional block rules — sigma-imported

| id | mandatory | match |
|---|---|---|
| `sigma-apache-segmentation-fault-path` | no | path~ |
| `sigma-apache-segmentation-fault-query` | no | query~ |
| `sigma-apache-threading-error-path` | no | path~ |
| `sigma-apache-threading-error-query` | no | query~ |
| `sigma-nginx-core-dump-path` | no | path~ |
| `sigma-nginx-core-dump-query` | no | query~ |
| `sigma-download-from-suspicious-dyndns-hosts` | no | path~ |
| `sigma-windows-webdav-user-agent` | no | m:GET ua~ |
| `sigma-f5-big-ip-icontrol-rest-api-command-execution-pr` | no | m:POST path~ |
| `sigma-potential-hello-world-scraper-botnet-activity` | no | m:GET ua~ |
| `sigma-hacktool-babyshark-agent-default-url-pattern` | no | path~ query~ |
| `sigma-hacktool-cobaltstrike-malleable-profile-patterns` | no | host=www.amazon.com m:GET path~ ua~ |
| `sigma-hacktool-cobaltstrike-malleable-profile-patterns` | no | host=www.amazon.com m:POST path~ ua~ |
| `sigma-hacktool-cobaltstrike-malleable-profile-patterns` | no | ua~ |
| `sigma-hacktool-cobaltstrike-malleable-profile-patterns` | no | ua~ |
| `sigma-hacktool-cobaltstrike-malleable-profile-patterns` | no | host=ocsp.verisign.com path~ |
| `sigma-hacktool-cobaltstrike-malleable-profile-patterns` | no | host=onedrive.live.com m:GET path~ query~ |
| `sigma-hacktool-empire-useragent-uri-combo` | no | m:POST path~ ua~ |
| `sigma-pua-advanced-ip-port-scanner-update-check` | no | path~ query~ |
| `sigma-pwndrp-access` | no | path~ |
| `sigma-raw-paste-service-access` | no | path~ |
| `sigma-flash-player-update-from-suspicious-location-path` | no | path~ |
| `sigma-flash-player-update-from-suspicious-location-query` | no | query~ |
| `sigma-telegram-api-access` | no | host=api.telegram.org |
| `sigma-apt-user-agent` | no | ua~ |
| `sigma-suspicious-base64-encoded-user-agent` | no | ua~ |
| `sigma-bitsadmin-to-uncommon-ip-server-address` | no | ua~ |
| `sigma-bitsadmin-to-uncommon-tld` | no | ua~ |
| `sigma-crypto-miner-user-agent` | no | ua~ |
| `sigma-http-request-with-empty-user-agent` | no | ua~ |
| `sigma-exploit-framework-user-agent` | no | ua~ |
| `sigma-hack-tool-user-agent` | no | ua~ |
| `sigma-malware-user-agent` | no | ua~ |
| `sigma-windows-powershell-user-agent` | no | ua~ |
| `sigma-rclone-activity-via-proxy` | no | ua~ |
| `sigma-suspicious-user-agent` | no | ua~ |
| `sigma-suspicious-user-agent` | no | ua~ |
| `sigma-suspicious-user-agent` | no | ua~ |
| `sigma-potential-base64-encoded-user-agent` | no | ua~ |
| `sigma-suspicious-external-webdav-execution` | no | m:GET path~ ua~ |
| `sigma-f5-big-ip-icontrol-rest-api-command-execution-we` | no | m:POST query~ |
| `sigma-successful-iis-shortname-fuzzing-scan` | no | m:GET/OPTIONS query~ |
| `sigma-java-payload-strings-path` | no | path~ |
| `sigma-java-payload-strings-query` | no | query~ |
| `sigma-jndiexploit-pattern-path` | no | path~ |
| `sigma-jndiexploit-pattern-query` | no | query~ |
| `sigma-path-traversal-exploitation-attempts` | no | query~ |
| `sigma-source-code-enumeration-detection-by-keyword-path` | no | path~ |
| `sigma-source-code-enumeration-detection-by-keyword-query` | no | query~ |
| `sigma-sql-injection-strings-in-uri` | no | m:GET |
| `sigma-server-side-template-injection-strings` | no | m:GET |
| `sigma-suspicious-user-agents-related-to-recon-tools` | no | ua~ |
| `sigma-suspicious-windows-strings-in-uri` | no | query~ |
| `sigma-webshell-regeorg-detection-via-web-logs` | no | m:POST query~ ua~ |
| `sigma-windows-webshell-strings` | no | m:GET |
| `sigma-cross-site-scripting-strings` | no | m:GET |

NOTE: FP-risk subset — exact-match UAs (^x$, ^HTTPS$, ^_$), base64-UA heuristic, keyword approximations.

## Rate limits (ban side-effects at enforce)

| id | mandatory | match |
|---|---|---|
| `api-abuse` | no | prefix=/api/ |

## network_intelligence

| check | action |
|---|---|
| denied_asns/countries/organizations | lists EMPTY — inert |
| tls.minimum_version=TLSv1.3 | block |
| unexpected_protocol allow=[HTTP/1.1,HTTP/2,HTTP/3] | block |
| suspicious_networks asn_org_regex | log |
