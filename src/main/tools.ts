/** 工具层：文件/办公/PPT/开发/网络/记忆/任务等工具 + 参数纠错 + 危险确认 + GBK 转码 + 动作审计日志 */
import fs from "fs";
import path from "path";
import { spawn, spawnSync } from "child_process";
import type { Config } from "./store";
import type { TaskItem } from "./types";
import { appendLong, memoryRoot, readSkill, saveCustomSkill, listSkills, readLong, readToday } from "./memory";
import { SKILL_CATEGORIES } from "./builtinSkills";
import { imageDataUrl } from "./attachments";
import {
  loadImage, loadImageTiles, imageSize, resolveCrop, downloadImage,
  isSupportedImage, estimateTokens, VISION_LIMITS, type DetailLevel, type VisionImage,
} from "./vision";
import { webSearch, fetchPage } from "./search";
import { officeReadText, officeEdit, type OfficeOp } from "./office";
import { pptCreate, pptAppendSlide, type PptSlideSpec } from "./pptmake";
import { listDirTool, grepFilesTool } from "./devtools";
import { scaffoldProject, type Stack } from "./scaffold";
import { docCreate, type DocSection } from "./docmake";
import { xlsxCreate, type SheetSpec, type ChartType } from "./sheetmake";
import { meetingMinutes } from "./meeting";

export interface ToolHost {
  workdir: string;
  baseDir: string;
  emit(ev: any): void;
  askConfirm(title: string, detail: string): Promise<boolean>;
  askUser(question: string, options: string[], multiple: boolean): Promise<{ text: string; timeout: boolean }>;
  getConfig(): Config;
  setTasks(tasks: TaskItem[]): void;
  /** 启动后台任务：立即返回任务信息，进程退出后由 Agent 自动续跑（长命令不烧 token） */
  bgStart(command: string, stdin?: string): { id: string; command: string; cwd: string; status: string };
  bgList(): any[];
  bgOutput(id: string): string | null;
  bgKill(id: string): boolean;
  /** 向下一步注入上下文（对齐 harness 的 additionalContexts）：工具做完有副作用的事后提示模型核实 */
  addContext(text: string): void;
}

/** 结构化工具元信息：UI 用它渲染 +N/-N、退出码、错误框；模型只读正文 */
export interface ToolMeta {
  kind?: "edit" | "command" | "read" | "error" | "image";
  path?: string;
  mode?: "write" | "replace";
  added?: number;
  removed?: number;
  command?: string;
  exitCode?: number | null;
  error?: string;
  params?: string[];
  hint?: string;
  detail?: string;
  office?: boolean;
  lines?: number;
  startLine?: number;
  endLine?: number;
  stdinBytes?: number;
  stdinLines?: number;
  /** 后台任务 id（run_command background=true 时返回） */
  bgTaskId?: string;
}

const META_RE = /^@@META([\s\S]*?)@@\n?/;

/** 把 meta 编码进返回值，Agent 解析后发 tool_result.meta，模型侧只看到正文 */
export function withMeta(meta: ToolMeta, text: string): string {
  return "@@META" + JSON.stringify(meta) + "@@\n" + text;
}

export function splitMeta(result: string): { meta: ToolMeta | null; text: string } {
  const m = META_RE.exec(result || "");
  if (!m) return { meta: null, text: result || "" };
  try {
    return { meta: JSON.parse(m[1]) as ToolMeta, text: result.slice(m[0].length) };
  } catch {
    return { meta: null, text: result };
  }
}

/** 参数错误：明确告诉模型是哪一个参数错了、应该怎么改 */
function paramError(tool: string, params: string[], problem: string, correct: string): string {
  return withMeta(
    { kind: "error", params, error: problem, hint: correct },
    `工具调用参数错误：你调用 ${tool} 时，参数 [${params.join(", ")}] 传错或缺失 —— ${problem}。正确写法：${correct}。请修正后重新调用。`,
  );
}

export const TOOL_SCHEMAS = [
  { type: "function", function: {
    name: "read_file",
    description: "读取文件（文本/pdf/Word docx/Excel xlsx/PPT pptx，UTF-8/GBK 自动识别）。Excel 输出 [Sheet!A1=值] 带坐标，PPT 按幻灯片分段，方便精确引用后再用 office_edit 修改。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "文件路径（相对工作目录或绝对路径）" },
      start_line: { type: "number", description: "起始行，从 1 开始，可省略" },
      end_line: { type: "number", description: "结束行（含），可省略；默认最多 2000 行" },
    }, required: ["path"] } } },
  { type: "function", function: {
    name: "office_edit",
    description: "改 Office 文档内容并保留原格式：Word/PPT 用 {path,find,replace} 做精确文本替换（PPT 可加 slide 指定第几页）；Excel 用 {path,sheet,cell,value} 写单元格。先用 read_file 读原文再改。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "文档路径" },
      find: { type: "string", description: "要替换的原文（需精确匹配同一文本节点）" },
      replace: { type: "string", description: "替换后的文本" },
      sheet: { type: "string", description: "Excel 工作表名（可选，默认第一个）" },
      cell: { type: "string", description: "Excel 单元格坐标，如 B3" },
      value: { type: "string", description: "Excel 单元格新值" },
      slide: { type: "number", description: "PPT 幻灯片编号（从 1 开始，可选）" },
    }, required: ["path"] } } },
  { type: "function", function: {
    name: "view_image",
    description: "让模型真正看图。支持本地图片路径或 http(s) 图片链接，path 传数组可一次看多张（≤12张）。detail=low 快速粗看（省 token）/auto 常规/high 高分辨率细看/tile 超大图分块精读。crop 只放大局部（{x,y,width,height}，像素或 '25%'，仅单图）。question 可指定看图重点。返回图片本体+尺寸/格式/token 估算。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "单张图片路径或 http(s) URL（也可用 paths 传数组）" },
      paths: { type: "array", items: { type: "string" }, description: "多张图片路径/URL，一次看完（最多12张）" },
      detail: { type: "string", enum: ["low", "auto", "high", "tile"], description: "看图精度，默认 auto；看小字/设计稿细节用 high，超大截图用 tile" },
      crop: { type: "object", description: "只放大局部区域，仅单图有效；四个值都可写像素数字或 '25%' 百分比", properties: {
        x: { type: "string", description: "左上角 X，如 '100' 或 '25%'" },
        y: { type: "string", description: "左上角 Y，如 '100' 或 '25%'" },
        width: { type: "string", description: "区域宽度，如 '500' 或 '50%'" },
        height: { type: "string", description: "区域高度，如 '500' 或 '50%'" },
      } },
      question: { type: "string", description: "看图时重点回答的问题，引导模型关注区域" },
    }, required: [] } } },
  { type: "function", function: {
    name: "write_file",
    description: "写文件：{path,content} 覆盖整文件；{path,old_text,new_text} 把唯一匹配的 old_text 替换掉。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "文件路径" },
      content: { type: "string", description: "整文件内容" },
      old_text: { type: "string", description: "被替换的原文（必须原样且唯一）" },
      new_text: { type: "string", description: "替换后的文本，省略表示删除" },
    }, required: ["path"] } } },
  { type: "function", function: {
    name: "run_command",
    description: "在工作目录执行 Windows 命令，返回退出码与完整输出。可选 stdin 传入多行标准输入；危险命令会先请用户确认。编译、下载、安装依赖等耗时命令（预计超过 60 秒）应传 background=true 放入后台：立即返回任务 id，你结束当前回复，任务完成后系统会自动把退出码与输出发给你继续，不消耗等待 token。",
    parameters: { type: "object", properties: {
      command: { type: "string", description: "完整命令行" },
      stdin: { type: "string", description: "可选：标准输入文本，多行用 \\n" },
      background: { type: "boolean", description: "可选：true 时放入后台执行，立即返回任务 id；适合编译/下载等长命令" } }, required: ["command"] } } },
  { type: "function", function: {
    name: "bg_task",
    description: "后台任务管理：查看已启动的后台任务列表（含状态）、读取某个任务的输出、或提前终止它。配合 run_command(background=true) 使用。",
    parameters: { type: "object", properties: {
      action: { type: "string", enum: ["list", "output", "kill"], description: "list=列出全部任务；output=查看输出（需 id）；kill=终止（需 id）" },
      id: { type: "string", description: "任务 id，output/kill 时必填" } },
      required: ["action"] } } },
  { type: "function", function: {
    name: "ask_user",
    description: "向用户提问并等待回答。可给 1-10 个选项（界面自动编号 A/B/C），multiple=true 可多选；用户还能填写自定义回答。需要用户做关键选择或补充信息时使用，不要自行假设。",
    parameters: { type: "object", properties: {
      question: { type: "string", description: "要问用户的问题" },
      options: { type: "array", items: { type: "string" }, description: "1-10 个选项文本" },
      multiple: { type: "boolean", description: "是否允许多选，默认 false（单选）" },
    }, required: ["question", "options"] } } },
  { type: "function", function: {
    name: "web_search",
    description: "网络搜索（默认 Bing，失败自动用 DuckDuckGo，均免 Key），返回标题/链接/摘要。",
    parameters: { type: "object", properties: {
      query: { type: "string" } }, required: ["query"] } } },
  { type: "function", function: {
    name: "ppt_create",
    description: "从零创建 PPT 演示文稿（.pptx，16:9）。slides 为页数组，每页 layout 六选一：title 封面(title+subtitle)/toc 目录(bullets)/content 内容(title+bullets，条目前加两个空格为子级)/two_col 双栏对比(title+left+right)/quote 金句(quote+author)/end 结尾(title+subtitle)。accent 为主色(#RRGGBB)。做 PPT 必须先用本工具按大纲整篇生成，再用 read_file 校对、office_edit 微调。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "输出文件路径（.pptx）" },
      title: { type: "string", description: "演示文稿标题" },
      accent: { type: "string", description: "主题色，如 #2E6E5A，可省略" },
      slides: { type: "array", description: "页面数组，每页 {layout,...}", items: { type: "object" } },
    }, required: ["path", "title", "slides"] } } },
  { type: "function", function: {
    name: "ppt_add_slide",
    description: "向已有 .pptx 追加一页（不动原有页）。参数放 slide 对象里，例如 {layout:\"content\", title:\"...\", bullets:[...]}；直接把 layout/title/bullets 放顶层也认。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "已有 .pptx 路径" },
      slide: { type: "object", description: "页面定义：{layout:\"content\", title:\"...\", bullets:[...]}", properties: {
        layout: { type: "string", enum: ["title", "toc", "content", "two_col", "quote", "end", "section", "stats", "table", "timeline", "image"] },
        title: { type: "string" }, subtitle: { type: "string" },
        bullets: { type: "array", items: { type: "string" } },
        left: { type: "array", items: { type: "string" } },
        right: { type: "array", items: { type: "string" } },
        quote: { type: "string" }, author: { type: "string" }, note: { type: "string" },
      } },
    }, required: ["path"] } } },
  { type: "function", function: {
    name: "list_dir",
    description: "列出目录树：摸清项目结构第一步。自动忽略 node_modules/.git/dist 等噪声目录；pattern 按文件/目录名过滤；show_hidden 显示隐藏文件。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "目录路径（相对工作目录或绝对路径，默认工作目录）" },
      depth: { type: "number", description: "展开层级，默认 3，最大 6" },
      pattern: { type: "string", description: "按名称过滤，如 main 或 .test" },
      show_hidden: { type: "boolean", description: "是否显示隐藏文件，默认 false" },
    } } } },
  { type: "function", function: {
    name: "grep_files",
    description: "在文件内容中搜索（正则），返回 文件:行:内容。定位代码/配置必用：比逐个 read_file 快得多。自动跳过二进制与 node_modules/.git。",
    parameters: { type: "object", properties: {
      pattern: { type: "string", description: "正则表达式，如 handleChat|function main" },
      path: { type: "string", description: "搜索范围目录（默认工作目录）" },
      ext: { type: "string", description: "扩展名过滤，如 .ts 或 .ts,.js" },
      ignore_case: { type: "boolean", description: "默认 true 忽略大小写；传 false 精确匹配" },
      max_results: { type: "number", description: "最多返回条数，默认 120" },
    }, required: ["pattern"] } } },
  { type: "function", function: {
    name: "web_fetch",
    description: "抓取网页正文：自动去 script/广告/导航，转成带标题层级的可读文本；自动识别 UTF-8/GBK/Big5。搜索到结果后用本工具读原文。支持网页与 JSON/文本接口；二进制资源会明确拒绝。",
    parameters: { type: "object", properties: {
      url: { type: "string", description: "网页地址（可省略 https://）" },
      max_chars: { type: "number", description: "最多返回字符数，默认 20000" },
    }, required: ["url"] } } },
  { type: "function", function: {
    name: "search_skills",
    description: "检索技能库：按关键词或分类返回匹配技能的名称、分类与简介。不确定该用哪个技能时先调用它，再 load_skill 加载正文。",
    parameters: { type: "object", properties: {
      query: { type: "string", description: "关键词，如 代码审查 / SQL / 周报，可省略" },
      category: { type: "string", description: "分类名，可省略" },
    } } } },
  { type: "function", function: {
    name: "load_skill",
    description: "按名称加载技能正文（先用 search_skills 确认名称）。",
    parameters: { type: "object", properties: {
      name: { type: "string", description: "技能名，须与检索结果一致" } }, required: ["name"] } } },
  { type: "function", function: {
    name: "save_skill",
    description: "新增/更新自定义技能（.md）。仅在用户要求沉淀可复用流程时使用；分类从枚举中选择。",
    parameters: { type: "object", properties: {
      name: { type: "string", description: "技能名" },
      category: { type: "string", enum: SKILL_CATEGORIES.map((c) => c.key), description: "技能分类" },
      desc: { type: "string", description: "一句话简介（含触发关键词）" },
      content: { type: "string", description: "技能正文（Markdown）" },
    }, required: ["name", "category", "desc", "content"] } } },
  { type: "function", function: {
    name: "read_memory",
    description: "按需读取记忆：scope=long 长期记忆 / daily 当日记忆；query 为关键词过滤，可省略。",
    parameters: { type: "object", properties: {
      scope: { type: "string", enum: ["long", "daily"], description: "记忆范围" },
      query: { type: "string", description: "关键词过滤，可省略" },
    }, required: ["scope"] } } },
  { type: "function", function: {
    name: "save_memory",
    description: "把跨会话仍需记住的长期结论追加到长期记忆（克制使用）。",
    parameters: { type: "object", properties: {
      content: { type: "string" } }, required: ["content"] } } },
  { type: "function", function: {
    name: "todo_write",
    description: "整表更新任务清单：接到任务先建清单，再逐项把 todo 改为 doing/done。",
    parameters: { type: "object", properties: {
      tasks: { type: "array", items: { type: "object", properties: {
        title: { type: "string" }, status: { type: "string", enum: ["todo", "doing", "done"] } },
        required: ["title", "status"] } }     }, required: ["tasks"] } } },

  { type: "function", function: {
    name: "scaffold_project",
    description: "从零搭建可运行的全栈/前端/API/Python/静态工程（真实代码、README、.env 样例、测试），不覆盖已有文件。全栈模板=React+Vite+TS 前端 + Node 原生 HTTP API + 代理 + 端到端测试。做网站/应用第一步用它，不要手写一堆零散文件。",
    parameters: { type: "object", properties: {
      root: { type: "string", description: "工程目录（相对工作目录或绝对路径）" },
      stack: { type: "string", enum: ["fullstack", "react", "node", "python", "static"], description: "模板类型，默认 fullstack" },
      name: { type: "string", description: "项目名/展示标题" },
      overwrite: { type: "boolean", description: "是否覆盖已存在文件，默认 false（强烈建议保持 false）" },
    }, required: ["root"] } } },
  { type: "function", function: {
    name: "multi_file_write",
    description: "一次原子化写/改多个文件（最多 40 个），适合脚手架之后批量落地代码。files 元素为 {path,content} 或 {path,old_text,new_text}；任一失败自动回滚全部已写文件。比逐个 write_file 快且不会写一半。",
    parameters: { type: "object", properties: {
      files: { type: "array", items: { type: "object", properties: {
        path: { type: "string" }, content: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" },
      } } },
      stop_on_error: { type: "boolean", description: "默认 true：任一文件失败立即回滚" },
    }, required: ["files"] } } },
  { type: "function", function: {
    name: "git_tool",
    description: "Git 工作流：status/diff/log/branch/add/commit/checkout/restore/pull/push/init。commit 必须给 message；checkout/restore/push 会要求用户确认，绝不静默丢弃改动。",
    parameters: { type: "object", properties: {
      action: { type: "string", enum: ["status", "diff", "log", "branch", "add", "commit", "checkout", "restore", "pull", "push", "init"] },
      files: { type: "array", items: { type: "string" }, description: "add/restore 的文件路径列表" },
      message: { type: "string", description: "commit message（Conventional Commits）" },
      all: { type: "boolean", description: "add 是否 git add -A" },
      branch: { type: "string", description: "checkout 的目标分支" },
      remote: { type: "string", description: "push/pull 的远端，默认 origin" },
      cwd: { type: "string", description: "仓库目录，默认工作目录" },
    }, required: ["action"] } } },
  { type: "function", function: {
    name: "dev_server",
    description: "启动/停止长期运行的本地开发服务（npm run dev、python -m http.server、uvicorn 等），保留日志以便联调。start 后返回访问地址；stop 终止进程树。适合前后端联调与网页预览。",
    parameters: { type: "object", properties: {
      action: { type: "string", enum: ["start", "stop", "status", "logs"], description: "默认 start" },
      id: { type: "string", description: "服务标识，默认 default" },
      command: { type: "string", description: "启动命令，如 npm run dev" },
      cwd: { type: "string", description: "工作目录，默认当前工作目录" },
      ready: { type: "string", description: "可选：日志出现该字符串就提前返回" },
      wait_ms: { type: "number", description: "最多等待毫秒，默认 2000，最大 15000" },
      lines: { type: "number", description: "logs 返回的尾部行数，默认 80" },
    } } } },
  { type: "function", function: {
    name: "office_plan",
    description: "办公交付物先规划再动手：根据目标/受众/交付物生成结构化方案（内容大纲、数据清单、设计系统、页/章节映射、质检清单），可落盘为 Markdown。写报告/PPT/数据报表前先调用，避免内容散、设计乱。",
    parameters: { type: "object", properties: {
      goal: { type: "string", description: "要达成的目标" },
      audience: { type: "string", description: "受众是谁、他们关心什么" },
      deliverables: { type: "array", items: { type: "string" }, description: "如 docx/pptx/xlsx" },
      key_points: { type: "array", items: { type: "string" }, description: "必须覆盖的要点" },
      data: { type: "array", items: { type: "string" }, description: "需要的数据/证据" },
      tone: { type: "string", description: "风格：正式/简洁/说服/教学" },
      deadline: { type: "string" },
      path: { type: "string", description: "可选：把方案写入 .md 文件" },
    }, required: ["goal"] } } },
  { type: "function", function: {
    name: "doc_create",
    description: "从结构化内容生成专业 Word 文档：自动封面、目录域、多级标题、项目符号/编号、表格（表头底色+斑马纹）、提示框、引用、页眉页脚与页码。内容+设计一次到位，生成后用 read_file 回读校对。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "输出 .docx 路径" },
      title: { type: "string" }, subtitle: { type: "string" }, author: { type: "string" }, date: { type: "string" },
      accent: { type: "string", description: "主题色 #RRGGBB" },
      cover: { type: "boolean", description: "是否生成封面，默认 true" },
      toc: { type: "boolean", description: "是否插入自动目录域，默认 true" },
      header: { type: "string" }, footer: { type: "string" },
      sections: { type: "array", description: "章节数组；每节可含 heading/level/text/bullets/numbered/quote/callout/table/page_break", items: { type: "object" } },
    }, required: ["path", "title", "sections"] } } },
  { type: "function", function: {
    name: "xlsx_create",
    description: "从结构化数据生成 Excel 报表：表头样式、列宽、冻结窗格、自动筛选、货币/百分比格式、合计公式，以及柱形图/折线/饼图。适合经营分析、项目台账、行动项跟踪、数据看板。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "输出 .xlsx 路径" },
      title: { type: "string" }, author: { type: "string" }, accent: { type: "string" },
      sheets: { type: "array", description: "工作表数组", items: { type: "object", properties: {
        name: { type: "string" }, title: { type: "string" },
        columns: { type: "array", items: { type: "object", properties: {
          header: { type: "string" }, width: { type: "number" }, format: { type: "string", enum: ["text", "number", "currency", "percent"] },
        } } },
        rows: { type: "array", items: { type: "array" }, description: "二维数组，每行按 columns 顺序" },
        formulas: { type: "object", description: '单元格公式，如 {"C2":"=A2+B2"}' },
        totals: { type: "boolean", description: "自动追加 SUM 合计行" },
        freeze: { type: "string", description: "冻结位置，如 A3" },
        autofilter: { type: "boolean" },
        chart: { type: "object", description: "图表：{type,title,value_col,category_col,anchor_col,anchor_row}", properties: {
          type: { type: "string", enum: ["bar", "line", "pie"] }, title: { type: "string" },
          value_col: { type: "number" }, category_col: { type: "number" },
          anchor_col: { type: "number" }, anchor_row: { type: "number" },
        } },
        notes: { type: "array", items: { type: "string" } },
      } } },
    }, required: ["path", "sheets"] } } },
  { type: "function", function: {
    name: "meeting_minutes",
    description: "会议/复盘/周报一站式落地：把纪要要点、决策、行动项（责任人+截止日）、风险、待确认问题整理成正式 .docx，并同步生成行动项/风险台账 .xlsx。notes 可直接传原始笔记（支持『决议：』『待办：任务|负责人|截止』）。",
    parameters: { type: "object", properties: {
      path: { type: "string", description: "输出 .docx 路径，xlsx 自动同目录生成" },
      title: { type: "string" }, topic: { type: "string" }, date: { type: "string" }, time: { type: "string" },
      place: { type: "string" }, host: { type: "string" }, recorder: { type: "string" },
      attendees: { type: "array", items: { type: "string" } },
      conclusion: { type: "string", description: "一句话结论" },
      summary: { type: "array", items: { type: "string" } },
      decisions: { type: "array", items: { type: "string" } },
      actions: { type: "array", items: { type: "object", properties: {
        task: { type: "string" }, owner: { type: "string" }, due: { type: "string" },
        priority: { type: "string" }, status: { type: "string" }, note: { type: "string" },
      } } },
      risks: { type: "array", items: { type: "object" } },
      questions: { type: "array", items: { type: "string" } },
      next_meeting: { type: "string" }, notes: { type: "string" },
      template: { type: "string", enum: ["meeting", "review", "weekly"] },
      accent: { type: "string" }, export_xlsx: { type: "boolean" },
    }, required: ["path", "title"] } } },
];

