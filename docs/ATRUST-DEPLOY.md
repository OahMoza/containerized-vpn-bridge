# aTrust 容器化部署 · ttcloud 对接方案

> 目标：在容器里跑 aTrust 客户端，把公司内网的访问能力收敛成一个 `127.0.0.1:1080` 的 SOCKS5 端口，
> 再由 ttcloud 按域名把内网流量送进这个端口。宿主机的路由表和 DNS 完全不受容器影响。

本文所有结论都是**本机实测**得到的，不是设想。

---

## 0. 现状（实测）

| 环节 | 状态 | 实测证据 |
|---|---|---|
| 容器运行时 | ✅ 就绪 | WSL 发行版 `kiri` 在跑，`kiri daemon` + `kiri bridge` 正常，`/dev/net/tun` 存在 |
| docker CLI | ✅ 已补上 | 静态版 docker 27.3.1 装在 `/usr/local/bin/docker`，能连 `/run/kiri/docker.sock` |
| aTrust 镜像 | ✅ 已构建 | `atrust-ubuntu:chromium`（732MB），内含 aTrust 客户端 + dante + tinyproxy + tigervnc + chromium |
| 容器 | ✅ 在跑 | 容器名 `atrust`，`Up`，端口 1080/8888/5901/54631 全部只绑 `127.0.0.1` |
| aTrust 客户端 | ✅ 已登录 | 镜像**没有**做自启动；用 `scripts/start-atrust-client.sh` 拉起后，`aTrustTray` / `aTrustAgent` / `aTrustXtunnel-64` 都在跑 |
| 隧道 | ✅ 已建立 | `utun7` UP，**504 条**隧道路由，网关 `<vpn_gateway_ip>:441` 连接 ESTAB |
| 容器内 DNS | ✅ 已修 | 原本用宿主 DNS（172.17.0.1）被宿主 fake-ip 污染，已改为 `<internal_dns>`（见 3.4） |
| ttcloud 脚本 | ✅ 已生效 | 客户端重启后配置重新生成，`aTrust-Proxy` 节点、hosts、`sit.<test_root_domain>` 规则全部就位 |
| 内网可达性 | ❌ | 经容器 SOCKS5 访问内网 → `curl (97) ... (4) host unreachable`；外网 → `200` |
| ttcloud 脚本 | ⚠️ 只有直连版 | 现有覆写脚本是"办公网直连"版，**没有指向容器的 CorpVPN 节点** |
| ttcloud 运行模式 | ❗ 隐患 | `mode: global` + TUN 关 + 系统代理关 → **rules 一条都不生效** |

### 已有的运行参数（复现用）

```
image      atrust-ubuntu:chromium     cmd: start.sh
device     /dev/net/tun (rwm)          cap: CAP_NET_ADMIN
sysctl     net.ipv4.conf.default.route_localnet=1
mount      atrust-data:/root           restart: unless-stopped
env        PASSWORD=<vnc密码>  PING_INTERVAL=1800  CHROMIUM=1  URLWIN=1
ports      127.0.0.1:1080→1080   127.0.0.1:8888→8888
           127.0.0.1:5901→5901   127.0.0.1:54631→54631
network    bridge
```

容器内组件与职责：

| 组件 | 位置 | 作用 |
|---|---|---|
| `danted` | `/run/danted.conf`（由 `/etc/danted.conf.sample` 生成） | SOCKS5 出口 1080。配置里已经写了 `external: utun7` + `external.rotation: route` —— **它本来就是为了配合 aTrust 隧道写的** |
| `tinyproxy` | `/etc/tinyproxy.conf` | HTTP 出口 8888 |
| `tigervnc` | `:1`，1112x620 | 远程桌面 5901 |
| `chromium` | — | 浏览器（`CHROMIUM=1`），用于打开需要浏览器回调的登录流程 |
| aTrust | `/usr/share/sangfor/aTrust`，启动器 `/usr/local/bin/atrust-launcher` | 真正的 VPN 客户端 |
| aTrust 状态 | `/usr/share/sangfor/.aTrust`、`/root/.aTrust` | 登录态、网关配置、私有 DNS |

