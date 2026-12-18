#!/bin/sh
# 检查 aTrust 容器里的隧道是不是真的建立了。
#
# 判定标准（本仓库最容易被误判的一点）：
#   - 客户端进程在 ≠ 隧道建立。登录过期、认证没过时进程照样在跑。
#   - 以路由表条数为准：内网网段有几百条路由 = 隧道通了；个位数 = 没连上。
#
# 用法：
#   ./scripts/check-atrust-tunnel.sh [容器名] [探测地址]
#   ./scripts/check-atrust-tunnel.sh atrust <internal_dns>
#
# 用 POSIX sh 写：kiri 发行版没有 bash，只有 busybox sh。
set -u

NAME="${1:-atrust}"
PROBE="${2:-}"

echo "=== 容器 $NAME ==="
docker inspect "$NAME" --format '状态: {{.State.Status}}' 2>/dev/null || {
  echo "容器不存在或未运行"; exit 1; }

echo
echo "--- 隧道接口 ---"
docker exec "$NAME" sh -c "ip -o link show | grep -E 'utun|tun[0-9]|tap[0-9]' || echo '(没有 utun/tun 接口，说明还没登录)'" 2>&1

echo
echo "--- 路由条数（关键指标）---"
COUNT=$(docker exec "$NAME" sh -c "ip route show table all | grep -cE 'dev (utun|tun|tap)'" 2>/dev/null | tr -d '\r')
echo "隧道相关路由: ${COUNT:-0} 条"
if [ "${COUNT:-0}" -lt 10 ] 2>/dev/null; then
  echo "  → 个位数 = 隧道没建立。检查 aTrust 是否登录成功（登录过期/认证失败时进程也在）。"
else
  echo "  → 看起来隧道已建立。"
fi

echo
echo "--- 客户端进程 ---"
docker exec "$NAME" sh -c "ps aux | grep -iE 'atrust|sangfor' | grep -v grep" 2>&1 || echo "(没找到 aTrust 进程)"

echo
echo "--- 代理端口 ---"
docker exec "$NAME" sh -c "ss -lntp 2>/dev/null | grep -E ':1080|:8888|:5901|:54631' || netstat -lnt 2>/dev/null | grep -E ':1080|:8888|:5901|:54631'" 2>&1

echo
echo "--- 容器 DNS ---"
docker exec "$NAME" sh -c "cat /etc/resolv.conf" 2>&1

if [ -n "$PROBE" ]; then
  echo
  echo "--- 容器内直连 $PROBE ---"
  docker exec "$NAME" sh -c "ping -c 3 -W 2 $PROBE" 2>&1 | tail -4
fi

echo
echo "--- 从宿主机经容器 SOCKS5 出口探测 ---"
if ! command -v curl >/dev/null 2>&1; then
  echo "(本机没有 curl，跳过。Windows 上可用：curl.exe --socks5-hostname 127.0.0.1:1080 https://www.baidu.com/)"
else
  curl -q --noproxy '' --socks5-hostname 127.0.0.1:1080 \
       --connect-timeout 8 --max-time 20 -sS -o /dev/null \
       -w '外网: %{http_code}\n' https://www.baidu.com/ 2>&1
  if [ -n "$PROBE" ]; then
    curl -q --noproxy '' --socks5-hostname 127.0.0.1:1080 \
         --connect-timeout 8 --max-time 20 -sS -o /dev/null \
         -w "内网 ${PROBE}: %{http_code}\n" "https://${PROBE}/" 2>&1
  fi
fi
