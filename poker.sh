#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

app_dir=/opt/xian-poker
service=xian-poker.service
unit=/etc/systemd/system/$service
data_dir=/var/lib/xian-poker
repo_url=https://codeload.github.com/byilrq/Poker/tar.gz/refs/heads/main

die() { printf '安装失败：%s\n' "$*" >&2; exit 1; }

if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  printf '%s\n' '用法：sudo bash poker.sh' \
    '适用于以 systemd 管理服务的 Ubuntu/Debian。安装时选择端口、访问方式和私人桌 PIN。'
  exit 0
fi
(( $# == 0 )) || die '请运行 bash poker.sh --help 查看用法。'
(( EUID == 0 )) || die '请运行 sudo bash poker.sh。'
[[ -r /etc/os-release ]] || die '无法识别系统。'
. /etc/os-release
[[ "${ID:-}" == ubuntu || "${ID:-}" == debian ]] || die '此脚本支持 Ubuntu 和 Debian。'
systemctl show-environment >/dev/null 2>&1 || die '请在运行 systemd 的 VPS 或虚拟机上执行。'
exec 9>/run/lock/xian-poker-install.lock
flock -n 9 || die '已有一个闲 Poker 安装进程在运行。'
loaded_unit=$(systemctl show --property=LoadState --value "$service")
if [[ -e "$app_dir" || -L "$app_dir" || -e "$unit" || -L "$unit" || "$loaded_unit" != not-found ]]; then
  die '检测到已有闲 Poker 安装。请在新 VPS 上运行此脚本，已有安装可按项目 README 迁移。'
fi
[[ -t 0 ]] || die '请将脚本保存到本机，在 SSH 终端运行 sudo bash poker.sh。'

printf '\n闲 Poker 安装\n\n'
while :; do
  read -r -p '监听端口 [8788]：' port
  port=${port:-8788}
  if [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )); then break; fi
  printf '%s\n' '请输入 1–65535 之间的端口。'
done

while :; do
  read -r -p '访问方式 [1] 直接访问并放行 TCP 端口  [2] HTTPS 反向代理：' mode
  mode=${mode:-1}
  [[ "$mode" == 1 || "$mode" == 2 ]] && break
done
host=0.0.0.0
cookie_path=/
cookie_secure=0
if [[ "$mode" == 2 ]]; then
  host=127.0.0.1
  cookie_secure=1
  while :; do
    read -r -p '反代访问路径 [/poker/]：' cookie_path
    cookie_path=${cookie_path:-/poker/}
    [[ "$cookie_path" =~ ^/([a-zA-Z0-9_-]+/)*$ ]] && break
    printf '%s\n' '请输入以斜杠开头和结尾的路径，例如 /poker/ 或 /。'
  done
fi

while :; do
  read -r -s -p '私人桌 PIN（4–32 位数字，留空自动生成）：' pin
  printf '\n'
  [[ -z "$pin" ]] && break
  if [[ "$pin" =~ ^[0-9]{4,32}$ ]]; then
    read -r -s -p '再输入一次 PIN：' pin_confirm
    printf '\n'
    [[ "$pin" == "$pin_confirm" ]] && break
    printf '%s\n' '两次 PIN 不一致。'
  else
    printf '%s\n' 'PIN 需要是 4–32 位数字。'
  fi
done
unset pin_confirm

printf '程序目录 %s，监听 %s:%s，数据目录 %s\n' "$app_dir" "$host" "$port" "$data_dir"
read -r -p '开始安装？[Y/n]：' confirm
if [[ -n "$confirm" && ! "$confirm" =~ ^[Yy]$ ]]; then
  printf '%s\n' '已取消安装。'
  exit 0
fi

work=
stage=
published=0
unit_written=0
installed=0
nft_candidate=
nft_backup=
nft_replaced=0
firewalld_runtime=()
firewalld_permanent=()
cleanup() {
  local status=$?
  set +e
  if (( !installed )); then
    if (( unit_written )); then
      systemctl disable --now "$service" >/dev/null 2>&1
      rm -f -- "$unit"
      systemctl daemon-reload
    fi
    if (( published )); then rm -rf -- "$app_dir"; fi
    for zone in "${firewalld_runtime[@]}"; do
      firewall-cmd --zone="$zone" --remove-port="$port/tcp" >/dev/null 2>&1
    done
    for zone in "${firewalld_permanent[@]}"; do
      firewall-cmd --permanent --zone="$zone" --remove-port="$port/tcp" >/dev/null 2>&1
    done
    if (( nft_replaced )); then cp -p -- "$nft_backup" /etc/nftables.conf; fi
  fi
  [[ -z "$nft_candidate" ]] || rm -f -- "$nft_candidate"
  [[ -z "$stage" ]] || rm -rf -- "$stage"
  [[ -z "$work" ]] || rm -rf -- "$work"
  if (( status != 0 )); then printf '%s\n' '安装未完成，请查看上方错误。' >&2; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

work=$(mktemp -d)
install -d -m 0755 /opt
stage=$(mktemp -d /opt/.xian-poker-install.XXXXXX)
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  ca-certificates curl iproute2 tar xz-utils python3-venv
listeners=$(ss -H -ltn "sport = :$port")
[[ -z "$listeners" ]] || die "TCP 端口 $port 已被占用，请换一个端口。"

download() {
  curl --proto '=https' --proto-redir '=https' -fsSL --connect-timeout 15 --max-time 300 \
    --retry 3 -o "$2" "$1"
}
supports_node() {
  "$1" -e '
    const [major,minor]=process.versions.node.split(".").map(Number);
    if(major<22 || (major===22 && minor<13))process.exit(1);
    require("node:sqlite");
  ' >/dev/null 2>&1
}
node=/usr/bin/node
stage_node=$node
if ! supports_node "$node"; then
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) die '自动安装 Node.js 支持 x86_64 和 arm64。其他架构请预装支持 SQLite 的 Node.js 22.13+ 到 /usr/bin/node。' ;;
  esac
  printf '\n%s\n' '正在下载并校验 Node.js 22 …'
  release=https://nodejs.org/dist
  download "$release/latest-v22.x/SHASUMS256.txt" "$work/SHASUMS256.txt"
  read -r checksum archive < <(awk -v arch="$arch" '
    $2 ~ ("^node-v22[.][0-9]+[.][0-9]+-linux-" arch "[.]tar[.]xz$") &&
      length($1)==64 && $1 ~ /^[0-9a-f]+$/ {print $1,$2;exit}
  ' "$work/SHASUMS256.txt") || die '未找到匹配的 Node.js 下载文件。'
  release_dir=${archive%.tar.xz}
  version=${release_dir#node-}
  version=${version%-linux-*}
  download "$release/$version/$archive" "$work/$archive"
  (cd "$work" && printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --strict)
  install -d -m 0755 "$stage/runtime/bin"
  tar -xJf "$work/$archive" -C "$stage/runtime" --strip-components=1 \
    "$release_dir/bin/node" "$release_dir/LICENSE"
  chmod 0755 "$stage/runtime/bin/node"
  stage_node=$stage/runtime/bin/node
  supports_node "$stage_node" || die '下载的 Node.js 无法在本机运行。'
  node=$app_dir/runtime/bin/node
fi

printf '\n%s\n' '正在从 GitHub 下载闲 Poker …'
download "$repo_url" "$work/poker.tar.gz"
mkdir "$work/source"
tar -xzf "$work/poker.tar.gz" -C "$work/source" --strip-components=1 --no-same-owner --no-same-permissions
src=$work/source
[[ -f "$src/server.mjs" && -f "$src/public/index.html" \
   && -f "$src/strategies/fullhouse/weights.bin" && -f "$src/strategies/metacap/requirements.txt" ]] \
  || die 'GitHub 部署包缺少入口或策略文件。'
install -m 0644 "$src"/*.mjs "$src/README.md" "$stage/"
cp -R "$src/public" "$src/strategies" "$src/deploy" "$stage/"

printf '\n%s\n' '正在安装 Metacap 依赖 …'
python3 -m venv "$stage/strategies/metacap/.venv"
python=$stage/strategies/metacap/.venv/bin/python
requirements=$stage/strategies/metacap/requirements.txt
if ! "$python" -m pip install --disable-pip-version-check --no-cache-dir --only-binary=eval7 -r "$requirements"; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends g++ python3-dev
  "$python" -m pip install --disable-pip-version-check --no-cache-dir -r "$requirements"
fi
"$python" -c 'import eval7'
chmod 0755 "$stage"
chmod -R a+rX "$stage/public" "$stage/strategies" "$stage/deploy"
"$stage_node" --check "$stage/server.mjs"

generated_pin=0
if [[ -z "$pin" ]]; then
  pin=$("$stage_node" -p 'require("node:crypto").randomInt(10000000,100000000)')
  generated_pin=1
fi
cat > "$stage/.env" <<EOF
HOST=$host
PORT=$port
ARENA_DATA=$data_dir
COOKIE_PATH=$cookie_path
COOKIE_SECURE=$cookie_secure
PRIVATE_PIN=$pin
EOF

capabilities=
if (( port < 1024 )); then
  capabilities=$'AmbientCapabilities=CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE'
fi
cat > "$work/$service" <<EOF
[Unit]
Description=Xian Poker
After=network.target

[Service]
DynamicUser=yes
StateDirectory=xian-poker
StateDirectoryMode=0700
WorkingDirectory=$app_dir
EnvironmentFile=$app_dir/.env
ExecStart=$node $app_dir/server.mjs
Restart=on-failure
RestartSec=2
UMask=0077
PrivateTmp=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
$capabilities

[Install]
WantedBy=multi-user.target
EOF

open_firewalld() {
  local zone zones default_zone
  default_zone=$(firewall-cmd --get-default-zone)
  zones=$(firewall-cmd --get-active-zones)
  while IFS= read -r zone; do
    [[ "$zone" =~ ^[a-zA-Z0-9_-]+$ ]] || continue
    if ! firewall-cmd --permanent --zone="$zone" --query-port="$port/tcp" >/dev/null; then
      firewall-cmd --permanent --zone="$zone" --add-port="$port/tcp"
      firewalld_permanent+=("$zone")
    fi
    if ! firewall-cmd --zone="$zone" --query-port="$port/tcp" >/dev/null; then
      firewall-cmd --zone="$zone" --add-port="$port/tcp"
      firewalld_runtime+=("$zone")
    fi
  done < <(printf '%s\n%s\n' "$default_zone" "$zones" | awk '/^[^[:space:]]/ {print $1}' | sort -u)
  printf 'firewalld 已放行 TCP %s。\n' "$port"
}

open_nftables() {
  local config=/etc/nftables.conf rules=$work/poker.nft
  [[ -f "$config" && ! -L "$config" ]] || die '无法找到标准 nftables.conf。'
  nft -j list ruleset | "$node" -e '
    const fs=require("node:fs"),[port]=process.argv.slice(1);
    const {nftables}=JSON.parse(fs.readFileSync(0,"utf8"));
    for(const {chain:c} of nftables) {
      if(c?.type!=="filter"||c.hook!=="input"||!["ip","inet"].includes(c.family))continue;
      if(![c.table,c.name].every(s=>/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(s))){
        console.error("nftables 表名或链名需要手动配置："+c.table+"/"+c.name);
        process.exit(1);
      }
      console.log("insert rule "+c.family+" "+c.table+" "+c.name+" tcp dport "+port+
        " accept comment "+JSON.stringify("xian-poker:"+port));
    }
  ' "$port" > "$rules"
  if [[ ! -s "$rules" ]]; then
    printf '%s\n' 'nftables 没有 IPv4 入站过滤链。'
    return
  fi
  nft_backup=$work/nftables.conf.original
  cp -p -- "$config" "$nft_backup"
  nft_candidate=$(mktemp /etc/.xian-poker-nftables.XXXXXX)
  cp -p -- "$config" "$nft_candidate"
  printf '\n# Xian Poker TCP %s\n' "$port" >> "$nft_candidate"
  cat "$rules" >> "$nft_candidate"
  (cd / && nft -c -f "$nft_candidate")
  mv -T -- "$nft_candidate" "$config"
  nft_replaced=1
  nft -f "$rules"
  printf 'nftables 已放行 TCP %s。\n' "$port"
}

open_firewall() {
  if command -v ufw >/dev/null && LC_ALL=C ufw status | grep -Fx 'Status: active' >/dev/null; then
    ufw prepend allow "$port/tcp" comment 'Xian Poker'
    printf 'UFW 已放行 TCP %s。\n' "$port"
  elif command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
    open_firewalld
  elif command -v nft >/dev/null && systemctl is-active --quiet nftables.service; then
    open_nftables
  elif command -v ufw >/dev/null; then
    ufw allow "$port/tcp" comment 'Xian Poker'
    printf '已为 TCP %s 写入 UFW 规则。UFW 当前未启用。\n' "$port"
  else
    printf '%s\n' '未检测到 UFW、firewalld 或运行中的 nftables 服务。'
  fi
}

mv -T -- "$stage" "$app_dir"
published=1
install -m 0644 "$work/$service" "$unit"
unit_written=1
systemctl daemon-reload
systemctl enable --now "$service"
if ! curl --noproxy '*' -fsS --retry 8 --retry-connrefused --retry-delay 1 --max-time 4 \
     "http://127.0.0.1:$port/health"; then
  journalctl -u "$service" -n 25 --no-pager >&2
  die 'systemd 已启动服务，但健康检查未通过。'
fi
printf '\n'
if [[ "$mode" == 1 ]]; then open_firewall; fi
installed=1

printf '\n%s\n' '闲 Poker 安装成功，已设置为开机运行。'
if [[ "$mode" == 1 ]]; then
  printf '访问地址 http://<VPS 公网 IPv4>:%s/\n' "$port"
  printf '如有云厂商安全组，请在服务器控制台放行 TCP %s。\n' "$port"
else
  printf '代理上游 http://127.0.0.1:%s/，公网 HTTPS 路径 %s\n' "$port" "$cookie_path"
  printf '%s\n' '反向代理匹配该路径后，转发到上游根路径。'
fi
if (( generated_pin )); then printf '自动生成的私人桌 PIN：%s\n' "$pin"; fi
printf '服务状态 sudo systemctl status %s\n' "$service"
