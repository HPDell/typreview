import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import * as pdfjsWorker from "pdfjs-dist/legacy/build/pdf.worker.mjs";

globalThis.pdfjsWorker = pdfjsWorker;

const vscode = acquireVsCodeApi();

const viewport = document.getElementById("viewport");
const pagesContainer = document.getElementById("pages");
const emptyState = document.getElementById("empty-state");
const pageIndicator = document.getElementById("page-indicator");
const status = document.getElementById("status");
const zoomSelect = document.getElementById("zoom");
const errorPanel = document.getElementById("error");
const errorMessage = document.getElementById("error-message");

const zoomModes = ["fit-width", "fit-height", "20", "50", "100", "150"];
let strings = {
  pdfRenderingFailed: "PDF rendering failed",
  renderingPdf: "Rendering PDF…",
  pageLabel: "Page {0}",
  clickToSource: "Click to jump to the corresponding source location",
  pageClickToSource: "Page {0}, click to jump to source",
  noPages: "The document has no pages to display.",
  statusSummary: "{0} pages · Engine {1} s · PDF {2} ms",
  timingEngine: "Engine initialization: {0} ms",
  timingSource: "Incremental source update: {0} ms",
  timingCompile: "Typst compilation: {0} ms",
  timingPdf: "PDF export: {0} ms",
  timingIpc: "Process communication: {0} ms",
  timingEncode: "Preview transport encoding: {0} ms",
  timingRender: "PDF loading and initial page scheduling: {0} ms",
  compiling: "Compiling…",
  compilationFailed: "Compilation failed",
  sourceNotFound: "No corresponding source location found",
};
let zoom = vscode.getState()?.zoom || "fit-width";
let pdfDocument;
let loadingTask;
let pageEntries = [];
let currentPage = 0;
let currentScale = 1;
let pageCrop = 0;
let renderOverscan = 400;
let renderDelay = 100;
let scrollRenderDelay = 30;
let disableFontFace = true;
let renderedRevision = 0;
let scrollFrame = 0;
let renderTimer;
let renderGeneration = 0;
let loadGeneration = 0;
let latestPdfRevision = 0;

function format(message, ...values) {
  return message.replace(/\{(\d+)\}/g, (placeholder, index) => {
    const value = values[Number(index)];
    return value === undefined ? placeholder : String(value);
  });
}

function setStatus(message) {
  status.textContent = message;
}

function showRenderError(error) {
  errorMessage.textContent = error instanceof Error ? error.message : String(error);
  errorPanel.hidden = false;
  setStatus(strings.pdfRenderingFailed);
}

function setZoom(nextZoom, notify = true) {
  if (!zoomModes.includes(nextZoom)) {
    return;
  }
  const centerRatio = viewport.scrollHeight > viewport.clientHeight
    ? (viewport.scrollTop + viewport.clientHeight / 2) / viewport.scrollHeight
    : 0;
  zoom = nextZoom;
  zoomSelect.value = zoom;
  if (notify) {
    vscode.setState({ zoom });
    vscode.postMessage({ type: "zoomChanged", zoom });
  }
  applyZoom();
  scheduleRender();
  requestAnimationFrame(() => {
    viewport.scrollTop = centerRatio * viewport.scrollHeight - viewport.clientHeight / 2;
    updateCurrentPage();
  });
}

function updateEntryCrop(entry) {
  const cropWidth = entry.originalWidth * pageCrop / 100;
  entry.cropX = cropWidth;
  entry.cropY = cropWidth;
  entry.width = Math.max(1, entry.originalWidth - cropWidth * 2);
  entry.height = Math.max(1, entry.originalHeight - cropWidth * 2);
}

function setPageCrop(value) {
  const numeric = Number(value);
  const nextCrop = Number.isFinite(numeric) ? Math.max(0, Math.min(49.9, numeric)) : 0;
  if (nextCrop === pageCrop) {
    return;
  }
  pageCrop = nextCrop;
  for (const entry of pageEntries) {
    updateEntryCrop(entry);
  }
  applyZoom();
  scheduleRender(0);
  updateCurrentPage();
}