/** JSON 协议降级模式下给模型看的工具说明（按用户开关动态生成） */
const TOOL_ARGS_TEXT: Record<string, string> = {
  read_file: '{"path":"文件路径","start_line":1,"end_line":200}',
  view_image: '{"path":"图片路径或URL"} 或 {"paths":["图1.png","图2.png"],"detail":"high"}；局部细看 {"path":"图.png","detail":"high","crop":{"x":"25%","y":"25%","width":"50%","height":"50%"},"question":"重点看左上角文字"}；超大图 {"path":"长截图.png","detail":"tile"}',
  write_file: '正常写 {"path":"路径","content":"完整内容"} 或替换写 {"path":"路径","old_text":"被替换的原文","new_text":"替换为的新文"}',
  run_command: '{"command":"完整命令行","stdin":"可选的多行标准输入（换行写成 \\n）","background":"true=后台执行长命令"}',
  bg_task: '{"action":"list|output|kill","id":"output/kill 时必填的任务 id"}',
  web_search: '{"query":"关键词"}',
  web_fetch: '{"url":"https://example.com/page","max_chars":20000}',
  list_dir: '{"path":"src","depth":3,"pattern":"可选名称过滤"}',
  grep_files: '{"pattern":"正则","path":"src","ext":".ts,.js"}',
  ppt_create: '{"path":"汇报.pptx","title":"标题","accent":"#2E6E5A","slides":[{"layout":"title","title":"标题","subtitle":"副标题"},{"layout":"toc","bullets":["第一部分","第二部分"]},{"layout":"content","title":"页标题","bullets":["要点1","要点2"]},{"layout":"end","title":"谢谢观看"}]}',
  ppt_add_slide: '{"path":"已有.pptx","slide":{"layout":"content","title":"页标题","bullets":["要点"]}}',
  ask_user: '{"question":"问题","options":["选项1","选项2"],"multiple":false}',
  search_skills: '{"query":"关键词","category":"分类名"}',
  load_skill: '{"name":"技能名"}',
  read_memory: '{"scope":"long|daily","query":"关键词"}',
  save_skill: '{"name":"技能名","category":"研发编码","desc":"一句话简介","content":"# 技能正文"}',
  save_memory: '{"content":"内容"}',
  todo_write: '{"tasks":[{"title":"任务","status":"todo|doing|done"}]}',
  scaffold_project: '{"root":"my-app","stack":"fullstack","name":"我的应用"}；stack 可选 fullstack/react/node/python/static',
  multi_file_write: '{"files":[{"path":"src/a.ts","content":"..."},{"path":"src/b.ts","old_text":"旧","new_text":"新"}]}',
  git_tool: '{"action":"status"} / {"action":"commit","message":"feat: 新增功能","all":true} / {"action":"checkout","branch":"main"}',
  dev_server: '{"action":"start","command":"npm run dev","cwd":"my-app","ready":"Local:"} / {"action":"stop","id":"default"}',
  office_plan: '{"goal":"季度经营汇报","audience":"管理层","deliverables":["docx","pptx","xlsx"],"key_points":["增长","成本"]}',
  doc_create: '{"path":"报告.docx","title":"报告","sections":[{"heading":"一、背景","text":"..."},{"heading":"二、数据","table":{"headers":["指标","数值"],"rows":[["收入","100"]]}}]}',
  xlsx_create: '{"path":"报表.xlsx","sheets":[{"name":"销售","columns":[{"header":"月份","width":12},{"header":"收入","format":"currency"}],"rows":[["1月",12000]],"totals":true,"chart":{"type":"bar","title":"收入趋势","value_col":1}}]}',
  meeting_minutes: '{"path":"会议纪要.docx","title":"周会纪要","conclusion":"本周按计划推进","decisions":["采用方案A"],"actions":[{"task":"完成接口","owner":"张三","due":"2026-12-10"}],"risks":[{"risk":"时间紧","mitigation":"先做核心"}]}',
};
/** 参数样例：用于把「正确写法」直接示范给模型（而不是只说缺了什么） */
function sampleValue(spec: any): any {
  switch (String(spec?.type || "")) {
    case "number": case "integer": return 1;
    case "boolean": return true;
    case "array": return [];
    case "object": return {};
    default: return "文本";
  }
}
function exampleFor(schema: any): string {
  const props = schema?.function?.parameters?.properties || {};
  const required: string[] = schema?.function?.parameters?.required || [];
  const out: Record<string, any> = {};
  for (const k of required) out[k] = sampleValue(props[k]);
  return JSON.stringify(out);
}

