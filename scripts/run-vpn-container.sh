#!/usr/bin/env bash
# 启动（或重建）VPN 客户端容器，并对外暴露一个本机 SOCKS5 端口。
#
# 配置来自环境变量，避免把密码、镜像地址硬编码进脚本：
#   VPN_IMAGE            必填，容器镜像，例如 ghcr.io/<owner>/<image>:<tag>
#   VPN_VNC_PASSWORD     必填，VNC 密码（建议 8 位以内随机值）
#   VPN_VOLUME           可选，保存登录状态的卷名，默认 vpn-data
#   VPN_NAME             可选，容器名，默认 vpn
#
# 用法： VPN_IMAGE=... VPN_VNC_PASSWORD=... ./run-vpn-container.sh
set -euo pipefail

: "${VPN_IMAGE:?请设置 VPN_IMAGE}"
: "${VPN_VNC_PASSWORD:?请设置 VPN_VNC_PASSWORD}"

NAME="${VPN_NAME:-vpn}"
VOLUME="${VPN_VOLUME:-vpn-data}"

if docker container inspect "$NAME" >/dev/null 2>&1; then
  echo "容器 $NAME 已存在。重建会保留卷 $VOLUME 里的登录状态。"
  read -r -p "继续重建？[y/N] " reply
  [[ "$reply" =~ ^[Yy]$ ]] || { echo "已取消"; exit 1; }
  docker rm -f "$NAME" >/dev/null
fi

# 所有端口都只绑 127.0.0.1：这些端口没有认证，
# 一旦对局域网开放，等于把内网入口挂到公网上。
docker run -d \
  --name "$NAME" \
  --restart unless-stopped \
  --device /dev/net/tun \
  --cap-add NET_ADMIN \
  --sysctl net.ipv4.conf.default.route_localnet=1 \
  --env PASSWORD="$VPN_VNC_PASSWORD" \
  --env USE_NOVNC=1 \
  --mount "type=volume,source=$VOLUME,target=/root" \
  --publish 127.0.0.1:5901:5901 \
  --publish 127.0.0.1:18080:8080 \
  --publish 127.0.0.1:1080:1080 \
  --publish 127.0.0.1:8888:8888 \
  "$VPN_IMAGE" >/dev/null

sleep 5
docker inspect "$NAME" --format '状态: {{.State.Status}}'

cat <<EOF

下一步：
  1. 浏览器打开 http://127.0.0.1:18080/ ，点 Connect，输入 VNC 密码
  2. 在远程桌面里完成客户端登录
  3. 确认隧道已建立（路由条数应达到几百条）：
       docker exec $NAME sh -c 'ip route show table all | grep -c "dev <tun>"'
  4. 把 Clash 客户端的内网域名指向 127.0.0.1:1080

内网访问突然全挂时，先清代理服务的解析缓存：
  docker exec $NAME sh -c 'kill -HUP \$(pgrep -x danted | head -1)'
EOF