---

## 1. 目标架构

```mermaid
flowchart LR
    app["浏览器 / 终端 / IDE"]

    subgraph host["Windows 宿主"]
        direction TB
        ttcloud["ttcloud (mihomo)<br/>mode: rule"]
        socks[["127.0.0.1:1080<br/>SOCKS5（端口契约）"]]
        novnc[["127.0.0.1:18080<br/>easy-novnc"]]
    end

    subgraph box["容器 atrust"]
        direction TB
        dante["dante<br/>SOCKS5 inbound"]
        tray["aTrustTray + aTrustAgent<br/>（noVNC 里登录）"]
        tun["utun 隧道 + 内网路由"]
    end

    intranet["公司内网"]

    app --> ttcloud
    ttcloud -->|"内网域名 → CorpVPN 节点"| socks
    socks -->|"端口映射"| dante
    dante --> tun
    tray --> tun
    tun -->|"加密隧道"| intranet
    novnc -->|"VNC 5901"| tray
```

**职责划分一句话**：

- 容器负责**把隧道能力变成一个端口**（aTrust 是 GUI 程序，不能被上层直接调用）。
- ttcloud 负责**决定谁走这个端口**（域名规则）。
- 两者之间只有一条契约：`127.0.0.1:1080`。

---

## 2. 镜像与容器参数

### 2.1 镜像

镜像 `atrust-ubuntu:chromium` 已经构建好，**不需要重建**。它以 `start.sh` 为入口，
自带 dante / tinyproxy / tigervnc / chromium / aTrust。

如果将来需要重建，镜像的运行契约就是上面那张参数表 —— 只要保证：

1. `start.sh` 起来后 1080 / 8888 / 5901 都在监听；
2. `danted` 的 external 里带 `utun*` 且 `external.rotation: route`
   （否则隧道建好后 dante 不会跟着切出口）；
3. aTrust 客户端装在 `/usr/share/sangfor/aTrust`，并有 `/usr/local/bin/atrust-launcher`；
4. `/dev/net/tun` + `CAP_NET_ADMIN` 可用。

### 2.2 启动 / 重建

```bash
./scripts/run-atrust-container.sh          # 按上面的参数复现
```

> 在 Windows 上执行仓库脚本要走 WSL：
> `wsl -d kiri -- sh /mnt/c/Users/<你>/work/github/containerized-vpn-bridge/scripts/xxx.sh`
> （kiri 这个精简发行版只有 busybox `sh`，没有 bash，所以脚本都写成了 POSIX sh。）

关键参数为什么必须有：

| 参数 | 原因 |
|---|---|
| `--device /dev/net/tun` | aTrust 要建虚拟网卡。没有它只能退化到 TCP 隧道模式（慢，部分网关不支持） |
| `--cap-add NET_ADMIN` | 建路由表、改接口配置都要它。少了客户端直接报错退出 |
| `--sysctl net.ipv4.conf.default.route_localnet=1` | 部分网关会下发含 `127.0.0.0/8` 的路由，没有它容器会丢包 |
| `--mount atrust-data:/root` | 持久化登录态，避免每次重建都重新登录（还要再过一次短信/动态口令） |
| `--publish 127.0.0.1:1080:1080` | 上层分流客户端的 SOCKS5 出口 —— **端口契约** |
| `--publish 127.0.0.1:5901:5901` | 远程桌面。Windows 端 `easy-novnc.exe -a 127.0.0.1:18080 -h 127.0.0.1 -p 5901` 转发到它 |
| `--dns <internal_dns> --dns 223.5.5.5` | **让容器自己解析内网域名**。默认用宿主 DNS（172.17.0.1），而宿主 DNS 会被 ttcloud 的 fake-ip 污染 —— 容器拿到 `198.18.x.x` 的假地址，容器里又没有到那个段的路由，于是连不上（详见 3.4） |

