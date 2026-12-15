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
let zoom = vscode.getState()?.zoom || "fit-width";
let images = [];
let currentPage = 0;
let scrollFrame = 0;

function setStatus(message) {
  status.textContent = message;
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
  requestAnimationFrame(() => {
    viewport.scrollTop = centerRatio * viewport.scrollHeight - viewport.clientHeight / 2;
    updateCurrentPage();
  });
}

function applyZoom() {
  if (images.length === 0) {
    return;
  }
  const first = images[0];
  const naturalWidth = first.naturalWidth || 1;
  const naturalHeight = first.naturalHeight || 1;
  const horizontalSpace = Math.max(80, viewport.clientWidth - 48);
  const verticalSpace = Math.max(80, viewport.clientHeight - 48);
  let scale = 1;

  if (zoom === "fit-width") {
    scale = horizontalSpace / naturalWidth;
  } else if (zoom === "fit-height") {
    scale = verticalSpace / naturalHeight;
  } else {
    scale = Number(zoom) / 100;
  }

  for (const image of images) {
    if (image.naturalWidth > 0) {
      image.style.width = `${image.naturalWidth * scale}px`;
      image.style.height = `${image.naturalHeight * scale}px`;
    }
  }
}

function updateCurrentPage() {
  scrollFrame = 0;
  if (images.length === 0) {
    pageIndicator.textContent = "– / –";
    return;
  }
  const viewportRect = viewport.getBoundingClientRect();
  const target = viewportRect.top + Math.min(viewport.clientHeight / 3, 180);
  let nearest = 0;
  let nearestDistance = Infinity;
  images.forEach((image, index) => {
    const rect = image.getBoundingClientRect();
    const distance = rect.top <= target && rect.bottom >= target
      ? 0
      : Math.min(Math.abs(rect.top - target), Math.abs(rect.bottom - target));
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = index;
    }
  });
  currentPage = nearest;
  pageIndicator.textContent = `${nearest + 1} / ${images.length}`;
}

function goToPage(index) {
  if (images.length === 0) {
    return;
  }
  const bounded = Math.max(0, Math.min(images.length - 1, index));
  const image = images[bounded];
  const top = viewport.scrollTop + image.getBoundingClientRect().top
    - viewport.getBoundingClientRect().top - 24;
  viewport.scrollTo({ top, behavior: "smooth" });
}

function stepZoom(direction) {
  const index = zoomModes.indexOf(zoom);
  setZoom(zoomModes[Math.max(0, Math.min(zoomModes.length - 1, index + direction))]);
}

function render(pages) {
  errorPanel.hidden = true;
  emptyState.hidden = pages.length > 0;
  emptyState.textContent = pages.length === 0 ? "文档没有可显示的页面。" : "";
  pagesContainer.replaceChildren();
  images = pages.map((source, index) => {
    const figure = document.createElement("figure");
    figure.className = "page";
    figure.setAttribute("aria-label", `第 ${index + 1} 页`);
    const image = document.createElement("img");
    image.alt = `第 ${index + 1} 页`;
    image.draggable = false;
    image.src = source;
    image.addEventListener("load", () => {
      applyZoom();
      updateCurrentPage();
    });
    figure.appendChild(image);
    pagesContainer.appendChild(figure);
    return image;
  });
  applyZoom();
  updateCurrentPage();
}

document.getElementById("zoom").addEventListener("change", (event) => setZoom(event.target.value));
document.getElementById("zoom-out").addEventListener("click", () => stepZoom(-1));
document.getElementById("zoom-in").addEventListener("click", () => stepZoom(1));
document.getElementById("previous").addEventListener("click", () => goToPage(currentPage - 1));
document.getElementById("next").addEventListener("click", () => goToPage(currentPage + 1));
document.getElementById("refresh").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
document.getElementById("open-source").addEventListener("click", () => vscode.postMessage({ type: "openSource" }));

viewport.addEventListener("scroll", () => {
  if (!scrollFrame) {
    scrollFrame = requestAnimationFrame(updateCurrentPage);
  }
}, { passive: true });

viewport.addEventListener("wheel", (event) => {
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault();
    stepZoom(event.deltaY < 0 ? 1 : -1);
  }
}, { passive: false });

window.addEventListener("keydown", (event) => {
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
    updateCurrentPage();
  }
}).observe(viewport);

window.addEventListener("message", (event) => {
  const message = event.data;
  switch (message.type) {
    case "configure":
      setZoom(message.zoom, false);
      break;
    case "compileStarted":
      setStatus("编译中…");
      break;
    case "compiled":
      render(message.pages);
      setStatus(`${message.pages.length} 页 · ${(message.duration / 1000).toFixed(2)} 秒`);
      break;
    case "compileError":
      errorMessage.textContent = message.message;
      errorPanel.hidden = false;
      setStatus("编译失败");
      break;
  }
});

zoomSelect.value = zoom;
vscode.postMessage({ type: "ready" });
