#!/usr/bin/env bash
# 验收脚本：对同一个内网地址，分别走 Clash 系统代理与容器 SOCKS5，对照结果。
# 判定标准见 README 第 6 节。
#
# 用法：
#   ./check-both-paths.sh https://gitlab.corp.internal/
#   ./check-both-paths.sh https://a.corp.internal/ https://b.test.internal/
#
# 环境变量：
#   CLASH_PROXY   默认 http://127.0.0.1:7890
#   SOCKS5        默认 127.0.0.1:1080
set -uo pipefail

CLASH_PROXY="${CLASH_PROXY:-http://127.0.0.1:7890}"
SOCKS5="${SOCKS5:-127.0.0.1:1080}"

probe() {
  # $1=代理参数  $2=URL
  curl -q --noproxy '' $1 \
    --connect-timeout 8 --max-time 20 \
    -sS -k -o /dev/null -w '%{http_code}' "$2" 2>/dev/null || echo "ERR"
}

verdict() {
  # $1=Clash 状态  $2=SOCKS5 状态
  case "$1:$2" in
    ERR:ERR)                 echo "站点或隧道本身不通，与分流无关" ;;
    ERR:2*|ERR:3*)           echo "Clash 侧解析/规则问题 → 查 hosts、fake-ip-filter、规则顺序" ;;
    2*:ERR|3*:ERR)           echo "规则命中但隧道不通 → 查 VPN 登录状态、代理服务解析缓存" ;;
    *:*)                     echo "正常" ;;
  esac
}

rc=0
for url in "$@"; do
  a=$(probe "--proxy $CLASH_PROXY" "$url")
  b=$(probe "--socks5-hostname $SOCKS5" "$url")
  printf '%-60s Clash=%-4s SOCKS5=%-4s %s\n' "$url" "$a" "$b" "$(verdict "$a" "$b")"
  case "$a" in 2*|3*) ;; *) rc=1 ;; esac
done
exit $rc