/** 把模型常见的「字符串化参数」纠回 schema 声明的类型；纠不回来才算错 */
function coerceBySpec(v: any, spec: any): { value: any; ok: boolean } {
  const t = String(spec?.type || "");
  if (!t) return { value: v, ok: true };
  if (t === "string") {
    if (typeof v === "string") return { value: v, ok: true };
    if (typeof v === "number" || typeof v === "boolean") return { value: String(v), ok: true };
    return { value: v, ok: false };
  }
  if (t === "number" || t === "integer") {
    if (typeof v === "number" && Number.isFinite(v)) return { value: t === "integer" ? Math.trunc(v) : v, ok: true };
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      const n = Number(v);
      return { value: t === "integer" ? Math.trunc(n) : n, ok: true };
    }
    return { value: v, ok: false };
  }
  if (t === "boolean") {
    if (typeof v === "boolean") return { value: v, ok: true };
    if (v === "true" || v === 1) return { value: true, ok: true };
    if (v === "false" || v === 0) return { value: false, ok: true };
    return { value: v, ok: false };
  }
  if (t === "array") {
    let arr: any = v;
    if (typeof v === "string") {
      try { arr = JSON.parse(v); } catch { return { value: v, ok: false }; }
    }
    if (!Array.isArray(arr)) return { value: v, ok: false };
    if (!spec?.items) return { value: arr, ok: true };
    return { value: arr.map((x: any) => coerceBySpec(x, spec.items).value), ok: true };
  }
  if (t === "object") {
    let obj: any = v;
    if (typeof v === "string") {
      try { obj = JSON.parse(v); } catch { return { value: v, ok: false }; }
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { value: v, ok: false };
    const props = spec?.properties || {};
    const out: any = { ...obj };
    for (const k of Object.keys(props)) {
      if (out[k] === undefined || out[k] === null) continue;
      out[k] = coerceBySpec(out[k], props[k]).value;
    }
    return { value: out, ok: true };
  }
  return { value: v, ok: true };
}

/**
 * 统一的调用前置校验：工具名存在 / arguments 是 JSON 对象 / 必填项齐全 / 类型可纠正。
 * 原生 function calling 与文本协议都走这里，保证每次调用只有两种结局：
 * 能执行，或得到一条「错在哪 + 正确写法」的可纠错信息，不会带着坏参数进工具体。
 */
export function normalizeToolArgs(name: string, raw: any): { args: Record<string, any>; error?: string } {
  const schema: any = TOOL_SCHEMAS.find((s: any) => s.function.name === name);
  if (!schema) {
    const names = TOOL_SCHEMAS.map((s: any) => s.function.name).join(", ");
    return {
      args: {},
      error: withMeta({ kind: "error", error: "未知工具" },
        `工具调用失败：不存在名为 ${name} 的工具。可用工具：${names}。请从这些工具里重新选择。`),
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      args: {},
      error: withMeta({ kind: "error", error: "arguments 不是对象", hint: exampleFor(schema) },
        `工具调用参数错误：${name} 的 arguments 必须是一个 JSON 对象。正确写法：${exampleFor(schema)}。请修正后重新调用。`),
    };
  }
  const args: Record<string, any> = { ...raw };
  const props = schema.function.parameters?.properties || {};
  const required: string[] = schema.function.parameters?.required || [];
  const missing = required.filter((k) => args[k] === undefined || args[k] === null || args[k] === "");
  if (missing.length) return { args, error: paramError(name, missing, "缺少必填参数", exampleFor(schema)) };
  for (const k of Object.keys(props)) {
    if (args[k] === undefined || args[k] === null) continue;
    const r = coerceBySpec(args[k], props[k]);
    if (!r.ok) return { args, error: paramError(name, [k], `参数类型应为 ${props[k]?.type}`, exampleFor(schema)) };
    args[k] = r.value;
  }
  return { args };
}

export function isToolDisabled(cfg: Config, name: string): boolean {
  return (cfg.disabledTools || []).includes(name);
}
export function toolsView(cfg: Config): any[] {
  return TOOL_SCHEMAS.map((s) => ({
    name: s.function.name,
    desc: s.function.description,
    enabled: !isToolDisabled(cfg, s.function.name),
  }));
}
export function toolsTextPrompt(cfg: Config): string {
  const lines = TOOL_SCHEMAS
    .filter((s) => !isToolDisabled(cfg, s.function.name))
    .map((s) => `- ${s.function.name}: ${TOOL_ARGS_TEXT[s.function.name] || "{}"} —— ${s.function.description}`);
  return "\n可用工具与参数（JSON 对象）：\n" + (lines.join("\n") || "（无可用工具）");
}

const DANGEROUS = /(rm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)|rd\s+\/s|rmdir\s+\/s|del\s+\/[sqf]|format\s+[a-z]:|Remove-Item\s+.*-Recurse|shutdown|diskpart|bcdedit|mkfs|dd\s+if=|reg\s+(add|delete)|taskkill\s+\/f|vssadmin|cipher\s+\/w|certutil\s+-del)/i;

const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonl", ".jsonc", ".js", ".jsx", ".mjs", ".cjs",
  ".ts", ".tsx", ".vue", ".svelte", ".html", ".htm", ".css", ".scss", ".less", ".styl",
  ".py", ".pyw", ".rb", ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".cc", ".cs", ".java",
  ".kt", ".kts", ".swift", ".php", ".pl", ".lua", ".sh", ".bash", ".bat", ".cmd", ".ps1",
  ".sql", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".properties", ".env",
  ".xml", ".svg", ".csv", ".tsv", ".log", ".diff", ".patch", ".gitignore", ".dockerignore",
]);

function isTextFile(p: string): boolean {
  const ext = path.extname(p).toLowerCase();
  if (ext) return TEXT_EXT.has(ext);
  const base = path.basename(p).toUpperCase();
  return ["GITIGNORE", "DOCKERFILE", "MAKEFILE", "README", "LICENSE", "HOSTS", "CMakeLists"].some((x) => base.includes(x));
}

function decode(buf: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buf);
    } catch {
      return buf.toString("utf8");
    }
  }
}

function resolvePath(wd: string, p: string): string {
  const abs = path.isAbsolute(p) ? p : path.join(wd, p);
  return path.normalize(abs);
}

function outsideWorkdir(wd: string, target: string): boolean {
  const rel = path.relative(path.resolve(wd), path.resolve(target));
  return rel.startsWith("..") || path.isAbsolute(rel);
}

/** 真实增删行数（LCS），大文件降级为长度差，避免 O(n*m) 爆内存 */
function lineDiff(before: string, after: string): { added: number; removed: number } {
  const a = before === "" ? [] : before.split(/\r?\n/);
  const b = after === "" ? [] : after.split(/\r?\n/);
  if (a.length * b.length > 4_000_000) {
    return { added: Math.max(0, b.length - a.length), removed: Math.max(0, a.length - b.length) };
  }
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const common = dp[0][0];
  return { added: b.length - common, removed: a.length - common };
}

/** 统计逻辑行数：末尾换行不额外算一空行，空文本为 0 行。 */
function logicalLines(text: string): number {
  if (!text.length) return 0;
  const breaks = (text.match(/\r\n|\r|\n/g) || []).length;
  return breaks + (/(?:\r\n|\r|\n)$/.test(text) ? 0 : 1);
}

function logAction(host: ToolHost, name: string, args: any, result: string, ok: boolean): void {
  try {
    const dir = path.join(host.baseDir, "logs");
    fs.mkdirSync(dir, { recursive: true });
    // 标准输入可能很长或含敏感信息，审计日志只保留规模摘要，不落原文。
    const safeArgs = name === "run_command" && args && typeof args === "object" && typeof args.stdin === "string"
      ? { ...args, stdin: `[已省略 ${Buffer.byteLength(args.stdin, "utf8")} 字节 / ${logicalLines(args.stdin)} 行]` }
      : args;
    fs.appendFileSync(
      path.join(dir, "actions.log"),
      JSON.stringify({ ts: new Date().toISOString(), tool: name, args: safeArgs, ok, result: splitMeta(result).text.slice(0, 4000) }) + "\n",
      "utf-8",
    );
  } catch {
    /* 日志失败不影响工具 */
  }
}

function accessMode(host: ToolHost): string {
  return host.getConfig().accessMode || "full";
}

async function readFileTool(host: ToolHost, args: any): Promise<string> {
  const rawPath = String(args.path || "");
  if (!rawPath.trim()) {
    return paramError("read_file", ["path"], "path 是空的，我没有拿到要读的文件路径", '{"path":"src/main.ts"}');
  }
  const p = resolvePath(host.workdir, rawPath);
  if (accessMode(host) === "workspace" && outsideWorkdir(host.workdir, p)) {
    return withMeta({ kind: "error", path: p, error: "工作目录外读取被拒绝" },
      `读取失败：当前为「仅工作目录」模式，${p} 在工作目录之外。请把 path 改成工作目录内的相对路径，或请用户切换访问限制。`);
  }
  if (!fs.existsSync(p)) {
    return withMeta({ kind: "error", path: p, error: "文件不存在" },
      `读取失败：文件不存在 ${p}。请检查 path 参数；相对路径基于工作目录 ${host.workdir}。`);
  }
  if (!fs.statSync(p).isFile()) {
    return withMeta({ kind: "error", path: p, error: "目标是目录不是文件" },
      `读取失败：${p} 是目录，不是文件。请传具体文件路径；目录请用 run_command 执行 dir 查看。`);
  }
  const ext = path.extname(p).toLowerCase();
  try {
    if (ext === ".pdf") {
      const pdfParse = require("pdf-parse");
      const data = await pdfParse(fs.readFileSync(p));
      const text = String(data.text || "");
      if (!text.trim()) return withMeta({ kind: "error", path: p, error: "PDF 无文本层" },
        `读取失败：${p} 没有可提取的文字（可能是扫描图片 PDF）。图片请用 view_image。`);
      return withMeta({ kind: "read", path: p, lines: text.split("\n").length },
        text.slice(0, 30000) + (text.length > 30000 ? "\n...[已截断]" : ""));
    }
    if (ext === ".docx") {
      const mammoth = require("mammoth");
      const data = await mammoth.extractRawText({ path: p });
      const text = String(data.value || "");
      return withMeta({ kind: "read", path: p, lines: text.split("\n").length },
        text.slice(0, 30000) + (text.length > 30000 ? "\n...[已截断]" : ""));
    }
    // 办公三件套：xlsx / pptx 提取为结构化纯文本（docx 走 mammoth）
    if (ext === ".xlsx" || ext === ".pptx") {
      const text = await officeReadText(p, ext);
      return withMeta({ kind: "read", path: p, lines: text.split("\n").length, office: true },
        text.slice(0, 30000) + (text.length > 30000 ? "\n...[已截断]" : ""));
    }
    if (!isTextFile(p)) {
      return withMeta({ kind: "error", path: p, error: "非文本类文件" },
        `读取失败：${p} 不是文本类文件（扩展名 ${ext || "无"}），不能按文本读取。图片请改用 view_image；其他二进制文件不要尝试文本读取。`);
    }
    const all = decode(fs.readFileSync(p)).split(/\r?\n/);
    if (!all.length) return withMeta({ kind: "read", path: p, lines: 0 }, "(空文件)");
    const startArg = args.start_line === undefined || args.start_line === "" ? 1 : Number(args.start_line);
    const endArg = args.end_line === undefined || args.end_line === "" ? 0 : Number(args.end_line);
    if (!Number.isFinite(startArg) || startArg < 1) {
      return paramError("read_file", ["start_line"], "start_line 必须是大于等于 1 的整数", '{"path":"src/main.ts","start_line":1}');
    }
    if (endArg && (!Number.isFinite(endArg) || endArg < startArg)) {
      return paramError("read_file", ["end_line"], "end_line 必须大于等于 start_line", '{"path":"src/main.ts","start_line":10,"end_line":60}');
    }
    if (startArg > all.length) {
      return withMeta({ kind: "error", path: p, error: "start_line 超出文件行数" },
        `读取失败：${p} 共 ${all.length} 行，你传的 start_line=${startArg} 超出行数。请把 start_line 改到 1~${all.length} 之间。`);
    }
    const start = Math.floor(startArg);
    const end = Math.min(all.length, endArg ? Math.floor(endArg) : start + 1999);
    const numbered = all.slice(start - 1, end).map((l, i) => String(start + i).padStart(5, " ") + " | " + l).join("\n");
    const head = `文件：${p}（共 ${all.length} 行，本次第 ${start}-${end} 行）`;
    return withMeta(
      { kind: "read", path: p, lines: end - start + 1, startLine: start, endLine: end },
      head + "\n" + numbered + (end < all.length ? `\n...[共 ${all.length} 行，可用 start_line/end_line 继续读取]` : ""),
    );
  } catch (e: any) {
    return withMeta({ kind: "error", path: p, error: e?.message || String(e) }, "读取失败：" + (e?.message || String(e)));
  }
}

