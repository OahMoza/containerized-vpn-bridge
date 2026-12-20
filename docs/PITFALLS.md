# 踩坑记录

这份文档记录的是实际部署时遇到过的故障，按「症状 → 容易误判成什么 → 真正的原因 → 怎么处理」排列。

排查顺序建议从第 1 条看起：**凡是"时好时坏"，先想到 DNS 和缓存。**

---

## 1. 内网域名解析出 `198.18.x.x`

**症状**

`nslookup` 内网域名，返回 `198.18.0.6` 之类的地址；用这个地址连接，直接失败。

**容易误判成**：内网 DNS 配错了，或者站点挂了。

**真正原因**：`fake-ip` 模式把内网域名也纳入了假地址池。

`fake-ip` 的设计是"所有域名都给假地址，出站时再真解析"。它没区分内外网。
容器里的 VPN 代理拿到假地址，当然连不上——它需要的是真实内网 IP。

**处理**

```js
config.dns["fake-ip-filter"].push("+.<internal_domain>");
config.dns["nameserver-policy"]["+.<internal_domain>"] = "<internal_dns>";
```

---

## 2. 按域名访问必挂，按 IP + Host 头却正常

**症状**

```
curl http://host.internal/path          → 连接被重置
curl http://10.x.x.x/path -H 'Host: host.internal'  → 200 OK
```

**容易误判成**：服务端的虚拟主机配置有问题，或者站点只认某些来源。

**真正原因**：`getaddrinfo` 的 IPv6 优先。

某些解析路径会把 IPv6 结果以 **IPv4-mapped** 形式返回（`::ffff:198.18.0.6`）。
`getaddrinfo` 默认 IPv6 优先，于是按域名访问时用的是那条假地址，
按 IP 访问则绕过了整个解析环节。

这个不对称极容易让人误判成"站点本身有问题"，因为它看起来像服务端行为。

**验证方法**

```bash
# 同时看两条记录
getent ahostsv4 <host>
getent ahostsv6 <host>
```

如果 v4 是真实地址、v6 是 `::ffff:198.18.x.x`，就是这个问题。

**处理**：同第 1 条，把域名移出 fake-ip 池。

---

## 3. 改了 DNS 配置，仍然不通

**症状**

已经把域名加进 `fake-ip-filter`，配置也确认加载了，但访问依然失败。

**容易误判成**：配置没生效、客户端有 bug。

**真正原因**：容器里的代理服务（本文镜像用 Dante）**缓存了解析结果**，仍用旧值。

Dante 是长驻进程，命中缓存就不会再查。

**处理**

```bash
docker exec <container> sh -c 'kill -HUP $(pgrep -x danted | head -1)'
```

**这条是本文最值得记住的一条命令。** 内网访问突然全挂、外网正常时，先跑它，再排查别的。

---

## 4. 在容器里写 `/etc/hosts` 没用

**症状**

在容器内加了 hosts 条目，容器里 `wget` 能通，但经 SOCKS5 转发依然失败。

**容易误判成**：hosts 没写进去，或者权限问题。

**真正原因**：Dante 链接的是 `libresolv`，**只读 `/etc/resolv.conf`，不读 `/etc/hosts`**。

hosts 只能救"容器内直接访问"这一条路径，救不了"经代理转发"。

**处理**

不要指望容器内的 hosts。要么改 DNS（真正的解析器），
要么在**上层分流客户端**里写 hosts——那才是真正生效的位置（见 README 第 4.2 节）。

---

## 5. 解析时好时坏，同一域名一会儿通一会儿不通

**症状**

同一个地址，连续请求几次，状态码在 200 和 502 之间跳。重启客户端后暂时好转。

**容易误判成**：网络不稳定、服务端限流。

**真正原因**：DNS 查询链路成环或抖动。

容器发出的 DNS 查询经 Docker 网桥到宿主机，宿主机默认路由在 TUN 手里，
查询被分流客户端劫持；客户端再按 `nameserver-policy` 去查内网 DNS，
而那个查询同样要过 TUN。

链路一旦不闭环，就表现为随机超时。

**处理**

**写死地址，绕开整条 DNS 链路**：

```js
config.hosts["+.<internal_domain>"] = "<internal_gateway_ip>";
```

这是整套方案里最稳的一层。DNS 走不通但地址能通的场景，都该先想这一招。

---

## 6. 并发验收时大面积失败

