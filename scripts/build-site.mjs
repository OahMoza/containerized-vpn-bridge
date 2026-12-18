#!/usr/bin/env node
/**
 * 把仓库里的 Markdown 生成一个零依赖的静态站点（根目录 index.html）。
 *
 * 为什么需要它：仓库本身是文档 + shell 脚本，没有任何 web 工程，
 * 预览服务识别不到项目类型。把文档渲染成页面之后，Preview 就能直接看。
 *
 * 不装任何依赖，Node 内置模块跑完就结束。
 *
 *   node scripts/build-site.mjs
 */
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/* ── 极简 Markdown 渲染 ─────────────────────────────────────────────── */

const escapeHtml = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const slug = (s) =>
  s.toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-").slice(0, 60);

function inline(text) {
  let out = escapeHtml(text);
  // 行内代码先摘出来，避免里面的 * _ 被当成强调
  const codes = [];
  out = out.replace(/`([^`]+)`/g, (_, code) => {
    codes.push(code);
    return "\u0000" + (codes.length - 1) + "\u0000";
  });
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, src) => `<img src="${src}" alt="${alt}">`);
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    const external = /^https?:/i.test(href);
    return `<a href="${href}"${external ? ' target="_blank" rel="noreferrer noopener"' : ""}>${label}</a>`;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${escapeHtml(codes[Number(i)])}</code>`);
  return out;
}

function renderMarkdown(md) {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const html = [];
  let i = 0;
  let inCode = false;
  let codeLang = "";
  let codeBuf = [];
  let listType = null;
  let inTable = false;
  let tableBuf = [];
  const headings = [];

  const closeList = () => {
    if (listType) {
      html.push(listType === "ul" ? "</ul>" : "</ol>");
      listType = null;
    }
  };
  const closeTable = () => {
    if (inTable) {
      html.push(renderTable(tableBuf));
      inTable = false;
      tableBuf = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];

    // 代码块
    if (/^```/.test(line)) {
      if (!inCode) {
        closeList();
        closeTable();
        inCode = true;
        codeLang = line.slice(3).trim();
        codeBuf = [];
      } else {
        const cls = codeLang ? ` class="lang-${escapeHtml(codeLang)}"` : "";
        if (codeLang === "mermaid") {
          html.push(
            `<pre class="mermaid"${cls}>${escapeHtml(codeBuf.join("\n"))}</pre>`
          );
        } else {
          html.push(`<pre><code${cls}>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
        }
        inCode = false;
        codeBuf = [];
      }
      i++;
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      i++;
      continue;
    }

    // 表格
    if (/^\|/.test(line)) {
      closeList();
      tableBuf.push(line);
      inTable = true;
      i++;
      continue;
    }
    if (inTable && line.trim() === "") {
      closeTable();
      continue;
    }
    closeTable();

    // 标题
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      closeList();
      const level = h[1].length;
      const raw = h[2].trim();
      const id = slug(raw);
      headings.push({ level, raw, id });
      html.push(`<h${level} id="${id}">${inline(raw)}</h${level}>`);
      i++;
      continue;
    }

    // 分隔线
    if (/^(---|___|\*\*\*)\s*$/.test(line)) {
      closeList();
      html.push("<hr>");
      i++;
      continue;
    }

    // 引用
    if (/^>\s?/.test(line)) {
      closeList();
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      html.push(`<blockquote>${renderMarkdown(buf.join("\n"))}</blockquote>`);
      continue;
    }

    // 列表
    const li = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (li) {
      const type = /\d/.test(li[2]) ? "ol" : "ul";
      if (listType !== type) {
        closeList();
        html.push(`<${type}>`);
        listType = type;
      }
      const task = /^\[([ xX])\]\s+(.*)$/.exec(li[3]);
      if (task) {
        const checked = task[1].toLowerCase() === "x" ? " checked" : "";
        html.push(`<li><input type="checkbox" disabled${checked}> ${inline(task[2])}</li>`);
      } else {
        html.push(`<li>${inline(li[3])}</li>`);
      }
      i++;
      continue;
    }
    closeList();

    // 空行
    if (line.trim() === "") {
      i++;
      continue;
    }

    // 段落
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^(#{1,6})\s/.test(lines[i]) &&
      !/^```/.test(lines[i]) &&
      !/^\s*([-*+]|\d+\.)\s/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^(---|___|\*\*\*)\s*$/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    html.push(`<p>${inline(para.join(" "))}</p>`);
  }
  closeList();
  closeTable();
  if (inCode && codeBuf.length) {
    html.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
  }
  return { html: html.join("\n"), headings };
}

function renderTable(rows) {
  const cells = rows
    .filter((r) => !/^\|[\s:|-]+\|$/.test(r.trim()))
    .map((r) =>
      r
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim())
    );
  if (cells.length === 0) return "";
  const head = cells[0];
  const body = cells.slice(1);
  const th = head.map((c) => `<th>${inline(c)}</th>`).join("");
  const tb = body
    .map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
    .join("");
  return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`;
}

/* ── 页面组装 ───────────────────────────────────────────────────────── */

