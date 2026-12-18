#!/bin/sh
# 启动（或重建）aTrust 客户端容器。
#
# 本脚本按当前实际运行的容器参数复现（镜像 atrust-ubuntu:chromium）：
#   - 镜像自带 start.sh：拉起 dante(1080) / tinyproxy(8888) / tigervnc(5901) / chromium
#   - aTrust 客户端装在 /usr/share/sangfor/aTrust，启动器 /usr/local/bin/atrust-launcher
#   - 登录态落在 /usr/share/sangfor/.aTrust 与 /root/.aTrust
#
# 端口契约（与上层分流客户端对接的唯一接口，务必保持不变）：
#   127.0.0.1:1080  SOCKS5   ← 上层分流客户端把它注册成一个 socks5 节点
#   127.0.0.1:8888  HTTP     ← 备用出口
#   127.0.0.1:5901  VNC      ← 远程桌面（Windows 端 easy-novnc 转发到它）
#
# 环境变量：
#   ATRUST_IMAGE      镜像名，默认 atrust-ubuntu:chromium
#   ATRUST_PASSWORD VNC 密码，默认 atrust
#   ATRUST_VOLUME     持久化卷，默认 atrust-data
#   ATRUST_NAME       容器名，默认 atrust
#
# 用 POSIX sh 写：kiri 发行版没有 bash，只有 busybox sh。
set -eu

IMAGE="${ATRUN_IMAGE:-atrust-ubuntu:chromium}"
PASSWORD="${ATRUN_PASSWORD:-atrust}"
VOLUME="${ATRUN_VOLUME:-atrust-data}"
NAME="${ATRUN_NAME:-atrust}"

if docker container inspect "$NAME" >/dev/null 2>&1; then
  echo "容器 $NAME 已存在。重建会保留卷 $VOLUME 里的登录状态。"
  printf "继续重建？[y/N] "
  read -r reply || reply=""
  case "$reply" in
    [Yy]*) ;;
    *) echo "已取消"; exit 1 ;;
  esac
  docker rm -f "$NAME" >/dev/null
fi

# 所有端口都只绑 127.0.0.1。
# 这几个端口没有任何认证，写成 -p 1080:1080 等于给局域网开一个无密码的内网入口。
docker run -d \
  --name "$NAME" \
  --restart unless-stopped \
  --device /dev/net/tun \
  --cap-add NET_ADMIN \
  --sysctl net.ipv4.conf.default.route_localnet=1 \
  --dns <internal_dns> \
  --dns 223.5.5.5 \
  --env PASSWORD="$PASSWORD" \
  --env PING_INTERVAL=1800 \
  --env CHROMIUM=1 \
  --env URLWIN=1 \
  --mount "type=volume,source=$VOLUME,target=/root" \
  --publish 127.0.0.1:1080:1080 \
  --publish 127.0.0.1:8888:8888 \
  --publish 127.0.0.1:5901:5901 \
  "$IMAGE" start.sh >/dev/null

sleep 5
docker inspect "$NAME" --format '状态: {{.State.Status}}'

cat <<EOF

下一步：
  1. 浏览器打开 http://127.0.0.1:18080/ （Windows 端 easy-novnc → 127.0.0.1:5901）
     点 Connect，输入 VNC 密码
  2. 在远程桌面里双击 aTrust 图标，填公司域名，完成登录
     容器里没有自启动 aTrust，也可以执行：
       ./scripts/start-atrust-client.sh $NAME
  3. 确认隧道真的建立了（路由条数要达到几百条，个位数说明没连上）：
       ./scripts/check-atrust-tunnel.sh $NAME
  4. 把上层分流客户端的内网域名指向 127.0.0.1:1080
       见 examples/ttcloud-atrust-override.example.js

DNS 说明：容器默认用宿主 DNS（172.17.0.1），而宿主 DNS 会被上层客户端的
fake-ip 污染 —— 容器拿到 198.18.x.x 的假地址，容器又没路由到那个段，必然连不上。
所以这里显式给了 --dns <internal_dns>（内网 DNS，经隧道可达）。
已有容器没带这个参数时，登录后补一条：
  docker exec -u root $NAME sh -c "printf 'nameserver <internal_dns>\\nnameserver 223.5.5.5\\n' > /etc/resolv.conf"

内网访问突然全挂、外网正常时，先清代理服务的解析缓存：
  docker exec $NAME sh -c 'kill -HUP \$(pgrep -x danted | head -1)'
EOF
