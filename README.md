# 容器隔离远程接入客户端，与 Clash 共存组网

> 参考实现：Clash 系客户端（TUN 模式）+ Kiri 容器 + 容器化的企业 SSL VPN 客户端

在一台 Windows 机器上，同时使用 Clash 类客户端（TUN 模式）和企业内网 VPN 客户端，
把 VPN 收进容器、对外暴露一个本机 SOCKS5 端口，再由 Clash 按域名分流。

这样 VPN 客户端不再是"抢整机路由和 DNS 的怪物"，而是一个可以随时增删的普通出口节点。

> 文中 `<...>` 是占位符，请替换成你自己的环境。示例中的域名与地址均为虚构。

**先说清楚这份文档是什么。**

它是一套**组网思路**，不是某个产品的说明文档。文中提到的容器运行时、VPN 客户端、
分流工具都只是用来落地的参考实现——换成任何"会在本机建虚拟网卡、会改路由表或 DNS"
的远程接入客户端，思路一模一样。第 11 节给了对应的映射关系。

真正值得拿走的是三句话：

1. **把会抢路由的客户端关进容器**，它的影响范围就从"整台电脑"缩成"一个转发端口"。
2. **在容器边缘暴露一个本机代理端口**，让上层分流工具把它当普通节点使用。
3. **让上层按目标地址选路**，内网走容器，其余走原有机场。

剩下的所有细节——三层配置、hosts 写死地址、清解析缓存——都是这三句话在现实里
撞到 DNS 污染和进程缓存之后，必须补上的补丁。

---

## 1. 这个方案解决什么

本机同时装 Clash TUN 和 VPN 客户端时，典型症状：

- 内网域名时通时不通，重启一次也许就好了
- 网页能打开，桌面客户端连不上同一条业务接口
- 内网域名解析出一个 `198.18.x.x` 之类的怪地址
- 两边互相改路由表，谁最后启动谁说了算

根因只有两条：**路由表争抢** 和 **DNS 争抢**。

本方案把 VPN 客户端挪进容器，让它只负责"出口"，接收方从"整机流量"缩小成
"显式发到 `127.0.0.1:<socks_port>` 的请求"，两个争抢点同时消失。

```mermaid
flowchart LR
    client["浏览器 / 桌面客户端"]

    subgraph host["Windows 主机"]
        direction TB
        clash["Clash 客户端<br/>系统代理 :7890 · TUN"]
        match{"按目标<br/>匹配规则"}
        vpnNode["CorpVPN 节点"]
        socks[["127.0.0.1:1080<br/>SOCKS5 入口"]]
    end

    subgraph box["容器 · 独立网络命名空间"]
        direction TB
        agent["VPN 客户端进程"]
        tun["虚拟网卡 + 路由表<br/>（影响范围被关在这里）"]
    end

    direct(["公网"])
    airport["机场节点"]
    intranet["企业内网服务"]

    client -->|"系统代理"| clash
    clash --> match
    match -->|"内网域名"| vpnNode
    match -->|"DIRECT 规则"| direct
    match -->|"其余流量"| airport
    vpnNode --> socks
    socks -->|"本机回环"| agent
    agent --> tun
    tun -->|"加密隧道"| intranet
    airport --> direct

    classDef branch fill:#f6f8fa,stroke:#57606a,color:#24292f;
    classDef container fill:#fff8e1,stroke:#bf8700,color:#7a4f01;
    classDef external fill:#eef6ff,stroke:#0969da,color:#0a3069;
    class match branch;
    class agent,tun container;
    class intranet,direct,airport external;
```

读图要点：

- **规则匹配发生在外层**。Clash 只看目标，决定"这个请求归谁"，不关心里面是什么协议。
- **内网流量走的是"本机回环"**，不出网卡。这是本方案与"VPN 接管整机"最本质的区别：
  隧道能力被收敛成了一个 `127.0.0.1` 上的端口。
- **容器那一块是唯一的污染源**。它建虚拟网卡、改路由表、改 DNS，但全部发生在自己的
  网络命名空间里，宿主的路由表不受影响。

---

## 2. 前置条件

