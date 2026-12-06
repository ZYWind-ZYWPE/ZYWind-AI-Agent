/** 网络搜索与网页抓取：Bing（双源）→ DuckDuckGo 双端点 兜底，全免 Key；fetchPage 支持多编码与正文提取 */

interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function fmt(hits: SearchHit[]): string {
  if (!hits.length) return "无搜索结果。";
  return hits
    .map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`)
    .join("\n");
}

function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Bing 国际版（默认搜索源） */
async function bing(query: string): Promise<SearchHit[]> {
  const r = await fetch("https://www.bing.com/search?q=" + encodeURIComponent(query) + "&setlang=zh-Hans", {
    headers: { "User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error("bing HTTP " + r.status);
  const html = await r.text();
  const hits: SearchHit[] = [];
  // 自然结果块：<li class="b_algo"> … <h2><a href="…">标题</a></h2> … <p>摘要</p>
  const blocks = html.split(/<li class="b_algo/).slice(1);
  for (const block of blocks) {
    const a = /<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!a) continue;
    let url = a[1];
    if (url.startsWith("/")) url = "https://www.bing.com" + url;
    if (!/^https?:\/\//i.test(url)) continue;
    const sn = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const title = stripTags(a[2]);
    if (!title) continue;
    hits.push({ title, url, snippet: sn ? stripTags(sn[1]) : "" });
    if (hits.length >= 8) break;
  }
  return hits;
}

/** Bing 中国版（cn.bing.com，国内网络环境更稳） */
async function bingCn(query: string): Promise<SearchHit[]> {
  const r = await fetch("https://cn.bing.com/search?q=" + encodeURIComponent(query) + "&ensearch=0", {
    headers: { "User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9" },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error("bing-cn HTTP " + r.status);
  const html = await r.text();
  const hits: SearchHit[] = [];
  const blocks = html.split(/<li class="b_algo/).slice(1);
  for (const block of blocks) {
    const a = /<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!a) continue;
    let url = a[1];
    if (url.startsWith("/")) url = "https://cn.bing.com" + url;
    if (!/^https?:\/\//i.test(url)) continue;
    const sn = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const title = stripTags(a[2]);
    if (!title) continue;
    hits.push({ title, url, snippet: sn ? stripTags(sn[1]) : "" });
    if (hits.length >= 8) break;
  }
  return hits;
}

/** DuckDuckGo 免 Key（lite 端点抓取，作为兜底） */
async function duckduckgo(query: string): Promise<SearchHit[]> {
  const r = await fetch("https://lite.duckduckgo.com/lite/?q=" + encodeURIComponent(query), {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error("ddg HTTP " + r.status);
  const html = await r.text();
  const hits: SearchHit[] = [];
  // lite 结果：<a rel="nofollow" href="...">标题</a> + <td class='result-snippet'>摘要</td>
  const linkRe = /<a[^>]+href="([^"]+)"[^>]*class=["']?result-link["']?[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) && hits.length < 8) {
    let url = m[1];
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) url = decodeURIComponent(uddg[1]);
    hits.push({ title: stripTags(m[2]), url, snippet: "" });
  }
  const snipRe = /class=["']?result-snippet["']?[^>]*>([\s\S]*?)<\/td>/gi;
  let i = 0;
  let s: RegExpExecArray | null;
  while ((s = snipRe.exec(html)) && i < hits.length) {
    hits[i++].snippet = stripTags(s[1]);
  }
  return hits;
}

/** DuckDuckGo HTML 端点（第二个兜底，lite 被限流时启用） */
async function duckduckgoHtml(query: string): Promise<SearchHit[]> {
  const r = await fetch("https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query), {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error("ddg-html HTTP " + r.status);
  const html = await r.text();
  const hits: SearchHit[] = [];
  const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && hits.length < 8) {
    let url = m[1];
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) url = decodeURIComponent(uddg[1]);
    const sn = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(html.slice(m.index, m.index + 2000));
    hits.push({ title: stripTags(m[2]), url, snippet: sn ? stripTags(sn[1]) : "" });
  }
  return hits;
}

export async function webSearch(query: string): Promise<string> {
  const errors: string[] = [];
  const providers: { name: string; run: () => Promise<SearchHit[]> }[] = [
    { name: "bing", run: () => bing(query) },
    { name: "bing-cn", run: () => bingCn(query) },
    { name: "duckduckgo", run: () => duckduckgo(query) },
    { name: "duckduckgo-html", run: () => duckduckgoHtml(query) },
  ];
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    // 前两个主力源各试一次，兜底源只试一次；失败快速切换，不反复重试挂死
    try {
      const hits = await p.run();
      if (hits.length) {
        const via = i > 0 ? `\n(经 ${p.name} 搜索)` : "";
        return fmt(hits) + via;
      }
      errors.push(p.name + " 空结果");
    } catch (e: any) {
      errors.push(p.name + "：" + (e?.message || String(e)));
    }
  }
  return "搜索失败：" + errors.join("；");
}

/* ==================== 网页正文抓取（web_fetch） ==================== */

function decodePage(buf: ArrayBuffer, contentType: string): string {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(buf).slice(0, 2048));
  let charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] || "utf-8";
  charset = charset.toLowerCase();
  try {
    if (charset === "gbk" || charset === "gb2312" || charset === "gb18030") return new TextDecoder("gb18030").decode(new Uint8Array(buf));
    if (charset === "big5") return new TextDecoder("big5").decode(new Uint8Array(buf));
    return new TextDecoder("utf-8").decode(new Uint8Array(buf));
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(buf));
  }
}

/** HTML → 可读正文：去 script/style/注释，保留段落与标题结构 */
function htmlToText(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|iframe|canvas|template)[\s\S]*?<\/\1>/gi, "")
    .replace(/<(br|hr)[^>]*>/gi, "\n");
  // 优先取正文容器；找不到就取 body
  const art = /<(article|main)[^>]*>([\s\S]*?)<\/\1>/i.exec(s);
  const body = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(s);
  s = art ? art[2] : (body ? body[1] : s);
  // 块级元素换成换行，保留可读结构
  s = s
    .replace(/<\/(p|div|section|li|tr|h[1-6]|blockquote|pre|td|th)>/gi, "\n")
    .replace(/<h([1-6])[^>]*>/gi, (_m, n) => "\n" + "#".repeat(Number(n)) + " ");
  s = s.replace(/<[^>]+>/g, "");
  s = s
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)));
  // 压缩空白但保留段落换行
  s = s.split(/\n/).map((l) => l.replace(/[ \t\r]+/g, " ").trim()).filter(Boolean).join("\n");
  return s;
}

export interface FetchResult {
  ok: boolean;
  title: string;
  text: string;
  contentType: string;
  bytes: number;
  error?: string;
}

/** 抓取网页并转成模型可读正文（自动多编码、去噪、标题提取） */
export async function fetchPage(rawUrl: string, maxChars = 20000): Promise<FetchResult> {
  let url = String(rawUrl || "").trim();
  if (!url) return { ok: false, title: "", text: "", contentType: "", bytes: 0, error: "URL 为空" };
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  let u: URL;
  try { u = new URL(url); } catch { return { ok: false, title: "", text: "", contentType: "", bytes: 0, error: "URL 格式无效：" + url }; }
  try {
    const r = await fetch(u.toString(), {
      headers: { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8", "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" },
      redirect: "follow",
      signal: AbortSignal.timeout(30000),
    });
    const ct = r.headers.get("content-type") || "";
    const buf = await r.arrayBuffer();
    if (!r.ok) {
      return { ok: false, title: "", text: "", contentType: ct, bytes: buf.byteLength, error: `HTTP ${r.status} ${r.statusText}` };
    }
    const body = decodePage(buf, ct);
    // 非文本类直接拒绝（图片/二进制读正文无意义）
    if (/^(image|audio|video|application\/(octet-stream|zip|pdf|msword|vnd\.))/i.test(ct)) {
      return { ok: false, title: "", text: "", contentType: ct, bytes: buf.byteLength, error: "该 URL 是二进制资源（" + ct.split(";")[0] + "），无法转文本。如需读取本地此类文件请用 read_file/view_image。" };
    }
    const isHtml = /html|xml|xhtml/i.test(ct) || /^\s*<(!doctype|html)/i.test(body);
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body);
    const title = titleMatch ? stripTags(titleMatch[1]) : u.hostname;
    let text = isHtml ? htmlToText(body) : body;
    if (text.length > maxChars) text = text.slice(0, maxChars) + "\n...[正文过长已截断，可用 web_fetch 的 max_chars 参数读取更多，或针对页面内具体链接二次抓取]";
    return { ok: true, title, text: text || "(页面无可提取正文，可能是纯 JS 渲染页面)", contentType: ct.split(";")[0], bytes: buf.byteLength };
  } catch (e: any) {
    const msg = e?.name === "TimeoutError" ? "抓取超时（30 秒）" : (e?.message || String(e));
    return { ok: false, title: "", text: "", contentType: "", bytes: 0, error: msg };
  }
}
