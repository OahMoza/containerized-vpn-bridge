#!/bin/sh
# 在 aTrust 容器里启动客户端图形界面。
#
# 容器镜像里没有做自启动（aTrust 是 GUI 程序，重启容器后需要重新拉起）。
# 日常用法：容器起来后跑一次这个脚本，然后去 noVNC 里登录。
#
# 用法：
#   ./scripts/start-atrust-client.sh [容器名]
#   ./scripts/start-atrust-client.sh atrust
#
# 用 POSIX sh 写：kiri 发行版没有 bash，只有 busybox sh。
set -eu

NAME="${1:-atrust}"

if ! docker container inspect "$NAME" >/dev/null 2>&1; then
  echo "容器 $NAME 不存在" >&2; exit 1
fi

# 已经在跑就别重复拉起（aTrust 托盘是单例，重复启动会打架）
# 注意：必须用 pgrep -x 精确匹配进程名。用 -f 的话，
# 这条命令自己的命令行里就含 "aTrustTray"，会自己匹配自己 → 假阳性。
if docker exec "$NAME" sh -c "pgrep -x aTrustTray >/dev/null 2>&1"; then
  echo "aTrust 托盘已经在运行了。"
else
  # DISPLAY / XAUTHORITY 要指向容器里那个 tigervnc 会话
  docker exec -d -e DISPLAY=:1 -e XAUTHORITY=/root/.Xauthority "$NAME" \
    sh -lc "/usr/local/bin/atrust-launcher > /tmp/atrust-launch.log 2>&1"
  sleep 6
fi

echo "--- aTrust 进程 ---"
docker exec "$NAME" sh -c "ps aux | grep -iE 'aTrust|sangfor' | grep -v grep | head -10"

echo
echo "--- 隧道接口 / 路由条数 ---"
docker exec "$NAME" sh -c "ip -o link show | grep -E 'utun|tun' || echo '(还没有隧道接口，说明还没登录)'"
docker exec "$NAME" sh -c "echo 路由条数: \$(ip route show table all | grep -cE 'dev (utun|tun|tap)')"

echo
echo "现在去 noVNC 里登录："
echo "  1. 浏览器打开 http://127.0.0.1:18080/"
echo "  2. 点 Connect，输入 VNC 密码"
echo "  3. 填公司域名 → 账号密码（可能有短信/动态口令）→ 登录"
