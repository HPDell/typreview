import * as path from "node:path";
import * as vscode from "vscode";
import { CompilationCancelledError, TypstCompiler } from "./compiler";
import { previewStrings } from "./localization";
import { findProjectRoot, systemFontDirectories, typstPackageCacheDirectory, typstPackageDirectory } from "./localResources";

type ZoomMode = "fit-width" | "fit-height" | "20" | "50" | "100" | "150";
type RefreshBehavior = "onEdit" | "onSave" | "never";

interface WebviewMessage {
  type: string;
  zoom?: ZoomMode;
  revision?: number;
  page?: number;
  x?: number;
  y?: number;
}

export class PreviewPanel {
  private static readonly panels = new Map<string, PreviewPanel>();

  static createOrShow(
    document: vscode.TextDocument,
    extensionUri: vscode.Uri,
    globalState: vscode.Memento,
  ): void {
    const key = document.uri.toString();
    const existing = PreviewPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Beside, true);
      existing.updateDocument(document);
      void existing.refresh();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "typview.preview",
      vscode.l10n.t("typreview: {0}", path.basename(document.fileName)),
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, "media"),
          vscode.Uri.joinPath(extensionUri, "dist"),
        ],
      },
    );
    new PreviewPanel(panel, document, extensionUri, globalState);
  }

  static refreshFor(document: vscode.TextDocument): void {
    const preview = PreviewPanel.panels.get(document.uri.toString());
    preview?.updateDocument(document);
    void preview?.refresh();
  }

  static updateConfigurations(recompile = false): void {
    for (const preview of PreviewPanel.panels.values()) {
      void preview.sendConfiguration();
      if (recompile) {
        void preview.refresh();
      }
    }
  }

  static sourceChanged(document: vscode.TextDocument): void {
    const preview = PreviewPanel.panels.get(document.uri.toString());
    if (!preview) {
      return;
    }
    preview.updateDocument(document);
    const behavior = vscode.workspace.getConfiguration("typview", document.uri)
      .get<RefreshBehavior>("refreshBehavior", "onEdit");
    if (behavior === "onEdit") {
      preview.scheduleRefresh();
    }
  }

  static sourceSaved(document: vscode.TextDocument): void {
    const preview = PreviewPanel.panels.get(document.uri.toString());
    if (!preview) {
      return;
    }
    preview.updateDocument(document);
    const behavior = vscode.workspace.getConfiguration("typview", document.uri)
      .get<RefreshBehavior>("refreshBehavior", "onEdit");
    if (behavior === "onSave") {
      void preview.refresh();
    }
  }

  private readonly compiler: TypstCompiler;
  private readonly disposables: vscode.Disposable[] = [];
  private source: string;
  private fileName: string;
  private refreshTimer: NodeJS.Timeout | undefined;
  private compiling = false;
  private revision = 0;
  private ready = false;
  private disposed = false;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    document: vscode.TextDocument,
    extensionUri: vscode.Uri,
    private readonly globalState: vscode.Memento,
  ) {
    this.source = document.getText();
    this.fileName = document.fileName;
    const configuredFonts = vscode.workspace.getConfiguration("typview", document.uri)
      .get<string[]>("fontPaths", []);
    this.compiler = new TypstCompiler({
      runnerPath: vscode.Uri.joinPath(extensionUri, "engine", "runner.cjs").fsPath,
      wasmPath: vscode.Uri.joinPath(extensionUri, "engine", "typreview-engine.wasm").fsPath,
      packageRoot: typstPackageDirectory(),
      packageCacheRoot: typstPackageCacheDirectory(),
      fontDirectories: [...systemFontDirectories(), ...configuredFonts],
    });
    PreviewPanel.panels.set(document.uri.toString(), this);
    this.panel.webview.html = this.getHtml(extensionUri);
    this.panel.webview.onDidReceiveMessage(this.onMessage, this, this.disposables);
    this.panel.onDidDispose(this.dispose, this, this.disposables);
  }

  updateDocument(document: vscode.TextDocument): void {
    this.source = document.getText();
    this.fileName = document.fileName;
    this.panel.title = vscode.l10n.t("typreview: {0}", path.basename(document.fileName));
  }

  scheduleRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    const uri = vscode.Uri.file(this.fileName);
    const delay = vscode.workspace.getConfiguration("typview", uri).get("debounce", 400);
    this.refreshTimer = setTimeout(() => {
      const behavior = vscode.workspace.getConfiguration("typview", uri)
        .get<RefreshBehavior>("refreshBehavior", "onEdit");
      if (behavior === "onEdit") {
        void this.refresh();
      }
    }, delay);
  }

  async refresh(): Promise<void> {
    if (!this.ready || this.disposed) {
      return;
    }
    this.revision += 1;
    await this.compileLatest();
  }

  private async compileLatest(): Promise<void> {
    if (this.compiling || this.disposed) {
      return;
    }
    this.compiling = true;
    let startedRevision = 0;
    try {
      while (!this.disposed) {
        startedRevision = this.revision;
        const uri = vscode.Uri.file(this.fileName);
        const configuration = vscode.workspace.getConfiguration("typview", uri);
        const workspaceRoot = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
        const configuredRoot = configuration.get<string>("projectRoot", "").trim();
        const request = {
          source: this.source,
          fileName: this.fileName,
          revision: startedRevision,
          cacheMaxAge: configuration.get("engineCacheMaxAge", 10),
        };

        await this.postMessage({ type: "compileStarted" });
        try {
          const projectRoot = configuredRoot
            ? path.resolve(workspaceRoot ?? path.dirname(request.fileName), configuredRoot)
            : workspaceRoot ?? await findProjectRoot(request.fileName);
          const result = await this.compiler.compile({ ...request, projectRoot });
          if (startedRevision !== this.revision || this.disposed) {
            continue;
          }
          await this.postMessage({ type: "compiled", revision: startedRevision, ...result });
        } catch (error) {
          if (this.disposed || error instanceof CompilationCancelledError) {
            return;
          }
          if (startedRevision !== this.revision) {
            continue;
          }
          const message = error instanceof Error ? error.message : String(error);
          await this.postMessage({ type: "compileError", message });
        }
        if (startedRevision === this.revision) {
          break;
        }
      }
    } finally {
      this.compiling = false;
      if (!this.disposed && startedRevision !== this.revision) {
        void this.compileLatest();
      }
    }
  }

  private async onMessage(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        this.ready = true;
        await this.sendConfiguration();
        await this.refresh();
        break;
      case "refresh":
        await this.refresh();
        break;
      case "zoomChanged":
        if (message.zoom) {
          await this.globalState.update("zoom", message.zoom);
        }
        break;
      case "openSource":
        await vscode.window.showTextDocument(vscode.Uri.file(this.fileName), { viewColumn: vscode.ViewColumn.One });
        break;
      case "jumpToSource":
        if ([message.revision, message.page, message.x, message.y].every(value => typeof value === "number")) {
          await this.jumpToSource(message.revision!, message.page!, message.x!, message.y!);
        }
        break;
    }
  }

  private async jumpToSource(revision: number, page: number, x: number, y: number): Promise<void> {
    try {
      const target = await this.compiler.jump({ revision, page, x, y, language: vscode.env.language });
      if (this.disposed || !target) {
        if (!this.disposed) {
          await this.postMessage({ type: "sourceNotFound" });
        }
        return;
      }
      switch (target.kind) {
        case "source": {
          const position = new vscode.Position(target.line, target.character);
          await vscode.window.showTextDocument(vscode.Uri.file(target.fileName), {
            viewColumn: vscode.ViewColumn.One,
            preserveFocus: false,
            selection: new vscode.Range(position, position),
          });
          break;
        }
        case "position":
          await this.postMessage({ type: "scrollToPosition", ...target });
          break;
        case "url":
          await vscode.env.openExternal(vscode.Uri.parse(target.url));
          break;
        case "error":
          await this.postMessage({ type: "sourceNotFound", message: target.message });
          break;
      }
    } catch (error) {
      if (!(error instanceof CompilationCancelledError) && !this.disposed) {
        const message = error instanceof Error ? error.message : String(error);
        await this.postMessage({ type: "sourceNotFound", message });
      }
    }
  }

  private sendConfiguration(): Thenable<boolean> {
    const uri = vscode.Uri.file(this.fileName);
    const configuration = vscode.workspace.getConfiguration("typview", uri);
    return this.postMessage({
      type: "configure",
      zoom: this.globalState.get<ZoomMode>("zoom", "fit-width"),
      pageCrop: configuration.get("pageCrop", 0),
      renderOverscan: configuration.get("renderOverscan", 400),
      renderDelay: configuration.get("renderDelay", 100),
      scrollRenderDelay: configuration.get("scrollRenderDelay", 30),
      disableFontFace: configuration.get("disableFontFace", true),
      strings: previewStrings(),
    });
  }

  private postMessage(message: unknown): Thenable<boolean> {
    return this.panel.webview.postMessage(message);
  }

  private dispose(): void {
    this.disposed = true;
    this.revision += 1;
    this.compiler.dispose();
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    for (const [key, value] of PreviewPanel.panels) {
      if (value === this) {
        PreviewPanel.panels.delete(key);
        break;
      }
    }
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }

  private getHtml(extensionUri: vscode.Uri): string {
    const webview = this.panel.webview;
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview", "preview.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "preview.css"));
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    const strings = previewStrings();

    return `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${styleUri}">
  <title>typreview</title>
</head>
<body>
  <header class="toolbar">
    <div class="toolbar-group navigation">
      <button id="previous" class="icon-button" title="${strings.previousPage}" aria-label="${strings.previousPage}">↑</button>
      <span id="page-indicator" class="page-indicator">– / –</span>
      <button id="next" class="icon-button" title="${strings.nextPage}" aria-label="${strings.nextPage}">↓</button>
    </div>
    <div class="toolbar-group zoom-controls">
      <button id="zoom-out" class="icon-button" title="${strings.zoomOut}" aria-label="${strings.zoomOut}">−</button>
      <select id="zoom" aria-label="${strings.zoomMode}">
        <option value="fit-width">${strings.fitWidth}</option>
        <option value="fit-height">${strings.fitHeight}</option>
        <option value="20">20%</option>
        <option value="50">50%</option>
        <option value="100">100%</option>
        <option value="150">150%</option>
      </select>
      <button id="zoom-in" class="icon-button" title="${strings.zoomIn}" aria-label="${strings.zoomIn}">+</button>
    </div>
    <div class="toolbar-group actions">
      <span id="status" role="status">${strings.waitingForCompilation}</span>
      <button id="refresh" class="text-button" title="${strings.recompile}">${strings.refresh}</button>
      <button id="open-source" class="text-button" title="${strings.openSource}">${strings.source}</button>
    </div>
  </header>
  <main id="viewport" tabindex="0">
    <div id="empty-state">${strings.preparingPreview}</div>
    <div id="pages" aria-label="${strings.documentPages}"></div>
    <section id="error" hidden aria-live="polite">
      <strong>${strings.compilationFailed}</strong>
      <pre id="error-message"></pre>
    </section>
  </main>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