> ⚠️ **端口只绑 `127.0.0.1`**。1080 / 8888 没有任何认证，绑 `0.0.0.0` 等于把公司内网挂到公网。

### 2.3 登录态持久化的坑

卷只挂了 `/root`，但 aTrust 的**主状态在 `/usr/share/sangfor/.aTrust`**
（`Globalatrustdb`、`database/atrust.spaV2.sqlite3`、`private.dns` 等）。
也就是说：

- **容器重启**（不删）→ 状态还在，登录态可能仍在；
- **容器重建**（删了再起）→ `/usr/share/sangfor/.aTrust` 回到镜像里的初始状态，
  网关地址、登录态都没了，要重新输公司域名登录。

想让登录态彻底持久化，把状态目录也挂出来：

```bash
--mount type=volume,source=atrust-state,target=/usr/share/sangfor/.aTrust
```

（代价是这个卷里存着凭据，备份等同于泄露凭据。）

---

## 3. 与 ttcloud 已有脚本的对接

### 3.1 接口只有一个：SOCKS5 节点

ttcloud（mihomo 内核）里，aTrust 容器就是一个普通的 **socks5 出站节点**：

```js
{ name: "CorpVPN", type: "socks5", server: "127.0.0.1", port: 1080 }
```

`server` 写 `127.0.0.1` 而不是容器 IP：

- `-p` 映射把端口发布到了**宿主的回环地址**，ttcloud 正跑在宿主里；
- 容器 IP 在宿主上不一定可达（WSL2 虚拟网卡 + 路由策略）；
- 容器重建后 IP 会变；
- 走回环不受宿主 TUN 的路由劫持影响，最稳。

### 3.2 两份脚本，一键切换

ttcloud 侧建议维护**两份**覆写脚本，切换场景靠换脚本，不靠开关：

| 场景 | 脚本 | 内网域名走向 |
|---|---|---|
| 外部网络（回家/出差） | `examples/ttcloud-atrust-override.example.js` | → `CorpVPN` → 容器 SOCKS5 → 隧道 |
| 办公网内 | `examples/ttcloud-direct-override.example.js` | → `DIRECT` → 本地网络 |

两份脚本都做同样三件事，且**顺序不能乱**：

1. **DNS 兜底**：`fake-ip-filter` 加内网域名（否则拿到 `198.18.x.x` 假地址），
   `nameserver-policy` 指到公司内网 DNS。
2. **hosts 写死**：常用内网域名直接映射 IP，绕开整条 DNS 链路。**这是最稳的一层。**
3. **规则置顶**：内网规则必须排在泛域名直连规则**之前**，否则父子域名关系会让泛规则把内网域名吃掉。

仓库里的示例用占位符。填成你环境里的真实值之后，**别放进仓库**（内网域名/IP 是资产信息），
建议单独放一份在本地，例如 `%LOCALAPPDATA%\atrust\ttcloud-atrust-override.js`，
再贴进 ttcloud 的「覆写脚本」。

### 3.3 容器 ↔ 宿主网络怎么互通

```
应用 → ttcloud(:7890) → 规则命中 CorpVPN → 127.0.0.1:1080
     → [kiri/docker 端口映射] → 容器内 dante:1080
     → dante 按容器路由表连出去 → utun 隧道 → 公司内网
```

要点：

- 流量**只经过回环 + 端口映射**，不进宿主网卡，宿主路由表不受影响。
- 容器有独立网络命名空间：aTrust 改路由、改 DNS 全关在里面。
- **DNS 是唯一会绕出去的地方**：容器 DNS 走 `172.17.0.1`（Docker 内嵌 DNS）→ 宿主
  → 宿主 TUN → 被 ttcloud 劫持 → 可能成环（README 5.3）。
  解法就是那层 hosts 写死 + 容器内 `/etc/resolv.conf` 指向公司内网 DNS。
- 容器里写 `/etc/hosts` **没用**：dante 链接的是 `libresolv`，只读 `resolv.conf`。
  hosts 要写在 **ttcloud 侧**。

