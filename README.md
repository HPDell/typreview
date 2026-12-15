# TypView

TypView 是一个 VS Code 的 Typst 文档预览扩展。它调用本机 Typst CLI，将文档逐页编译为 PNG，通过标准输出读入内存，再显示在编辑器旁的标签页中；不会把页面 PNG 写入磁盘。

## 功能

- 可配置自动刷新策略：文件编辑时、文件保存时或永不；手动刷新始终可用。
- 多页文档连续垂直滚动，可跳转到上一页或下一页。
- 缩放模式：适配宽度、适配高度、20%、50%、100%、150%。
- 工具栏缩放按钮、Ctrl/Cmd + 滚轮及 Ctrl/Cmd + `+` / `-` 快捷缩放。
- 适配模式下，标签页尺寸变化时自动重新计算缩放。
- 编译失败时在预览中保留原页面并显示 Typst 诊断信息。
- 快速连续编辑会取消尚未完成的旧编译任务。
- 记住上次选择的缩放模式。

## 环境要求

- VS Code 1.96 或更高版本。
- Typst CLI 支持 `--pages` 参数（已在 Typst 0.15.1 上验证），并可在终端中运行 `typst`。
- 若需要 Typst 语法高亮，可另行安装任意提供 Typst 语言支持的扩展；TypView 也能独立识别 `.typ` 文件。

## 安装与运行

```bash
npm install
npm run compile
```

在 VS Code 中打开本目录，按 `F5` 启动扩展开发宿主。为避免本机其他扩展干扰调试，开发宿主默认通过 `--disable-extensions` 禁用第三方扩展，只加载 TypView 和 VS Code 内置扩展。打开一个 `.typ` 文件，然后使用以下任一方式：

- 点击编辑器右上角的预览按钮。
- 执行命令 `TypView: 打开预览`。
- 执行命令 `TypView: 刷新预览` 手动刷新。

也可以生成 VSIX 安装包：

```bash
npm run package
code --install-extension typview-0.1.0.vsix
```

## 设置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `typview.typstPath` | `typst` | Typst CLI 的路径，可设为绝对路径。 |
| `typview.ppi` | `144` | PNG 渲染分辨率；更高值更清晰，也会占用更多内存。 |
| `typview.refreshBehavior` | `onEdit` | 自动刷新策略：`onEdit`（文件编辑时）、`onSave`（文件保存时）、`never`（永不）。 |
| `typview.debounce` | `400` | `onEdit` 模式下，输入停止多少毫秒后开始编译。 |

## 实现说明

Typst CLI 不能把多页 PNG 一次性写入标准输出，因此 TypView 从第 1 页开始逐页执行：

```text
typst compile --format png --pages N --ppi 144 --root <源文件目录> - -
```

源码通过标准输入传给 Typst，因此未保存的编辑也能预览。每次进程的标准输出直接收集为内存中的 `Buffer`，转换为 data URL 后发送给 Webview。某页返回空输出即表示已经超出文档页数。

使用标准输入时，Typst 将 `--root` 同时作为相对引用的解析目录。TypView 将它设置为当前源文件所在目录，所以同一目录及子目录中的 `#include`、`#import` 和图片引用可以直接使用。需要向父目录访问文件的项目，应按 Typst 的沙箱规则调整目录结构，或将相关文件置于源文件目录下。

100% 缩放表示一个 PNG 像素对应一个 CSS 像素；适配宽度和适配高度以第一页的尺寸为基准，所有页面使用相同缩放比例。