function calculateScale() {
  if (pageEntries.length === 0) {
    return 1;
  }
  const first = pageEntries[0];
  const horizontalSpace = Math.max(80, viewport.clientWidth - 48);
  const verticalSpace = Math.max(80, viewport.clientHeight - 48);
  if (zoom === "fit-width") {
    return horizontalSpace / first.width;
  }
  if (zoom === "fit-height") {
    return verticalSpace / first.height;
  }
  return zoom === "fit-width" || zoom === "fit-height" ? 1 : Number(zoom) / 100;
}

function applyZoom() {
  currentScale = calculateScale();
  for (const entry of pageEntries) {
    entry.canvas.style.width = `${entry.width * currentScale}px`;
    entry.canvas.style.height = `${entry.height * currentScale}px`;
  }
}

function scheduleRender(delay = renderDelay) {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    void renderPages().catch(showRenderError);
  }, delay);
}

async function ensureEntryPage(entry) {
  if (entry.page) {
    return entry.page;
  }
  entry.pagePromise ||= entry.document.getPage(entry.index + 1);
  const page = await entry.pagePromise;
  if (entry.generation !== renderGeneration) {
    return undefined;
  }
  entry.page = page;
  const baseViewport = page.getViewport({ scale: 1 });
  entry.originalWidth = baseViewport.width;
  entry.originalHeight = baseViewport.height;
  updateEntryCrop(entry);
  entry.canvas.style.width = `${entry.width * currentScale}px`;
  entry.canvas.style.height = `${entry.height * currentScale}px`;
  return page;
}

async function renderEntry(entry) {
  const page = await ensureEntryPage(entry);
  if (!page || entry.generation !== renderGeneration) {
    return;
  }
  const pixelRatio = window.devicePixelRatio || 1;
  const renderScale = currentScale * pixelRatio;
  const renderKey = `${renderScale}:${entry.cropX}`;
  if (entry.renderedKey === renderKey) {
    return;
  }
  entry.renderTask?.cancel();
  const renderViewport = page.getViewport({
    scale: renderScale,
    offsetX: -entry.cropX * renderScale,
    offsetY: -entry.cropY * renderScale,
  });
  entry.canvas.width = Math.max(1, Math.floor(entry.width * renderScale));
  entry.canvas.height = Math.max(1, Math.floor(entry.height * renderScale));
  entry.renderedKey = undefined;
  const context = entry.canvas.getContext("2d", { alpha: false });
  const task = page.render({ canvasContext: context, viewport: renderViewport });
  entry.renderTask = task;
  try {
    await task.promise;
    if (entry.generation === renderGeneration) {
      entry.renderedKey = renderKey;
    }
  } catch (error) {
    if (error?.name !== "RenderingCancelledException" && entry.generation === renderGeneration) {
      throw error;
    }
  } finally {
    if (entry.renderTask === task) {
      entry.renderTask = undefined;
    }
  }
}

async function renderPages() {
  if (pageEntries.length === 0) {
    updateCurrentPage();
    return;
  }
  const viewportRect = viewport.getBoundingClientRect();
  const overscan = Math.max(renderOverscan, viewport.clientHeight);
  const visibleEntries = pageEntries.filter(entry => {
    const rect = entry.canvas.getBoundingClientRect();
    return rect.bottom >= viewportRect.top - overscan && rect.top <= viewportRect.bottom + overscan;
  });
  const visibleSet = new Set(visibleEntries);
  for (const entry of pageEntries) {
    if (!visibleSet.has(entry)) {
      entry.renderTask?.cancel();
    }
  }
  await Promise.all(visibleEntries.map(entry => renderEntry(entry)));
  updateCurrentPage();
}

