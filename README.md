# Typora Lite

基于 **Tauri v2 + 无头 `@milkdown/kit` + CodeMirror 6** 构建的跨平台、低内存（单文档常驻 `35–75 MB`）Typora 风格 Markdown 桌面编辑器。

## 核心能力

- **所见即所得与源码无缝切换**：`Cmd/Ctrl + /` 单实例互斥切换，支持标题 `# `–`###### ` 与行内格式实时语法显现、行首 `#`/`Backspace` 就地改级与左侧 `H1–H6` 级标切换。
- **结构化编辑**：GFM 表格悬浮栏（`R × C` 行列数、列对齐、上下插行/左右插列、`| a | b |` + `Enter` 快建与末格 `Tab` 自动加行）、围栏代码块（可编辑/清空语言下拉框与按需高亮）、KaTeX 数学公式、Mermaid 图表与图片内联编辑。
- **沉浸式纸感排版**：内置 `GitHub`、`Newsprint`、`Vue`、`Lapis`、`Night`、`Nord` 6 套主题，支持自定义 CSS 主题、`F8` 专注模式、`F9` 打字机模式。
- **高保真导出与文件安全**：单文件离线 HTML 导出（自动内联本地图片 Base64、MathML 与锁定浅色 Mermaid SVG）、多页防截断 PDF 打印、只读 `mdasset` 协议与原子写盘。

## 获取安装包（Windows / macOS / Linux 三端自动打包）

仓库内置 `.github/workflows/release.yml`：推送 `v*` 标签或在 GitHub **Actions → Release Desktop → Run workflow** 手动触发，即自动编译产出三端安装包并上传至 Releases 与 Actions Artifacts：
- **Windows x64**：`Typora Lite_0.1.0_x64-setup.exe`（NSIS）与 `typora-lite.exe`
- **macOS Universal（M 系列 + Intel）**：`Typora Lite_0.1.0_universal.dmg`
- **Linux x64**：`.deb` 与 `.AppImage`

## 本地开发与测试

```bash
git clone git@github.com:rootlulu/typora-lite.git
cd typora-lite
pnpm install --frozen-lockfile
pnpm dev          # 浏览器快速预览
pnpm test         # 运行 Vitest 单元测试 + Playwright E2E 测试
```
