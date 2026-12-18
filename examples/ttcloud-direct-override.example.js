/**
 * ttcloud（Clash 系客户端）覆写脚本 —— 【办公网 / 直连】版本
 *
 * 场景：人在公司网络里，内网可以直接通。
 *       内网域名 → DIRECT，不经过 aTrust 容器。
 *
 * 这一版和「回家版」是**两份脚本**，不是同一个脚本里的开关。
 * 切换点就是脚本本身 —— 精确规则排在最前面，
 * 即使下面有泛域名直连规则，也不会自动退回去。
 *
 * 用法：贴进 ttcloud 的「覆写脚本」，或保存为 .js 在脚本列表里启用。
 *
 * 占位符请全部替换成你的环境（见 examples/ttcloud-atrust-override.example.js 的清单）。
 */
function main(config) {
  const internalDns = "<internal_dns>";

  // ── 第一层：DNS 兜底 ────────────────────────────────────────────────
  // 内网域名不进 fake-ip 池，并由公司内网 DNS 解析。
  if (!config.dns) config.dns = {};
  if (!Array.isArray(config.dns["fake-ip-filter"])) config.dns["fake-ip-filter"] = [];
  if (!config.dns["nameserver-policy"]) config.dns["nameserver-policy"] = {};

  const internalDomains = ["+.<internal_test_domain>", "+.<internal_corp_domain>"];
  for (const d of internalDomains) {
    if (!config.dns["fake-ip-filter"].includes(d)) config.dns["fake-ip-filter"].push(d);
    config.dns["nameserver-policy"][d] = internalDns;
  }

  // ── 第二层：规则 ────────────────────────────────────────────────────
  // 内网域名与内网 DNS 都直连；
  // 顺序必须在内网规则之前 —— 泛域名直连规则会把内网域名先吃掉。
  const leadingRules = [
    "IP-CIDR," + internalDns + "/32,DIRECT",
    "DOMAIN-SUFFIX,<internal_corp_domain>,DIRECT",
    "DOMAIN-SUFFIX,<internal_test_domain>,DIRECT",
    "DOMAIN-SUFFIX,<public_site>,DIRECT",
    "DOMAIN-SUFFIX,<test_root_domain>,DIRECT",
  ];

  const rules = config.rules || [];
  config.rules = [...leadingRules, ...rules.filter((r) => !leadingRules.includes(r))];
  return config;
}
