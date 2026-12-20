#!/bin/sh
# 让 <容器名>.kiri.local 直接可用。
#
# 背景：Kiri 的域名规则是 —— `http://<容器名>.kiri.local/` 把请求转到
# **容器内的 80 端口**。容器里没有 HTTP 服务时，Kiri 会返回 500。
# 我们的 aTrust 容器只监听 1080(SOCKS5) / 8888(HTTP代理) / 5901(VNC)，
# 没有任何网页服务，所以那个域名必然 500。
#
# 本脚本做一件事：在容器的 80 端口放一个跳转页，
# 指向宿主侧的 noVNC（浏览器版远程桌面）。
#
# 用法：
#   ./scripts/init-atrust-web.sh [容器名] [noVNC地址] [VNC密码]
#
#   容器名    默认 atrust
#   noVNC地址 默认 http://127.0.0.1:18080
#   VNC密码   默认从容器环境变量 PASSWORD 读取
set -eu

NAME="${1:-atrust}"
NOVNC="${2:-http://127.0.0.1:18080}"
PASS="${3:-}"

if ! docker container inspect "$NAME" >/dev/null 2>&1; then
  echo "容器 $NAME 不存在" >&2; exit 1
fi

# 没给密码就从容器环境变量里取
if [ -z "$PASS" ]; then
  PASS=$(docker exec "$NAME" printenv PASSWORD 2>/dev/null || true)
fi

HTML=$(mktemp)
cat > "$HTML" <<EOF
<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${NAME} · 远程桌面</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#0d1117;color:#e6edf3;
    font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
  .card{max-width:520px;padding:32px 36px;border:1px solid #30363d;border-radius:14px;background:#161b22}
  h1{margin:0 0 8px;font-size:20px}
  p{margin:6px 0;color:#8b949e}
  code{background:#21262d;border-radius:5px;padding:2px 6px;font-size:13px}
  a.btn{display:inline-block;margin-top:18px;padding:10px 18px;border-radius:8px;
    background:#238636;color:#fff;text-decoration:none;font-weight:600}
  a.btn:hover{background:#2ea043}
  .meta{margin-top:18px;padding-top:14px;border-top:1px solid #30363d;font-size:13px}
</style>
</head>
<body>
  <div class="card">
    <h1>${NAME} 远程桌面</h1>
    <p>这个域名由 Kiri 转发到容器的 80 端口，现在是一个跳转到 noVNC 的入口。</p>
    <p>正在跳转……如果没有自动跳转，点下面的按钮：</p>
    <a class="btn" id="go" href="${NOVNC}/vnc.html?path=vnc&autoconnect=1&resize=scale">打开远程桌面</a>
    <div class="meta">
      <p>noVNC 地址：<code>${NOVNC}</code></p>
      <p>如提示输入密码，用容器里的 VNC 密码（8 位以内）。</p>
      <p>如果这个页面一直跳不过去，说明宿主侧的 noVNC 没在跑，
         重新执行 <code>scripts/start-novnc.ps1</code> 即可。</p>
    </div>
  </div>
<script>location.replace(document.getElementById('go').href);</script>
</body>
</html>
EOF

docker exec -u root "$NAME" mkdir -p /var/www/kiri
docker cp "$HTML" "$NAME:/var/www/kiri/index.html" >/dev/null
rm -f "$HTML"

# 起一个静态服务监听 80（busybox 自带，不用装任何东西）
# 注意：这里必须用 pkill -x 精确匹配进程名。
# 用 -f 的话，命令行里就含 "httpd" 字样，会把自己（执行这条命令的 shell）一起杀掉。
docker exec -u root "$NAME" sh -c \
  "pkill -x httpd 2>/dev/null || true; sleep 1; \
   nohup busybox httpd -p 80 -h /var/www/kiri -f >/tmp/httpd.log 2>&1 & sleep 1"

sleep 1
if docker exec "$NAME" sh -c "ps aux | grep -q '[h]ttpd -p 80'"; then
  echo "容器 80 端口已就绪：http://${NAME}.kiri.local/"
  echo "跳转目标：${NOVNC}/vnc.html?path=vnc&autoconnect=1&resize=scale"
  echo "提示：这条链路要经过 Kiri 的转发，首次打开可能要好几秒；"
  echo "      直接用 ${NOVNC}/ 会快很多。"
else
  echo "启动失败，看容器内 /tmp/httpd.log" >&2
  exit 1
fi
