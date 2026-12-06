/**
 * 办公场景落地：会议纪要 / 项目复盘 / 工作总结的统一结构化产出。
 * 输入可以是模型整理好的字段，也可以是原始笔记文本（按中文标签启发式解析）；
 * 一次调用同时产出「正式纪要 .docx」和「行动项跟踪表 .xlsx」，让会议结论真正闭环。
 */
import fs from "fs";
import path from "path";
import { docCreate, type DocSection } from "./docmake";
import { xlsxCreate, type SheetSpec } from "./sheetmake";

export interface ActionItem { task: string; owner?: string; due?: string; priority?: string; status?: string; note?: string }
export interface RiskItem { risk: string; impact?: string; mitigation?: string; owner?: string }
export interface MeetingSpec {
  path: string;
  title: string;
  date?: string;
  time?: string;
  place?: string;
  host?: string;
  recorder?: string;
  attendees?: string[];
  topic?: string;
  /** 一句话结论（最重要，放在最前） */
  conclusion?: string;
  summary?: string[];
  decisions?: string[];
  actions?: ActionItem[];
  risks?: RiskItem[];
  questions?: string[];
  next_meeting?: string;
  /** 原始笔记：未结构化时按标签自动解析 */
  notes?: string;
  accent?: string;
  /** 是否同时输出行动项 Excel，默认 true */
  export_xlsx?: boolean;
  /** 场景模板：meeting 会议 / review 复盘 / weekly 周报，默认 meeting */
  template?: "meeting" | "review" | "weekly";
}

const LABELS: Record<string, keyof Pick<MeetingSpec, "summary" | "decisions" | "questions">> = {
  摘要: "summary", 总结: "summary", 要点: "summary",
  决议: "decisions", 决策: "decisions", 决定: "decisions",
  问题: "questions", 待确认: "questions", 疑问: "questions",
};

/** 从原始笔记解析：支持「决议：xxx」「待办：任务 | 张三 | 12-10」「风险：xxx｜应对：yyy」 */
export function parseNotes(notes: string): Pick<MeetingSpec, "summary" | "decisions" | "actions" | "risks" | "questions"> {
  const out: NonNullable<Pick<MeetingSpec, "summary" | "decisions" | "actions" | "risks" | "questions">> = {
    summary: [], decisions: [], actions: [], risks: [], questions: [],
  };
  for (const rawLine of String(notes || "").split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*•\d.、)]+\s*/, "");
    if (!line) continue;
    const m = /^([^\u0000-\u007f]{2,6})\s*[:：]\s*(.+)$/.exec(line);
    if (m) {
      const key = m[1];
      const val = m[2].trim();
      if (LABELS[key]) { out[LABELS[key]]!.push(val); continue; }
      if (/^(待办|行动|任务|action)/i.test(key)) {
        const p = val.split(/\s*[|｜]\s*/);
        out.actions!.push({ task: p[0] || val, owner: p[1], due: p[2], priority: p[3], note: p[4] });
        continue;
      }
      if (/^(风险|risk)/i.test(key)) {
        const p = val.split(/\s*[|｜]\s*/);
        out.risks!.push({ risk: p[0] || val, impact: p[1], mitigation: p[2] || p[1] });
        continue;
      }
      if (/^(结论|conclusion)/i.test(key)) { out.summary!.unshift(val); continue; }
    }
    out.summary!.push(line);
  }
  return out;
}

export interface MeetingResult {
  docx: string;
  xlsx: string | null;
  decisions: number;
  actions: number;
  risks: number;
}