| 项目 | 要求 |
|---|---|
| 系统 | Windows 10/11 + WSL2 |
| 容器运行时 | Kiri（本文以 Kiri 为例），或任何支持 `--device /dev/net/tun`、`--cap-add NET_ADMIN` 的 Linux 容器运行时 |
| 隧道客户端 | 企业提供的 SSL VPN 客户端，且有 Linux 版 |
| 分流客户端 | 支持 `fake-ip-filter`、`hosts`、JavaScript 覆写脚本的 Clash 系客户端 |
| 账号 | 可用的 VPN 账号 |

> **技术前提**：如果网关启用了终端状态校验（杀软、补丁、磁盘加密），
> 容器里查不到这些信息，登录会被直接拒绝。这种情况下本方案不适用。

---

## 3. 部署容器

### 3.1 启动

```bash
docker run -d \
  --name vpn \
  --restart unless-stopped \
  --device /dev/net/tun \
  --cap-add NET_ADMIN \
  --sysctl net.ipv4.conf.default.route_localnet=1 \
  -e PASSWORD=<vnc_password> \
  -e USE_NOVNC=1 \
  -v <data_volume>:/root \
  -p 127.0.0.1:5901:5901 \
  -p 127.0.0.1:18080:8080 \
  -p 127.0.0.1:1080:1080 \
  -p 127.0.0.1:8888:8888 \
  <vpn_image>
```

要点：

- **所有 `-p` 都写 `127.0.0.1:`**。这些端口没有任何认证，
  一旦对局域网开放，等于把公司内网挂到公网上。
- `-v <data_volume>:/root` 保存登录状态。重建容器不必重新登录。
- `-p 5901` 是 VNC，`-p 18080` 是 noVNC（浏览器版远程桌面），二者留一个就够。
- 容器内 `1080` 是 SOCKS5，`8888` 是 HTTP 代理。本文用 SOCKS5。

### 3.2 登录

1. 浏览器打开 `http://127.0.0.1:18080/`
2. 点 **Connect**，输入 `PASSWORD` 里的 VNC 密码
3. 在弹出的远程桌面里完成 VPN 登录

登录成功后确认隧道状态：

```bash
docker exec vpn sh -c 'ip -o link show dev <tun_iface>'
docker exec vpn sh -c 'ip route show table all | grep -c "dev <tun_iface>"'
```

路由条数从个位数涨到几百条，说明隧道真正建立（而不是客户端进程起来了但没连上）。

---

## 4. 分流客户端配置

用一个 JavaScript 覆写脚本，做三件事：**给出真实地址、指定解析器、声明规则**。

### 4.1 三条规则（顺序不能乱）

```js
const leadingRules = [
  "DOMAIN-SUFFIX,<internal_corp_domain>,CorpVPN",   // 内网办公系统
  "DOMAIN-SUFFIX,<internal_test_domain>,CorpVPN",   // 内网测试环境
  "IP-CIDR,<internal_dns>/32,CorpVPN",              // 内网 DNS 自己也要走隧道
  "DOMAIN-SUFFIX,<public_site>,DIRECT",             // 对外站点保持直连
  "DOMAIN-SUFFIX,<test_root_domain>,DIRECT",
];
```

**顺序是这套方案最容易翻车的地方。** 客户端从上往下匹配，
如果 `<internal_corp_domain>` 和 `<test_root_domain>` 存在父子关系（例如
`a.corp.internal` 与 `internal`），泛域名直连规则放在前面就会把内网域名吃掉。

### 4.2 hosts 映射（最关键的一层）

```js
config.hosts = config.hosts || {};
Object.assign(config.hosts, {
  "+.<internal_test_domain>": "<internal_gateway_ip>",
  "<host1>.<internal_corp_domain>": "<ip1>",
  "<host2>.<internal_corp_domain>": "<ip2>",
});
```

为什么必须写死地址，见第 5 节。这一步做好了，整套方案就稳了。

**多个系统共用一个网关 IP 是正常的**：内网网关靠 Host 头区分 vhost，
所以十几个域名映射到同一个 IP 完全没问题。

### 4.3 DNS 兜底

```js
config.dns["fake-ip-filter"].push("+.<internal_test_domain>");
config.dns["fake-ip-filter"].push("+.<internal_corp_domain>");
config.dns["nameserver-policy"]["+.<internal_test_domain>"] = "<internal_dns>";
config.dns["nameserver-policy"]["+.<internal_corp_domain>"] = "<internal_dns>";
```

作用：即使 hosts 没覆盖到某个子域，解析也不会被塞进 fake-ip 池。

完整示例见 [`examples/override.example.js`](./examples/override.example.js)。

