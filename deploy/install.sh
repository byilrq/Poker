#!/bin/sh
set -eu

src=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
target=/opt/xian-poker
unit=/etc/systemd/system/xian-poker.service
runtime=/usr/bin/node

if [ "$(id -u)" -ne 0 ]; then
  printf '%s\n' '请用 sudo sh deploy/install.sh 执行。' >&2
  exit 1
fi
if [ -e "$target" ] || [ -e "$unit" ]; then
  printf '%s\n' '检测到安装目录或服务已存在，请按 README 中的迁移说明处理。' >&2
  exit 1
fi
if [ ! -f "$src/.env" ]; then
  printf '%s\n' '请复制 .env.example 为 .env，并填写 PRIVATE_PIN。' >&2
  exit 1
fi
if ! "$runtime" -e 'require("node:sqlite")' >/dev/null 2>&1; then
  printf '%s\n' '请在 /usr/bin/node 安装带 node:sqlite 的 Node.js 22.13 或更高版本。' >&2
  exit 1
fi
if ! "$runtime" -e '
  const fs=require("node:fs"),{parseEnv}=require("node:util");
  const {PRIVATE_PIN:pin}=parseEnv(fs.readFileSync(process.argv[1],"utf8"));
  if(!pin?.trim() || pin.length>32)process.exitCode=1;
' "$src/.env"; then
  printf '%s\n' '请在 .env 填写有效的 PRIVATE_PIN（最多 32 个字符）。' >&2
  exit 1
fi
command -v systemctl >/dev/null
command -v curl >/dev/null
if ! python3 -m ensurepip --version >/dev/null 2>&1; then
  printf '%s\n' '请安装 python3 和 venv 支持。在 Debian 或 Ubuntu 上可执行 sudo apt install python3-venv。' >&2
  exit 1
fi
systemctl show-environment >/dev/null

install -d -m 0755 /opt
stage=$(mktemp -d /opt/.xian-poker-install.XXXXXX)
trap 'if [ -d "$stage" ]; then rm -r -- "$stage"; fi' EXIT
chmod 0755 "$stage"
install -m 0644 "$src"/*.mjs "$stage/"
cp -R "$src/public" "$src/strategies" "$src/deploy" "$stage/"
python3 -m venv "$stage/strategies/metacap/.venv"
"$stage/strategies/metacap/.venv/bin/python3" -m pip install --no-cache-dir -r "$stage/strategies/metacap/requirements.txt"
chmod -R a+rX "$stage/public" "$stage/strategies" "$stage/deploy"
install -m 0644 "$src/README.md" "$stage/README.md"
install -m 0600 "$src/.env" "$stage/.env"
"$runtime" --check "$stage/server.mjs"

mv -T "$stage" "$target"
install -m 0644 "$target/deploy/xian-poker.service" "$unit"
systemctl daemon-reload
systemctl enable --now xian-poker.service
curl -fsS --retry 5 --retry-connrefused --retry-delay 1 --max-time 4 http://127.0.0.1:8788/health
printf '\n%s\n' '安装完成。按 README 把 deploy/poker.nginx 加入站点配置。'
