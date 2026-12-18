# 方法总结：容器化远程接入客户端 + 分流客户端共存

> 这是整套办法的浓缩版。README 讲"为什么"，[PITFALLS.md](PITFALLS.md) 讲"踩了什么坑"，
> 本文讲"怎么做"——照着清单走一遍就能落地。

---

## 一句话结论

把会抢路由、改 DNS 的远程接入客户端（aTrust / EasyConnect / WireGuard / 各类 SSL VPN）
**关进容器**，让它的影响范围从"整台电脑"缩成"一个转发端口"；
再让上层分流客户端（Clash / mihomo 系）**按域名决定谁走这个端口**。

三件事不能省：**隔离**、**出口**、**选路**。

---

## 架构

```mermaid
flowchart LR
    app["浏览器 / 终端 / IDE"]

    subgraph host["宿主机"]
        direction TB
        split["分流客户端<br/>（mihomo / Clash 系）"]
        socks[["127.0.0.1:1080<br/>SOCKS5 端口契约"]]
    end

    subgraph box["容器"]
        direction TB
        proxy["SOCKS5 出口<br/>（dante / gost / sing-box）"]
        client["远程接入客户端<br/>（GUI，走 noVNC 登录）"]
        tun["虚拟网卡 + 内网路由"]
    end

    intranet["内网服务"]

    app --> split
    split -->|"内网域名 → 自定义节点"| socks
    socks -->|"端口映射"| proxy
    proxy --> tun
    client --> tun
    tun -->|"加密隧道"| intranet
```

三层各司其职，边界清晰：

| 层 | 职责 | 关键点 |
|---|---|---|
| 容器 | **把隧道能力变成一个端口** | 客户端是 GUI 程序，不能被上层直接调用，所以要收敛成代理端口 |
| 端口 | **两者之间唯一的契约** | `127.0.0.1:1080`。改端口 = 上下两端同时改 |
| 分流客户端 | **决定谁走这个端口** | 域名规则，顺序敏感 |

---

## 落地清单

### ① 容器侧

```bash
docker run -d \
  --name vpn \
  --restart unless-stopped \
  --device /dev/net/tun \
  --cap-add NET_ADMIN \
  --sysctl net.ipv4.conf.default.route_localnet=1 \
  --dns <internal_dns> \
  --dns 223.5.5.5 \
  --env PASSWORD="<8位以内随机密码>" \
  --mount type=volume,source=vpn-data,target=/root \
  --publish 127.0.0.1:1080:1080 \
  --publish 127.0.0.1:8888:8888 \
  --publish 127.0.0.1:5901:5901 \
  <vpn_image>
```

| 参数 | 为什么 |
|---|---|
| `--device /dev/net/tun` + `--cap-add NET_ADMIN` | 客户端要建虚拟网卡、改路由表 |
| `--sysctl net.ipv4.conf.default.route_localnet=1` | 有些网关会下发含 `127.0.0.0/8` 的路由，没有它容器会丢包 |
| `--dns <internal_dns>` | **关键**。默认用宿主 DNS，会被宿主分流客户端的 fake-ip 污染（见坑 #3） |
| `--mount volume:/root` | 持久化登录状态，避免每次重建都重新过双因素 |
| `--publish 127.0.0.1:...` | **只能绑回环**。这几个端口没有认证，对外开放等于把内网挂到公网 |

### ② 客户端登录

GUI 类客户端（aTrust / EasyConnect）必须给一块"屏幕"：

- 容器内跑 `Xvfb` + 轻量窗口管理器 + `x11vnc`；
- 宿主机用 noVNC（浏览器）或本地 VNC 客户端连进去；
- 登录框里填**公司 VPN 域名**（不是完整 URL，不带路径）；
- 登录完先验证隧道，再动上层配置。

**判据是路由条数，不是进程**：

```bash
docker exec vpn sh -c "ip route show table all | grep -c 'dev utun'"
# 个位数 = 没连上；几百条 = 隧道通了
```

### ③ 分流客户端侧：三个配置，顺序不能乱