配套脚本：
- [`scripts/run-vpn-container.sh`](./scripts/run-vpn-container.sh) — 启动或重建容器
- [`scripts/check-both-paths.sh`](./scripts/check-both-paths.sh) — 双线路对照验收

### 4.4 应用

脚本改完要**重新加载客户端**，并确认最终生效的配置真的变了：

```bash
# 看客户端运行时真正生成的配置里有没有 hosts
rg -A3 'hosts:' <config_dir>/config.yaml
```

只看"脚本保存成功"是不够的——脚本有可能没被执行，或者执行了但被订阅更新覆盖。

---

## 5. 为什么三层都要配（原理解释）

### 5.1 fake-ip 会污染内网域名

Clash 的 `fake-ip` 模式对所有域名返回一个 `198.18.x.x` 的假地址，
真正的解析推迟到出站时做。

问题在于：**这个假地址也会发给内网域名。** 容器里的 VPN 代理拿到 `198.18.0.6`，
连过去当然不通——它需要的是真实内网 IP。

更隐蔽的是 **AAAA 查询**：某些栈会把 IPv6 结果以 IPv4-mapped 形式返回
（`::ffff:198.18.0.6`），而 `getaddrinfo` 默认 IPv6 优先，于是"按域名访问"必挂，
"按 IP 访问"却正常。这个不对称很容易让人误判成"站点本身有问题"。

### 5.2 容器里的 DNS 服务不读 `/etc/hosts`

容器内的 SOCKS5 服务（本文镜像用 Dante）链接的是 `libresolv`，
它**只读 `/etc/resolv.conf`，不读 `/etc/hosts`**。所以在容器里写 hosts 只能救
"容器内直接访问"，救不了"经 SOCKS5 转发"。

而且 Dante 是长驻进程，**会缓存解析结果**。改了 DNS 之后它仍用旧的：

```bash
docker exec vpn sh -c 'kill -HUP $(pgrep -x danted | head -1)'
```

这条命令是本文最值得记住的一条：内网访问突然全挂时，先清缓存再排查。

### 5.3 宿主的 TUN 会接管容器的 DNS 查询

容器发出的 DNS 查询经 Docker 网桥到宿主机，宿主机默认路由又在 TUN 手里，
于是查询被 Clash 劫持。Clash 再按自己的 `nameserver-policy` 去查内网 DNS——
而那个查询同样要过 TUN。链路一旦不闭环，就表现为"时好时坏"。

一条查询实际经历的路径：

```mermaid
flowchart TB
    proc["容器内进程<br/>（SOCKS5 代理服务发起解析）"]
    docker["Docker 内嵌 DNS<br/>172.17.0.1"]
    wins["Windows 主机 DNS"]
    tun["Clash TUN<br/>（默认路由被它接管）"]
    fake["返回 198.18.x.x<br/>→ 内网域名必然连不上"]
    policy["nameserver-policy<br/>指向的内网 DNS"]
    loop["这次查询本身<br/>同样要经过 TUN"]

    proc -->|"UDP :53"| docker
    docker --> wins
    wins --> tun
    tun -->|"fake-ip 先应答"| fake
    tun -->|"按策略转发"| policy
    policy -.->|"链路成环"| loop
    loop -.-> tun

    style fake fill:#ffebe9,stroke:#cf222e,color:#82071e
    style loop fill:#ffebe9,stroke:#cf222e,color:#82071e
```

**结论**：这条链路有两个不稳定出口——fake-ip 会抢先返回假地址，
而"按策略转发"那一步又会绕回 TUN。所以只靠 DNS 永远有水不稳的时候，
这也是为什么第 4.2 节的 hosts 映射不能省：**写死地址是唯一不依赖这条链路的方法**。

---

## 6. 验收方法

不要只看 HTTP 状态码，要**两条线路对照**：

```bash
# A：走 Clash 系统代理（浏览器真实路径）
curl -q --noproxy '' --proxy http://127.0.0.1:<clash_port> \
     --connect-timeout 6 --max-time 15 -sS -k -o /dev/null \
     -w '%{http_code}\n' 'https://<internal_host>/'

# B：直连容器 SOCKS5（排除 Clash 干扰）
curl -q --noproxy '' --socks5-hostname 127.0.0.1:1080 \
     --connect-timeout 6 --max-time 15 -sS -k -o /dev/null \
     -w '%{http_code}\n' 'https://<internal_host>/'
```

