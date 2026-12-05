import re
import sys
from pathlib import Path

source, target, domain, port = sys.argv[1:]
text = Path(source).read_text(encoding="utf-8")
server = list(re.finditer(r"(?m)^[ \t]*server[ \t]*\{[ \t]*(?:#.*)?$", text))
if len(server) != 1 or not re.search(r"(?m)^\s*server_name\s+" + re.escape(domain) + r"\s*;", text):
    raise SystemExit("现有 Nginx 文件需为该域名的单一 server 块，才能安全接入。")
listeners = re.findall(r"(?m)^[ \t]*listen\s+([^;]+);", text)
if not listeners or any(not re.match(r"^(127\.0\.0\.1|\[::1\]):8080(?:\s|$)", line) for line in listeners):
    raise SystemExit("现有站点还监听其他地址。请先为该域名提供独立的回环 8080 虚拟主机。")
text = re.sub(r"(?m)^([ \t]*listen\s+(?:127\.0\.0\.1|\[::1\]):8080[^;\n]*?)\s+ssl(?=\s|;)", r"\1", text)
# A legacy generic fallback may proxy unhandled paths to this same HTTP listener.
# Inline a safe copy for this virtual host so shared Nginx includes stay intact.
def replace_self_proxy(block):
    location = re.search(r"(?m)^[ \t]*location[ \t]+/[ \t]*\{", block)
    if not location:
        return block
    depth = 1
    end = location.end()
    for line in block[end:].splitlines(keepends=True):
        depth += line.count("{") - line.count("}")
        end += len(line)
        if depth == 0:
            break
    old = block[location.start():end]
    if depth != 0 or not re.search(r"proxy_pass\s+http://127\.0\.0\.1:8080(?:/)?\s*;", old):
        return block
    return block[:location.start()] + "    location / { try_files $uri $uri/ =404; }\n" + block[end:]


def safe_include(match):
    snippet = Path(match.group(1))
    original = snippet.read_text(encoding="utf-8")
    updated = replace_self_proxy(original)
    if updated == original:
        return match.group(0)
    return "    # Existing routes from " + str(snippet) + "\n" + updated + "\n"


text = replace_self_proxy(text)
text = re.sub(r"(?m)^[ \t]*include[ \t]+(/etc/nginx/snippets/[A-Za-z0-9_.-]+\.conf);[ \t]*$", safe_include, text)
server = next(re.finditer(r"(?m)^[ \t]*server[ \t]*\{[ \t]*(?:#.*)?$", text))
locations = [
    "= /", "= /poker", "^~ /poker/", "= /Poker", "^~ /Poker/", "^~ /api/", "^~ /avatars/", "= /healthz",
    r"~ ^/(?:app\.js|style\.css|hand-rank\.mjs|equity-worker\.mjs|replay-frames\.mjs)$",
]
proxy = (
    f"        proxy_pass http://127.0.0.1:{port};\n"
    "        proxy_set_header Host $http_host;\n"
    "        proxy_http_version 1.1;\n"
    "        proxy_set_header Connection \"\";\n"
    "        proxy_buffering off;\n"
    "        proxy_intercept_errors off;\n"
    "        gzip off;\n"
)
addition = "\n    # Managed PokerClaw routes\n    location = /favicon.ico { return 204; }\n    location = /404 { return 404; }\n" + "\n".join(
    f"    location {path} {{\n{proxy}    }}\n" for path in locations
)
text = "# xian-poker managed 8080 bridge\n" + text[:server.end()] + addition + text[server.end():]
Path(target).write_text(text, encoding="utf-8")
