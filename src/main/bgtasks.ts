/**
 * 后台任务管理：长命令（编译 / 下载 / 训练）不再阻塞 AI 回合。
 * - AI 调 run_command(background=true) → 立即拿到任务 id，结束当前回合，不再烧 token 等待；
 * - 进程退出后由 Agent 自动收到「后台任务完成」系统通知并继续下一步；
 * - 侧边栏「后台任务」区实时显示：执行中图标转圈，完成后显示命令图标。
 */
import { spawn, spawnSync, ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";

export interface BgTaskInfo {
  id: string;
  command: string;
  cwd: string;
  status: "running" | "done" | "failed" | "timeout";
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  /** 输出末尾（最多 OUTPUT_CAP 字节，仅完成后的通知与查看用） */
  outputTail?: string;
}

/** 输出保留上限：64KB，足够 AI 判断编译/下载结果 */
const OUTPUT_CAP = 64 * 1024;
/** 输出文件目录：任务输出先落盘，避免长时间驻留内存 */
function outDir(): string {
  const d = path.join(os.tmpdir(), "zywind-bgtasks");
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export class BgTaskManager {
  private tasks = new Map<string, BgTaskInfo>();
  private procs = new Map<string, ChildProcess>();
  private seq = 0;
  /** 任务状态变化回调（渲染层事件 + 完成后 Agent 续跑都走这里） */
  onChange: (t: BgTaskInfo) => void = () => { /* set by Agent */ };

  list(): BgTaskInfo[] {
    return Array.from(this.tasks.values()).sort((a, b) => b.startedAt - a.startedAt);
  }

  get(id: string): BgTaskInfo | null {
    return this.tasks.get(String(id || "")) || null;
  }

  /** 读取任务完整输出（落盘文件，比 outputTail 更全；返回 null 表示不存在） */
  output(id: string): string | null {
    const t = this.tasks.get(String(id || ""));
    if (!t) return null;
    try {
      const p = path.join(outDir(), t.id + ".log");
      if (!fs.existsSync(p)) return t.outputTail || "";
      return fs.readFileSync(p, "utf-8").slice(-OUTPUT_CAP * 2);
    } catch { return t.outputTail || ""; }
  }

  start(command: string, cwd: string, stdin?: string): BgTaskInfo {
    const id = "bg_" + Date.now().toString(36) + "_" + (++this.seq).toString(36);
    const info: BgTaskInfo = { id, command: String(command), cwd: String(cwd), status: "running", startedAt: Date.now() };
    this.tasks.set(id, info);
    const logPath = path.join(outDir(), id + ".log");
    const log = fs.createWriteStream(logPath, { flags: "w" });
    let stdinBroken = false;
    try {
      const child = spawn(info.command, { shell: true, cwd, windowsHide: true });
      this.procs.set(id, child);
      child.stdout?.on("data", (d: Buffer) => { log.write(d); });
      child.stderr?.on("data", (d: Buffer) => { log.write(d); });
      try { child.stdin?.end(stdin ? Buffer.from(stdin, "utf-8") : undefined); }
      catch { stdinBroken = true; }
      child.stdin?.on("error", () => { stdinBroken = true; });
      child.on("error", (e) => {
        log.end(`\n[启动失败] ${e.message}\n`);
        this.finish(id, "failed", null, `[启动失败] ${e.message}`);
      });
      child.on("close", (code, signal) => {
        const finalize = () => {
          const tail = this.readTail(logPath);
          const status: BgTaskInfo["status"] = signal === "SIGTERM" ? "timeout" : (code === 0 ? "done" : "failed");
          this.finish(id, status, code, tail);
        };
        try { log.end(finalize); } catch { finalize(); }
        // 双保险：log 流 end 回调若 3 秒内未触发（异常场景），也强制收尾；finish 自带幂等
        setTimeout(() => {
          if (this.tasks.get(id)?.status === "running") finalize();
        }, 3000);
      });
      if (stdinBroken) log.write("[标准输入写入失败] 子进程可能提前退出\n");
    } catch (e: any) {
      try { log.end(`\n[启动失败] ${e?.message || e}\n`); } catch { /* 忽略 */ }
      this.finish(id, "failed", null, `[启动失败] ${e?.message || e}`);
    }
    this.onChange(info);
    return info;
  }

  kill(id: string): boolean {
    const child = this.procs.get(String(id || ""));
    if (!child || child.killed) return false;
    try {
      if (process.platform === "win32" && child.pid) {
        // 杀整个进程树（npm/electron-builder 会派生子进程）；同步执行确保发起后再等 close 事件
        const r = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 8000 });
        return r.status === 0;
      }
      child.kill();
      return true;
    } catch { return false; }
  }

  private readTail(logPath: string): string {
    try {
      const buf = fs.readFileSync(logPath);
      return buf.length > OUTPUT_CAP
        ? "[输出过长，仅保留末尾]\n" + buf.slice(-OUTPUT_CAP).toString()
        : buf.toString();
    } catch { return ""; }
  }

  private finish(id: string, status: BgTaskInfo["status"], exitCode: number | null, tail: string): void {
    const t = this.tasks.get(id);
    if (!t || t.status !== "running") return;
    t.status = status;
    t.endedAt = Date.now();
    t.exitCode = exitCode;
    t.outputTail = (tail || "").trim().slice(-4000) || "(无输出)";
    this.procs.delete(id);
    this.onChange(t);
  }
}

/** 完成通知正文：给 AI 的续跑提示（省 token：只带退出码 + 输出末尾） */
export function bgNotifyText(t: BgTaskInfo): string {
  const dur = t.endedAt ? Math.round((t.endedAt - t.startedAt) / 1000) : 0;
  const statusText = t.status === "done" ? "成功完成" : t.status === "timeout" ? "被终止" : `失败（退出码 ${t.exitCode ?? "未知"}）`;
  return [
    `[后台任务完成] id=${t.id}`,
    `命令：${t.command}`,
    `状态：${statusText}，用时 ${dur} 秒`,
    `输出（末尾）：`,
    (t.outputTail || "(无输出)").slice(-3000),
    "",
    "请根据以上结果继续执行下一步；如已无后续步骤，用一两句话总结即可，不要重复输出内容。",
  ].join("\n");
}
