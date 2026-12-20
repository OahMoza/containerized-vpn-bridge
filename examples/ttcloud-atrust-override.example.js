/**
 * ttcloud（Clash 系客户端）覆写脚本 —— 【外部网络 / 回家】版本
 *
 * 场景：人在公司外网，没有办公网直连能力。
 *       内网流量 → ttcloud 的 CorpVPN 节点 → 127.0.0.1:1080 → aTrust 容器里的隧道。
 *
 * 用法：贴进 ttcloud 的「覆写脚本」，或保存为 .js 在脚本列表里启用。
 * 改完必须重新加载客户端，并确认【最终生效的配置】里真的出现了这些内容：
 *   rg -A3 'hosts:' <配置目录>/config.yaml
 *
 * 占位符请全部替换成你的环境。替换清单：
 *   <internal_corp_domain>   内网主域名（办公系统）
 *   <internal_test_domain>   内网测试环境主域名
 *   <internal_dns>           内网 DNS 服务器地址
 *   <internal_gateway_ip>    内网网关 IP（hosts 写死用）
 *   <public_site>            需要保持直连的对外站点
 *   <test_root_domain>       泛域名直连规则（必须排在内网规则之后）
 */
function main(config) {
  const NODE = "CorpVPN";
  // 容器在宿主上的 SOCKS5 出口。端口契约见 scripts/run-atrust-container.sh。
  const node = { name: NODE, type: "socks5", server: "127.0.0.1", port: 1080 };
  const internalDns = "<internal_dns>";

  // ── 节点注册 ────────────────────────────────────────────────────────
  const proxies = config.proxies || [];
  if (!proxies.some((p) => p.name === NODE)) {
    config.proxies = [...proxies, node];
  }

  // ── 第一层：DNS 兜底 ────────────────────────────────────────────────
  // 内网域名不进 fake-ip 池，并由公司内网 DNS 解析。
  // 少了这一层，内网域名会拿到 198.18.x.x 的假地址，必然连不上。
  if (!config.dns) config.dns = {};
  if (!Array.isArray(config.dns["fake-ip-filter"])) config.dns["fake-ip-filter"] = [];
  if (!config.dns["nameserver-policy"]) config.dns["nameserver-policy"] = {};

  // 注意：最后一项是 aTrust 自己的网关域名（<vpn_portal_domain>）。
  // 它必须排除在 fake-ip 之外 —— 否则容器里的 aTrust 拿不到真实网关 IP，
  // 登录时会报 "Operation failed due to disconnection with the server"。
  const internalDomains = [
    "+.<internal_test_domain>",
    "+.<internal_corp_domain>",
    "<vpn_portal_domain>",
  ];
  for (const d of internalDomains) {
    if (!config.dns["fake-ip-filter"].includes(d)) config.dns["fake-ip-filter"].push(d);
    config.dns["nameserver-policy"][d] = internalDns;
  }

  // ── 第二层：hosts 写死内网地址（最关键）────────────────────────────
  // 这一层绕开整条 DNS 链路：宿主的 TUN 会接管容器的 DNS 查询，
  // 查询本身时好时坏；而地址走隧道是稳定的。
  // 多个系统共用一个网关 IP 是正常的，内网网关按 Host 头区分 vhost。
  config.hosts = config.hosts || {};
  Object.assign(config.hosts, {
    "+.<internal_test_domain>": "<internal_gateway_ip>",
    "<host1>.<internal_corp_domain>": "<ip1>",
    "<host2>.<internal_corp_domain>": "<ip2>",
  });

  // ── 第三层：规则（顺序敏感）────────────────────────────────────────
  // 内网规则必须排在「泛域名直连」规则之前，
  // 否则父子域名关系会让泛规则先把内网域名吃掉。
  const leadingRules = [
    "DOMAIN-SUFFIX,<internal_corp_domain>," + NODE,
    "DOMAIN-SUFFIX,<internal_test_domain>," + NODE,
    // 内网 DNS 自己的查询也要走隧道，否则解析拿不到内网结果
    "IP-CIDR," + internalDns + "/32," + NODE,
    "DOMAIN-SUFFIX,<public_site>,DIRECT",
    "DOMAIN-SUFFIX,<test_root_domain>,DIRECT",
  ];

  const rules = config.rules || [];
  config.rules = [...leadingRules, ...rules.filter((r) => !leadingRules.includes(r))];
  return config;
}
