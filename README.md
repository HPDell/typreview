# typreview

typreview 是一个 VS Code 的 Typst 文档预览扩展。它通过常驻 Typst WASM 引擎进行增量编译，将 PDF 保存在内存中，并使用 PDF.js 在编辑器标签页内显示，不会把预览 PDF 或 PNG 写入磁盘。

## 主要功能

- 点击预览中的文字、公式、图形或图片，跳转到对应源码位置。
- 常驻编译进程复用 Typst 缓存，提高连续编辑时的刷新速度。
- 支持编辑时、保存时或禁止自动刷新三种策略，手动刷新始终可用。
- 多页文档连续垂直滚动，支持上一页和下一页导航。
- 支持适配宽度、适配高度、20%、50%、100%、150% 缩放。
- 支持按页面宽度的百分比裁剪上下左右边缘。
- 编译失败时保留原预览并显示 Typst 诊断信息。
- 未保存的文档内容也可以直接预览。
- 自动使用本机安装的系统字体，并支持添加自定义字体目录。
- 界面支持英语和简体中文，自动跟随 VS Code 显示语言。

## 界面语言

扩展默认使用英语，并在 VS Code 使用简体中文时显示中文。可通过 VS Code 命令 `Configure Display Language` 切换显示语言，重启后生效；无需单独配置扩展语言。

## 环境要求

使用 VSIX 安装包时：

- VS Code 1.96 或更高版本。
- 不需要单独安装 Typst CLI。

从源码构建时：

- Node.js 和 npm。
- 支持 Rust 2024 edition 的 Rust 工具链及 `wasm32-wasip1` 目标。

## 构建与调试

```bash
rustup target add wasm32-wasip1
npm install
npm run compile
```

在 VS Code 中打开项目目录，按 `F5` 启动扩展开发宿主。打开 `.typ` 文件后，使用编辑器右上角的预览按钮，或者执行命令：

```text
typreview: 打开预览
```

生成安装包：

```bash
npm run package
code --install-extension typreview-0.1.0.vsix
```

WASM 引擎输出到 `engine/typreview-engine.wasm`。同一个 VSIX 可用于桌面版 VS Code 支持的 Windows、macOS 和 Linux，无需按 CPU 架构分别构建原生引擎。运行时由 Node.js WASI 启动器加载。

## 配置

### 自动刷新

```json
"typview.refreshBehavior": "onEdit"
```

可选值：

- `onEdit`：文件编辑时自动编译。
- `onSave`：文件保存时自动编译。
- `never`：禁止自动编译，仅在打开预览或手动刷新时编译。

编辑模式下的防抖延迟：

```json
"typview.debounce": 400
```

单位为毫秒。

### 编译与渲染性能

```json
"typview.engineCacheMaxAge": 10,
"typview.renderOverscan": 400,
"typview.renderDelay": 100,
"typview.scrollRenderDelay": 30,
"typview.disableFontFace": true
```

- `engineCacheMaxAge`：保留 Typst `comemo` 缓存的最大代数，范围为 `0`–`100`。设为 `0` 时每次刷新后清除编译缓存；修改后自动重建引擎配置，但不重启 WASI 进程。
- `renderOverscan`：视口外需要渲染的最小距离，单位为像素。实际预渲染范围始终至少包含一个视口高度。
- `renderDelay`：缩放或视口尺寸变化后重新渲染的延迟，单位为毫秒。
- `scrollRenderDelay`：滚动后加载并渲染新可见页面的延迟，单位为毫秒。
- `disableFontFace`：默认直接绘制 PDF 内嵌字体字形，避免浏览器首次加载 `FontFace` 的开销。如果文档字体显示异常，可设为 `false`；修改后自动重新加载 PDF。

### 本地字体

扩展自动扫描操作系统的常见字体目录，包括当前用户安装的字体。额外字体目录可通过设置添加：

```json
"typview.fontPaths": ["/path/to/fonts"]
```

支持 TTF、TTC、OTF 和 OTC。宿主负责枚举字体文件，WASM 建立字体索引，并按需加载、缓存排版使用的字体。

### 页面裁剪

```json
"typview.pageCrop": 5
```

表示上下左右每条边分别裁掉页面宽度的 5%。可设置范围为 `0`–`49.9`，`0` 表示不裁剪。修改后立即生效，无需重新编译，点击跳转仍使用原始页面坐标。

## 实现概述

每个预览标签页使用一个常驻 `typreview-engine.wasm` 实例。Node.js 启动器通过 WASI 将项目目录映射为 `/project`，将本地 Typst 包目录映射为 `/packages`，并开放字体目录。扩展通过标准输入输出发送编辑器中的源码。引擎使用 `Source::replace()` 增量更新主文件并复用 `comemo` 缓存。每轮编译从磁盘读取项目依赖，并在这一轮的多次排版中复用读取结果。

连续编辑采用最新版本优先的串行队列：正在进行的编译不会被强制终止，过期结果会被丢弃，中间修改会合并为一次最新编译，避免反复重启 WASM 和重新加载字体。WASM 通过长度前缀的 PDF 二进制帧传输结果，扩展直接将组装好的 `ArrayBuffer` 交给 Webview。

PDF 由 `typst_pdf` 直接生成到内存字节缓冲区，再由 PDF.js 将滚动视口附近的页面渲染为画布。状态栏显示引擎及 PDF 加载耗时，悬停可查看初始化、源码更新、排版、PDF 导出和通信等分项。点击预览时，点击坐标会补偿页面裁剪和缩放，随后通过 `typst_ide::jump_from_click` 反查源码文件、行号和 UTF-16 列号。

### 项目根目录

默认根目录为文档所属的 VS Code 工作区文件夹。多根工作区中，每个文档使用其所属的文件夹。单独打开文件时，插件从文档所在目录向上查找最近包含 `typst.toml` 或 `.git` 的目录；找不到时使用文档所在目录。

`#import`、`#include` 和图片引用中的相对路径从引用文件所在目录解析，因此 `test/demo.typ` 可以用 `../lib.typ` 引用项目内的文件。以 `/` 开头的引用从项目根目录解析，所有本地引用均须位于根目录内。

可通过设置 `typview.projectRoot` 指定根目录。相对设置值以当前工作区文件夹为基准，单独打开文件时以文档所在目录为基准。

Typst 包会从本机本地包目录和下载缓存目录加载；Windows 对应 `%APPDATA%/typst/packages` 与 `%LOCALAPPDATA%/typst/packages`。当前 WASM 版本不负责从网络自动下载缺失的包。