### 3.4 容器内的 DNS 会被宿主的 fake-ip 污染（真实踩过的坑）

容器默认的 `/etc/resolv.conf` 是 `nameserver 172.17.0.1`（Docker 内嵌 DNS），
它把查询转给宿主。而宿主开着 ttcloud 的 TUN + `dns-hijack: any:53`，
于是**容器里的 DNS 查询也被 ttcloud 的 fake-ip 处理**：

```
容器 dante 要解析 boss-manage-pc.boss-test.sit.<test_root_domain>
  → 172.17.0.1 → 宿主 → ttcloud DNS → 198.18.x.x（假地址）
  → 容器连 198.18.x.x → 容器里没有这个段的路由 → 握手失败
```

在 aTrust 客户端自己的 DNS 日志里能直接看到这一条：

```json
{"type":"dns response","domain":"<vpn_portal_domain>","answers":["<vpn_portal_domain>. 1 IN A 198.18.0.4"],
 "ds":{"type":"outer@172.17.0.1:53"}}
```

**症状**：同一个地址，用 IP + Host 头能通，用域名就握手失败；或者一会儿通一会儿不通。

**处理（两选一，通常两个一起做）**

1. **让容器用自己的 DNS**（推荐，最稳）：

   ```bash
   docker exec -u root atrust sh -c \
     "printf 'nameserver <internal_dns>\nnameserver 223.5.5.5\n' > /etc/resolv.conf"
   ```

   `<internal_dns>` 是内网 DNS，经隧道可达（aTrust 的 DNS 代理就是往它转发的）。
   想让重建容器后依然生效，就给 `docker run` 加 `--dns <internal_dns> --dns 223.5.5.5`。

2. **让 ttcloud 把域名写死成 IP**：ttcloud 侧 hosts 命中后，
   mihomo 自己解析出 IP 再交给 SOCKS5，容器**根本不需要解析域名**，
   假地址污染就绕过去了。这正是 hosts 那层存在的意义。

改完 DNS 记得清代理服务的缓存，否则它还拿着旧的假地址：

```bash
docker exec atrust sh -c 'kill -HUP $(pgrep -x danted | head -1)'
```

### 3.5 ttcloud 侧必须先检查的三件事

1. **模式是 rule 不是 global**。现在是 `mode: global` —— global 模式下 `rules` 一条都不生效，
   内网域名会跟着机场节点走外网，必挂。
   需要在客户端里切到 **规则（Rule）** 模式。
2. **是否开 TUN / 系统代理**。要让所有应用都走分流，至少开一个：
   - 只让浏览器和显式指定代理的应用走 → 开系统代理；
   - 想让整机都走（含容器发出的 DNS）→ 开 TUN。
   开了 TUN 才会触发 DNS 成环链路，也才真正需要 hosts 写死那层。
3. **订阅更新会覆盖覆写**。Verge 更新订阅会重新生成运行时配置，更新完必须确认最终生效配置：

   ```powershell
   rg -A5 'hosts:' "$env:APPDATA\io.github.clash-verge-rev.clash-verge-rev\config.yaml"
   rg 'CorpVPN' "$env:APPDATA\io.github.clash-verge-rev.clash-verge-rev\config.yaml"
   ```

   只看"脚本保存成功"是不够的。

---

## 4. 部署后：进容器 + 用公司域名登录

### 4.1 进容器

aTrust 是 GUI 客户端，进桌面只能走 VNC。两条路：

```bash
# 方式一（推荐，快）：Windows 侧 easy-novnc → 容器 VNC
#   先确保 noVNC 在跑（机器重启后它就没了）：
wsl -d kiri -- sh /mnt/c/<你的路径>/scripts/start-novnc.sh
#   然后浏览器打开 http://127.0.0.1:18080/ → 输入 VNC 密码

# 方式二：容器域名（Kiri 自动分配的）
#   http://atrust.kiri.local/
#   需要先在容器 80 端口放一个跳转页：
wsl -d kiri -- sh /mnt/c/<你的路径>/scripts/init-atrust-web.sh atrust

# 方式三：本地 VNC 客户端直连 127.0.0.1:5901

# 方式四：命令行进容器（只能做验证，登录还得靠 GUI）
docker exec -it atrust bash
```