async function officeEditTool(host: ToolHost, args: any): Promise<string> {
  const rawPath = String(args.path || "");
  if (!rawPath.trim()) return paramError("office_edit", ["path"], "path 是空的", '{"path":"报告.docx","find":"旧文","replace":"新文"}');
  const p = resolvePath(host.workdir, rawPath);
  if (accessMode(host) === "workspace" && outsideWorkdir(host.workdir, p)) {
    return withMeta({ kind: "error", path: p, error: "工作目录外写入被拒绝" },
      `修改失败：当前为「仅工作目录」模式，${p} 在工作目录之外。`);
  }
  if (accessMode(host) === "readonly") {
    return withMeta({ kind: "error", path: p, error: "只读模式禁止修改" },
      "修改失败：当前为只读模式，请用户切换到「完全访问」或「仅工作目录」后重试。");
  }
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
    return withMeta({ kind: "error", path: p, error: "文件不存在" }, `修改失败：文件不存在 ${p}。`);
  }
  const ext = path.extname(p).toLowerCase();
  if (![".docx", ".xlsx", ".xlsm", ".pptx"].includes(ext)) {
    return paramError("office_edit", ["path"], `不支持修改 ${ext}，仅支持 .docx / .xlsx / .pptx`,
      '{"path":"数据.xlsx","cell":"B3","value":"新值"}');
  }
  const ops: OfficeOp[] = Array.isArray(args.ops) && args.ops.length
    ? args.ops
    : [{ find: args.find, replace: args.replace, sheet: args.sheet, cell: args.cell, value: args.value, slide: args.slide } as OfficeOp];
  if (!ops.some((o) => (o.find !== undefined && String(o.find).length) || (o.cell && o.value !== undefined))) {
    return paramError("office_edit", ["find/replace 或 cell/value"], "没有给出任何有效修改",
      '{"path":"报告.docx","find":"2025年","replace":"2026年"}');
  }
  try {
    const before = fs.statSync(p).size;
    const r = await officeEdit(p, ops);
    const after = fs.statSync(p).size;
    host.emit({ type: "artifact", kind: "change", source: "office_edit", path: p, size: after,
      name: path.basename(p), ext, added: 0, removed: 0, mode: "replace" });
    return withMeta({ kind: "edit", path: p, mode: "replace", added: 0, removed: 0, detail: r.detail },
      `已修改 ${p}：${r.changed} 处变更（${before}→${after} 字节）\n位置：${r.detail}\n原格式与样式已保留。`);
  } catch (e: any) {
    const msg = String(e?.message || "修改失败");
    const hint = /EBUSY|EPERM|EACCES/.test(msg)
      ? "文件可能正在 Office 里打开，请关闭该文件后重试。"
      : "请检查 find 是否与文档原文完全一致（可先用 read_file 读取）。";
    return withMeta({ kind: "error", path: p, error: msg }, `修改失败：${msg}。${hint}`);
  }
}

async function writeFileTool(host: ToolHost, args: any): Promise<string> {
  const rawPath = String(args.path || "");
  if (!rawPath.trim()) {
    return paramError("write_file", ["path"], "path 是空的，我没有拿到要写的文件路径", '{"path":"src/main.ts","content":"..."}');
  }
  const p = resolvePath(host.workdir, rawPath);
  const mode = accessMode(host);
  if (mode === "readonly") {
    return withMeta({ kind: "error", path: p, error: "只读模式禁止写入" },
      "写入失败：当前为只读模式，禁止写文件。请用户在首页切换到「完全访问」或「仅工作目录」后重试。");
  }
  if (outsideWorkdir(host.workdir, p)) {
    if (mode === "workspace") {
      return withMeta({ kind: "error", path: p, error: "工作目录外写入被拒绝" },
        `写入失败：当前为「仅工作目录」模式，${p} 在工作目录之外。请把 path 改成工作目录内的路径。`);
    }
    const ok = await host.askConfirm("越界写入确认", "Agent 想把文件写到工作目录之外：\n\n" + p + "\n\n是否允许？");
    if (!ok) return withMeta({ kind: "error", path: p, error: "用户拒绝越界写入" }, "写入失败：用户拒绝了越界写入。请在用户允许的工作目录内写文件。");
  }

  const hasOld = args.old_text !== undefined && String(args.old_text) !== "";
  const hasContent = args.content !== undefined;
  const writeHint = '正常写：{"path":"路径","content":"完整内容"}；替换写：{"path":"路径","old_text":"被替换的原文","new_text":"替换为的新文"}';

  if (!hasOld && !hasContent) {
    return paramError("write_file", ["content", "old_text"], "既没传 content 也没传 old_text，我不知道你要写入还是替换", writeHint);
  }
  if (hasOld && hasContent) {
    return paramError("write_file", ["content", "old_text"], "同时传了 content 和 old_text，两种模式不能混用", writeHint);
  }

  if (hasOld) {
    const oldText = String(args.old_text);
    const newText = args.new_text === undefined || args.new_text === null ? "" : String(args.new_text);
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
      return withMeta({ kind: "error", path: p, mode: "replace", error: "替换模式下文件不存在" },
        `替换写失败：文件 ${p} 不存在，替换模式不能创建新文件。如果要新建，请改用正常写模式 {"path":"${rawPath}","content":"..."}。`);
    }
    if (!isTextFile(p)) {
      return withMeta({ kind: "error", path: p, mode: "replace", error: "非文本类文件" },
        `替换写失败：${p} 不是文本类文件，不能做文本替换。请改用正常写模式覆盖文件。`);
    }
    const before = decode(fs.readFileSync(p));
    const count = before.split(oldText).length - 1;
    if (count === 0) {
      return withMeta({ kind: "error", path: p, mode: "replace", error: "old_text 未找到" },
        `替换写失败：在 ${p} 中找不到你传的 old_text。请把 old_text 原样复制自文件内容（注意空格、缩进、换行和全角半角），或改用正常写模式。`);
    }
    if (count > 1) {
      return withMeta({ kind: "error", path: p, mode: "replace", error: "old_text 匹配多处" },
        `替换写失败：old_text 在 ${p} 中匹配到 ${count} 处，无法确定改哪一处。请把 old_text 加长到包含足够上下文、保证唯一匹配后重试。`);
    }
    const after = before.replace(oldText, newText);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, after, "utf-8");
    const { added, removed } = lineDiff(before, after);
    host.emit({
      type: "artifact", kind: "change", source: "write_file", path: p,
      size: Buffer.byteLength(after, "utf-8"), name: path.basename(p), ext: path.extname(p).toLowerCase(),
      added, removed, mode: "replace",
    });
    const detail = `被替换的：\n${oldText}\n\n替换为的：\n${newText || "(空，表示删除)"}`;
    return withMeta(
      { kind: "edit", path: p, mode: "replace", added, removed, detail: detail.slice(0, 4000) },
      `已替换 ${p}（+${added} / -${removed} 行）\n${detail.slice(0, 3000)}`,
    );
  }

  const content = String(args.content ?? "");
  let before = "";
  if (fs.existsSync(p) && fs.statSync(p).isFile()) {
    try { before = isTextFile(p) ? decode(fs.readFileSync(p)) : ""; } catch { /* 忽略 */ }
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf-8");
  const size = Buffer.byteLength(content, "utf-8");
  const { added, removed } = lineDiff(before, content);
  host.emit({
    type: "artifact", kind: "change", source: "write_file", path: p, size,
    name: path.basename(p), ext: path.extname(p).toLowerCase(), added, removed, mode: "write",
  });
  return withMeta(
    { kind: "edit", path: p, mode: "write", added, removed, detail: content.slice(0, 4000) },
    `已写入 ${p}（${size} 字节，+${added} / -${removed} 行）\n写什么：\n${content.slice(0, 3000)}`,
  );
}