const PAGES = [
  { file: "README.md", title: "总览" },
  ...readdirSync(join(ROOT, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => ({ file: `docs/${f}`, title: f.replace(/\.md$/, "") })),
];

const sections = PAGES.map((page) => {
  const md = readFileSync(join(ROOT, page.file), "utf8");
  const { html, headings } = renderMarkdown(md);
  return { ...page, html, headings };
});

const nav = sections
  .map(
    (s) =>
      `<a class="nav-item" href="#${s.id}">${escapeHtml(s.title)}</a>` +
      s.headings
        .filter((h) => h.level <= 3)
        .map(
          (h) =>
            `<a class="nav-sub" href="#${h.id}" style="padding-left:${14 + (h.level - 1) * 12}px">${escapeHtml(
              h.raw
            )}</a>`
        )
        .join("")
  )
  .join("");

const body = sections
  .map(
    (s) =>
      `<section class="doc" id="${s.id}"><div class="doc-title">${escapeHtml(
        s.file
      )}</div>${s.html}</section>`
  )
  .join("\n");

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>containerized-vpn-bridge</title>
<style>
  :root{
    --bg:#ffffff; --fg:#1f2328; --muted:#656d76; --border:#d0d7de;
    --card:#f6f8fa; --accent:#0969da; --code-bg:#f6f8fa;
  }
  @media (prefers-color-scheme: dark){
    :root{
      --bg:#0d1117; --fg:#e6edf3; --muted:#8b949e; --border:#30363d;
      --card:#161b22; --accent:#58a6ff; --code-bg:#161b22;
    }
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);
    font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}
  .wrap{display:flex;min-height:100vh}
  nav{width:300px;flex:0 0 300px;border-right:1px solid var(--border);
    padding:24px 16px;overflow-y:auto;height:100vh;position:sticky;top:0}
  nav h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 12px}
  .nav-item{display:block;padding:6px 10px;border-radius:6px;font-weight:600;
    color:var(--fg);text-decoration:none}
  .nav-item:hover{background:var(--card);color:var(--accent)}
  .nav-sub{display:block;padding:3px 10px;border-radius:6px;font-size:13px;color:var(--muted);
    text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .nav-sub:hover{color:var(--accent);background:var(--card)}
  main{flex:1;padding:40px 48px 120px;max-width:1100px}
  .hero{border-bottom:1px solid var(--border);padding-bottom:24px;margin-bottom:32px}
  .hero h1{margin:0 0 6px;font-size:28px}
  .hero p{margin:0;color:var(--muted)}
  .doc{margin:0 0 56px;padding-top:8px}
  .doc-title{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);
    border:1px solid var(--border);border-radius:999px;display:inline-block;
    padding:2px 10px;margin-bottom:18px;background:var(--card)}
  h1,h2,h3,h4{line-height:1.35;scroll-margin-top:16px}
  h2{border-bottom:1px solid var(--border);padding-bottom:8px;margin-top:40px}
  a{color:var(--accent);text-decoration:none}
  a:hover{text-decoration:underline}
  code{background:var(--code-bg);border:1px solid var(--border);border-radius:5px;
    padding:1px 5px;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
  pre{background:var(--code-bg);border:1px solid var(--border);border-radius:8px;
    padding:14px 16px;overflow:auto}
  pre code{background:none;border:0;padding:0;font-size:12.5px;line-height:1.6}
  blockquote{margin:16px 0;padding:10px 16px;border-left:3px solid var(--border);
    background:var(--card);color:var(--muted);border-radius:0 6px 6px 0}
  blockquote p{margin:6px 0}
  table{border-collapse:collapse;width:100%;margin:16px 0;font-size:14px}
  th,td{border:1px solid var(--border);padding:8px 12px;text-align:left;vertical-align:top}
  th{background:var(--card)}
  .table-wrap{overflow-x:auto}
  hr{border:0;border-top:1px solid var(--border);margin:28px 0}
  input[type=checkbox]{margin-right:6px}
  .mermaid{background:var(--code-bg)}
  @media (max-width:900px){
    .wrap{flex-direction:column}
    nav{position:static;width:100%;flex:none;height:auto;border-right:0;border-bottom:1px solid var(--border)}
    main{padding:24px 18px 80px}
  }
</style>
</head>
<body>
<div class="wrap">
  <nav>
    <h2>目录</h2>
    ${nav}
  </nav>
  <main>
    <div class="hero">
      <h1>containerized-vpn-bridge</h1>
      <p>容器隔离远程接入客户端，与 Clash 共存组网 —— 文档与脚本</p>
    </div>
    ${body}
  </main>
</div>
<script type="module">
  // mermaid 是可选增强：拉不到 CDN 就退回代码块，不影响阅读
  try {
    const m = await import("https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs");
    m.default.initialize({ startOnLoad: true, theme: "neutral", securityLevel: "loose" });
  } catch (e) { /* 忽略 */ }
</script>
</body>
</html>
`;

writeFileSync(join(ROOT, "index.html"), html, "utf8");
console.log(`生成 index.html（${(html.length / 1024).toFixed(1)} KB，${sections.length} 篇文档）`);