**两条路的差别**：域名那条要经过 Kiri 的转发链路（Kiri → 容器内 tinyproxy → 容器 80），
**首次打开要 7–9 秒**；直连 `127.0.0.1:18080` 是 0.1 秒。日常用直连，域名留给别人访问。

容器**没有**做 aTrust 自启动，所以重启后要手动拉起托盘（也可以在桌面双击 aTrust 图标）：

```bash
./scripts/start-atrust-client.sh atrust
```

> ⚠️ **机器/Kiri 重启后，隧道会断**。容器一起重启，aTrust 的登录态（存在
> `/usr/share/sangfor/.aTrust`）回到镜像初始状态，需要重新用公司域名登录一次。
> 判据还是路由条数：`ip route show table all | grep -c utun`，个位数就是没登录。

### 4.2 用公司域名登录

1. 在 noVNC 桌面里双击 **aTrust** 图标
   （`/usr/share/applications/cn.com.sangfor.atrust.desktop` → `/usr/local/bin/atrust-launcher`）。
   启动后会有 `aTrustTray` 托盘 + `aTrustAgent` + `aTrustXtunnel-64` 三个进程。
2. 登录框里填**公司 VPN 域名** —— 就是你平时在浏览器里访问的那个地址的主体部分，
   例如浏览器里是 `https://vpn.<公司域名>/`，那这里就填 `vpn.<公司域名>`。
   - **不要**填完整的 `https://...` URL，**不要**带路径；
   - 客户端用这个域名解析网关，填错会直接报"无法连接服务器"。
3. 填账号密码登录。网关若开了双因素，会再弹短信/动态口令。
4. 登录成功后客户端显示"已连接"，并开始下发内网路由。

### 4.3 立刻验证（别跳过）

```bash
./scripts/check-atrust-tunnel.sh atrust <内网网关或DNS的IP>
```

手动版：

```bash
# ① 隧道接口在不在
docker exec atrust sh -c "ip -o link show | grep -E 'utun|tun'"
#    注意：客户端一启动就会建出 utun7，接口存在 ≠ 隧道通了

# ② 路由条数（真正的判据！个位数 = 没登录）
docker exec atrust sh -c "ip route show table all | grep -c 'dev utun'"

# ③ 容器内能不能 ping 通内网网关
docker exec atrust sh -c "ping -c 3 <内网网关IP>"

# ④ 从宿主经容器出口访问内网
curl -q --noproxy '' --socks5-hostname 127.0.0.1:1080 https://<内网站点>/
```

**注意**：aTrust 建立隧道后，dante 的出口需要跟着切到 `utun`。
镜像里的 danted 已经配了 `external: utun7` + `external.rotation: route`，一般会自动生效；
如果没有，先清一次 dante 的解析缓存：

```bash
docker exec atrust sh -c 'kill -HUP $(pgrep -x danted | head -1)'
```

### 4.4 登录常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 桌面黑屏 | X/VNC 没起来 | 看容器内 `/tmp/*.log`；确认 5901 在监听 |
| 报"无法连接服务器" | 公司域名填错 / 宿主网络不通 | 只填域名主体；确认宿主浏览器能打开 `https://<公司域名>` |
| 托盘不出现 | 没拉起 / DISPLAY 不对 | `./scripts/start-atrust-client.sh atrust` |
| 登录框不弹 | 缺 dBus | 看 `/tmp/atrust-launch.log`；容器内 `dbus-launch` 已在 entrypoint 里处理 |
| 登录成功但路由只有几条 | 隧道没建立（认证未完成/登录过期） | 重新登录；看 aTrust 日志 |
| 内网突然全挂、外网正常 | dante 缓存了旧解析结果 | `kill -HUP` 清缓存 |
| 登录被直接拒绝 | 网关校验终端状态（杀软/补丁/磁盘加密） | **容器形态不适用**，见下 |

