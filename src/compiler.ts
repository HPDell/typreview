import { spawn } from "node:child_process";
import * as path from "node:path";

export interface CompileRequest {
  source: string;
  fileName: string;
  typstPath: string;
  ppi: number;
}

export interface CompileResult {
  pages: string[];
  warnings: string[];
  duration: number;
}

export class CompilationCancelledError extends Error {
  constructor() {
    super("Typst compilation was cancelled.");
    this.name = "CompilationCancelledError";
  }
}

export class TypstCompiler {
  async compile(request: CompileRequest, signal: AbortSignal): Promise<CompileResult> {
    const startedAt = Date.now();
    const pages: string[] = [];
    const warnings = new Set<string>();

    for (let page = 1; ; page += 1) {
      const result = await this.compilePage(request, page, signal);
      if (result.warning) {
        warnings.add(result.warning);
      }
      if (result.png.length === 0) {
        break;
      }
      this.assertPng(result.png, page);
      pages.push(`data:image/png;base64,${result.png.toString("base64")}`);
    }

    return { pages, warnings: [...warnings], duration: Date.now() - startedAt };
  }

  private compilePage(
    request: CompileRequest,
    page: number,
    signal: AbortSignal,
  ): Promise<{ png: Buffer; warning: string }> {
    if (signal.aborted) {
      return Promise.reject(new CompilationCancelledError());
    }

    const directory = path.dirname(request.fileName);
    const args = [
      "compile",
      "--format",
      "png",
      "--pages",
      String(page),
      "--ppi",
      String(request.ppi),
      "--root",
      directory,
      "-",
      "-",
    ];

    return new Promise((resolve, reject) => {
      const child = spawn(request.typstPath, args, {
        cwd: directory,
        windowsHide: true,
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let settled = false;

      const cleanup = () => {
        signal.removeEventListener("abort", abort);
      };
      const finish = (callback: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        callback();
      };
      const abort = () => {
        child.kill();
        finish(() => reject(new CompilationCancelledError()));
      };

      signal.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
          finish(() => reject(error));
        }
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        const message = error.code === "ENOENT"
          ? `找不到 Typst CLI：${request.typstPath}。请安装 Typst，或修改 typview.typstPath。`
          : `无法启动 Typst CLI：${error.message}`;
        finish(() => reject(new Error(message)));
      });
      child.once("close", (code) => {
        const png = Buffer.concat(stdout);
        const diagnostics = Buffer.concat(stderr).toString("utf8").trim();
        if (code !== 0) {
          finish(() => reject(new Error(diagnostics || `Typst 编译失败，退出码：${code}。`)));
          return;
        }
        finish(() => resolve({ png, warning: diagnostics }));
      });

      child.stdin.end(request.source);
    });
  }

  private assertPng(png: Buffer, page: number): void {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (png.length < signature.length || !signature.every((byte, index) => png[index] === byte)) {
      throw new Error(`Typst 第 ${page} 页返回了无效的 PNG 数据。`);
    }
  }
}