判定标准：

| A | B | 结论 |
|---|---|---|
| 200/302 | 200/302 | 正常 |
| 502 | 000 | 规则命中但隧道不通 → 查 VPN 登录、查代理服务缓存 |
| 000 | 200 | Clash 侧解析或规则问题 → 查 hosts、fake-ip-filter、规则顺序 |
| 502/000 | 502/000 | 站点本身或隧道问题，与分流无关 |

**用 `--socks5-hostname`（让代理侧解析）而不是 `--socks5`**，两者结果不同正好能区分
"本地解析错"还是"代理侧解析错"。

**验收要串行。** 同时并发十几个请求会大面积超时，看起来像配置坏了，
实际是连接数/瞬时压力问题。低并发或逐个测才准。

---

## 7. 日常运维

### 在办公网 vs 在外部网络

准备两份脚本，切换即可：

| 场景 | 脚本 | 说明 |
|---|---|---|
| 外部网络 | VPN 脚本 | 内网域名走容器 SOCKS5 |
| 办公网内 | 直连脚本 | 内网域名走本地网络与终端安全客户端 |

**切换点就是脚本，不是一个域名的开关。** 精确规则排在最前面，
即使下面有泛域名直连规则，也不会自动退回去。

### 常见故障速查

| 症状 | 处理 |
|---|---|
| 内网突然全挂，外网正常 | 清代理服务缓存（第 5.2 节命令） |
| 内网全挂，外网也挂 | Clash 核心没起来：检查系统代理开关与监听端口，必要时重新"连接" |
| 某个域名通了，另一个不通 | 该域名没进 hosts 映射 → 补一条 |
| 隧道进程在但路由只有几条 | VPN 没真正登录 → 打开 noVNC 重新登录 |
| 办公网内一切正常，回家全挂 | 脚本没切回来 |

### 客户端重启的坑

用"关闭窗口再启动"的方式重启 Clash 客户端时，某些实现会**顺手关掉系统代理**，
重启后核心也不监听端口。表现为"所有请求都超时，包括直连"。
等十几秒稳定，或在界面里手动点一次连接。

---

## 8. 安全边界

这几条是纯粹的技术事实，不是建议：

- **端口只绑 `127.0.0.1`**。SOCKS5 和 HTTP 代理这两个端口没有任何认证，
  写成 `-p 1080:1080` 等于对局域网开放一个无需密码的内网入口。
- **`/root` 卷里存着登录凭据。** 该卷备份到共享盘、云盘，等价于把凭据一起传出去。
- **VNC 密码短、复用，等于没设。** 8 位以内是协议限制，随机生成即可。
- **内网域名和 IP 属于资产信息。** 本文所有 `<...>` 换成占位符就是这个原因。

第三方组件与使用条款见 [`NOTICE.md`](./NOTICE.md)。

---

## 9. 已知限制

- **网关校验终端状态的环境不适用**：容器里查不到杀软、补丁、磁盘加密状态。
- **要求宿主浏览器回调特定端口**的登录流程（如厂商私有协议唤起）在容器形态下需要额外处理。
- **内网 IP 变动**需要手动更新 hosts 映射。内网网关 IP 通常稳定，但非永久不变。
- **并发能力有限**：单容器单代理，不适合高并发批量任务。
- 镜像由社区维护，客户端版本随网关升级可能需要同步更新镜像。

---

## 10. 主要组件

| 组件 | 作用 |
|---|---|
| Kiri | WSL2 上的轻量容器运行时，提供 Docker API |
| VPN 客户端镜像 | 内含 Linux 版客户端与 SOCKS5/HTTP 代理服务 |
| Clash 客户端 | 按域名分流，把内网域名指向容器 SOCKS5 |

---

## 11. 移植：这套思路能套到哪些组合

本文的实现只是三件可替换零件拼起来的。任何一组满足条件的零件都能跑通。

### 11.1 判断标准（先看这一条）

**适用**：客户端会在本机做下面两件事中的至少一件——

- 建一块虚拟网卡（TUN / TAP / utun）
- 修改路由表、或改写系统 DNS

因为这两件事正是被上层分流工具接管、或者互相打架的根源。
把它们关进容器，冲突就消失了。

**不适用**：