> 最后一条是硬限制：容器里查不到宿主机的杀软、补丁、磁盘加密状态，
> 网关若强校验，登录会被拒。此时只能：① 换不校验终端状态的网关/版本；或
> ② 在办公网内用直连脚本；或 ③ 用 Windows 原生客户端 + 其他分流手段。

---

## 5. 验收

```bash
./scripts/check-both-paths.sh https://<内网站点1>/ https://<内网站点2>/
```

| ttcloud 侧 | 容器 SOCKS5 侧 | 结论 |
|---|---|---|
| 200/302 | 200/302 | 正常 |
| 502 | 000 | 规则命中但隧道不通 → 查登录状态、清 dante 缓存 |
| 000 | 200 | ttcloud 侧解析或规则问题 → 查 hosts、fake-ip-filter、规则顺序 |
| 502/000 | 502/000 | 站点或隧道本身，与分流无关 |

**验收必须串行**。并发十几个请求会大面积超时，那是连接数限制，不是配置错误。

另外：走 ttcloud 的那条线路用 `--proxy`（本机解析，命中 hosts），
直连容器的线路用 `--socks5-hostname`（代理侧解析，不吃 hosts）——
两者结果不同，正好能区分"本地解析错"还是"容器侧解析错"。

---

## 6. 注意事项清单

1. **端口只绑 `127.0.0.1`**。1080/8888 没有认证，绑 `0.0.0.0` 等于把内网挂到公网。
2. **VNC 密码 8 位以内**（协议限制），随机生成，别复用。
3. **卷里有登录凭据**，备份到共享盘/云盘 = 凭据一起外流。
4. **内网域名和 IP 是资产信息**，写进覆写脚本后别截图分享，也别提交进仓库。
5. **订阅更新会覆盖覆写**，更新后重新检查最终生效配置。
6. **ttcloud 重启的坑**：某些实现"关闭窗口再启动"会顺手关掉系统代理，核心也不监听端口，
   表现是所有请求超时（含直连）。等十几秒稳定或在界面里手动点一次"连接"。
7. **aTrust 版本升级**要同步更新镜像，客户端版本落后网关会登录失败。
8. **别在容器里写 `/etc/hosts`**（dante 不读），要写就写 ttcloud 侧。
9. **客户端没自启动**：容器重建/重启后要手动拉起托盘。

---

## 7. 回滚

```bash
# 1. 容器侧：停掉并删掉容器（卷保留）
docker rm -f atrust

# 2. ttcloud 侧：把覆写脚本切回直连版
#    examples/ttcloud-direct-override.example.js
#    重载客户端，确认最终配置里没有 CorpVPN 节点
```

---

## 8. 现在还差什么

| 事项 | 状态 | 谁来做 |
|---|---|---|
| noVNC 里用公司域名登录 aTrust | ❗ 待做 | 需要你的账号（可能有短信/动态口令） |
| 确认 ttcloud 切到 rule 模式 | ❗ 待做 | 客户端里一键切 |
| 填好容器版覆写脚本（真实域名/IP） | ❗ 待做 | 替换 `examples/ttcloud-atrust-override.example.js` 的占位符 |
| 开 TUN 或系统代理 | ⚠️ 按需 | 决定是否让整机走分流 |
| 双线路验收 | 待做 | 登录成功后跑 `check-both-paths.sh` |

顺序建议：**先登录 aTrust → 确认容器内能通内网 → 再改 ttcloud 脚本 → 最后开 TUN/系统代理**。
反过来的话，规则和 DNS 的问题会和隧道问题混在一起，很难定位。

---

相关文档：[README](../README.md)（原理与通用做法） · [docs/PITFALLS.md](PITFALLS.md)（踩坑记录）


[![Powered by Alma](https://alma.now/badge.svg)](https://alma.now)