**症状**

同时发十几个请求，一半以上超时；逐个测却全部正常。

**容易误判成**：配置坏了、规则写错了。

**真正原因**：单容器单代理，连接数有限；刚重启时尤其明显。

**处理**

**验收一律串行或低并发。** 并发测试的结果不能用来判断配置对错。

---

## 7. 重启客户端后，所有请求都超时（包括直连）

**症状**

重启分流客户端后，连普通外网都打不开。系统代理按钮看着没开。

**容易误判成**：配置被改坏了。

**真正原因**：某些客户端用"关闭窗口再启动"的方式重启时，会**顺手关掉系统代理**，
并且重启后核心不监听端口。

**处理**

等十几秒让它稳定，然后在界面里手动点一次"连接"。
确认两点：系统代理开关是开的、代理端口在监听。

```bash
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<port>/ping
```

---

## 8. 内网规则配了，但流量被泛域名直连规则吃掉

**症状**

内网域名明明加了 `CorpVPN` 规则，实际却走了直连，访问失败。

**容易误判成**：规则没生效。

**真正原因**：**规则顺序**。

分流客户端从上往下匹配。如果存在父子域名关系
（例如 `a.corp.internal` 与 `internal`），
把泛域名直连规则放在前面，它会把内网域名先吃掉。

**处理**

内网规则必须排在泛域名直连规则之前。改完检查**最终生效**的配置，不是只看脚本保存成功。

---

## 9. 容器重建后要重新登录

**症状**

重建容器后，VPN 客户端进程起来了，但路由表只有几条，隧道没建。

**容易误判成**：客户端坏了。

**真正原因**：登录状态没持久化，或者持久化卷没挂上。

**处理**

- 挂载卷保存状态：`--mount type=volume,source=<vol>,target=/root`
- 重建后打开 noVNC 重新登录一次
- 用路由条数验证隧道是否真的建立（几百条才算建立，个位数说明没连上）

```bash
docker exec <container> sh -c 'ip route show table all | grep -c "dev utun0"'
```

---

## 10. 隧道进程在，但路由只有个位数

**症状**

`ps` 能看到客户端进程，但内网访问全失败。

**容易误判成**：进程在就是连上了。

**真正原因**：进程活着 ≠ 隧道建立。登录过期、认证未完成时，
进程照样在跑，但拿不到路由。

**处理**：以**路由表条数**为准，不以进程为准。

---

## 11. hosts 写死了，域名还是走了假地址

**症状**

`hosts` 里明明写好了内网地址，浏览器访问还是拿不到那个 IP。

**容易误判成**：hosts 语法写错了，或者 `use-hosts` 没开。

**真正原因**：**键的写法**。mihomo 内核的 `hosts` 支持

- 完整主机名：`"oa.corp.internal": "10.0.0.1"`
- 域名及其所有子域：`"+.corp.internal": "10.0.0.1"`

但**不支持** `"*.corp.internal"` 这种星号写法 —— 它会被当成一个字面域名，永远匹配不上。
而 `"+.corp.internal"` 在 `fake-ip-filter` / `nameserver-policy` 里又是合法的，
所以很容易把两处的写法混用。

**实测对照**（同一份配置，只改 hosts 的键）：

| 键 | 结果 |
|---|---|
| 无 hosts | 拿到 fake-ip `198.18.x.x` |
| `"<host>.<internal_test_domain>"` | 命中 → 真实 IP |
| `"+.sit.<internal_test_domain>"` | 命中 → 真实 IP |
| `"*.sit.<internal_test_domain>"` | **不命中** → fake-ip |

**处理**：`hosts` 一律写 `"+.域名"` 或完整主机名，别写 `"*.域名"`。

> 顺带一提：`/dns/query` 这类调试接口走的是 DNS 服务器那条路，
> **不经过 hosts**。验证 hosts 是否生效，要看连接实际打到了哪个 IP，
> 而不是看 DNS 查询返回什么。

---

## 12. 覆写脚本配好了，运行时配置里却查无此物

**症状**

在客户端里选了覆写脚本、数据库里也确认绑定正确，
但最终生效的配置文件里既没有脚本加的节点，也没有脚本加的规则。

**容易误判成**：脚本写错了，或者客户端有 bug。

**真正原因**：**配置没有重新生成**。客户端只在特定时机（启动核心、更新订阅、
手动应用）才把「订阅 + 覆写」渲染成运行时配置。选完脚本不等于配置已经重建。

