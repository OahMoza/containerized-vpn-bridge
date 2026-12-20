#!/bin/sh
# 启动 Windows 侧的 easy-novnc（浏览器版远程桌面），指向 aTrust 容器的 VNC 端口。
#
# 为什么放在 WSL 里跑：aTrust 容器是 Linux 的，桌面走 VNC（5901），
# 而容器镜像里没有 noVNC —— 宿主这边用 easy-novnc 把 VNC 转成网页。
# WSL 可以直接调起 Windows 的可执行文件（WSL interop），省掉一层中转。
#
# 注意：本脚本不下载任何东西，只启动本机已安装的 easy-novnc。
#       （用 .ps1 写同样的逻辑会被部分安全软件误判成下载器并删掉，
#        所以这里统一用 sh。）
#
# 用法（在 WSL 里）：
#   ./scripts/start-novnc.sh
#   ./scripts/start-novnc.sh -p 18080 -v 5901
set -eu

PORT=18080
VNC_PORT=5901
VNC_HOST=127.0.0.1

while [ $# -gt 0 ]; do
  case "$1" in
    -p|--port) PORT="$2"; shift 2 ;;
    -v|--vnc-port) VNC_PORT="$2"; shift 2 ;;
    -H|--vnc-host) VNC_HOST="$2"; shift 2 ;;
    *) echo "未知参数：$1" >&2; exit 1 ;;
  esac
done

# 找 easy-novnc（Windows 用户目录下的 AppData\Local）
EXE=""
for cand in /mnt/c/Users/*/AppData/Local/atrust-novnc/easy-novnc.exe; do
  if [ -f "$cand" ]; then EXE="$cand"; break; fi
done
if [ -z "$EXE" ]; then
  echo "找不到 easy-novnc（/mnt/c/Users/*/AppData/Local/atrust-novnc/easy-novnc.exe）" >&2
  echo "请先安装它，或用其他 VNC 客户端直连 127.0.0.1:$VNC_PORT" >&2
  exit 1
fi

# 已经在跑就别重复启动
if tasklist.exe 2>/dev/null | grep -qi easy-novnc; then
  echo "easy-novnc 已在运行，地址 http://127.0.0.1:$PORT/"
  exit 0
fi

nohup "$EXE" \
  -a "127.0.0.1:$PORT" \
  -h "$VNC_HOST" \
  -p "$VNC_PORT" \
  --basic-ui \
  --novnc-params "autoconnect=1,resize=scale" \
  >/dev/null 2>&1 &

sleep 2
echo "noVNC 已启动：http://127.0.0.1:$PORT/  (VNC → $VNC_HOST:$VNC_PORT)"
echo "也可以直接用容器域名： http://atrust.kiri.local/ （容器 80 端口上的跳转页）"
