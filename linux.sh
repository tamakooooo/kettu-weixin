#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077
cd -- "$(dirname -- "$0")"
root="$PWD"
port=${WEIXIN_PORT:-8787}
export WEIXIN_PORT="$port"
[[ $port =~ ^87(8[7-9]|9[0-9])$ ]] || { echo '端口范围 8787–8799' >&2; exit 1; }
unit="kettu-weixin-$port.service"
config="${XDG_CONFIG_HOME:-$HOME/.config}"
unitfile="$config/systemd/user/$unit"
secret="$config/kettu-weixin/$port.cred"
state="${XDG_STATE_HOME:-$HOME/.local/state}"
export XDG_STATE_HOME="$state"
check_node() {
  node -e 'const major=Number(process.versions.node.split(".")[0]);if(major<24){console.error("需要 Node.js 24 或更高版本");process.exit(1)}'
}
# Use the Node runtime bundled with the active Kettu release when the system Node is too old.
if ! check_node >/dev/null 2>&1 && command -v kettu >/dev/null; then
  kettu_path=$(readlink -f "$(command -v kettu)")
  runtime=$(dirname "$(dirname "$kettu_path")")/node/bin
  if [[ -x "$runtime/node" ]]; then export PATH="$runtime:$PATH"; fi
fi
if [[ ${1:-check} != check && $(uname -s) != Linux ]]; then
  echo '此入口只用于 Linux' >&2
  exit 1
fi
case "${1:-check}" in
  check)
    uname -sm
    command -v node
    node -v
    check_node
    browser=""
    for app in npm kettu systemctl systemd-creds google-chrome chromium chromium-browser fc-match; do
      if command -v "$app" >/dev/null; then
        command -v "$app"
        case "$app" in google-chrome|chromium|chromium-browser) browser="$app";; esac
      fi
    done
    if [[ -z "${WEIXIN_CHROMIUM:-}" && -z "$browser" ]]; then
      echo '转图浏览器: 未找到（可选，转图会回退文字）'
    fi
    if command -v systemctl >/dev/null; then
      systemctl --version | sed -n '1p'
      if systemctl --user show --property=Version >/dev/null 2>&1; then
        echo 'systemd 用户会话可用'
      else
        echo 'systemd 用户会话不可用（可用前台或 tmux）'
      fi
    fi
    if command -v fc-match >/dev/null; then fc-match ':lang=zh-cn'; fi
    if [[ -d bridge/node_modules/qrcode ]]; then
      node --input-type=module -e 'await import("./bridge/start.mjs"); console.log("桥接模块可加载")'
    else echo '请先执行 ./linux.sh install'; fi
    exit 0;;
  install)
    check_node
    cd bridge
    exec npm ci --omit=dev --omit=optional --ignore-scripts --no-fund --no-audit;;
  disable)
    [[ -f $unitfile ]] && grep -q '^# kettu-weixin managed$' "$unitfile" || { echo "未找到本脚本管理的服务"; exit 1; }
    systemctl --user disable --now "$unit"
    unlink "$unitfile"
    systemctl --user daemon-reload
    echo '已停用，保留加密凭据和状态'; exit 0;;
  start|setup|login|enable) ;;
  *) echo '用法 ./linux.sh check|install|setup|start|login|enable|disable' >&2; exit 2;;
esac
check_node
[[ -t 0 && -t 1 ]] || { echo '请在本人终端操作，不要将输出重定向到日志' >&2; exit 1; }
if [[ $1 == enable ]]; then
  [[ ! -e $unitfile ]] || { echo "已有 $unitfile，请先检查或停用"; exit 1; }
  systemctl --user show --property=Version >/dev/null
  systemd-creds --help | grep -- '--user' >/dev/null || { echo '当前 systemd-creds 缺少 --user。请使用前台模式。'; exit 1; }
fi
unset pass
IFS= read -r -s -p '本机解锁口令（首次自定，至少 16 个字符，每次保持一致） ' pass
printf '\n'
[[ ${#pass} -ge 16 ]] || { echo '口令过短'; exit 1; }
unlock() {
  WEIXIN_UNLOCK_FD=3 node bridge/server.mjs "$@" 3< <(printf '%s' "$pass")
}
case "$1" in
  setup) unlock --setup;;
  start) unlock;;
  login) unlock --login;;
  enable)
    unlock --background --check-storage
    mkdir -p -- "$config/systemd/user" "$config/kettu-weixin"
    nodepath=$(command -v node)
    for value in "$root" "$secret" "$state" "$nodepath" "${WEIXIN_CHROMIUM:-}"; do
      [[ $value != *['"$%']* && $value != *$'\n'* && $value != *'\'* ]] || { echo '路径含不支持的特殊字符'; exit 1; }
    done
    tmp=$(mktemp -d "$config/kettu-weixin/.init.XXXXXXXX")
    trap 'if [[ -f "$tmp/key" ]]; then unlink "$tmp/key"; fi; rmdir "$tmp"' EXIT
    printf '%s' "$pass" | systemd-creds encrypt --user --name=weixin-key - "$tmp/key"
    unset pass
    mv -- "$tmp/key" "$secret"
    set -o noclobber
    cat > "$unitfile" <<EOF
# kettu-weixin managed
[Unit]
Description=Kettu Weixin bridge $port

[Service]
Type=simple
ExecStart="$nodepath" "$root/bridge/server.mjs" --background
Environment=WEIXIN_PORT=$port
Environment="XDG_STATE_HOME=$state"
Environment="WEIXIN_CHROMIUM=${WEIXIN_CHROMIUM:-}"
LoadCredentialEncrypted="weixin-key:$secret"
UMask=0077
Restart=on-failure
RestartSec=20
NoNewPrivileges=true

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now "$unit"
    systemctl --user is-active "$unit";;
esac
