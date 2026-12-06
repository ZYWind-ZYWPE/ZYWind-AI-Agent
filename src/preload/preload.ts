/** preload：唯一安全桥，渲染进程不接触 Node */
import { contextBridge, ipcRenderer, webUtils } from "electron";

contextBridge.exposeInMainWorld("agent", {
  invoke: (method: string, ...args: any[]) => ipcRenderer.invoke("api", method, args),
  /** 取 File 对象对应的本地路径；剪贴板图片可能返回空字符串 */
  pathForFile: (file: File): string => {
    try { return webUtils.getPathForFile(file) || ""; } catch { return ""; }
  },
  onEvent: (cb: (ev: any) => void) => {
    ipcRenderer.on("event", (_e, ev) => cb(ev));
  },
});
