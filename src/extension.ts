import * as vscode from "vscode";
import { PreviewPanel } from "./previewPanel";

function isTypstDocument(document: vscode.TextDocument): boolean {
  return document.languageId === "typst" || document.uri.scheme === "file" && document.fileName.endsWith(".typ");
}

function activeTypstDocument(): vscode.TextDocument | undefined {
  const document = vscode.window.activeTextEditor?.document;
  return document && isTypstDocument(document) ? document : undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("typview.openPreview", () => {
      const document = activeTypstDocument();
      if (!document) {
        void vscode.window.showInformationMessage("请先打开一个 Typst（.typ）文档。");
        return;
      }
      PreviewPanel.createOrShow(document, context.extensionUri, context.globalState);
    }),
    vscode.commands.registerCommand("typview.refreshPreview", () => {
      const document = activeTypstDocument();
      if (!document) {
        void vscode.window.showInformationMessage("请先打开一个 Typst（.typ）文档。");
        return;
      }
      PreviewPanel.refreshFor(document);
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (isTypstDocument(event.document) && event.contentChanges.length > 0) {
        PreviewPanel.sourceChanged(event.document);
      }
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("typview.pageCrop")) {
        PreviewPanel.updateConfigurations();
      }
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (isTypstDocument(document)) {
        PreviewPanel.sourceSaved(document);
      }
    }),
  );
}

export function deactivate(): void {}