**处理**

```powershell
# 看运行时配置里到底有没有脚本的痕迹
rg -A3 'hosts:' "$env:APPDATA\<客户端目录>\config.yaml"
rg '<脚本里定义的节点名>' "$env:APPDATA\<客户端目录>\config.yaml"
```

没有 → 退出客户端重开（或重新应用配置），再查一次。
**不要只看"脚本保存成功"，也不要看数据库里的绑定——那只是意图，不是结果。**

---

## 13. 容器里的域名解析被宿主的假地址污染

**症状**

容器内的代理服务能连外网，但解析内网域名时拿到 `198.18.x.x`，
连过去直接握手失败。用 IP + Host 头访问同一个站点却正常。

**容易误判成**：隧道没建好，或者站点挂了。

**真正原因**：容器默认 `nameserver 172.17.0.1`（Docker 内嵌 DNS），
查询转给宿主；而宿主开着分流客户端的 TUN + `dns-hijack: any:53`，
**容器里的 DNS 查询同样被 fake-ip 处理**。容器拿到假地址，
容器里又没有到 `198.18.0.0/16` 的路由，必然连不上。

**怎么确认真凶**：看客户端自己的 DNS 日志（aTrust 在
`/root/.aTrust/logs/xtunnel/dnsproxyAccess.log`），长这样：

```json
{"type":"dns response","domain":"vpn.example.cn","answers":["vpn.example.cn. 1 IN A 198.18.0.4"],
 "ds":{"type":"outer@172.17.0.1:53"}}
```

`outer@172.17.0.1:53` 就是"我转给宿主，宿主给了我一个假地址"。

**处理**

```bash
# ① 让容器用自己的 DNS（内网 DNS 经隧道可达）
docker exec -u root <container> sh -c \
  "printf 'nameserver <内网DNS>\nnameserver 223.5.5.5\n' > /etc/resolv.conf"

# ② 清代理服务的缓存，否则它还拿着旧假地址
docker exec <container> sh -c 'kill -HUP $(pgrep -x danted | head -1)'
```

想一劳永逸就在 `docker run` 时加 `--dns <内网DNS>`。

**另一条正路**：让上层分流客户端的 `hosts` 写死内网地址。
上层自己解析出 IP 再交给 SOCKS5，容器**压根不需要解析域名**，
污染自然绕开。这也是 hosts 那层为什么不能省。

---

## 14. `http://<容器名>.kiri.local/` 返回 500

**症状**

用容器运行时（Kiri）自动分配的域名访问容器里的服务，浏览器报 500；
或者根本不知道该填哪个端口。

**容易误判成**：域名写错了，或者端口映射没配对。

**真正原因**：**域名本身是对的**，错的是"容器里没有能被它访问的 HTTP 服务"。

Kiri 的规则实测是：`<容器名>.kiri.local` → **容器内的 80 端口**
（响应头里能看到 `Via: ... tinyproxy`，说明转发链路是
`Kiri → 容器内 tinyproxy → 容器 80`）。

我们的 aTrust 容器只监听 1080(SOCKS5) / 8888(HTTP代理) / 5901(VNC) / 20000，
**一个网页服务都没有** → Kiri 转发过去没有 HTTP 可回 → 500。

**处理**

在容器的 80 端口放一个页面（跳转到 noVNC 之类）：

```sh
# busybox 自带 httpd，不用装任何东西
docker exec -u root <container> mkdir -p /var/www/kiri
docker cp ./index.html <container>:/var/www/kiri/index.html
docker exec -u root <container> sh -c \
  "nohup busybox httpd -p 80 -h /var/www/kiri -f >/tmp/httpd.log 2>&1 &"
```

**注意**：这条链路慢（实测 7–9 秒），因为绕了 Kiri → tinyproxy → 80。
能用，但日常还是直连宿主上的 noVNC 端口快得多。

---

## 15. 容器重启后，客户端没起来 / 隧道是断的

**症状**

机器重启或容器运行时重启之后，容器 `Up` 但：
隧道路由只有个位数、桌面里没有客户端窗口、noVNC 里黑屏。

**容易误判成**：客户端坏了，要重装。

**真正原因**：**镜像没有做客户端自启动**。容器起来只跑代理和 VNC，
GUI 客户端要人手动拉起。

**处理**

