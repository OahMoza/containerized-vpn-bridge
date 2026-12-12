/**
 * Clash 覆写脚本：把内网域名指向本机容器里的 VPN 客户端 SOCKS5。
 *
 * 用法：把本文件内容贴进客户端的「覆写脚本」，或保存为 .js 后在脚本列表里选用。
 * 所有 <...> 占位符请替换成你自己的环境，替换完务必重新加载客户端，
 * 并在最终生效的配置里确认 hosts / rules 真的变了。
 *
 * 关键顺序：内网规则必须排在「泛域名直连」规则之前。
 */
function main(config) {
  const name = "CorpVPN";
  const node = { name, type: "socks5", server: "127.0.0.1", port: 1080 };
  const internalDns = "<internal_dns>";

  // ── 第一层：DNS 兜底 ──────────────────────────────────────────────
  // 让内网域名不进 fake-ip 池，并由公司内网 DNS 解析。
  // 没有这一层，内网域名会拿到 198.18.x.x 的假地址。
  if (!config.dns) config.dns = {};
  if (!Array.isArray(config.dns["fake-ip-filter"])) config.dns["fake-ip-filter"] = [];
  if (!config.dns["nameserver-policy"]) config.dns["nameserver-policy"] = {};

  const internalDomains = ["+.<internal_test_domain>", "+.<internal_corp_domain>"];
  for (const domain of internalDomains) {
    if (!config.dns["fake-ip-filter"].includes(domain)) {
      config.dns["fake-ip-filter"].push(domain);
    }
    config.dns["nameserver-policy"][domain] = internalDns;
  }

  // ── 第二层：hosts 写死内网地址（最关键）──────────────────────────
  // 这一层绕开了整条 DNS 链路：宿主的 TUN 会接管容器的 DNS 查询，
  // 查询本身时好时坏；而地址走隧道是稳定的。
  // 多个系统共用一个网关 IP 是正常的，内网网关按 Host 头区分 vhost。
  config.hosts = config.hosts || {};
  Object.assign(config.hosts, {
    "+.<internal_test_domain>": "<internal_gateway_ip>",
    "<host1>.<internal_corp_domain>": "<ip1>",
    "<host2>.<internal_corp_domain>": "<ip2>",
    // …按需继续补充
  });

  // ── 第三层：规则 ────────────────────────────────────────────────
  // 顺序敏感：先内网，再对外站点直连。
  const leadingRules = [
    "DOMAIN-SUFFIX,<internal_test_domain>," + name,
    "DOMAIN-SUFFIX,<internal_corp_domain>," + name,
    // 内网 DNS 自己的查询也要走隧道，否则解析拿不到内网结果
    "IP-CIDR," + internalDns + "/32," + name,
    "DOMAIN-SUFFIX,<public_site>,DIRECT",
    "DOMAIN-SUFFIX,<test_root_domain>,DIRECT",
  ];

  // ── 注册节点 ────────────────────────────────────────────────────
  const proxies = config.proxies || [];
  if (!proxies.some((proxy) => proxy.name === name)) {
    config.proxies = [...proxies, node];
  }

  // ── 把规则置顶，同时保持幂等（重复执行不会堆叠）───────────────────
  const rules = config.rules || [];
  config.rules = [...leadingRules, ...rules.filter((rule) => !leadingRules.includes(rule))];
  return config;
}