export async function meetingMinutes(spec: MeetingSpec): Promise<MeetingResult> {
  const parsed = spec.notes ? parseNotes(spec.notes) : null;
  const summary = spec.summary?.length ? spec.summary : (parsed?.summary || []);
  const decisions = spec.decisions?.length ? spec.decisions : (parsed?.decisions || []);
  const actions = spec.actions?.length ? spec.actions : (parsed?.actions || []);
  const risks = spec.risks?.length ? spec.risks : (parsed?.risks || []);
  const questions = spec.questions?.length ? spec.questions : (parsed?.questions || []);
  const tpl = (["meeting", "review", "weekly"].includes(String(spec.template)) ? spec.template : "meeting") as MeetingSpec["template"];
  const accent = spec.accent || "2E6E5A";

  const info: string[][] = [
    ["会议主题", spec.topic || spec.title],
    ["时间", [spec.date, spec.time].filter(Boolean).join(" ") || new Date().toLocaleString("zh-CN")],
    ["地点 / 形式", spec.place || "线上会议"],
    ["主持 / 记录", [spec.host, spec.recorder].filter(Boolean).join(" / ") || "—"],
    ["参会人员", (spec.attendees || []).join("、") || "—"],
  ];
  const sections: DocSection[] = [
    {
      heading: "一、会议信息",
      table: { headers: ["项目", "内容"], rows: info, widths: [1, 4] },
    },
  ];
  if (spec.conclusion || summary.length) {
    sections.push({
      heading: "二、一句话结论",
      callout: spec.conclusion || summary[0],
      ...(summary.length > 1 ? { text: "核心要点：" , bullets: summary.slice(1, 12) } : {}),
    });
  }
  if (decisions.length) sections.push({ heading: "三、关键决策", numbered: decisions.slice(0, 20) });
  if (actions.length) {
    sections.push({
      heading: "四、行动项（责任人 + 截止日）",
      table: {
        headers: ["任务", "负责人", "截止日期", "优先级", "状态", "备注"],
        rows: actions.slice(0, 60).map((a) => [a.task, a.owner || "待定", a.due || "待定", a.priority || "中", a.status || "未开始", a.note || ""]),
        widths: [4, 1.2, 1.4, 0.8, 1, 2],
      },
    });
  }
  if (risks.length) {
    sections.push({
      heading: "五、风险与应对",
      table: {
        headers: ["风险", "影响", "应对措施", "负责人"],
        rows: risks.slice(0, 30).map((r) => [r.risk, r.impact || "—", r.mitigation || "待补充", r.owner || "—"]),
        widths: [3, 2, 4, 1],
      },
    });
  }
  if (questions.length) sections.push({ heading: "六、待确认问题", bullets: questions.slice(0, 20) });
  if (spec.next_meeting) sections.push({ heading: "七、下次会议", text: spec.next_meeting });
  if (tpl === "review") {
    sections.push({
      heading: "复盘四问",
      numbered: [
        "原目标是什么？达成了哪些、没达成哪些（用数据说话）？",
        "哪些做法有效，可以固化为流程？",
        "哪些判断失误或阻塞本可提前发现？根因是什么？",
        "下一周期只保留哪三件最高优先级的事？",
      ],
    });
  }
  if (tpl === "weekly") {
    sections.push({
      heading: "本周工作小结",
      bullets: ["本周完成（结果 + 数据）", "进行中与阻塞（卡点 + 需要谁支持）", "下周计划（最多三项，明确交付物）"],
    });
  }
  if (!sections.some((s) => s.heading?.includes("行动项"))) {
    sections.push({ heading: "行动项", text: "本次会议暂无明确行动项；如有请补充责任人与截止日期。" });
  }

  let p = String(spec.path);
  if (!/\.docx$/i.test(p)) p = p.replace(/\.(docx|xlsx|md)$/i, "") + ".docx";
  await docCreate({
    path: p, title: spec.title, subtitle: spec.topic, author: spec.recorder || spec.host,
    date: spec.date, accent, cover: true, toc: false, header: spec.title, footer: "会议纪要 · 竹影清风 AI 工作台",
    sections,
  });

  let xlsx: string | null = null;
  if (spec.export_xlsx !== false && (actions.length || risks.length)) {
    xlsx = p.replace(/\.docx$/i, "_行动项.xlsx");
    const sheets: SheetSpec[] = [];
    if (actions.length) {
      sheets.push({
        name: "行动项", title: `${spec.title} · 行动项跟踪`,
        columns: [
          { header: "任务", width: 42 }, { header: "负责人", width: 14 }, { header: "截止日期", width: 16 },
          { header: "优先级", width: 10 }, { header: "状态", width: 12 }, { header: "备注", width: 32 },
        ],
        rows: actions.map((a) => [a.task, a.owner || "待定", a.due || "待定", a.priority || "中", a.status || "未开始", a.note || ""]),
        freeze: "A3", autofilter: true,
      });
    }
    if (risks.length) {
      sheets.push({
        name: "风险清单", title: `${spec.title} · 风险台账`,
        columns: [{ header: "风险", width: 40 }, { header: "影响", width: 22 }, { header: "应对措施", width: 44 }, { header: "负责人", width: 14 }],
        rows: risks.map((r) => [r.risk, r.impact || "—", r.mitigation || "待补充", r.owner || "—"]),
        freeze: "A3", autofilter: true,
      });
    }
    await xlsxCreate({ path: xlsx, title: spec.title, accent, sheets });
  }
  return { docx: p, xlsx, decisions: decisions.length, actions: actions.length, risks: risks.length };
}