```js
function main(config) {
  const NODE = "CorpVPN";
  const node = { name: NODE, type: "socks5", server: "127.0.0.1", port: 1080 };

  // ① DNS 兜底：内网域名不进 fake-ip 池，并由内网 DNS 解析
  config.dns["fake-ip-filter"].push("+.<internal_corp_domain>");
  config.dns["nameserver-policy"]["+.<internal_corp_domain>"] = "<internal_dns>";

  // ② hosts 写死真实地址：绕开整条 DNS 链路（最稳的一层）
  config.hosts = config.hosts || {};
  Object.assign(config.hosts, {
    "+.<internal_test_domain>": "<internal_gateway_ip>",
  });

  // ③ 规则置顶：内网规则必须在"泛域名直连"规则之前
  const leadingRules = [
    "DOMAIN-SUFFIX,<internal_corp_domain>," + NODE,
    "DOMAIN-SUFFIX,<internal_test_domain>," + NODE,
    "IP-CIDR,<internal_dns>/32," + NODE,
    "DOMAIN-SUFFIX,<public_site>,DIRECT",
  ];
  const rules = config.rules || [];
  config.rules = [...leadingRules, ...rules.filter(r => !leadingRules.includes(r))];

  // 注册节点
  const proxies = config.proxies || [];
  if (!proxies.some(p => p.name === NODE)) config.proxies = [...proxies, node];
  return config;
}
```

> hosts 的键写 `"+.域名"`（覆盖该域及其所有子域）或完整主机名。
> **`"*.域名"` 不生效**，别混用——见坑 #4。

### ④ 验收：两条线路对照

```bash
# A：经分流客户端（真实用户路径）
curl -q --noproxy '' --proxy http://127.0.0.1:7890 \
     --connect-timeout 6 --max-time 15 -sS -k -o /dev/null -w '%{http_code}\n' 'https://<internal_host>/'

# B：直连容器 SOCKS5（排除上层干扰）
curl -q --noproxy '' --socks5-hostname 127.0.0.1:1080 \
     --connect-timeout 6 --max-time 15 -sS -k -o /dev/null -w '%{http_code}\n' 'https://<internal_host>/'
```

| A | B | 结论 |
|---|---|---|
| 200/302 | 200/302 | 正常 |
| 502 | 000 | 规则命中但隧道不通 → 查登录状态、清代理缓存 |
| 000 | 200 | 上层解析或规则问题 → 查 hosts、fake-ip-filter、规则顺序 |
| 502/000 | 502/000 | 站点或隧道本身，与分流无关 |

**必须串行验收。** 并发十几个请求会大面积超时，那是连接数限制，不是配置错误。

---

## 客户端兼容：各家分流客户端怎么贴覆写

覆写脚本用的是 mihomo 系的通用格式（`function main(config)`），**客户端不是问题的关键**——
只要内核是 mihomo / Clash.Meta，就都支持。差异只在"入口在哪"和"要不要重新激活"。

### 怎么判断支不支持

| 现象 | 结论 |
|---|---|
| 覆写类型里有「脚本 / Script」选项 | 支持 JS 版，用 `examples/ttcloud-atrust-override.example.js` |
| 只有「合并 / Merge / YAML」 | 用 YAML 版 `examples/ttcloud-atrust-override.example.yaml` |
| 覆写里能直接写 `hosts:` / `prepend-rules:` | 同上，YAML 版 |

### 各家入口（以实际版本为准）

| 客户端 | 入口 | 注意 |
|---|---|---|
| Clash Verge Rev | 订阅 → 编辑扩展配置 → 类型「脚本」/「合并」 | 有扩展配置（Merge/Script/Rules/Proxies/Groups）五类 |
| TTCloud | 用户中心 → 覆写 → 模式选「脚本」或「自定义」 | 覆写模式三选一：标准 / 脚本 / 自定义 |
| Mihomo Party | 覆写 → 新建 → 类型 Script 或 Merge | — |
| FlClash | 配置 → 覆写 / Override | 版本差异较大，以实际界面为准 |
| Clash for Windows | Profiles → 覆写（仅 YAML，无 JS） | 用 YAML 版 |

### 不管哪家，流程都是这三步

1. **新建覆写**（脚本或合并），把对应文件内容贴进去，保存。
2. **重新激活订阅 / 重启客户端** —— 这一步最容易漏。
   配置只在客户端启动或应用订阅时才重新渲染，**选完不重开就是不生效**。
3. **验证最终生效的配置**，别只看"脚本保存成功"，也不要看数据库里的绑定：

   ```bash
   # 找到客户端的运行时配置目录，grep 这几项
   rg -A3 'hosts:'   <配置目录>/config.yaml
   rg 'aTrust-Proxy' <配置目录>/config.yaml
   rg -A6 '^rules:'  <配置目录>/config.yaml
   ```

   看到节点、hosts、置顶规则都在，才算真的生效。

---

## 排障速查

