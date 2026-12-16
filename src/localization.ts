import * as vscode from "vscode";

export interface PreviewStrings {
  previousPage: string;
  nextPage: string;
  zoomOut: string;
  zoomMode: string;
  fitWidth: string;
  fitHeight: string;
  zoomIn: string;
  waitingForCompilation: string;
  recompile: string;
  refresh: string;
  openSource: string;
  source: string;
  preparingPreview: string;
  documentPages: string;
  compilationFailed: string;
  pdfRenderingFailed: string;
  renderingPdf: string;
  pageLabel: string;
  clickToSource: string;
  pageClickToSource: string;
  noPages: string;
  statusSummary: string;
  timingEngine: string;
  timingSource: string;
  timingCompile: string;
  timingPdf: string;
  timingIpc: string;
  timingEncode: string;
  timingRender: string;
  compiling: string;
  sourceNotFound: string;
}

export function previewStrings(): PreviewStrings {
  return {
    previousPage: vscode.l10n.t("Previous page"),
    nextPage: vscode.l10n.t("Next page"),
    zoomOut: vscode.l10n.t("Zoom out"),
    zoomMode: vscode.l10n.t("Zoom mode"),
    fitWidth: vscode.l10n.t("Fit width"),
    fitHeight: vscode.l10n.t("Fit height"),
    zoomIn: vscode.l10n.t("Zoom in"),
    waitingForCompilation: vscode.l10n.t("Waiting for compilation"),
    recompile: vscode.l10n.t("Recompile"),
    refresh: vscode.l10n.t("Refresh"),
    openSource: vscode.l10n.t("Open source"),
    source: vscode.l10n.t("Source"),
    preparingPreview: vscode.l10n.t("Preparing preview…"),
    documentPages: vscode.l10n.t("Document pages"),
    compilationFailed: vscode.l10n.t("Compilation failed"),
    pdfRenderingFailed: vscode.l10n.t("PDF rendering failed"),
    renderingPdf: vscode.l10n.t("Rendering PDF…"),
    pageLabel: vscode.l10n.t("Page {0}"),
    clickToSource: vscode.l10n.t("Click to jump to the corresponding source location"),
    pageClickToSource: vscode.l10n.t("Page {0}, click to jump to source"),
    noPages: vscode.l10n.t("The document has no pages to display."),
    statusSummary: vscode.l10n.t("{0} pages · Engine {1} s · PDF {2} ms"),
    timingEngine: vscode.l10n.t("Engine initialization: {0} ms"),
    timingSource: vscode.l10n.t("Incremental source update: {0} ms"),
    timingCompile: vscode.l10n.t("Typst compilation: {0} ms"),
    timingPdf: vscode.l10n.t("PDF export: {0} ms"),
    timingIpc: vscode.l10n.t("Process communication: {0} ms"),
    timingEncode: vscode.l10n.t("Preview transport encoding: {0} ms"),
    timingRender: vscode.l10n.t("PDF loading and initial page scheduling: {0} ms"),
    compiling: vscode.l10n.t("Compiling…"),
    sourceNotFound: vscode.l10n.t("No corresponding source location found"),
  };
}