```bash
./scripts/start-atrust-client.sh <container>
```

脚本会拉起托盘并打印隧道状态。

**写这类脚本时的两个坑**（都踩过）：

1. `pgrep -f 'aTrustTray'` 会**匹配到自己**（执行这条命令的 shell 命令行里就有这个字符串），
   结果永远判定"已在运行"。用 `pgrep -x aTrustTray` 精确匹配进程名。
2. `pkill -f 'httpd -p 80'` 同理会**把自己杀掉**，命令直接中断。
   用 `pkill -x httpd`。

另外，GUI 客户端的登录态存在 `/usr/share/sangfor/.aTrust`，
**不在** `/root` 下。只挂 `/root` 的话，容器重建 = 登录态丢失，要重新登录。

---

## 16. noVNC 打开后报 WebSocket 1006 / 404

**症状**

noVNC 页面能打开，但控制台报
`WebSocket connection to 'ws://127.0.0.1:18080/websockify' failed`，
随后 `Failed when connecting: Connection closed (code: 1006)`。

**容易误判成**：VNC 服务挂了，或者端口映射不对。

**真正原因**：**WebSocket 路径不对**。

noVNC 自带页面 `vnc.html` 的默认 `path` 是 `websockify`，
而 easy-novnc 实际监听的 WebSocket 路径是 **`/vnc`**。
直接打开 `http://127.0.0.1:18080/vnc.html` 就会去连 `/websockify` → 404 → 1006。

**处理**

不用 `vnc.html` 裸开，从 easy-novnc 的根路径进去（它内置了带正确 `path` 的表单）：

    http://127.0.0.1:18080/          （点 Connect）

或者在 URL 里显式带上参数：

    http://127.0.0.1:18080/vnc.html?path=vnc&autoconnect=1&resize=scale

**验证方法**（用 Windows 自带的 WebSocket 客户端发一次握手）：

```powershell
$ws = [Net.WebSockets.ClientWebSocket]::new()
$t = $ws.ConnectAsync('ws://127.0.0.1:18080/vnc', [Threading.CancellationToken]::None)
$t.Wait(8000) | Out-Null
$ws.State    # Open = 正常
```

对照组：把路径换成 `/websockify` 会得到 `404`。

---

## 17. 登录报 "Operation failed due to disconnection with the server"

**症状**

在容器里的 aTrust 登录框输入账号密码，点登录后报

    Operation failed due to disconnection with the server.
    Please check the network and try again.

但容器能上网，隧道之前也是好的。

**容易误判成**：网关挂了 / 账号被锁 / 密码错。

**真正原因**：**aTrust 自己的网关域名被分流客户端的 fake-ip 劫持了**。

容器里的 aTrust 登录时要解析 `<vpn_portal_domain>` 去连网关（真实 IP 是公网网关地址）。
如果这个域名没进 `fake-ip-filter`，容器拿到的是 `198.18.x.x` 假地址，
连过去当然不通 → 报"无法连接服务器"。

而且 **容器里改 `/etc/resolv.conf` 也救不了**：分流客户端的 TUN 配置了
`dns-hijack: any:53`，容器发出的 DNS 查询照样被它接管。
所以必须在上层（分流客户端）把这个域名排除出 fake-ip 池。

**排查方法**（绕过 fake-ip 查真实 IP）：

```bash
# DoH 查真实地址
curl -s "https://doh.pub/dns-query?name=<vpn_portal_domain>&type=A" -H "accept: application/dns-json"
# 答案里的 IP 应该和 aTrust 隧道连的网关 IP 一致：
#   docker exec atrust sh -c "ss -tnp | grep aTrustXtunnel"
```

再对比容器里的解析结果：

```bash
docker exec atrust getent hosts <vpn_portal_domain>
# 拿到 198.18.x.x  → 就是这个问题
```

**处理**：把网关域名加进分流客户端覆写脚本的 **DNS 兜底那一层**（不是只加 hosts）：

```js
const internalDomains = [
  "+.<internal_test_domain>",
  "+.<internal_corp_domain>",
  "<vpn_portal_domain>",      // ← aTrust 网关域名，必须排除 fake-ip
];
```

然后**重启客户端**让配置重新生成。

**顺带一个坑**：容器重启后 `/etc/resolv.conf` 会被重置回宿主 DNS。
配合这条 —— 光是改 resolv.conf 不够，要从上层把域名排除出 fake-ip。