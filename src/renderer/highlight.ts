/** 轻量语法高亮：按语言关键字做词法扫描，输出带 class 的 HTML（无依赖，纯文本安全） */

export type LangId =
  | "python" | "js" | "ts" | "json" | "bash" | "html" | "css"
  | "sql" | "go" | "rust" | "java" | "c" | "yaml" | "text";

interface Spec {
  kw: string[];
  lit?: string[];     // 字面量 / 内置名
  hash?: boolean;     // # 行注释
  slash?: boolean;    // // 与 /* */
  triple?: boolean;   // Python 三引号
  backtick?: boolean; // 反引号字符串
  upper?: boolean;    // 大小写不敏感（SQL）
}

const JS_KW = ["break", "case", "catch", "class", "const", "continue", "default", "delete", "do", "else", "export", "extends", "finally", "for", "function", "if", "import", "in", "instanceof", "let", "new", "of", "return", "static", "super", "switch", "this", "throw", "try", "typeof", "var", "void", "while", "yield", "async", "await", "from", "get", "set"];
const TS_KW = JS_KW.concat(["interface", "type", "enum", "implements", "declare", "namespace", "readonly", "public", "private", "protected", "abstract", "as", "satisfies"]);

const SPECS: Partial<Record<LangId, Spec>> = {
  python: {
    kw: ["def", "class", "return", "if", "elif", "else", "for", "while", "break", "continue", "pass", "import", "from", "as", "try", "except", "finally", "raise", "with", "lambda", "yield", "global", "nonlocal", "assert", "del", "in", "is", "not", "and", "or", "async", "await"],
    lit: ["True", "False", "None", "self", "cls", "print", "len", "range", "int", "str", "float", "list", "dict", "set", "tuple"],
    hash: true, triple: true,
  },
  js: { kw: JS_KW, lit: ["true", "false", "null", "undefined", "NaN", "Infinity"], slash: true, backtick: true },
  ts: { kw: TS_KW, lit: ["true", "false", "null", "undefined", "NaN", "Infinity"], slash: true, backtick: true },
  json: { kw: [], lit: ["true", "false", "null"] },
  bash: {
    kw: ["if", "then", "else", "elif", "fi", "for", "while", "do", "done", "case", "esac", "function", "return", "export", "local", "in", "echo", "cd", "ls", "cat", "grep", "sed", "awk", "rm", "cp", "mv", "mkdir", "touch", "sudo", "npm", "pnpm", "yarn", "git", "python", "pip", "node", "curl", "set", "source"],
    hash: true,
  },
  go: { kw: ["package", "import", "func", "var", "const", "type", "struct", "interface", "map", "chan", "go", "defer", "select", "case", "default", "switch", "if", "else", "for", "range", "break", "continue", "return", "fallthrough", "goto"], lit: ["true", "false", "nil"], slash: true, backtick: true },
  rust: { kw: ["fn", "let", "mut", "const", "static", "struct", "enum", "trait", "impl", "for", "while", "loop", "match", "if", "else", "return", "use", "mod", "pub", "crate", "self", "super", "where", "async", "await", "move", "ref", "type"], lit: ["true", "false", "None", "Some", "Ok", "Err"], slash: true },
  java: { kw: ["public", "private", "protected", "class", "interface", "enum", "extends", "implements", "static", "final", "void", "int", "long", "double", "float", "boolean", "char", "byte", "short", "new", "return", "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "try", "catch", "finally", "throw", "throws", "import", "package", "this", "super", "abstract", "synchronized"], lit: ["true", "false", "null"], slash: true },
  c: { kw: ["include", "define", "ifdef", "ifndef", "endif", "int", "long", "short", "char", "float", "double", "void", "struct", "union", "enum", "typedef", "static", "const", "return", "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "goto", "sizeof", "class", "public", "private", "protected", "namespace", "using", "template", "new", "delete", "try", "catch", "throw"], lit: ["NULL", "true", "false", "nullptr"], slash: true, hash: true },
  sql: { kw: ["select", "from", "where", "insert", "into", "values", "update", "set", "delete", "create", "table", "alter", "drop", "index", "join", "left", "right", "inner", "outer", "on", "group", "by", "order", "having", "limit", "offset", "as", "and", "or", "not", "null", "is", "in", "like", "between", "distinct", "count", "sum", "avg", "min", "max", "case", "when", "then", "else", "end", "union", "all"], lit: ["true", "false", "null"], upper: true, slash: false },
  yaml: { kw: ["true", "false", "null", "yes", "no", "on", "off"], hash: true },
  css: { kw: ["import", "media", "keyframes", "font-face", "important"], slash: true },
  html: { kw: ["html", "head", "body", "div", "span", "script", "style", "link", "meta", "title", "a", "p", "ul", "ol", "li", "img", "svg", "path", "button", "input", "form", "table", "tr", "td", "th", "pre", "code", "h1", "h2", "h3", "h4", "section", "header", "footer", "nav", "main", "template"], lit: ["true", "false"] },
};

const ALIAS: Record<string, LangId> = {
  py: "python", python: "python",
  js: "js", javascript: "js", jsx: "js", mjs: "js",
  ts: "ts", typescript: "ts", tsx: "ts",
  json: "json", jsonc: "json",
  sh: "bash", shell: "bash", bash: "bash", zsh: "bash", console: "bash", powershell: "bash", ps1: "bash", cmd: "bash",
  html: "html", xml: "html", vue: "html",
  css: "css", scss: "css", less: "css",
  sql: "sql",
  go: "go", golang: "go",
  rust: "rust", rs: "rust",
  java: "java", kotlin: "java",
  c: "c", cpp: "c", "c++": "c", h: "c", hpp: "c", cs: "c",
  yaml: "yaml", yml: "yaml",
  text: "text", txt: "text", plain: "text",
};

/** 无语言标记时按内容猜测 */
export function detectLang(code: string, hint?: string): LangId {
  const h = String(hint || "").toLowerCase().trim().replace(/^language-/, "");
  if (h && ALIAS[h]) return ALIAS[h];
  const s = String(code || "");
  if (/^\s*[{[][\s\S]*[}\]]\s*$/.test(s) && /"[^"\n]+"\s*:/.test(s)) return "json";
  if (/^\s*#include\b/m.test(s)) return "c";
  if (/^\s*package\s+\w+/m.test(s) || /^\s*func\s+\w+\s*\(/m.test(s)) return "go";
  if (/^\s*(fn\s+\w+|impl\s+|use\s+\w+::)/m.test(s)) return "rust";
  if (/\b(public\s+(class|static)|System\.out\.println|void\s+main\s*\()/.test(s)) return "java";
  if (/^\s*(def|class)\s+\w+/m.test(s) || /^\s*(from\s+[\w.]+\s+import|import\s+\w+)/m.test(s) || /\bprint\s*\(|\belif\b|\bself\./.test(s)) return "python";
  if (/<(!doctype|html|div|span|script|body|head)\b/i.test(s)) return "html";
  if (/^\s*(select|insert|update|delete|create)\b/im.test(s)) return "sql";
  if (/(^|\n)\s*[.#]?[\w-]+\s*\{[^}]*:[^}]*;/m.test(s)) return "css";
  if (/(^|\n)\s*(const|let|var|function|import\s+.*from|export\s+)/m.test(s) || /=>/.test(s)) return "ts";
  if (/(^|\n)\s*(cd|ls|echo|npm|pnpm|yarn|git|python|pip|node|curl|mkdir|rm|cp|mv)\b/m.test(s)) return "bash";
  if (/^\s*[\w-]+:\s+\S/m.test(s)) return "yaml";
  return "text";
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function span(cls: string, text: string): string {
  return '<span class="tok-' + cls + '">' + escHtml(text) + "</span>";
}

/** 高亮一段代码；识别不出语言时原样转义（黑字 + 浅灰底） */
export function highlightCode(code: string, hint?: string): string {
  const lang = detectLang(code, hint);
  const spec = SPECS[lang];
  if (!spec) return escHtml(code);
  const src = String(code || "");
  const lower = new Map<string, string>();
  if (spec.upper) for (const w of spec.kw) lower.set(w.toLowerCase(), "kw");
  const isIdStart = (c: string) => /[A-Za-z_$]/.test(c);
  const isId = (c: string) => /[A-Za-z0-9_$]/.test(c);
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { out += c; i++; continue; }
    // 行注释
    if (spec.hash && c === "#") {
      const e = src.indexOf("\n", i);
      const end = e < 0 ? src.length : e;
      out += span("com", src.slice(i, end));
      i = end;
      continue;
    }
    if (spec.slash && c === "/" && src[i + 1] === "/") {
      const e = src.indexOf("\n", i);
      const end = e < 0 ? src.length : e;
      out += span("com", src.slice(i, end));
      i = end;
      continue;
    }
    if (spec.slash && c === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      const end = e < 0 ? src.length : e + 2;
      out += span("com", src.slice(i, end));
      i = end;
      continue;
    }
    // 三引号字符串（Python）
    if (spec.triple && (src.startsWith('"""', i) || src.startsWith("'''", i))) {
      const q = src.slice(i, i + 3);
      const e = src.indexOf(q, i + 3);
      const end = e < 0 ? src.length : e + 3;
      out += span("str", src.slice(i, end));
      i = end;
      continue;
    }
    // 普通字符串
    if (c === '"' || c === "'" || (spec.backtick && c === "`")) {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === c) { j++; break; }
        if (src[j] === "\n" && c !== "`") break;
        j++;
      }
      out += span("str", src.slice(i, j));
      i = j;
      continue;
    }
    // 数字
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] || ""))) {
      let j = i + 1;
      while (j < src.length && /[0-9a-fA-FxX._]/.test(src[j])) j++;
      out += span("num", src.slice(i, j));
      i = j;
      continue;
    }
    // 标识符 / 关键字
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < src.length && isId(src[j])) j++;
      const word = src.slice(i, j);
      let k = j;
      while (k < src.length && /[ \t]/.test(src[k])) k++;
      const cls = spec.lit && spec.lit.includes(word) ? "lit"
        : (spec.upper ? lower.has(word.toLowerCase()) : spec.kw.includes(word)) ? "kw"
        : src[k] === "(" ? "fn" : "";
      out += cls ? span(cls, word) : word;
      i = j;
      continue;
    }
    out += escHtml(c);
    i++;
  }
  return out;
}