async function runCommandTool(host: ToolHost, args: any, signal?: AbortSignal): Promise<string> {
  const cmd = String(args.command || "");
  if (!cmd.trim()) {
    return paramError("run_command", ["command"], "command 是空的，我没有拿到要执行的命令", '{"command":"npm run build"}');
  }

  const hasStdin = args.stdin !== undefined && args.stdin !== null;
  if (hasStdin && typeof args.stdin !== "string") {
    return paramError("run_command", ["stdin"], "stdin 必须是字符串，不能传对象、数字或数组",
      '{"command":"python demo.py","stdin":"第一行\\n第二行\\n"}');
  }
  const stdinText = hasStdin ? args.stdin as string : "";
  const stdinBytes = Buffer.byteLength(stdinText, "utf-8");
  const stdinLines = logicalLines(stdinText);

  if (accessMode(host) === "readonly") {
    return withMeta({ kind: "error", command: cmd, error: "只读模式禁止执行命令" },
      "命令执行失败：当前为只读模式，禁止执行命令。请用户在首页切换到「完全访问」或「仅工作目录」后重试。");
  }
  // 同时检查命令与标准输入，避免通过 `node -` / `python -` 把危险脚本藏进 stdin。
  const dangerProbe = cmd + "\n" + stdinText;
  if (DANGEROUS.test(dangerProbe)) {
    const stdinPreview = hasStdin ? "\n\n标准输入（预览）：\n" + stdinText.slice(0, 2000) : "";
    const ok = await host.askConfirm("危险命令确认", "Agent 想执行以下命令（命中危险操作规则）：\n\n" + cmd + stdinPreview + "\n\n是否允许执行？");
    if (!ok) {
      return withMeta({ kind: "error", command: cmd, error: "用户拒绝执行危险命令" },
        `命令执行失败：用户拒绝了这条危险命令：${cmd}。请改用安全的等价命令，或请用户手动执行。`);
    }
  }

  // 后台模式：立即返回任务 id，AI 结束当前回合；进程退出后系统自动通知续跑，不烧等待 token
  if (args.background === true) {
    const info = host.bgStart(cmd, hasStdin ? stdinText : undefined);
    return withMeta(
      { kind: "command", command: cmd, bgTaskId: info.id, exitCode: 0, detail: "后台任务已启动" },
      [
        `后台任务已启动：id=${info.id}`,
        `命令：${cmd}`,
        "你现在应立即结束本轮回复：不要再调用任何工具，也不要写长总结。",
        "任务完成后系统会自动把退出码与输出末尾发给你，届时再继续下一步。",
        "等待期间如需查看输出或提前终止，可用 bg_task 工具（action=output/kill，id=" + info.id + "）。",
      ].join("\n"),
    );
  }

  if (signal?.aborted) {
    return withMeta({ kind: "error", command: cmd, error: "任务已停止" }, "命令未执行：任务已被用户停止。");
  }
  return await new Promise<string>((resolve) => {
    const child = spawn(cmd, { shell: true, cwd: host.workdir, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    // 输出上限：命令刷屏（比如循环打日志）时不能把主进程内存撑爆，超限部分直接丢弃
    const RAW_CAP = 5 * 1024 * 1024;
    let outBytes = 0;
    let errBytes = 0;
    let dropped = 0;
    let settled = false;
    let stdinError: Error | null = null;
    let cleanup: () => void = () => {};
    const finish = (text: string, meta: ToolMeta) => {
      if (settled) return;
      settled = true;
      try { cleanup(); } catch { /* 忽略 */ }
      resolve(withMeta(meta, text));
    };
    child.stdout?.on("data", (d: Buffer) => {
      if (outBytes + errBytes >= RAW_CAP) { dropped += d.length; return; }
      out.push(d); outBytes += d.length;
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (outBytes + errBytes >= RAW_CAP) { dropped += d.length; return; }
      err.push(d); errBytes += d.length;
    });

    // 即使没有 stdin 也要关闭它；读取 stdin 到 EOF 的命令才不会一直等到超时。
    const stdinStream = child.stdin;
    if (stdinStream) {
      stdinStream.on("error", (e: any) => {
        // 命令提前退出、不再读取输入属于正常竞态，不应把成功命令误判为失败。
        // Windows 上管道提前关闭有时表现为 EPIPE、EOF 或 write EOF。
        const code = String(e?.code || "");
        const message = String(e?.message || "");
        if (code === "EPIPE" || code === "EOF" || code === "ERR_STREAM_WRITE_AFTER_END" || /write EOF/i.test(message)) return;
        if (!stdinError) stdinError = e instanceof Error ? e : new Error(String(e));
      });
      try {
        stdinStream.end(hasStdin ? Buffer.from(stdinText, "utf-8") : undefined);
      } catch (e: any) {
        stdinError = e instanceof Error ? e : new Error(String(e));
        try { stdinStream.destroy(); } catch { /* 忽略 */ }
      }
    } else if (hasStdin) {
      stdinError = new Error("无法打开子进程标准输入");
    }

    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill(); } catch { /* 忽略 */ }
      try { child.stdin?.destroy(); } catch { /* 忽略 */ }
      finish(`命令：${cmd}\n状态：超时（180 秒），已终止。`,
        { kind: "error", command: cmd, exitCode: null, error: "命令执行超时（180 秒）" });
    }, 180000);
    // 用户停止 / 上层超时：真正 kill 子进程，而不是让命令在后台偷偷跑完
    const onAbort = () => {
      if (settled) return;
      clearTimeout(timer);
      try { child.kill(); } catch { /* 忽略 */ }
      try { child.stdin?.destroy(); } catch { /* 忽略 */ }
      finish(`命令：${cmd}\n状态：已被用户停止。`,
        { kind: "error", command: cmd, exitCode: null, error: "任务已停止" });
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      cleanup = () => {
        clearTimeout(timer);
        try { signal.removeEventListener("abort", onAbort); } catch { /* 忽略 */ }
      };
    } else {
      cleanup = () => clearTimeout(timer);
    }
    child.on("error", (e) => {
      clearTimeout(timer);
      finish(`命令：${cmd}\n启动失败：${e.message}`,
        { kind: "error", command: cmd, exitCode: null, error: "命令启动失败：" + e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      let stdout = decode(Buffer.concat(out));
      let stderr = decode(Buffer.concat(err));
      if (stdout.length > 20000) stdout = stdout.slice(0, 20000) + "\n...[输出已截断]";
      if (stderr.length > 20000) stderr = stderr.slice(0, 20000) + "\n...[输出已截断]";
      if (stdinError) stderr += (stderr ? "\n" : "") + `[标准输入写入失败] ${stdinError.message}`;
      if (dropped) stderr += (stderr ? "\n" : "") + `[输出过大，已丢弃约 ${Math.round(dropped / 1024)} KB]`;
      const lines = [
        `命令：${cmd}`,
        hasStdin ? `标准输入：${stdinBytes} 字节 / ${stdinLines} 行` : "",
        `退出码：${code}`,
        `标准输出：\n${stdout.trim() || "(空)"}`,
        stderr.trim() ? `标准错误：\n${stderr.trim()}` : "",
      ].filter(Boolean).join("\n");
      finish(lines, {
        kind: "command",
        command: cmd,
        exitCode: code,
        error: stdinError
          ? "标准输入写入失败：" + stdinError.message
          : code === 0 ? undefined : `命令以非零退出码 ${code} 结束`,
        detail: stderr.trim() || stdout.trim(),
        ...(hasStdin ? { stdinBytes, stdinLines } : {}),
      });
    });
  });
}

/** 批量写文件：先全部校验、再统一写入；任何一步失败都回滚到写之前的状态 */
async function multiFileWriteTool(host: ToolHost, args: any): Promise<string> {
  const list: any[] = Array.isArray(args.files) ? args.files : [];
  if (!list.length) return paramError("multi_file_write", ["files"], "files 为空", '{"files":[{"path":"a.ts","content":"..."}]}');
  if (list.length > 40) return paramError("multi_file_write", ["files"], "一次最多 40 个文件", "请把大批文件拆成多次调用");
  const mode = accessMode(host);
  if (mode === "readonly") return withMeta({ kind: "error", error: "只读模式禁止写入" }, "批量写入失败：当前为只读模式。");
  const targets = list.map((f: any, i: number) => ({ i, raw: String(f?.path || ""), p: resolvePath(host.workdir, String(f?.path || "")), f }));
  const outside = targets.filter((t) => outsideWorkdir(host.workdir, t.p));
  if (outside.length && mode === "workspace") {
    return withMeta({ kind: "error", error: "工作目录外写入被拒绝" }, `批量写入失败：以下文件在工作目录之外：${outside.map((t) => t.raw).join(", ")}`);
  }
  if (outside.length) {
    const ok = await host.askConfirm("越界批量写入确认", `Agent 想写 ${outside.length} 个工作目录外的文件：\n${outside.map((t) => t.p).join("\n")}\n\n是否允许？`);
    if (!ok) return withMeta({ kind: "error", error: "用户拒绝越界写入" }, "批量写入失败：用户拒绝了越界写入。");
  }
  interface Plan { p: string; content?: string; old?: string; next?: string; before: Buffer | null; existed: boolean; raw: string }
  const plan: Plan[] = [];
  for (const t of targets) {
    if (!t.raw.trim()) return paramError("multi_file_write", [`files[${t.i}].path`], "path 为空", '{"path":"src/a.ts","content":"..."}');
    const hasContent = t.f.content !== undefined;
    const hasOld = t.f.old_text !== undefined && String(t.f.old_text) !== "";
    if (hasContent === hasOld) {
      return paramError("multi_file_write", [`files[${t.i}]`], "每个文件必须且只能使用 content 或 old_text 一种模式", '{"path":"a.ts","content":"完整内容"} 或 {"path":"a.ts","old_text":"旧","new_text":"新"}');
    }
    const existed = fs.existsSync(t.p);
    if (hasOld) {
      if (!existed || !fs.statSync(t.p).isFile()) return withMeta({ kind: "error", path: t.p, error: "替换模式下文件不存在" }, `批量写入失败：${t.raw} 不存在，替换模式不能新建文件。`);
      if (!isTextFile(t.p)) return withMeta({ kind: "error", path: t.p, error: "非文本不能替换" }, `批量写入失败：${t.raw} 不是文本文件。`);
      const before = decode(fs.readFileSync(t.p));
      const old = String(t.f.old_text);
      if (before.split(old).length - 1 !== 1) return withMeta({ kind: "error", path: t.p, error: "old_text 不唯一或未找到" }, `批量写入失败：${t.raw} 的 old_text 必须原样且只出现一次。`);
      plan.push({ p: t.p, old, next: t.f.new_text === undefined || t.f.new_text === null ? "" : String(t.f.new_text), before: fs.readFileSync(t.p), existed, raw: t.raw });
    } else {
      plan.push({ p: t.p, content: String(t.f.content ?? ""), before: existed ? fs.readFileSync(t.p) : null, existed, raw: t.raw });
    }
  }
  let added = 0, removed = 0;
  const done: typeof plan = [];
  for (const item of plan) {
    try {
      const after = item.content !== undefined ? item.content : decode(item.before!).split(item.old!).join(item.next!);
      const d = lineDiff(item.before ? decode(item.before) : "", after);
      added += d.added; removed += d.removed;
      fs.mkdirSync(path.dirname(item.p), { recursive: true });
      fs.writeFileSync(item.p, after, "utf-8");
      done.push(item);
    } catch (e: any) {
      for (const r of done.slice().reverse()) {
        try { if (r.before) fs.writeFileSync(r.p, r.before); else fs.unlinkSync(r.p); } catch { /* ignore */ }
      }
      return withMeta({ kind: "error", error: e?.message || String(e), params: ["files"] },
        `批量写入失败并已回滚 ${done.length} 个文件：${e?.message || e}`);
    }
  }
  return withMeta({ kind: "edit", mode: "write", added, removed, detail: plan.map((p) => p.raw).join(", ") },
    `已原子写入 ${plan.length} 个文件（+${added}/-${removed}）：\n${plan.map((p) => "- " + p.raw).join("\n")}`);
}

/** 直接以 argv 方式执行命令，避免 shell 注入；供 git/服务管理复用 */
async function runBinary(bin: string, argv: string[], cwd: string): Promise<{ code: number | null; out: string; err: string }> {
  return await new Promise((resolve) => {
    const child = spawn(bin, argv, { cwd, windowsHide: true });
    const o: Buffer[] = [], e: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      resolve({ code: null, out: decode(Buffer.concat(o)).slice(0, 20000), err: "执行超时（120 秒）" });
    }, 120000);
    child.stdout?.on("data", (d: Buffer) => o.push(d));
    child.stderr?.on("data", (d: Buffer) => e.push(d));
    child.on("error", (err) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      resolve({ code: null, out: "", err: String(err?.message || err) });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      resolve({ code, out: decode(Buffer.concat(o)).slice(-20000), err: decode(Buffer.concat(e)).slice(-20000) });
    });
  });
}

async function gitTool(host: ToolHost, args: any): Promise<string> {
  const action = String(args.action || "status");
  const cwd = args.cwd ? resolvePath(host.workdir, String(args.cwd)) : host.workdir;
  if (!fs.existsSync(path.join(cwd, ".git")) && action !== "init") {
    return withMeta({ kind: "error", error: "不是 Git 仓库" }, `Git 操作失败：${cwd} 下没有 .git。请先 git init 或切换工作目录。`);
  }
  const cmds: string[][] = [];
  const files = Array.isArray(args.files) ? args.files.map((f: any) => String(f)) : [];
  let needConfirm = "";
  switch (action) {
    case "status": cmds.push(["status", "--short", "--branch"]); break;
    case "diff": cmds.push(["diff", "--stat"], ["diff"]); break;
    case "log": cmds.push(["log", "--oneline", "-n", "20", "--decorate"]); break;
    case "branch": cmds.push(["branch", "-a"]); break;
    case "init": cmds.push(["init"]); break;
    case "add":
      if (files.length) cmds.push(["add", "--", ...files]);
      else if (args.all) cmds.push(["add", "-A"]);
      else return paramError("git_tool", ["files", "all"], "add 需要 files 或 all:true", '{"action":"add","files":["src/a.ts"]} 或 {"action":"add","all":true}');
      break;
    case "commit": {
      const msg = String(args.message || "").trim();
      if (!msg) return paramError("git_tool", ["message"], "commit 必须有 message", '{"action":"commit","message":"feat: 新增功能","all":true}');
      if (args.all) cmds.push(["add", "-A"]);
      else if (files.length) cmds.push(["add", "--", ...files]);
      cmds.push(["commit", "-m", msg]);
      break;
    }
    case "checkout": {
      const b = String(args.branch || "");
      if (!/^[A-Za-z0-9._\/-]{1,100}$/.test(b)) return paramError("git_tool", ["branch"], "branch 不合法", '{"action":"checkout","branch":"main"}');
      needConfirm = `切换到分支 ${b}（未提交的改动可能丢失）`;
      cmds.push(["checkout", b]);
      break;
    }
    case "restore":
      if (!files.length) return paramError("git_tool", ["files"], "restore 需要 files", '{"action":"restore","files":["src/a.ts"]}');
      needConfirm = `丢弃 ${files.length} 个文件的本地改动（不可恢复）`;
      cmds.push(["restore", "--", ...files]);
      break;
    case "pull":
      needConfirm = "拉取远端代码，可能改变工作区";
      cmds.push(["pull", String(args.remote || "origin")]);
      break;
    case "push":
      needConfirm = "推送到远端仓库";
      cmds.push(["push", String(args.remote || "origin"), ...(args.branch ? [String(args.branch)] : [])]);
      break;
    default:
      return paramError("git_tool", ["action"], "不支持的 action", "status/diff/log/branch/add/commit/checkout/restore/pull/push/init");
  }
  if (needConfirm && !await host.askConfirm("Git 操作确认", "Agent 想执行：" + needConfirm + "\n\n是否允许？")) {
    return withMeta({ kind: "error", error: "用户拒绝 Git 操作" }, `Git 操作已取消：${needConfirm}。`);
  }
  const outs: string[] = [];
  let last: { code: number | null; out: string; err: string } = { code: 0, out: "", err: "" };
  for (const cmd of cmds) {
    last = await runBinary("git", cmd, cwd);
    outs.push(`$ git ${cmd.join(" ")}\n${last.out.trim() || "(无输出)"}${last.err.trim() ? "\n" + last.err.trim() : ""}\n[退出码 ${last.code}]`);
    if (last.code !== 0) break;
  }
  return withMeta({ kind: "command", command: "git " + cmds.map((c) => c.join(" ")).join(" && "), exitCode: last.code, error: last.code === 0 ? undefined : last.err.trim() || "Git 命令失败" }, outs.join("\n\n").slice(0, 24000));
}

interface DevProc { child: any; cmd: string; cwd: string; log: string[]; started: number }
const devServers = new Map<string, DevProc>();
function killDev(p: DevProc): void {
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(p.child.pid), "/T", "/F"], { windowsHide: true });
    else p.child.kill("SIGTERM");
  } catch { /* ignore */ }
}
process.on("exit", () => { for (const p of devServers.values()) killDev(p); });

