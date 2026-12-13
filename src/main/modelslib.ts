/**
 * 模型库：只做视图合并。
 * - 云端模型：登录后由账户接口实时下发（清单、倍率、上下文全在服务端，本地不留副本）。
 * - 自定义模型：用户自己填的第三方 Key，加密保存在本机设置里。
 * 本机不再读取任何模型清单文件。
 */
import { normalizeRoute } from "./llm";
import type { Config } from "./store";
import type { ModelDef, NormalizedRoute, CustomModelConf } from "./types";

/**
 * 列表头部的固定模型（主力模型）：MiniMax 三家按 M4 → M3.1 Flash → M3 排，
 * 顺序即推荐顺序，用户打开模型列表第一眼就能选到主力模型。
 */
const PINNED: RegExp[] = [
  /minimax.*m4/i,
  /minimax.*m3[._-]?1/i,
  /minimax.*m3(?!\s*[._-]?\s*1)/i,
];

/**
 * 一个模型的可用性画像，用来给「剩下的模型」排序：
 * - rate：服务端健康探测的成功率（0-100，越大越好；新线路只有 1 个样本也照用）
 * - latency：健康探测的首字延迟（越小越好）
 * - down：所有线路都被锁 / 没有可用线路时排到最后
 */
function availabilityOf(m: ModelDef): { pinned: number; has: number; rate: number; latency: number; down: number } {
  const hay = [m.id, m.name, ...(m.routes || []).map((r) => r.model)].filter(Boolean).join(" ");
  const pinned = PINNED.findIndex((re) => re.test(hay));
  const routes = m.routes || [];
  let rate = -1, latency = Number.POSITIVE_INFINITY, usable = false;
  for (const r of routes) {
    const h: any = (r as any).health;
    if (h && typeof h.status === "number") {
      rate = Math.max(rate, h.status);
      if (typeof h.latencyMs === "number") latency = Math.min(latency, h.latencyMs);
    }
    if (!(r as any).locked) usable = true;
  }
  return { pinned: pinned < 0 ? 99 : pinned, has: rate < 0 ? 0 : 1, rate, latency, down: usable ? 0 : 1 };
}

/** 排序：MiniMax 三家固定最前，其余按可用性（健康分 → 延迟 → 原顺序） */
export function sortModels(list: ModelDef[]): ModelDef[] {
  const scored = list.map((m, i) => ({ m, i, a: availabilityOf(m) }));
  scored.sort((x, y) => {
    if (x.a.pinned !== y.a.pinned) return x.a.pinned - y.a.pinned;
    if (x.a.down !== y.a.down) return x.a.down - y.a.down;
    if (x.a.has !== y.a.has) return y.a.has - x.a.has;      // 有健康数据的排前面
    if (x.a.rate !== y.a.rate) return y.a.rate - x.a.rate;  // 成功率高的靠前
    if (x.a.latency !== y.a.latency) return x.a.latency - y.a.latency; // 快的不掉队
    return x.i - y.i;                                       // 稳定：保持服务端原顺序
  });
  return scored.map((x) => x.m);
}

export class ModelLibrary {
  models: ModelDef[] = [];
  private devModels: ModelDef[] = [];
  private customModels: ModelDef[] = [];
  private cloudModels: ModelDef[] = [];
  constructor(private onChange: () => void) {}

  /** 仅自验使用：命令行显式传 --dev-models 时才合并本地清单，正式安装包永不加载 */
  setDevModels(list: ModelDef[]): void {
    this.devModels = list;
    this.rebuild();
  }

  /** 云端模型由账户接口动态下发 */
  setCloudModels(list: ModelDef[]): void {
    this.cloudModels = list;
    this.rebuild();
  }

  private rebuild(): void {
    this.models = sortModels([...this.devModels, ...this.customModels, ...this.cloudModels]);
  }

  /** 只加载用户自定义模型；云端模型等登录后下发 */
  load(cfg: Config): void {
    this.customModels = cfg.customModels.map((m: CustomModelConf, i: number) => ({
      id: m.id || "custom:" + i,
      name: m.name || "自定义模型",
      custom: true,
      // 本地渠道默认 Ollama 图标，云端渠道默认浅灰立方体；用户自定义图标优先
      icon: m.icon || (m.kind === "local" ? "icons/ollama.svg" : "icons/cube.svg"),
      contextLength: m.context_length || null,
      routes: [
        normalizeRoute({
          provider: "openai",
          base_url: m.base_url,
          api_key: m.api_key,
          model_name: m.model_name,
        }),
      ],
      rawRoutes: [],
    }));
    this.rebuild();
  }

  dispose(): void {
    /* 没有文件监听，保持接口兼容 */
  }

  getModel(id: string): ModelDef | null {
    return this.models.find((m) => m.id === id) || null;
  }

  /** 当前选中线路；未配置时取第一个可用 */
  currentRoute(cfg: Config): { model: ModelDef; route: NormalizedRoute; routeIdx: number } | null {
    let model = cfg.currentModel ? this.getModel(cfg.currentModel.id) : null;
    let idx = cfg.currentModel?.route ?? 0;
    if (!model) {
      model = this.models[0] || null;
      idx = 0;
    }
    if (!model) return null;
    // 云端模型本地 routes 数组顺序与服务端 routes 完全一致，本地下标 i 就是真实线路下标，
    // 直接回传即可；服务端 routeIdx 仅作为「默认线路」用于初始选中，运行时以用户所选为准。
    const local = Math.max(0, Math.min(idx, model.routes.length - 1));
    const route = model.routes[local];
    if (!route) return null;
    const routeIdx = local;
    return { model, route, routeIdx };
  }

  /** 线路切换顺序：选中线路优先，同模型其它线路兜底（含云端高速/普通） */
  routeOrder(cfg: Config): { model: ModelDef; route: NormalizedRoute; routeIdx: number }[] {
    const cur = this.currentRoute(cfg);
    if (!cur) return [];
    // 云端也展开全部线路：会员/非会员都能在同模型内切换，锁定态由 route.locked 决定，
    // 服务端还对高速线路做 403 纵深校验，UI 选择不会击穿权限。
    const rest = cur.model.routes
      .map((r, i) => ({ model: cur.model, route: r, routeIdx: i }))
      .filter((x) => x.routeIdx !== cur.routeIdx);
    return [cur, ...rest];
  }

  /** 面向前端的模型列表（不含 Key） */
  listView(): any[] {
    return this.models.map((m) => ({
      id: m.id,
      name: m.name,
      // 云端 / 自验模型可能带真实图标；自定义模型统一由前端渲染立方体图标
      icon: m.icon || "",
      custom: !!m.custom,
      cloud: !!m.cloud,
      // 服务端下发的真实线路下标：前端 option 的 value 必须用它，不能用本地 routes[0] 的下标 0
      routeIdx: m.routeIdx ?? null,
      multiplier: m.multiplier ?? null,
      contextLength: m.contextLength,
      routes: m.routes.map((r, i) => ({
        idx: i,
        label: r.label,
        desc: r.desc,
        maxInputChars: r.maxInputChars,
        fast: !!r.fast,
        locked: !!r.locked,
      })),
    }));
  }
}
