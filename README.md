# 竹影清风 AI 工作台（ZYWindAIAgent）

把活交给它，它自己动手做完，不是只会陪你聊天。

## 能力

**办公**：整理表格、写周报和方案、做 PPT、翻译润色、批量整理文件、把零散资料汇总成报告。

**开发**：读懂现有项目、定位并修好 bug、按需求加功能、写脚本、跑测试，改完直接落到代码文件里，按照需求一键构建。

## 下载与入口

- 最新版本：<https://gitcode.com/zywpe/ZYWind-AI-Agent/releases>
- 在线体验：<https://ai.zyqf.dpdns.org>
- 控制台：<https://console.zyqf.dpdns.org>

## 本地构建

```bash
npm install
npm run build     # 编译主进程与渲染层
npm test          # 单元/工具回归测试
npm run dist      # 用 electron-builder 打包
```

技术栈：Electron + TypeScript，自带 Office（Word/Excel/PPT）读写、代码检索与命令执行、多模型接入、会话记忆与技能系统。

---

# ZYWind AI Workbench (ZYWindAIAgent)

Hand it the work — it gets it done on its own, not just chat.

## What it does

**Office**: clean up spreadsheets, write weekly reports and proposals, build slide decks, translate and polish text, batch-organize files, and turn scattered material into reports.

**Development**: read an existing codebase, locate and fix bugs, add features on request, write scripts, run tests, and apply changes straight to the source files — then build the project on demand.

## Download

- Releases: <https://gitcode.com/zywpe/ZYWind-AI-Agent/releases>
- Web experience: <https://ai.zyqf.dpdns.org>
- Console: <https://console.zyqf.dpdns.org>

## Build

```bash
npm install
npm run build
npm test
npm run dist
```

Built with Electron + TypeScript, with built-in Office (Word/Excel/PPT) editing, code search and command execution, multi-model support, session memory and a skills system.