function updateCurrentPage() {
  scrollFrame = 0;
  if (pageEntries.length === 0) {
    pageIndicator.textContent = "– / –";
    return;
  }
  const viewportRect = viewport.getBoundingClientRect();
  const target = viewportRect.top + Math.min(viewport.clientHeight / 3, 180);
  let nearest = 0;
  let nearestDistance = Infinity;
  pageEntries.forEach((entry, index) => {
    const rect = entry.canvas.getBoundingClientRect();
    const distance = rect.top <= target && rect.bottom >= target
      ? 0
      : Math.min(Math.abs(rect.top - target), Math.abs(rect.bottom - target));
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = index;
    }
  });
  currentPage = nearest;
  pageIndicator.textContent = `${nearest + 1} / ${pageEntries.length}`;
}

function goToPage(index, y) {
  if (pageEntries.length === 0) {
    return;
  }
  const bounded = Math.max(0, Math.min(pageEntries.length - 1, index));
  const canvas = pageEntries[bounded].canvas;
  const top = viewport.scrollTop + canvas.getBoundingClientRect().top
    - viewport.getBoundingClientRect().top - 24 + (y || 0) * currentScale;
  viewport.scrollTo({ top, behavior: "auto" });
}

function stepZoom(direction) {
  const index = zoomModes.indexOf(zoom);
  setZoom(zoomModes[Math.max(0, Math.min(zoomModes.length - 1, index + direction))]);
}

function goRelative(direction) {
  updateCurrentPage();
  goToPage(currentPage + direction);
}

function pdfBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function renderPdf(message) {
  const renderStarted = performance.now();
  errorPanel.hidden = true;
  setStatus(strings.renderingPdf);
  const generation = ++loadGeneration;
  loadingTask?.destroy();
  const task = getDocument({ data: pdfBytes(message.pdf), isEvalSupported: false, disableFontFace });
  loadingTask = task;
  let nextDocument;
  try {
    nextDocument = await task.promise;
  } finally {
    if (loadingTask === task) {
      loadingTask = undefined;
    }
  }
  if (generation !== loadGeneration) {
    await nextDocument.destroy();
    return;
  }
  const firstPage = await nextDocument.getPage(1);
  if (generation !== loadGeneration) {
    await nextDocument.destroy();
    return;
  }
  const firstViewport = firstPage.getViewport({ scale: 1 });

  const documentGeneration = ++renderGeneration;
  for (const entry of pageEntries) {
    entry.renderTask?.cancel();
  }
  const previousDocument = pdfDocument;
  pdfDocument = nextDocument;
  const nextEntries = Array.from({ length: nextDocument.numPages }, (_, index) => {
    const figure = document.createElement("figure");
    figure.className = "page";
    figure.setAttribute("aria-label", format(strings.pageLabel, index + 1));
    const canvas = document.createElement("canvas");
    canvas.title = strings.clickToSource;
    canvas.setAttribute("role", "button");
    canvas.setAttribute("aria-label", format(strings.pageClickToSource, index + 1));
    const entry = {
      document: nextDocument,
      generation: documentGeneration,
      index,
      page: index === 0 ? firstPage : undefined,
      canvas,
      figure,
      originalWidth: firstViewport.width,
      originalHeight: firstViewport.height,
    };
    updateEntryCrop(entry);
    canvas.addEventListener("click", event => {
      const rect = canvas.getBoundingClientRect();
      const x = entry.cropX + (event.clientX - rect.left) / rect.width * entry.width;
      const y = entry.cropY + (event.clientY - rect.top) / rect.height * entry.height;
      const request = {
        type: "jumpToSource",
        revision: renderedRevision,
        page: index + 1,
        x,
        y,
      };
      vscode.postMessage(request);
    });
    figure.appendChild(canvas);
    return entry;
  });
  renderedRevision = message.revision;
  pageEntries = nextEntries;
  pagesContainer.replaceChildren(...pageEntries.map(entry => entry.figure));
  emptyState.hidden = pageEntries.length > 0;
  emptyState.textContent = pageEntries.length === 0 ? strings.noPages : "";
  applyZoom();
  updateCurrentPage();
  await previousDocument?.destroy();
  if (generation !== loadGeneration) {
    return;
  }
  if (nextEntries[0]) {
    const firstRender = renderEntry(nextEntries[0]);
    void firstRender.catch(error => {
      if (generation === loadGeneration) {
        showRenderError(error);
      }
    });
    await Promise.resolve();
  }
  if (generation !== loadGeneration) {
    return;
  }
  const renderDuration = performance.now() - renderStarted;
  setStatus(format(
    strings.statusSummary,
    pageEntries.length,
    (message.duration / 1000).toFixed(2),
    Math.round(renderDuration),
  ));
  const timings = message.timings;
  status.title = [
    format(strings.timingEngine, Math.round(timings.engine)),
    format(strings.timingSource, Math.round(timings.source)),
    format(strings.timingCompile, Math.round(timings.compile)),
    format(strings.timingPdf, Math.round(timings.pdf)),
    format(strings.timingIpc, Math.round(timings.ipc)),
    format(strings.timingEncode, Math.round(timings.encode)),
    format(strings.timingRender, Math.round(renderDuration)),
  ].join("\n");
  void renderPages().catch(error => {
    if (generation === loadGeneration) {
      showRenderError(error);
    }
  });
}

