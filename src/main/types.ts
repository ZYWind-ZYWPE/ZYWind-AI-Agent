/** 共享类型定义 */

export interface NormalizedRoute {
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  enableThinking: boolean;
  maxInputChars: number | null;
  desc: string;
  fast?: boolean; // 高速线路（服务端下发；Pro/Ultra 会员专享）
  locked?: boolean; // 纯高速模型对非会员整体锁定
  effort?: string; // 推理等级：default/off/low/medium/high/max（请求时由 agent 注入）
  health?: { status: number | null; latencyMs: number | null; tps: number | null } | null; // 云端线路健康（服务端探测）
}

export interface ModelDef {
  id: string;
  name: string;
  icon?: string;
  custom?: boolean; // 用户自定义模型
  cloud?: boolean;  // 云端模型（走账户积分通道）
  cloudId?: string; // 云端模型在服务端的真实 id
  routeIdx?: number; // 服务端下发的真实线路下标：回传 /api/ai/chat 必须用这个，不能用本地 routes[0] 的下标 0
  multiplier?: number; // 积分倍率（服务端动态下发）
  inWeight?: number; // 输入 token 积分权重（服务端下发；显示价 = 倍率 × 权重）
  outWeight?: number; // 输出 token 积分权重
  contextLength: number | null; // 模型最大上下文（来自外置 JSON / 服务端，可缺）
  routes: NormalizedRoute[];
  rawRoutes: any[];
}

export interface ToolCall {
  id: string;
  name: string;
  args: string;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
}

/** 多模态消息片段：文本 + 图片（OpenAI 兼容 image_url） */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: string } };

/** 用户上传的附件（渲染层 → 主进程） */
export interface AttachmentInput {
  name: string;
  mime: string;
  size: number;
  path?: string;      // 本地文件路径（选择/拖入时有）
  dataUrl?: string;   // 剪贴板图片没有路径时传 data URL
}

export interface Attachment extends AttachmentInput {
  path: string;       // 主进程归一化后的落盘路径
  dataUrl?: string;   // 图片转出的 data URL，供模型直接看图
  visionInfo?: string; // 视觉处理结果（尺寸 / detail / 估算 token），写进附件说明
}

export interface ChatMsg {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  turnIndex?: number; // UI 侧回合归属；不参与模型消息内容
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  /** 仅用于界面回放：模型的思考过程，不发给 API */
  reasoning?: string;
  /** 仅界面展示：被停止/中断的半截回答，不进入模型上下文，避免污染后续对话 */
  uiOnly?: boolean;
  /**
   * 被中断的半截回答：与 uiOnly 不同，它会留在模型上下文里（对齐 harness 的 interrupted message），
   * 让模型知道「上一次说到哪、做到哪」，避免继续时重复已输出内容。
   */
  interrupted?: boolean;
  /** 仅内部注入的提醒（如“只说不做”的催促）：发给模型，但回放时不显示成用户发言 */
  hidden?: boolean;
  /** 仅用于界面回放：用户消息携带的附件 */
  attachments?: { name: string; mime: string; size: number; path?: string; image?: boolean }[];
  /**
   * 仅用于界面回放：标记这条 user 消息其实是工具返回。
   * 云端/JSON 协议模式下工具结果必须以 user 角色写给模型，否则模型看不懂；
   * 但重启回放时不能当成用户发言，否则会渲染成独立气泡并拆散回合。
   */
  toolResult?: boolean;
  toolName?: string;   // 配合 toolResult：工具名，UI 回放据此重建动作行
  toolArgs?: string;   // 配合 toolResult：工具参数 JSON 字符串
}

/** 提问 / 危险确认步骤，随会话持久化 */
export interface AskStep {
  id: string;
  kind: "ask" | "confirm";
  title: string;
  question: string;
  options: string[];
  multiple?: boolean;
  answer?: string;
  status: "pending" | "answered" | "timeout" | "allowed" | "denied";
  turnIndex: number;
  createdAt: number;
}

/** 界面事件（模型切换 / 压缩 / 系统提示），随会话持久化 */
export interface UiEvent {
  id: string;
  kind: "model" | "compact" | "sys";
  key?: string;
  vars?: any;
  from?: string;
  to?: string;
  turnIndex: number;
  createdAt: number;
}

export interface TaskItem {
  title: string;
  status: "todo" | "doing" | "done";
}

/** UI 专用产物记录：与模型上下文隔离，随会话持久化 */
export interface ArtifactRecord {
  id: string;
  turnIndex: number;
  kind: "artifact" | "change";
  path: string;
  name: string;
  ext: string;
  size: number;
  added?: number;
  removed?: number;
  mode?: "write" | "replace";
  source: string;
  createdAt: number;
}

export interface CustomModelConf {
  id?: string;              // 稳定标识（custom:xxx），增删不影响已选模型
  name: string;
  base_url: string;
  api_key: string;
  model_name: string;
  context_length?: number | null; // 可选；留空由供应商自动探测
  kind?: "local" | "cloud";       // 本地 Ollama / 云端 API
  icon?: string;                  // 内置图标相对路径（icons/xxx.svg）或自定义图片 data URL
}
