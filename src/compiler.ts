import { spawn, ChildProcessWithoutNullStreams } from "node:child_process";

export interface CompileRequest {
  source: string;
  fileName: string;
  revision: number;
}

export interface CompileResult {
  pdf: string;
  warnings: string[];
  duration: number;
}

export interface JumpRequest {
  revision: number;
  page: number;
  x: number;
  y: number;
}

export type JumpTarget =
  | { kind: "source"; fileName: string; line: number; character: number }
  | { kind: "position"; page: number; x: number; y: number }
  | { kind: "url"; url: string }
  | { kind: "error"; message: string }
  | null;

interface EngineResponse {
  id: number;
  type: string;
  pdf?: string;
  warnings?: string[];
  duration?: number;
  message?: string;
  target?: JumpTarget;
}

interface PendingRequest {
  resolve: (response: EngineResponse) => void;
  reject: (error: Error) => void;
}

export class CompilationCancelledError extends Error {
  constructor() {
    super("Typst compilation was cancelled.");
    this.name = "CompilationCancelledError";
  }
}

export class TypstCompiler {
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private inputBuffer = "";
  private stderr = "";
  private readonly pending = new Map<number, PendingRequest>();
  private disposed = false;

  constructor(private readonly enginePath: string) {}

  async compile(request: CompileRequest, signal: AbortSignal): Promise<CompileResult> {
    const response = await this.request({ type: "compile", ...request }, signal);
    if (response.type === "compileError") {
      throw new Error(response.message || "Typst 编译失败。");
    }
    if (!response.pdf || response.duration === undefined) {
      throw new Error("Typst 引擎返回了无效的编译结果。");
    }
    return {
      pdf: response.pdf,
      warnings: response.warnings || [],
      duration: response.duration,
    };
  }

  async jump(request: JumpRequest): Promise<JumpTarget> {
    const response = await this.request({ type: "jump", ...request });
    return response.target ?? null;
  }

  dispose(): void {
    this.disposed = true;
    this.stop(new CompilationCancelledError());
  }

  private request(
    message: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<EngineResponse> {
    if (this.disposed) {
      return Promise.reject(new CompilationCancelledError());
    }
    if (signal?.aborted) {
      return Promise.reject(new CompilationCancelledError());
    }
    const id = this.nextId++;
    return new Promise<EngineResponse>((resolve, reject) => {
      const cleanup = () => {
        if (signal) {
          signal.removeEventListener("abort", abort);
        }
      };
      const abort = () => {
        cleanup();
        this.pending.delete(id);
        this.stop(new CompilationCancelledError());
        reject(new CompilationCancelledError());
      };
      this.pending.set(id, {
        resolve: response => {
          cleanup();
          resolve(response);
        },
        reject: error => {
          cleanup();
          reject(error);
        },
      });
      if (signal) {
        signal.addEventListener("abort", abort, { once: true });
      }
      try {
        const child = this.ensureChild();
        child.stdin.write(`${JSON.stringify({ ...message, id })}\n`, error => {
          if (error) {
            cleanup();
            this.pending.delete(id);
            reject(error);
          }
        });
      } catch (error) {
        cleanup();
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    this.inputBuffer = "";
    this.stderr = "";
    const child = spawn(this.enginePath, [], { windowsHide: true });
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-16000);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (this.child !== child) {
        return;
      }
      const message = error.code === "ENOENT"
        ? `找不到 typreview 原生引擎：${this.enginePath}。请运行 npm run build:native。`
        : `无法启动 Typst 引擎：${error.message}`;
      this.stop(new Error(message));
    });
    child.once("close", code => {
      if (this.child !== child) {
        return;
      }
      if (!this.disposed) {
        const message = code === 0
          ? "Typst 引擎已退出。"
          : this.stderr.trim() || `Typst 引擎退出，退出码：${code}。`;
        this.stop(new Error(message));
      }
    });
    return child;
  }

  private onStdout(chunk: Buffer): void {
    this.inputBuffer += chunk.toString("utf8");
    while (true) {
      const newline = this.inputBuffer.indexOf("\n");
      if (newline < 0) {
        break;
      }
      const line = this.inputBuffer.slice(0, newline);
      this.inputBuffer = this.inputBuffer.slice(newline + 1);
      if (!line.trim()) {
        continue;
      }
      try {
        const response = JSON.parse(line) as EngineResponse;
        const pending = this.pending.get(response.id);
        if (pending) {
          this.pending.delete(response.id);
          pending.resolve(response);
        }
      } catch {
        continue;
      }
    }
  }

  private stop(error: Error): void {
    const child = this.child;
    this.child = undefined;
    child?.kill();
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(error);
    }
  }
}
