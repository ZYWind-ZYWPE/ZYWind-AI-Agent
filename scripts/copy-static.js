// 构建后把渲染层静态文件拷到编译输出目录
const fs = require("fs");
const path = require("path");

const pairs = [
  ["src/renderer/index.html", "out/renderer/index.html"],
  // 任务栏图标：统一用 build/icon.ico（7 尺寸），单尺寸 ICO 会让 Windows 任务栏回退默认图标
  ["build/icon.ico", "out/renderer/logo.ico"],
  ["build/icon.ico", "src/renderer/logo.ico"],
  ["build/icon.png", "out/renderer/logo.png"],
  ["build/icon.png", "src/renderer/logo.png"],
  // 托盘专用图标：绿圆底 + 圆形裁剪 logo（白色方块原 logo 在浅色任务栏 16px 下几乎隐形）
  ["build/tray-32.png", "out/renderer/tray-32.png"],
  ["build/tray-16.png", "out/renderer/tray-16.png"],
  // 自定义模型内置图标：本地 Ollama 渠道 / 云端 API 默认立方体
  ["src/renderer/icons/ollama.svg", "out/renderer/icons/ollama.svg"],
  ["src/renderer/icons/cube.svg", "out/renderer/icons/cube.svg"],
];

for (const [src, dst] of pairs) {
  const s = path.join(__dirname, "..", src);
  const d = path.join(__dirname, "..", dst);
  fs.mkdirSync(path.dirname(d), { recursive: true });
  fs.copyFileSync(s, d);
  console.log("copied", src, "->", dst);
}