| 症状 | 先查这个 |
|---|---|
| 内网突然全挂，外网正常 | 代理服务的解析缓存：`kill -HUP $(pgrep -x danted \| head -1)` |
| 内网全挂，外网也挂 | 分流客户端核心没起来：检查系统代理开关与监听端口，必要时手动"连接" |
| 按域名不通，按 IP + Host 通 | 假地址污染（IPv6 优先 / fake-ip）→ 查 hosts 与 fake-ip-filter |
| 某个域名通了，另一个不通 | 没进 hosts 映射 → 补一条 |
| 隧道进程在但路由只有几条 | 隧道没建立 → 重新登录，用**路由条数**判断 |
| 域名解析出 `198.18.x.x` | fake-ip 污染 → 内网域名移出 fake-ip 池 |
| 同一域名时好时坏 | DNS 查询链路成环 → 用 hosts 写死地址绕开 |
| 改完脚本配置没变化 | 配置没重新生成 → **退出重开客户端**，看最终配置而不是数据库 |
| 并发验收大面积失败 | 正常现象，串行重测 |

---

## 五个最容易踩的坑

1. **规则顺序**：内网规则被"泛域名直连"规则吃掉（父子域名关系）。
2. **fake-ip 污染**：`fake-ip` 不区分内外网，内网域名也会拿到 `198.18.x.x`。
3. **容器 DNS 被宿主污染**：容器默认 `nameserver 172.17.0.1`，查询转给宿主，
   于是被宿主的 fake-ip 处理 → 容器连假地址必然失败。
   解法：容器 `--dns <内网DNS>`，或让上层 hosts 写死后由上层解析出 IP 再传给容器。
4. **hosts 键的写法**：`"+.域名"` 和完整主机名有效，`"*.域名"` **无效**。
5. **"选了脚本"≠"脚本生效"**：客户端只在特定时机才把「订阅 + 覆写」渲染成运行时配置。
   **只看最终生效的配置**，别看数据库里的绑定。

---

## 两种工作模式

维护**两份**覆写脚本，切换场景靠换脚本，不靠开关：

| 场景 | 内网域名走向 |
|---|---|
| 在办公网 | `DIRECT` → 本地网络 |
| 在外部网络 | 自定义节点 → 容器 SOCKS5 → 隧道 |

精确规则排在最前面，即使下面有泛域名直连规则，也不会自动退回去。

---

## 移植到其他组合

实现只是三块可替换零件：

| 零件 | 可换成 | 注意 |
|---|---|---|
| 企业 SSL VPN 客户端 | WireGuard、OpenConnect、AnyConnect、Tailscale、ZeroTier、各类 SSL VPN | 需要容器内能拿到 `/dev/net/tun` 与 `NET_ADMIN` |
| 容器运行时 | Docker Desktop、Podman、原生 dockerd、WSL 内的 dockerd | 只要支持 `--device` 与 `--cap-add` |
| 分流客户端 | 任意 mihomo 内核的 GUI | 必须支持 `hosts`、`fake-ip-filter`、规则覆写 |
| 容器内 SOCKS5 | danted / gost / sing-box 的 socks inbound | 只需能把"经隧道出去的流量"从本机端口吐出来 |

**适用判据**：客户端会在本机做下面两件事中的至少一件——建虚拟网卡，或修改路由表/系统 DNS。

**不适用**：纯 Web 网关（没有本机进程）、只能在浏览器里跑的应用、
以及**强制校验终端状态**的网关（杀软、补丁、磁盘加密——容器里查不到，登录必被拒）。

---

## 部署检查表

**部署前**

- [ ] 容器运行时可用，`/dev/net/tun` 存在
- [ ] 拿到客户端安装包 + 公司 VPN 域名 + 内网域名/网关 IP/内网 DNS
- [ ] 确认网关**不**强制校验终端状态
- [ ] 规划端口契约（默认 1080/8888/5901），确认宿主上没有冲突

**部署后**

- [ ] 隧道建立（路由条数几百条，不是个位数）
- [ ] 容器内 DNS 指向内网 DNS，不是宿主 DNS
- [ ] 分流客户端最终配置里能看到自定义节点、hosts、规则
- [ ] 规则顺序正确（内网规则在最前）
- [ ] 双线路验收通过（串行）
- [ ] 端口只绑 `127.0.0.1`
- [ ] 登录态卷有备份策略（**注意：卷里存着凭据**，别备份到共享盘）

---

相关文档：[README](../README.md)（原理） ·
[docs/ATRUST-DEPLOY.md](ATRUST-DEPLOY.md)（aTrust 具体落地） ·
[docs/PITFALLS.md](PITFALLS.md)（踩坑记录）