document.getElementById("zoom").addEventListener("change", event => setZoom(event.target.value));
document.getElementById("zoom-out").addEventListener("click", () => stepZoom(-1));
document.getElementById("zoom-in").addEventListener("click", () => stepZoom(1));
document.getElementById("previous").addEventListener("click", () => goRelative(-1));
document.getElementById("next").addEventListener("click", () => goRelative(1));
document.getElementById("refresh").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
document.getElementById("open-source").addEventListener("click", () => vscode.postMessage({ type: "openSource" }));

viewport.addEventListener("scroll", () => {
  if (!scrollFrame) {
    scrollFrame = requestAnimationFrame(updateCurrentPage);
  }
  scheduleRender(scrollRenderDelay);
}, { passive: true });

viewport.addEventListener("wheel", event => {
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault();
    stepZoom(event.deltaY < 0 ? 1 : -1);
  }
}, { passive: false });

window.addEventListener("keydown", event => {
  if (!(event.ctrlKey || event.metaKey)) {
    return;
  }
  if (event.key === "+" || event.key === "=") {
    event.preventDefault();
    stepZoom(1);
  } else if (event.key === "-") {
    event.preventDefault();
    stepZoom(-1);
  } else if (event.key === "0") {
    event.preventDefault();
    setZoom("fit-width");
  }
});

new ResizeObserver(() => {
  if (zoom === "fit-width" || zoom === "fit-height") {
    applyZoom();
    scheduleRender();
    updateCurrentPage();
  }
}).observe(viewport);

window.addEventListener("message", event => {
  const message = event.data;
  switch (message.type) {
    case "configure":
      renderOverscan = message.renderOverscan;
      renderDelay = message.renderDelay;
      scrollRenderDelay = message.scrollRenderDelay;
      disableFontFace = message.disableFontFace;
      strings = message.strings;
      setPageCrop(message.pageCrop);
      setZoom(message.zoom, false);
      scheduleRender(0);
      break;
    case "compileStarted":
      setStatus(strings.compiling);
      break;
    case "compiled":
      latestPdfRevision = message.revision;
      void renderPdf(message).catch(error => {
        if (message.revision !== latestPdfRevision) {
          return;
        }
        showRenderError(error);
      });
      break;
    case "compileError":
      errorMessage.textContent = message.message;
      errorPanel.hidden = false;
      setStatus(strings.compilationFailed);
      break;
    case "sourceNotFound":
      setStatus(message.message || strings.sourceNotFound);
      break;
    case "scrollToPosition":
      goToPage(message.page - 1, message.y);
      break;
  }
});

zoomSelect.value = zoom;
vscode.postMessage({ type: "ready" });