- 纯 Web 网关 / SSO 门户——没有本机进程，没有可容器化的对象。
- 只能在浏览器里跑的应用发布——直接用浏览器隔离或容器化浏览器更简单。
- 网关强制校验终端状态（杀软、补丁、磁盘加密）——容器里查不到，登录必被拒。

### 11.2 三层零件的替换关系

| 本文的零件 | 换成什么 | 注意 |
|---|---|---|
| 企业 SSL VPN 客户端 | WireGuard、OpenVPN、AnyConnect、Tailscale、ZeroTier、各类 SSL VPN | 需要容器内能拿到 `/dev/net/tun` 与 `NET_ADMIN`；有官方 Linux 版最好 |
| Kiri | Docker Desktop、Podman、原生 Docker、WSL 内的 dockerd | 只要是能跑 Linux 容器、支持 `--device` 与 `--cap-add` 的运行时 |
| Clash 客户端 | 任意 mihomo 内核的 GUI | 必须支持 `hosts`、`fake-ip-filter`、规则覆写 |
| 容器内 SOCKS5 | 镜像自带的 danted / 自建 gost / sing-box 的 socks inbound | 只需能把"经隧道出去的流量"从本机端口吐出来 |

### 11.3 三层配置里哪层是通用的

| 层 | 是否通用 | 说明 |
|---|---|---|
| 规则分流 | 通用 | 换成你的内网域名即可 |
| DNS 兜底（`fake-ip-filter` + `nameserver-policy`） | 通用 | 任何"内网域名被塞进假地址池"的场景都适用 |
| **hosts 写死地址** | **最通用** | 只要目标地址稳定，这一层能绕开整条 DNS 链路。**凡是 DNS 走不通但地址能通的场景，都该先想这一招** |

### 11.4 唯一不变的三件事

不管换成哪套零件，这三步不能省：

1. **隔离**：让会改路由/建网卡的客户端只活在自己的网络命名空间里。
2. **出口**：在容器边界开一个本机代理端口，把隧道能力变成"可被上层调用的节点"。
3. **选路**：上层按目标区分——内网交给容器，其余交给原有机场。

想清楚了这三步，剩下的都是具体环境的调试问题。

---

## 12. 配套文档

- [`docs/METHOD.md`](./docs/METHOD.md) —— **方法总结**：照着清单走一遍就能落地
  （架构、端口契约、三层配置、验收判定表、排障速查、部署检查表）。
- [`docs/ATRUST-DEPLOY.md`](./docs/ATRUST-DEPLOY.md) —— aTrust 客户端容器化的完整落地方案：
  镜像与容器参数、客户端登录步骤、与 ttcloud 脚本的对接、验收与回滚。
- [`docs/PITFALLS.md`](./docs/PITFALLS.md) —— 实战故障排查（DNS 假地址、代理缓存、规则顺序、隧道假活）。

配套脚本：

| 脚本 | 作用 |
|---|---|
| `scripts/run-atrust-container.sh` | 启动/重建 aTrust 容器（端口契约集中在这里） |
| `scripts/start-atrust-client.sh` | 在容器里拉起 aTrust 图形客户端 |
| `scripts/start-novnc.sh` | 在宿主侧启动 easy-novnc（浏览器版远程桌面） |
| `scripts/init-atrust-web.sh` | 在容器 80 端口放跳转页，让 `<容器名>.kiri.local` 可用 |
| `scripts/check-atrust-tunnel.sh` | 验证隧道是否真的建立（看路由条数，不看进程） |
| `scripts/check-both-paths.sh` | 双线路对照验收 |
| `examples/ttcloud-atrust-override.example.js` | 分流客户端覆写脚本：外部网络版（走容器） |
| `examples/ttcloud-atrust-override.example.yaml` | 同上，YAML 版 —— 给不支持 JS 覆写脚本的客户端（Clash for Windows 等） |
| `examples/ttcloud-direct-override.example.js` | 分流客户端覆写脚本：办公网版（直连） |

### 文档站点

本仓库的 Markdown 会生成一个零依赖的静态站点（根目录 `index.html`）：

```bash
npm run build     # 重新生成 index.html
npm run dev       # 本地预览 http://127.0.0.1:4173/
```

生成器在 `scripts/build-site.mjs`（不装任何依赖，`node` 直接跑），
静态服务器在 `scripts/serve-site.mjs`。


[![Powered by Alma](https://alma.now/badge.svg)](https://alma.now)