async function devServerTool(host: ToolHost, args: any): Promise<string> {
  const action = String(args.action || "start");
  const id = String(args.id || "default").slice(0, 40);
  const cur = devServers.get(id);
  if (action === "status") {
    const rows = [...devServers.entries()].map(([k, p]) => `${k}: ${p.cmd} (${p.child.pid}, ${Math.round((Date.now() - p.started) / 1000)}s)`);
    return "开发服务：\n" + (rows.length ? rows.join("\n") : "（无运行中的服务）");
  }
  if (action === "logs") {
    if (!cur) return withMeta({ kind: "error", error: "服务不存在" }, `没有名为 ${id} 的运行中服务。`);
    const n = Math.max(1, Math.min(500, Number(args.lines) || 80));
    return cur.log.slice(-n).join("\n") || "（暂无日志）";
  }
  if (action === "stop") {
    if (!cur) return withMeta({ kind: "error", error: "服务不存在" }, `没有名为 ${id} 的运行中服务。`);
    killDev(cur); devServers.delete(id);
    return `已停止开发服务 ${id}（${cur.cmd}）。`;
  }
  if (action !== "start") return paramError("dev_server", ["action"], "action 不合法", "start/stop/status/logs");
  if (cur && cur.child.exitCode === null) return withMeta({ kind: "error", error: "服务已在运行" }, `服务 ${id} 已在运行：${cur.cmd}。先看日志：{"action":"logs","id":"${id}"}；要重启先 stop。`);
  const cmd = String(args.command || "").trim();
  if (!cmd) return paramError("dev_server", ["command"], "command 为空", '{"action":"start","command":"npm run dev"}');
  if (accessMode(host) === "readonly") return withMeta({ kind: "error", error: "只读模式禁止启动服务" }, "启动失败：当前为只读模式。");
  if (DANGEROUS.test(cmd) && !await host.askConfirm("危险服务命令确认", `Agent 想启动：\n${cmd}\n\n命中危险操作规则，是否允许？`)) {
    return withMeta({ kind: "error", error: "用户拒绝启动" }, "启动失败：用户拒绝了这条命令。");
  }
  const cwd = args.cwd ? resolvePath(host.workdir, String(args.cwd)) : host.workdir;
  if (!fs.existsSync(cwd)) return withMeta({ kind: "error", error: "工作目录不存在" }, `启动失败：目录不存在 ${cwd}。`);
  const child = spawn(cmd, { shell: true, cwd, windowsHide: true });
  const proc: DevProc = { child, cmd, cwd, log: [], started: Date.now() };
  devServers.set(id, proc);
  const push = (d: Buffer) => {
    proc.log.push(decode(d).trimEnd());
    if (proc.log.length > 500) proc.log.shift();
  };
  child.stdout?.on("data", push);
  child.stderr?.on("data", push);
  child.on("exit", (code) => { proc.log.push(`[进程退出 code=${code}]`); if (devServers.get(id) === proc) devServers.delete(id); });
  const wait = Math.max(200, Math.min(15000, Number(args.wait_ms) || 2000));
  const ready = String(args.ready || "");
  await new Promise<void>((resolve) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      const text = proc.log.join("\n");
      if ((ready && text.includes(ready)) || Date.now() - t0 >= wait || child.exitCode !== null) { clearInterval(timer); resolve(); }
    }, 150);
  });
  const tail = proc.log.slice(-30).join("\n");
  const urls = [...new Set((tail.match(/https?:\/\/[^\s,)"']+/g) || []))].slice(0, 5);
  return withMeta({ kind: "command", command: cmd, exitCode: child.exitCode, detail: tail },
    `开发服务 ${id} 已启动：${cmd}\n工作目录：${cwd}\nPID：${child.pid}\n${urls.length ? "检测到地址：\n" + urls.join("\n") : ""}\n最近日志：\n${tail || "(暂无输出)"}\n\n停止：{"action":"stop","id":"${id}"}`);
}

function officePlanTool(host: ToolHost, args: any): string {
  const goal = String(args.goal || "").trim();
  if (!goal) return paramError("office_plan", ["goal"], "goal 为空", '{"goal":"季度经营汇报","audience":"管理层"}');
  const audience = String(args.audience || "相关决策与执行人员");
  const ds: string[] = Array.isArray(args.deliverables) && args.deliverables.length ? args.deliverables.map((d: any) => String(d)) : ["docx"];
  const points: string[] = Array.isArray(args.key_points) ? args.key_points.map((x: any) => String(x)) : [];
  const data: string[] = Array.isArray(args.data) ? args.data.map((x: any) => String(x)) : [];
  const tone = String(args.tone || "专业简洁");
  const md = [
    `# 交付物规划：${goal}`,
    "",
    `> 受众：${audience} ｜ 风格：${tone}${args.deadline ? ` ｜ 截止：${args.deadline}` : ""}`,
    "",
    "## 1. 目标与成功标准",
    `- 目标：${goal}`,
    "- 成功标准：受众看完能在 10 秒内抓住结论，3 分钟内拿到支撑证据，并知道下一步谁做什么。",
    "",
    "## 2. 交付物与制作顺序",
    ...ds.map((d, i) => `${i + 1}. ${d}：${/ppt/i.test(d) ? "先定 8-12 页故事线，再逐页一观点" : /xlsx/i.test(d) ? "先定字段与口径，再建表与图表" : "先定章节结构，再填内容"}`),
    "",
    "## 3. 内容大纲",
    ...(points.length ? points.map((p, i) => `${i + 1}. ${p}`) : ["1. 背景与问题", "2. 现状与数据", "3. 方案与取舍", "4. 计划与风险", "5. 结论与行动项"]),
    "",
    "## 4. 数据与证据清单",
    ...(data.length ? data.map((d) => `- ${d}`) : ["- 关键指标口径、时间范围、来源"]),
    "- 无法确认的数据明确标注「待补」，不编造。",
    "",
    "## 5. 设计系统",
    "- 主色统一（科技蓝紫 / 商务深青 / 数据蓝），全篇不超过 2 个强调色。",
    "- 标题层级 ≤ 3 级；正文每块 ≤ 6 行；一页/一节只讲一个结论。",
    "- 表格：表头深色+白字、斑马纹、右对齐数字；图表：标题写结论而非指标名。",
    "",
    "## 6. 质检清单",
    "- [ ] 结论前置，数据与结论一一对应",
    "- [ ] 决策/行动项有责任人和截止日期",
    "- [ ] 生成后用 read_file 回读校对错别字与数字",
    "- [ ] 文件名与版本号清晰，不覆盖旧稿",
  ].join("\n");
  if (args.path) {
    const mode = accessMode(host);
    const p = resolvePath(host.workdir, String(args.path));
    if (mode === "readonly" || (mode === "workspace" && outsideWorkdir(host.workdir, p))) {
      return withMeta({ kind: "error", error: "无法写入规划文件" }, md + "\n\n（规划文件路径不可写，以上方案请直接使用。）");
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, md, "utf-8");
    return withMeta({ kind: "edit", path: p, mode: "write" }, md + `\n\n规划已写入：${p}`);
  }
  return md;
}

const PPT_LAYOUTS = ["title", "toc", "content", "two_col", "quote", "end", "section", "stats", "table", "timeline", "image"];
function normalizeSlide(s: any): PptSlideSpec {
  const str = (v: any) => v === undefined || v === null ? undefined : String(v);
  const arr = (v: any, n: number) => Array.isArray(v) ? v.map((x: any) => String(x)).slice(0, n) : undefined;
  return {
    layout: (PPT_LAYOUTS.includes(String(s?.layout)) ? String(s.layout) : "content") as PptSlideSpec["layout"],
    title: str(s?.title), subtitle: str(s?.subtitle), bullets: arr(s?.bullets, 16),
    left: arr(s?.left, 10), right: arr(s?.right, 10), quote: str(s?.quote), author: str(s?.author), note: str(s?.note),
    kicker: str(s?.kicker), image: str(s?.image),
    stats: Array.isArray(s?.stats) ? s.stats.slice(0, 4).map((x: any) => ({ value: String(x?.value || ""), label: String(x?.label || ""), note: str(x?.note) })) : undefined,
    table: s?.table && Array.isArray(s.table.headers) ? {
      headers: s.table.headers.map((h: any) => String(h)).slice(0, 6),
      rows: (s.table.rows || []).slice(0, 8).map((r: any) => (Array.isArray(r) ? r : []).slice(0, 6).map((c: any) => String(c ?? ""))),
    } : undefined,
    timeline: Array.isArray(s?.timeline) ? s.timeline.slice(0, 6).map((x: any) => ({ date: String(x?.date || ""), title: String(x?.title || ""), desc: str(x?.desc) })) : undefined,
  };
}

function normalizeSection(s: any): DocSection {
  const str = (v: any) => v === undefined || v === null ? undefined : String(v);
  return {
    heading: str(s?.heading),
    level: ([1, 2, 3].includes(Number(s?.level)) ? Number(s.level) : 1) as 1 | 2 | 3,
    text: str(s?.text),
    bullets: Array.isArray(s?.bullets) ? s.bullets.map((b: any) => String(b)).slice(0, 40) : undefined,
    numbered: Array.isArray(s?.numbered) ? s.numbered.map((b: any) => String(b)).slice(0, 40) : undefined,
    quote: str(s?.quote), callout: str(s?.callout), page_break: !!s?.page_break,
    table: s?.table && Array.isArray(s.table.headers) ? {
      headers: s.table.headers.map((h: any) => String(h)).slice(0, 8),
      rows: (s.table.rows || []).slice(0, 200).map((r: any) => (Array.isArray(r) ? r : []).slice(0, 8).map((c: any) => String(c ?? ""))),
      widths: Array.isArray(s.table.widths) ? s.table.widths.map((w: any) => Number(w) || 1).slice(0, 8) : undefined,
    } : undefined,
  };
}

/** 写类工具：成功后向下一步注入「文件已变更」上下文（对齐 harness additionalContexts） */
const WRITE_TOOLS = new Set(["write_file", "office_edit", "ppt_create", "ppt_add_slide", "save_skill"]);

export async function executeTool(host: ToolHost, name: string, args: any, signal?: AbortSignal): Promise<string> {
  let result = "";
  let ok = true;
  if (signal?.aborted) {
    return withMeta({ kind: "error", error: "任务已停止" }, "工具未执行：任务已被用户停止。");
  }
  if (isToolDisabled(host.getConfig(), name)) {
    result = withMeta({ kind: "error", error: "工具已被用户禁用" },
      `工具调用失败：${name} 已被用户禁用（可在左侧「工具」面板重新开启）。请换用其他工具完成这件事。`);
    ok = false;
    logAction(host, name, args, result, ok);
    return result;
  }
  // 统一前置校验：工具名 / 参数对象 / 必填项 / 类型纠偏，坏参数不进工具体
  const norm = normalizeToolArgs(name, args);
  if (norm.error) {
    result = norm.error;
    ok = false;
    logAction(host, name, args, result, ok);
    return result;
  }
  args = norm.args;
  try {
    switch (name) {
      case "read_file":
        result = await readFileTool(host, args);
        break;
      case "view_image": {
        // 兼容 path 字符串 / paths 数组 / JSON 数组字符串三种模型写法
        const raw = args.paths !== undefined ? args.paths : args.path;
        let list: string[] = [];
        if (Array.isArray(raw)) {
          list = raw.map((x: any) => String(x || "").trim()).filter(Boolean);
        } else if (typeof raw === "string") {
          const s = raw.trim();
          if (s.startsWith("[")) {
            try {
              const a = JSON.parse(s);
              if (Array.isArray(a)) list = a.map((x: any) => String(x || "").trim()).filter(Boolean);
            } catch { /* 不是数组就当普通路径 */ }
          }
          if (!list.length && s) list = [s];
        }
        if (!list.length) {
          result = paramError("view_image", ["path"], "未提供图片路径",
            '{"path":"图片.png"} 或 {"paths":["图1.png","图2.png"]}');
          ok = false;
          break;
        }
        if (list.length > VISION_LIMITS.MAX_IMAGES) {
          result = withMeta({ kind: "error", error: `一次最多看 ${VISION_LIMITS.MAX_IMAGES} 张图片` },
            `查看图片失败：一次最多 ${VISION_LIMITS.MAX_IMAGES} 张，你传了 ${list.length} 张。请分批查看。`);
          ok = false;
          break;
        }
        const detail = (String(args.detail || "auto").toLowerCase() || "auto") as DetailLevel;
        if (["low", "auto", "high", "tile"].indexOf(detail) < 0) {
          result = paramError("view_image", ["detail"], "detail 只能是 low/auto/high/tile",
            '{"path":"图.png","detail":"high"}');
          ok = false;
          break;
        }
        const question = String(args.question || "").trim();
        const images: VisionImage[] = [];
        const lines: string[] = [];
        const failures: string[] = [];

        for (const rawPath of list) {
          let p = "";
          if (/^https?:\/\//i.test(rawPath)) {
            const saved = await downloadImage(rawPath, host.workdir);
            if (!saved) { failures.push(`${rawPath}（网络图片下载失败/超时/超限）`); continue; }
            p = saved;
          } else {
            p = resolvePath(host.workdir, rawPath);
            if (accessMode(host) === "workspace" && outsideWorkdir(host.workdir, p)) {
              failures.push(`${rawPath}（工作目录之外，仅工作目录模式禁止访问）`);
              continue;
            }
          }
          if (!isSupportedImage(p)) { failures.push(`${rawPath}（格式不支持）`); continue; }

          if (detail === "tile") {
            const tiles = loadImageTiles(p);
            if (!tiles.length) { failures.push(`${rawPath}（无法读取或超过 25MB）`); continue; }
            images.push(...tiles);
            const s = imageSize(p);
            lines.push(`- ${path.basename(p)}：${s ? `${s.width}×${s.height} ${s.format}` : "大图"}，已切 ${tiles.length} 块逐块精读`);
          } else {
            const s = imageSize(p);
            const crop = list.length === 1 && s ? resolveCrop(args.crop, s.width, s.height) : null;
            const img = loadImage(p, detail, crop || undefined);
            if (!img) { failures.push(`${rawPath}（无法读取或超过 25MB）`); continue; }
            images.push(img);
            lines.push(`- ${img.name}：${img.width}×${img.height} ${s?.format || "图片"} · ${detail} · 约 ${img.tokens} token${img.note !== `原图 ${img.width}×${img.height}` ? ` · ${img.note}` : ""}`);
          }
        }

        if (!images.length) {
          result = withMeta(
            { kind: "error", error: "所有图片都加载失败", hint: failures.join("；") },
            `查看图片失败：${failures.join("；")}。请检查路径与格式，或改用 detail:"low" 重试。`,
          );
          ok = false;
          break;
        }

        const totalTokens = images.reduce((sum, im) => sum + im.tokens, 0);
        const budgetHint = totalTokens > 24000
          ? `\n注意：本批图片约 ${totalTokens} token，占用上下文较多；只需粗看时请改用 detail:"low"。`
          : "";
        const header = `已加载 ${images.length} 张图片（约 ${totalTokens} token）：\n${lines.join("\n")}` +
          (question ? `\n\n重点问题：${question}` : "") + budgetHint +
          (failures.length ? `\n\n以下图片未能加载：${failures.join("；")}` : "");
        result = withMeta(
          { kind: "image", path: images[0]?.name, lines: lines.length },
          header + "\nIMAGE_DATA:" + JSON.stringify({ images, question }),
        );
        break;
      }
      case "write_file":
        result = await writeFileTool(host, args);
        break;
      case "office_edit":
        result = await officeEditTool(host, args);
        break;
      case "run_command":
        result = await runCommandTool(host, args, signal);
        break;
      case "bg_task": {
        const action = String(args.action || "list");
        const id = String(args.id || "");
        if (action === "list") {
          const list = host.bgList();
          result = list.length
            ? "后台任务（新 → 旧）：\n" + list.map((t: any) =>
              `- ${t.id} [${t.status === "running" ? "执行中" : t.status === "done" ? "已完成" : t.status === "timeout" ? "已终止" : "失败"}] ${t.command}`).join("\n")
            : "当前没有后台任务。";
        } else if (action === "output") {
          const out = host.bgOutput(id);
          result = out === null
            ? `任务 ${id} 不存在。用 action=list 查看全部任务。`
            : `任务 ${id} 输出（末尾）：\n${out || "(暂无输出)"}`;
        } else if (action === "kill") {
          const ok = host.bgKill(id);
          result = ok ? `已终止任务 ${id}。` : `终止失败：任务 ${id} 不存在或已结束。`;
        } else {
          result = paramError("bg_task", ["action"], "action 只能是 list / output / kill", '{"action":"list"}');
        }
        break;
      }
      case "ask_user": {
        const question = String(args.question || "").trim();
        const options = Array.isArray(args.options)
          ? args.options.map((x: any) => String(x || "").trim()).filter(Boolean).slice(0, 10)
          : [];
        if (!question) {
          result = paramError("ask_user", ["question"], "question 不能为空", '{"question":"请选择部署环境","options":["开发","测试","生产"]}');
          ok = false;
          break;
        }
        if (!options.length) {
          result = paramError("ask_user", ["options"], "options 至少需要 1 个选项", '{"question":"请选择部署环境","options":["开发","测试","生产"]}');
          ok = false;
          break;
        }
        const answer = await host.askUser(question, options, !!args.multiple);
        result = answer.text;
        break;
      }
      case "web_search": {
        const q = String(args.query || "").trim();
        // 空 query 会让多个搜索引擎轮询各等 20 秒，看起来像「正要动手却卡死」
        if (!q) {
          result = paramError("web_search", ["query"], "query 为空", '{"query":"摩尔质量 教案"}');
          ok = false;
          break;
        }
        result = await webSearch(q);
        break;
      }
      case "web_fetch": {
        const r = await fetchPage(String(args.url || ""), Math.min(Number(args.max_chars) || 20000, 60000));
        if (!r.ok) {
          result = withMeta({ kind: "error", error: r.error || "抓取失败" },
            `网页抓取失败：${r.error}。请检查 url 是否可公开访问（内网地址、需登录的页面抓不到），或改用 web_search 换来源。`);
          ok = false;
        } else {
          result = `【${r.title}】(${r.contentType}，${r.bytes} 字节)\n${r.text}`;
        }
        break;
      }
      case "list_dir": {
        // 与 read_file 同口径：仅工作目录模式下不许把目录树扫到工作目录之外
        const reqPath = String(args.path || "").trim();
        const absDir = reqPath ? resolvePath(host.workdir, reqPath) : host.workdir;
        if (accessMode(host) === "workspace" && outsideWorkdir(host.workdir, absDir)) {
          result = withMeta({ kind: "error", path: absDir, error: "工作目录外访问被拒绝" },
            `列目录失败：当前为「仅工作目录」模式，${absDir} 在工作目录之外。请把 path 改成工作目录内的路径。`);
          ok = false;
          break;
        }
        const r = await listDirTool(host.workdir, args);
        result = r.meta.kind === "error"
          ? paramError("list_dir", ["path"], r.meta.error || "路径无效", '{"path":"src","depth":3}')
          : withMeta(r.meta, r.text);
        if (r.meta.kind === "error") ok = false;
        break;
      }
      case "grep_files": {
        // 同上：仅工作目录模式下搜索范围不能越界
        const reqPath = String(args.path || "").trim();
        const absDir = reqPath ? resolvePath(host.workdir, reqPath) : host.workdir;
        if (accessMode(host) === "workspace" && outsideWorkdir(host.workdir, absDir)) {
          result = withMeta({ kind: "error", path: absDir, error: "工作目录外访问被拒绝" },
            `搜索失败：当前为「仅工作目录」模式，${absDir} 在工作目录之外。请把 path 改成工作目录内的路径。`);
          ok = false;
          break;
        }
        const r = await grepFilesTool(host.workdir, args);
        result = r.meta.kind === "error"
          ? paramError("grep_files", ["pattern"], r.meta.error || "pattern 无效", '{"pattern":"function main","ext":".ts"}')
          : withMeta(r.meta, r.text);
        if (r.meta.kind === "error") ok = false;
        break;
      }
      case "ppt_create": {
        const rawPath = String(args.path || "");
        if (!rawPath.trim()) {
          result = paramError("ppt_create", ["path"], "path 是空的", '{"path":"汇报.pptx","title":"标题","slides":[{"layout":"title","title":"标题"}]}');
          ok = false;
          break;
        }
        const p = resolvePath(host.workdir, rawPath);
        if (accessMode(host) === "readonly") {
          result = withMeta({ kind: "error", error: "只读模式禁止写入" }, "创建失败：当前为只读模式，禁止写文件。");
          ok = false;
          break;
        }
        if (!Array.isArray(args.slides) || !args.slides.length) {
          result = paramError("ppt_create", ["slides"], "slides 为空，至少要一页",
            '{"path":"汇报.pptx","title":"标题","slides":[{"layout":"title","title":"标题","subtitle":"副标题"},{"layout":"content","title":"页标题","bullets":["要点"]},{"layout":"end","title":"谢谢观看"}]}');
          ok = false;
          break;
        }
        try {
          const spec = {
            path: p,
            title: String(args.title || path.basename(rawPath, ".pptx")),
            author: args.author === undefined ? undefined : String(args.author),
            accent: args.accent === undefined ? undefined : String(args.accent),
            slides: (args.slides as any[]).slice(0, 60).map(normalizeSlide),
          };
          const r = await pptCreate(spec);
          host.emit({ type: "artifact", kind: "change", source: "ppt_create", path: r.file, size: fs.statSync(r.file).size,
            name: path.basename(r.file), ext: ".pptx", added: r.slides, removed: 0, mode: "write" });
          result = withMeta({ kind: "edit", path: r.file, mode: "write", added: r.slides, removed: 0, office: true },
            `已创建 PPT：${r.file}\n共 ${r.slides} 页（16:9）。建议流程：read_file 读回校对 → office_edit 微调文字 → 需要补页用 ppt_add_slide。`);
        } catch (e: any) {
          const msg = String(e?.message || e);
          result = withMeta({ kind: "error", path: p, error: msg },
            `PPT 创建失败：${msg}。` + (/已存在/.test(msg)
              ? "要加页请用 ppt_add_slide；要整体重做请先用 delete_file 删除旧文件。"
              : "请检查 slides 各页字段是否正确（layout 六选一，content 需要 title+bullets）。"));
          ok = false;
        }
        break;
      }
      case "ppt_add_slide": {
        const rawPath = String(args.path || "");
        const p = resolvePath(host.workdir, rawPath);
        if (!rawPath.trim() || !fs.existsSync(p) || !/\.pptx$/i.test(p)) {
          result = paramError("ppt_add_slide", ["path"], "path 必须指向已存在的 .pptx 文件", '{"path":"汇报.pptx","slide":{"layout":"content","title":"标题","bullets":["要点"]}}');
          ok = false;
          break;
        }
        if (accessMode(host) === "readonly") {
          result = withMeta({ kind: "error", error: "只读模式禁止修改" }, "追加失败：当前为只读模式。");
          ok = false;
          break;
        }
        // 模型常把版式字段直接平铺在顶层（没包进 slide）：平铺也认；
        // 但绝不能拿空对象追出一页空白——这是最常见的「PPT 里突然多一页空白」来源
        let rawSlide: any = args.slide;
        if (typeof rawSlide === "string") {
          try { rawSlide = JSON.parse(rawSlide); } catch { rawSlide = undefined; }
        }
        if (!rawSlide || typeof rawSlide !== "object" || Array.isArray(rawSlide)) {
          const flat: any = { ...args };
          delete flat.path; delete flat.accent; delete flat.slide;
          rawSlide = flat;
        }
        const hasContent = ["title", "subtitle", "bullets", "left", "right", "quote", "stats", "table", "timeline", "image", "kicker"]
          .some((k) => {
            const v = rawSlide[k];
            return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && String(v).trim() !== "";
          });
        if (!hasContent) {
          result = paramError("ppt_add_slide", ["slide"], "这一页没有任何内容（title/bullets/quote 全为空），会被追加成空白页",
            '{"path":"汇报.pptx","slide":{"layout":"content","title":"页标题","bullets":["要点1","要点2"]}}');
          ok = false;
          break;
        }
        try {
          const spec: PptSlideSpec = normalizeSlide(rawSlide);
          const r = await pptAppendSlide(p, spec, args.accent === undefined ? undefined : String(args.accent));
          host.emit({ type: "artifact", kind: "change", source: "ppt_add_slide", path: p, size: fs.statSync(p).size,
            name: path.basename(p), ext: ".pptx", added: 1, removed: 0, mode: "replace" });
          result = withMeta({ kind: "edit", path: p, mode: "replace", added: 1, removed: 0, office: true },
            `已在 ${path.basename(p)} 末尾追加第 ${r.index} 页（${spec.layout}：${spec.title || "无标题"}）。`);
        } catch (e: any) {
          result = withMeta({ kind: "error", path: p, error: e?.message || String(e) },
            `追加幻灯片失败：${e?.message || e}。`);
          ok = false;
        }
        break;
      }
      case "search_skills": {
        const q = String(args.query || "").trim().toLowerCase();
        const cat = String(args.category || "").trim();
        const all = listSkills(host.workdir);
        let hits = all.filter((s) => {
          if (cat && !s.category.includes(cat) && !cat.includes(s.category)) return false;
          if (!q) return true;
          return (s.name + " " + s.desc + " " + s.category).toLowerCase().includes(q);
        });
        if (!hits.length) {
          const cats = Array.from(new Set(all.map((s) => s.category))).join(" / ");
          result = `未找到匹配技能${q ? "（关键词：" + q + "）" : ""}。可用分类：${cats}。可换关键词或按分类再搜一次。`;
        } else {
          result = "匹配到以下技能，确认名称后用 load_skill 加载：\n" +
            hits.slice(0, 30).map((s) => `- [${s.category}] ${s.name}：${s.desc}`).join("\n");
        }
        break;
      }
      case "load_skill": {
        const name = String(args.name || "").trim();
        const text = name ? readSkill(host.workdir, name) : null;
        result = text !== null
          ? text
          : paramError("load_skill", ["name"], `不存在名为「${name}」的技能`,
            "先用 search_skills 检索出准确名称，再把结果里的名称原样填进 load_skill");
        if (text === null) ok = false;
        break;
      }
      case "save_skill": {
        const name = String(args.name || "").trim();
        const category = String(args.category || "").trim();
        const allowed = SKILL_CATEGORIES.map((c) => c.key);
        if (!name) {
          result = paramError("save_skill", ["name"], "name 为空", '{"name":"周报模板", ...}');
          ok = false;
        } else if (!allowed.includes(category)) {
          result = paramError("save_skill", ["category"], `分类「${category || "空"}」不在允许范围内`,
            "category 必须是以下之一：" + allowed.join(" / "));
          ok = false;
        } else {
          const r = saveCustomSkill(host.workdir, {
            name, category, desc: String(args.desc || ""),
            content: String(args.content || ""),
          });
          if (!r.ok) {
            result = paramError("save_skill", ["name"], r.error || "保存失败", '{"name":"周报模板", ...}');
            ok = false;
          } else {
            result = withMeta({ kind: "edit", path: path.join(memoryRoot(host.workdir), "skills", r.name + ".md"), mode: "write", added: 0, removed: 0 },
              `已保存技能「${r.name}」（分类：${category}），现在可以用 load_skill 加载它。`);
            host.emit({ type: "skills_updated" });
          }
        }
        break;
      }
      case "read_memory": {
        const scope = String(args.scope || "long") === "daily" ? "daily" : "long";
        const q = String(args.query || "").trim().toLowerCase();
        const raw = scope === "daily" ? readToday(host.workdir) : readLong(host.workdir);
        if (!raw.trim()) {
          result = `（${scope === "daily" ? "今日" : "长期"}记忆为空）`;
          break;
        }
        let lines = raw.split(/\r?\n/).filter((l) => l.trim());
        if (q) lines = lines.filter((l) => l.toLowerCase().includes(q));
        const picked = lines.slice(-40).join("\n").slice(-4000);
        result = `【${scope === "daily" ? "今日记忆" : "长期记忆"}${q ? " · 关键词 " + q : ""}】\n` + (picked || "（无匹配记录）");
        break;
      }
      case "save_memory":
        appendLong(host.workdir, String(args.content || ""));
        result = "已写入长期记忆 .ZYWindAIAgent/memory/MEMORY.md";
        host.emit({ type: "memory_update" });
        break;
      case "todo_write": {
        // 兼容不同模型的字段命名：title/content/text/task 都认，status 也认常见别名；
        // 归一化后若为空但模型确实传了条目，必须报错让它纠正，不能静默成功（否则会无限重试）。
        const rawList: any[] = Array.isArray(args.tasks) ? args.tasks
          : Array.isArray(args.todos) ? args.todos
            : Array.isArray(args.items) ? args.items : [];
        const statusMap: Record<string, string> = {
          todo: "todo", pending: "todo", open: "todo", waiting: "todo", queued: "todo",
          doing: "doing", in_progress: "doing", "in-progress": "doing", active: "doing", running: "doing",
          done: "done", complete: "done", completed: "done", finished: "done", closed: "done",
        };
        const norm: TaskItem[] = rawList.slice(0, 30)
          .map((t: any) => {
            const title = String(t?.title ?? t?.content ?? t?.text ?? t?.task ?? t?.name ?? "").trim();
            if (!title) return null;
            const st = statusMap[String(t?.status ?? "").toLowerCase()] || "todo";
            return { title: title.slice(0, 120), status: st as TaskItem["status"] };
          })
          .filter((t): t is TaskItem => !!t);
        if (!norm.length && rawList.length) {
          result = paramError("todo_write", ["tasks"], "tasks 里没有可用条目（每项必须含 title/content）",
            '{"tasks":[{"title":"梳理大纲","status":"doing"}]}');
          ok = false;
          break;
        }
        host.setTasks(norm);
        result = norm.length ? `任务清单已更新：共 ${norm.length} 项` : "任务清单已清空";
        break;
      }
      case "scaffold_project": {
        const root = String(args.root || "").trim();
        if (!root) { result = paramError("scaffold_project", ["root"], "root 为空", '{"root":"my-app","stack":"fullstack"}'); ok = false; break; }
        if (accessMode(host) === "readonly") { result = withMeta({ kind: "error", error: "只读模式禁止创建工程" }, "脚手架失败：当前为只读模式。"); ok = false; break; }
        const target = resolvePath(host.workdir, root);
        if (accessMode(host) === "workspace" && outsideWorkdir(host.workdir, target)) {
          result = withMeta({ kind: "error", error: "工作目录外创建被拒绝" }, `脚手架失败：${target} 在工作目录之外。`); ok = false; break;
        }
        try {
          const r = scaffoldProject(target, String(args.stack || "fullstack") as Stack, String(args.name || path.basename(root)), !!args.overwrite);
          host.emit({ type: "artifact", kind: "change", source: "scaffold_project", path: path.join(target, "README.md"),
            name: "README.md", ext: ".md", size: fs.existsSync(path.join(target, "README.md")) ? fs.statSync(path.join(target, "README.md")).size : 0, mode: "write" });
          result = withMeta({ kind: "edit", mode: "write", path: target, added: r.files.length, removed: 0, detail: r.files.join(", ") },
            `工程已生成：${r.root}\n模板：${args.stack || "fullstack"}\n文件（${r.files.length}）：\n${r.files.map((f) => "- " + f).join("\n")}\n${r.notes}\n\n启动步骤：\n${r.run.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n地址：${r.urls.join(" / ")}`);
        } catch (e: any) {
          result = withMeta({ kind: "error", error: e?.message || String(e) }, `脚手架失败：${e?.message || e}`); ok = false;
        }
        break;
      }
      case "multi_file_write":
        result = await multiFileWriteTool(host, args);
        break;
      case "git_tool":
        result = await gitTool(host, args);
        break;
      case "dev_server":
        result = await devServerTool(host, args);
        break;
      case "office_plan":
        result = officePlanTool(host, args);
        break;
      case "doc_create": {
        const raw = String(args.path || "").trim();
        if (!raw || !/\.docx$/i.test(raw)) { result = paramError("doc_create", ["path"], "path 必须是以 .docx 结尾的路径", '{"path":"报告.docx","title":"报告","sections":[{"heading":"一、背景","text":"..."}]}'); ok = false; break; }
        if (accessMode(host) === "readonly") { result = withMeta({ kind: "error", error: "只读模式禁止写入" }, "创建失败：当前为只读模式。"); ok = false; break; }
        const p = resolvePath(host.workdir, raw);
        if (accessMode(host) === "workspace" && outsideWorkdir(host.workdir, p)) { result = withMeta({ kind: "error", error: "工作目录外写入被拒绝" }, `创建失败：${p} 在工作目录之外。`); ok = false; break; }
        if (!Array.isArray(args.sections) || !args.sections.length) { result = paramError("doc_create", ["sections"], "sections 不能为空", '{"sections":[{"heading":"一、背景","text":"内容"}]}'); ok = false; break; }
        try {
          const sections = args.sections.slice(0, 80).map(normalizeSection);
          const r = await docCreate({
            path: p, title: String(args.title || path.basename(raw, ".docx")), subtitle: args.subtitle === undefined ? undefined : String(args.subtitle),
            author: args.author === undefined ? undefined : String(args.author), date: args.date === undefined ? undefined : String(args.date),
            accent: args.accent === undefined ? undefined : String(args.accent), cover: args.cover === undefined ? undefined : !!args.cover,
            toc: args.toc === undefined ? undefined : !!args.toc, header: args.header === undefined ? undefined : String(args.header),
            footer: args.footer === undefined ? undefined : String(args.footer), sections,
          });
          host.emit({ type: "artifact", kind: "change", source: "doc_create", path: r.file, size: fs.statSync(r.file).size,
            name: path.basename(r.file), ext: ".docx", added: r.paragraphs, removed: 0, mode: "write", office: true });
          result = withMeta({ kind: "edit", path: r.file, mode: "write", added: r.paragraphs, removed: 0, office: true },
            `已生成 Word 文档：${r.file}\n${r.sections} 个章节 / ${r.paragraphs} 段（含封面、目录域、页眉页脚与页码）。\n建议：用 read_file 回读校对；目录在 Word/WPS 中右键「更新域」生成页码。`);
        } catch (e: any) { result = withMeta({ kind: "error", path: p, error: e?.message || String(e) }, `Word 生成失败：${e?.message || e}`); ok = false; }
        break;
      }
      case "xlsx_create": {
        const raw = String(args.path || "").trim();
        if (!raw || !/\.xlsx$/i.test(raw)) { result = paramError("xlsx_create", ["path"], "path 必须是以 .xlsx 结尾的路径", '{"path":"报表.xlsx","sheets":[{"name":"数据","rows":[["A",1]]}]}'); ok = false; break; }
        if (accessMode(host) === "readonly") { result = withMeta({ kind: "error", error: "只读模式禁止写入" }, "创建失败：当前为只读模式。"); ok = false; break; }
        const p = resolvePath(host.workdir, raw);
        if (accessMode(host) === "workspace" && outsideWorkdir(host.workdir, p)) { result = withMeta({ kind: "error", error: "工作目录外写入被拒绝" }, `创建失败：${p} 在工作目录之外。`); ok = false; break; }
        if (!Array.isArray(args.sheets) || !args.sheets.length) { result = paramError("xlsx_create", ["sheets"], "sheets 不能为空", '{"sheets":[{"name":"销售","columns":[{"header":"月份"}],"rows":[["1月"]]}]}'); ok = false; break; }
        try {
          const sheets: SheetSpec[] = args.sheets.slice(0, 20).map((s: any) => {
            const sh: SheetSpec = {
              name: String(s?.name || "Sheet"), title: s?.title === undefined ? undefined : String(s.title),
              columns: Array.isArray(s?.columns) ? s.columns.slice(0, 60).map((c: any) => ({
                header: String(c?.header || ""), width: Number(c?.width) || undefined,
                format: ["text", "number", "currency", "percent"].includes(String(c?.format)) ? c.format : "text",
              })) : undefined,
              rows: Array.isArray(s?.rows) ? s.rows.slice(0, 5000).map((r: any) => Array.isArray(r) ? r : []) : [],
              formulas: s?.formulas && typeof s.formulas === "object" ? s.formulas : undefined,
              totals: !!s?.totals, freeze: s?.freeze === undefined ? undefined : String(s.freeze), autofilter: s?.autofilter === undefined ? undefined : !!s.autofilter,
              notes: Array.isArray(s?.notes) ? s.notes.map((n: any) => String(n)).slice(0, 20) : undefined,
            };
            if (s?.chart && typeof s.chart === "object") {
              sh.chart = {
                type: (["bar", "line", "pie"].includes(String(s.chart.type)) ? String(s.chart.type) : "bar") as ChartType,
                title: String(s.chart.title || "图表"), value_col: Number(s.chart.value_col) || 0,
                category_col: s.chart.category_col === undefined ? undefined : Number(s.chart.category_col),
                anchor_col: s.chart.anchor_col === undefined ? undefined : Number(s.chart.anchor_col),
                anchor_row: s.chart.anchor_row === undefined ? undefined : Number(s.chart.anchor_row),
              };
            }
            return sh;
          });
          const r = await xlsxCreate({ path: p, title: args.title === undefined ? undefined : String(args.title), author: args.author === undefined ? undefined : String(args.author), accent: args.accent === undefined ? undefined : String(args.accent), sheets });
          host.emit({ type: "artifact", kind: "change", source: "xlsx_create", path: r.file, size: fs.statSync(r.file).size,
            name: path.basename(r.file), ext: ".xlsx", added: r.sheets, removed: 0, mode: "write", office: true });
          result = withMeta({ kind: "edit", path: r.file, mode: "write", added: r.sheets, removed: 0, office: true },
            `已生成 Excel：${r.file}\n${r.sheets} 个工作表 / ${r.charts} 个图表（含表头样式、冻结窗格、筛选、合计公式）。公式由 Excel 打开时自动计算。`);
        } catch (e: any) { result = withMeta({ kind: "error", path: p, error: e?.message || String(e) }, `Excel 生成失败：${e?.message || e}`); ok = false; }
        break;
      }
      case "meeting_minutes": {
        const raw = String(args.path || "").trim();
        if (!raw) { result = paramError("meeting_minutes", ["path"], "path 为空", '{"path":"会议纪要.docx","title":"周会纪要","notes":"决议：..."}'); ok = false; break; }
        if (accessMode(host) === "readonly") { result = withMeta({ kind: "error", error: "只读模式禁止写入" }, "生成失败：当前为只读模式。"); ok = false; break; }
        const p = resolvePath(host.workdir, raw.replace(/\.xlsx$/i, ".docx"));
        if (accessMode(host) === "workspace" && outsideWorkdir(host.workdir, p)) { result = withMeta({ kind: "error", error: "工作目录外写入被拒绝" }, `生成失败：${p} 在工作目录之外。`); ok = false; break; }
        try {
          const r = await meetingMinutes({
            path: p, title: String(args.title || path.basename(raw, ".docx")), topic: args.topic === undefined ? undefined : String(args.topic),
            date: args.date === undefined ? undefined : String(args.date), time: args.time === undefined ? undefined : String(args.time),
            place: args.place === undefined ? undefined : String(args.place), host: args.host === undefined ? undefined : String(args.host),
            recorder: args.recorder === undefined ? undefined : String(args.recorder),
            attendees: Array.isArray(args.attendees) ? args.attendees.map((a: any) => String(a)) : undefined,
            conclusion: args.conclusion === undefined ? undefined : String(args.conclusion),
            summary: Array.isArray(args.summary) ? args.summary.map((x: any) => String(x)) : undefined,
            decisions: Array.isArray(args.decisions) ? args.decisions.map((x: any) => String(x)) : undefined,
            actions: Array.isArray(args.actions) ? args.actions.map((a: any) => ({ task: String(a?.task || ""), owner: a?.owner === undefined ? undefined : String(a.owner), due: a?.due === undefined ? undefined : String(a.due), priority: a?.priority === undefined ? undefined : String(a.priority), status: a?.status === undefined ? undefined : String(a.status), note: a?.note === undefined ? undefined : String(a.note) })) : undefined,
            risks: Array.isArray(args.risks) ? args.risks.map((x: any) => ({ risk: String(x?.risk || ""), impact: x?.impact === undefined ? undefined : String(x.impact), mitigation: x?.mitigation === undefined ? undefined : String(x.mitigation), owner: x?.owner === undefined ? undefined : String(x.owner) })) : undefined,
            questions: Array.isArray(args.questions) ? args.questions.map((x: any) => String(x)) : undefined,
            next_meeting: args.next_meeting === undefined ? undefined : String(args.next_meeting),
            notes: args.notes === undefined ? undefined : String(args.notes),
            template: (["meeting", "review", "weekly"].includes(String(args.template)) ? String(args.template) : "meeting") as any,
            accent: args.accent === undefined ? undefined : String(args.accent), export_xlsx: args.export_xlsx === undefined ? undefined : !!args.export_xlsx,
          });
          for (const f of [r.docx, r.xlsx].filter(Boolean) as string[]) {
            host.emit({ type: "artifact", kind: "change", source: "meeting_minutes", path: f, size: fs.statSync(f).size,
              name: path.basename(f), ext: path.extname(f), mode: "write", office: true });
          }
          result = withMeta({ kind: "edit", path: r.docx, mode: "write", added: r.actions, removed: 0, office: true },
            `会议材料已生成：\n- 正式纪要：${r.docx}\n${r.xlsx ? `- 行动项台账：${r.xlsx}\n` : ""}决策 ${r.decisions} 条 / 行动项 ${r.actions} 条 / 风险 ${r.risks} 条。\n行动项已带责任人与截止日期，可直接分发跟踪。`);
        } catch (e: any) { result = withMeta({ kind: "error", path: p, error: e?.message || String(e) }, `会议材料生成失败：${e?.message || e}`); ok = false; }
        break;
      }
      default:
        result = withMeta({ kind: "error", error: "未知工具" },
          `工具调用失败：不存在名为 ${name} 的工具。请在系统提示列出的工具中选择。`);
        ok = false;
    }
  } catch (e: any) {
    result = withMeta({ kind: "error", error: e?.message || String(e) },
      `工具执行出错：${e?.message || String(e)}。请检查你传入的参数类型与必填项后重试。`);
    ok = false;
  }
  // 参数错误 / 权限错误 / 非零退出都要让模型看到失败，不能当成成功
  const parsed = splitMeta(result).meta;
  if (parsed?.kind === "error" || (parsed?.kind === "command" && parsed.exitCode !== 0)) ok = false;
  // 写类工具成功后注入一条上下文：对齐 harness 的 additionalContexts，
  // 让模型下一步知道磁盘已被改动，验证/引用都以最新内容为准。
  if (ok && parsed?.kind !== "error" && WRITE_TOOLS.has(name)) {
    const target = String((args && args.path) || parsed?.path || "").trim();
    if (target) host.addContext(`本轮已写入/修改：${target}。后续验证、引用或继续编辑请以磁盘最新内容为准。`);
  }
  logAction(host, name, args, result, ok);
  return result;
}
