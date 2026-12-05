#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
app=/opt/xian-poker
data=/var/lib/xian-poker
service=xian-poker.service
unit=/etc/systemd/system/$service
config=/etc/xian-poker
hy=/etc/hysteria/config.yaml
base=$(cd -- "$(dirname -- "$(readlink -f -- "$0")")" && pwd)
die(){ printf '%s\n' "$*" >&2; exit 1; }
ask(){
  local value
  if [[ -t 0 ]]; then read -e -r -p "$1" value; else read -r value; fi
  printf '%s' "${value:-${2:-}}"
}
supports_node(){ "$1" -e 'require("node:sqlite").DatabaseSync' >/dev/null 2>&1; }
cert_valid(){
  [[ -r "$1" ]] && openssl x509 -in "$1" -noout -checkend 0 >/dev/null 2>&1 &&
    openssl x509 -in "$1" -noout -checkhost "$domain" 2>/dev/null | grep -Fq 'does match certificate'
}
certificate(){
  local cert="/etc/letsencrypt/live/$domain/fullchain.pem" active='' token_file
  if [[ -r "$hy" ]]; then active=$(awk '/^[[:space:]]+cert:[[:space:]]*/{gsub(/["\047]/,"",$2);print $2;exit}' "$hy"); fi
  if cert_valid "$active" || cert_valid "$cert"; then echo '已找到有效证书。'; return; fi
  if [[ -f "$cert" ]]; then echo '证书已存在，请用原来的工具续签。'; return; fi
  local options=(--standalone)
  if [[ -n "$(ss -Hltn 'sport = :80')" ]]; then
    token_file="/var/www/acme/.well-known/acme-challenge/poker-$(openssl rand -hex 12)"
    mkdir -p -- "$(dirname -- "$token_file")"
    printf '%s' "$domain" > "$token_file"; chmod 0644 "$token_file"
    local answer
    answer=$(curl -fsS --max-time 8 "http://$domain/.well-known/acme-challenge/${token_file##*/}" || true)
    rm -f "$token_file"
    if [[ "$answer" != "$domain" ]]; then echo 'TCP 80 已被占用，且现有 ACME 验证路径不可用。请通过 h.sh 的证书菜单申请。'; return; fi
    options=(--webroot -w /var/www/acme)
  fi
  if ! command -v certbot >/dev/null; then
    apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends certbot || return 1
  fi
  certbot certonly "${options[@]}" --non-interactive --agree-tos --register-unsafely-without-email -d "$domain" &&
    echo '证书已签发。Hysteria2 如未引用该证书，请通过 h.sh 切换。'
}
validate_bridge(){
  [[ -f "$config/nginx.path" ]] || return 0
  local target
  target=$(<"$config/nginx.path")
  [[ "$target" == "/etc/nginx/sites-available/$(<"$config/domain")" && -f "$target" &&
    -f "$config/nginx.original" && -f "$config/nginx.sha256" ]] || die '无法确认扑克站点修改的 Nginx 文件。'
  [[ "$(sha256sum "$target" | cut -d' ' -f1)" == "$(<"$config/nginx.sha256")" ]] ||
    die "Nginx 文件 $target 已被另行修改，操作停止以避免覆盖。"
}
prepare_node(){
  node=/usr/bin/node
  if supports_node "$node"; then return; fi
  if supports_node "$app/runtime/bin/node"; then
    cp -a "$app/runtime" "$stage/runtime"
  else
    local arch checksum archive release version
    case "$(uname -m)" in x86_64) arch=x64;; aarch64) arch=arm64;; *) die '请预装支持 SQLite 的 Node.js 22+。';; esac
    curl --proto '=https' -fsSL --retry 2 https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt -o "$work/checksums"
    read -r checksum archive < <(awk -v arch="$arch" '$2 ~ ("^node-v22[.][0-9]+[.][0-9]+-linux-" arch "[.]tar[.]xz$"){print $1,$2;exit}' "$work/checksums")
    release=${archive%.tar.xz}; version=${release#node-}; version=${version%-linux-*}
    curl --proto '=https' -fsSL --retry 2 "https://nodejs.org/dist/$version/$archive" -o "$work/$archive"
    (cd "$work" && printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c)
    mkdir "$stage/runtime"
    tar -xJf "$work/$archive" -C "$stage/runtime" --strip-components=1 "$release/bin/node" "$release/LICENSE"
  fi
  supports_node "$stage/runtime/bin/node" || die 'Node.js SQLite 检查失败。'
  node=$app/runtime/bin/node
}
prepare_bridge(){
  local listeners prior_users main_pid enabled
  upstream=8080; bridge=''
  listeners=$(ss -Hlntp 'sport = :8080')
  main_pid=$(systemctl show "$service" -p MainPID --value 2>/dev/null || true)
  if [[ -z "$listeners" || ("${main_pid:-0}" -gt 0 && "$listeners" == *"pid=$main_pid,"* && "$listeners" != *nginx*) ]]; then return; fi
  enabled="/etc/nginx/sites-enabled/$domain"
  [[ "$listeners" == *nginx* && -L "$enabled" ]] || die 'TCP 8080 已由其他服务占用。'
  bridge=$(readlink -f -- "$enabled")
  [[ "$bridge" == "/etc/nginx/sites-available/$domain" ]] || die '无法确认 Nginx 站点文件。'
  upstream=8788
  prior_users=$(ss -Hlntp 'sport = :8788')
  [[ -z "$prior_users" || ("${main_pid:-0}" -gt 0 && "$prior_users" == *"pid=$main_pid,"*) ]] || die 'TCP 8788 已由其他服务占用。'
  if [[ -f "$config/nginx.original" ]]; then cp -a "$config/nginx.original" "$work/nginx.original"
  else cp -a "$bridge" "$work/nginx.original"; fi
  python3 "$source/deploy/nginx-bridge.py" "$work/nginx.original" "$work/nginx.new" "$domain" "$upstream"
}
backup_file(){ if [[ -e "$1" ]]; then cp -a "$1" "$2"; fi; }
finish_install(){
  local status=$?
  trap - EXIT
  set +e
  if [[ "$phase" == changed && "$status" -ne 0 ]]; then
    systemctl stop "$service"
    if [[ -d "$app" ]]; then mv "$app" "$backup/failed-program"; fi
    if [[ -d "$backup/program" ]]; then mv "$backup/program" "$app"; fi
    if [[ -d "$config" ]]; then mv "$config" "$backup/failed-site"; fi
    if [[ -d "$backup/site" ]]; then cp -a "$backup/site" "$config"; fi
    if [[ -f "$backup/unit" ]]; then cp -a "$backup/unit" "$unit"; else rm -f "$unit"; fi
    if [[ -n "$bridge" ]]; then cp -a "$backup/nginx" "$bridge"; nginx -t && systemctl reload nginx; fi
    if [[ -d "$data" ]]; then
      for file in arena.sqlite arena.sqlite-wal arena.sqlite-shm; do
        rm -f "$data/$file"; backup_file "$backup/$file" "$data/$file"
      done
    fi
    systemctl daemon-reload
    [[ "$was_active" != true ]] || systemctl start "$service"
    echo "安装失败，已尝试恢复原版本。备份：$backup" >&2
  elif [[ "$phase" == stopped && "$status" -ne 0 && "$was_active" == true ]]; then
    systemctl start "$service"
  fi
  if [[ -d "$stage" ]]; then rm -r "$stage"; fi
  rm -r "$work"
  exit "$status"
}
http_contains(){
  local body
  body=$(curl --noproxy '*' -fsSL --max-time 8 -H "Host: $2" "$1") || return 1
  [[ "$body" == *"$3"* ]]
}
check_routes(){
  local url=$1 host=$2
  http_contains "$url/healthz" "$host" '"status":"ok"' &&
    http_contains "$url/api/public" "$host" '"mode":"public"' &&
    http_contains "$url/poker" "$host" 'trainingHint' &&
    http_contains "$url/poker/api/table" "$host" '"mode":"private"'
}
install_local(){
  domain=$1; source=$2
  [[ "$domain" =~ ^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$ && "${#domain}" -le 253 ]] || die '请输入有效域名。'
  [[ -f "$source/server.mjs" && -f "$source/deploy/nginx-bridge.py" ]] || die '请在完整源码目录运行。'
  [[ ! -f "$config/domain" || "$domain" == "$(<"$config/domain")" ]] || die '请先卸载现有域名接入。'
  for command in curl ss openssl python3 xz; do
    if ! command -v "$command" >/dev/null; then
      apt-get update
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl iproute2 openssl python3-venv xz-utils
      break
    fi
  done
  validate_bridge
  work=$(mktemp -d /tmp/xian-poker.XXXXXX)
  stage=$(mktemp -d /opt/.xian-poker-new.XXXXXX)
  chmod 0755 "$stage"
  phase=prepare
  trap finish_install EXIT
  prepare_bridge
  install -m 0644 "$source"/*.mjs "$source/README.md" "$stage/"
  for file in DEPLOYMENT.md CHANGELOG.md TEST-RESULTS.md; do
    if [[ -f "$source/$file" ]]; then install -m 0644 "$source/$file" "$stage/"; fi
  done
  cp -a "$source/public" "$source/strategies" "$source/deploy" "$stage/"
  install -m 0755 "$source/poker.sh" "$source/poker-standalone.sh" "$stage/"
  if [[ -d "$source/test" ]]; then cp -a "$source/test" "$stage/test"; fi
  if [[ -f "$app/.env" ]]; then cp -a "$app/.env" "$stage/.env"; else install -m 0600 /dev/null "$stage/.env"; fi
  prepare_node
  prior="$app/strategies/metacap"; destination="$stage/strategies/metacap"
  if [[ ! -d "$destination/.venv" && -d "$prior/.venv" ]] && cmp -s "$prior/requirements.txt" "$destination/requirements.txt"; then
    cp -a "$prior/.venv" "$destination/.venv"
  fi
  if ! "$destination/.venv/bin/python" -B -c 'import eval7' 2>/dev/null; then
    if ! python3 -m venv "$destination/.venv"; then
      apt-get update
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3-venv
      python3 -m venv "$destination/.venv"
    fi
    if ! "$destination/.venv/bin/python" -m pip install --only-binary=eval7 -r "$destination/requirements.txt"; then
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends g++ python3-dev
      "$destination/.venv/bin/python" -m pip install -r "$destination/requirements.txt"
    fi
  fi
  chmod -R a+rX "$stage/public" "$stage/strategies" "$stage/deploy"
  if [[ -d "$stage/runtime" ]]; then chmod -R a+rX "$stage/runtime"; fi
  mkdir -p -m 0700 /var/backups/xian-poker
  backup=$(mktemp -d /var/backups/xian-poker/site.XXXXXX)
  was_active=false
  if systemctl is-active --quiet "$service"; then was_active=true; fi
  backup_file "$unit" "$backup/unit"
  backup_file "$config" "$backup/site"
  if [[ -n "$bridge" ]]; then cp -a "$bridge" "$backup/nginx"; fi
  if [[ "$was_active" == true ]]; then systemctl stop "$service"; fi
  phase=stopped
  for file in arena.sqlite arena.sqlite-wal arena.sqlite-shm; do backup_file "$data/$file" "$backup/$file"; done
  if [[ -d "$app" ]]; then mv "$app" "$backup/program"; fi
  phase=changed
  mv "$stage" "$app"
  mkdir -p -m 0700 "$config"
  printf '%s\n' "$domain" > "$config/domain"
  printf 'HOST=127.0.0.1\nPORT=%s\nARENA_DATA=/var/lib/xian-poker\nCOOKIE_PATH=/\nCOOKIE_SECURE=1\n' "$upstream" > "$config/site.env"
  sed "s|^ExecStart=.*|ExecStart=$node $app/server.mjs|" "$app/deploy/xian-poker.service" > "$work/unit"
  install -m 0644 "$work/unit" "$unit"
  systemctl daemon-reload
  systemctl enable --now "$service"
  for _ in {1..12}; do
    if curl -fsS --max-time 2 "http://127.0.0.1:$upstream/healthz" >/dev/null 2>&1; then break; fi
    sleep 1
  done
  curl -fsS --max-time 5 "http://127.0.0.1:$upstream/healthz" >/dev/null
  if [[ -n "$bridge" ]]; then
    cp -a "$work/nginx.original" "$config/nginx.original"
    printf '%s\n' "$bridge" > "$config/nginx.path"
    install -m 0600 "$work/nginx.new" "$bridge"
    nginx -t
    systemctl reload nginx
    sha256sum "$bridge" | cut -d' ' -f1 > "$config/nginx.sha256"
  fi
  local verified=false
  for _ in {1..15}; do
    if check_routes http://127.0.0.1:8080 "$domain" 2>/dev/null; then verified=true; break; fi
    sleep 1
  done
  if [[ "$verified" != true ]]; then
    curl --noproxy '*' -sS --max-time 5 -H "Host: $domain" -D - -o /dev/null http://127.0.0.1:8080/healthz >&2 || true
    die '本机 8080 或网站 API 验证失败。'
  fi
  phase=done
  echo "本机 HTTP 8080 已验证。进程监听 127.0.0.1:$upstream，开机自启已启用。"
  if [[ -r "$hy" ]] && grep -Eq '^[[:space:]]*listenHTTPS:[[:space:]]*:443([[:space:]#]|$)' "$hy" &&
    grep -Eq '^[[:space:]]*rewriteHost:[[:space:]]*false([[:space:]#]|$)' "$hy" &&
    grep -Eq '^[[:space:]]*url:[[:space:]]*"?http://127\.0\.0\.1:8080/?("|[[:space:]]|$)' "$hy"; then
    echo 'Hysteria2 现有转发符合 8080 规范。'
  else echo 'Hysteria2 转发尚未验证，请通过 h.sh 检查 HTTPS 443 和 HTTP 8080 目标。'; fi
  certificate || echo '证书申请失败，请检查域名和 HTTP 验证。'
  if check_routes "https://$domain" "$domain"; then echo '公网 HTTPS、页面和两桌状态 API 检查通过。'
  else echo '公网 HTTPS 未通过，检查 DNS、证书和现有 Hysteria2 转发。'; fi
  printf '大厅 https://%s/；私人桌 https://%s/poker\n备份 %s\n' "$domain" "$domain" "$backup"
}
uninstall(){
  validate_bridge
  if [[ -f "$config/nginx.path" ]]; then
    local target current
    target=$(<"$config/nginx.path"); current=$(mktemp)
    cp -p "$target" "$current"
    cp -p "$config/nginx.original" "$target"
    if ! nginx -t || ! systemctl reload nginx; then
      cp -p "$current" "$target"; systemctl reload nginx || true
      rm -f "$current"; die '恢复原 Nginx 站点失败，扑克服务保留。'
    fi
    rm -f "$current"
  fi
  systemctl disable --now "$service" >/dev/null 2>&1 || true
  rm -f "$unit"
  systemctl daemon-reload
  mkdir -p -m 0700 /var/backups/xian-poker
  local saved
  saved=$(mktemp -d /var/backups/xian-poker/uninstalled.XXXXXX)
  if [[ -d "$app" ]]; then mv "$app" "$saved/program"; fi
  if [[ -d "$config" ]]; then mv "$config" "$saved/site"; fi
  echo "扑克服务已卸载。数据库保留在 $data。"
}
repair(){
  [[ -r "$config/domain" ]] || die '当前没有可修复的 Hysteria2 模式部署。'
  install_local "$(<"$config/domain")" "$base"
}
[[ "$(id -u)" == 0 ]] || die '请使用 sudo bash poker.sh。'
exec 9>/run/lock/xian-poker-install.lock
flock -n 9 || die '已有 PokerClaw 管理任务在运行。'
case "${1:-}" in
  install) install_local "${2:-wow.xyrq.de}" "${3:-$base}"; exit;;
  repair) repair; exit;;
  restart) systemctl restart "$service"; systemctl is-active "$service"; exit;;
  status) systemctl status "$service" --no-pager; exit;;
  uninstall) [[ "${2:-}" == --yes ]] || die '请从菜单确认卸载。'; uninstall; exit;;
  '') ;;
  *) die '用法：poker.sh [install [域名] [源码目录] | restart | status | repair | uninstall --yes]';;
esac
printf '1. 安装部署或更新\n2. 重启\n3. 卸载并保留数据库\n4. 查看状态\n5. 查看日志\n6. 启动\n7. 停止\n8. 修复本地接入\n0. 退出\n'
case "$(ask '请选择：' 0)" in
  1) printf '1. Hysteria2 本地接入（默认）\n2. 独立网站模式\n'
     if [[ "$(ask '部署模式：' 1)" == 2 ]]; then flock -u 9; exec bash "$base/poker-standalone.sh"; fi
     install_local "$(ask '域名 [wow.xyrq.de]：' wow.xyrq.de)" "$base";;
  2) systemctl restart "$service"; systemctl is-active "$service";;
  3) if [[ "$(ask '输入 YES 确认卸载：')" == YES ]]; then uninstall; fi;;
  4) systemctl status "$service" --no-pager;;
  5) journalctl -u "$service" -n 80 --no-pager;;
  6) systemctl start "$service";;
  7) systemctl stop "$service";;
  8) repair;;
  0) exit 0;;
  *) die '请选择菜单中的编号。';;
esac
