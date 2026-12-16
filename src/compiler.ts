import { spawn, ChildProcessWithoutNullStreams } from "node:child_process";
import * as path from "node:path";
import * as vscode from "vscode";
import { FontMapping, FontResources, scanFontFiles } from "./localResources";

export interface CompileRequest {
  source: string;
  fileName: string;
  revision: number;
  cacheMaxAge: number;
}

export interface CompileTimings {
  engine: number;
  source: number;
  compile: number;
  pdf: number;
  ipc: number;
  encode: number;
}

export interface CompileResult {
  pdf: string;
  warnings: string[];
  duration: number;
  timings: CompileTimings;
}

export interface JumpRequest {
  revision: number;
  page: number;
  x: number;
  y: number;
  language: string;
}

export type JumpTarget =
  | { kind: "source"; fileName: string; line: number; character: number }
  | { kind: "position"; page: number; x: number; y: number }
  | { kind: "url"; url: string }
  | { kind: "error"; message: string }
  | null;

interface EngineOptions {
  runnerPath: string;
  wasmPath: string;
  packageRoot: string;
  packageCacheRoot: string;
  fontDirectories: string[];
}

interface EngineResponse {
  id: number;
  type: string;
  pdf?: Buffer;
  pdfLength?: number;
  warnings?: string[];
  duration?: number;
  timings?: Partial<CompileTimings>;
  message?: string;
  target?: JumpTarget;
}

interface PendingRequest {
  resolve: (response: EngineResponse) => void;
  reject: (error: Error) => void;
}

export class CompilationCancelledError extends Error {
  constructor() {
    super(vscode.l10n.t("Typst compilation was cancelled."));
    this.name = "CompilationCancelledError";
  }
}

export class TypstCompiler {
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private inputBuffer: Buffer = Buffer.alloc(0);
  private binaryResponse: { response: EngineResponse; length: number } | undefined;
  private stderr = "";
  private projectRoot: string | undefined;
  private fontMappings: FontMapping[] = [];
  private fontResources: Promise<FontResources> | undefined;
  private readonly pending = new Map<number, PendingRequest>();
  private disposed = false;

  constructor(private readonly options: EngineOptions) {}

  async compile(request: CompileRequest): Promise<CompileResult> {
    this.fontResources ||= scanFontFiles(this.options.fontDirectories);
    const resources = await this.fontResources;
    this.fontMappings = resources.mappings;
    const started = performance.now();
    const response = await this.request({
      type: "compile",
      ...request,
      fileName: `/project/${path.basename(request.fileName)}`,
      fontFiles: resources.files,
    }, request.fileName);
    const roundTrip = performance.now() - started;
    if (response.type === "compileError") {
      throw new Error(response.message || vscode.l10n.t("Typst compilation failed."));
    }
    if (!Buffer.isBuffer(response.pdf) || response.duration === undefined) {
      throw new Error(vscode.l10n.t("The Typst WASM engine returned an invalid compilation result."));
    }
    const encodeStarted = performance.now();
    const pdf = response.pdf.toString("base64");
    const encode = performance.now() - encodeStarted;
    return {
      pdf,
      warnings: response.warnings || [],
      duration: response.duration,
      timings: {
        engine: response.timings?.engine || 0,
        source: response.timings?.source || 0,
        compile: response.timings?.compile || 0,
        pdf: response.timings?.pdf || 0,
        ipc: Math.max(0, roundTrip - response.duration),
        encode,
      },
    };
  }

  async jump(request: JumpRequest): Promise<JumpTarget> {
    if (!this.child) {
      return null;
    }
    const response = await this.request({ type: "jump", ...request });
    const target = response.target;
    if (target?.kind === "source" && this.projectRoot && target.fileName.startsWith("/project/")) {
      const relative = target.fileName.slice("/project/".length).split("/");
      return { ...target, fileName: path.join(this.projectRoot, ...relative) };
    }
    return target ?? null;
  }

  dispose(): void {
    this.disposed = true;
    this.stop(new CompilationCancelledError());
  }

  private request(
    message: Record<string, unknown>,
    hostFileName?: string,
  ): Promise<EngineResponse> {
    if (this.disposed) {
      return Promise.reject(new CompilationCancelledError());
    }
    const id = this.nextId++;
    return new Promise<EngineResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        const child = this.ensureChild(hostFileName);
        child.stdin.write(`${JSON.stringify({ ...message, id })}\n`, error => {
          if (error) {
            this.pending.delete(id);
            reject(error);
          }
        });
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private ensureChild(hostFileName?: string): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    if (!hostFileName) {
      throw new Error(vscode.l10n.t("The Typst WASM engine has not started."));
    }
    this.inputBuffer = Buffer.alloc(0);
    this.binaryResponse = undefined;
    this.stderr = "";
    this.projectRoot = path.dirname(hostFileName);
    const child = spawn(process.execPath, [
      this.options.runnerPath,
      this.options.wasmPath,
      this.projectRoot,
      this.options.packageRoot,
      this.options.packageCacheRoot,
      JSON.stringify(this.fontMappings),
    ], {
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-16000);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (this.child !== child) {
        return;
      }
      this.stop(new Error(vscode.l10n.t("Failed to start Typst WASM engine: {0}", error.message)));
    });
    child.once("close", code => {
      if (this.child !== child) {
        return;
      }
      if (!this.disposed) {
        const message = code === 0
          ? vscode.l10n.t("The Typst WASM engine exited.")
          : this.stderr.trim() || vscode.l10n.t("The Typst WASM engine exited with code {0}.", code ?? "unknown");
        this.stop(new Error(message));
      }
    });
    return child;
  }

  private onStdout(chunk: Buffer): void {
    this.inputBuffer = this.inputBuffer.length === 0
      ? chunk
      : Buffer.concat([this.inputBuffer, chunk]);
    while (true) {
      if (this.binaryResponse) {
        const { response, length } = this.binaryResponse;
        if (this.inputBuffer.length < length) {
          return;
        }
        response.pdf = this.inputBuffer.subarray(0, length);
        this.inputBuffer = this.inputBuffer.subarray(length);
        this.binaryResponse = undefined;
        this.resolveResponse(response);
        continue;
      }
      const newline = this.inputBuffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      const line = this.inputBuffer.subarray(0, newline).toString("utf8");
      this.inputBuffer = this.inputBuffer.subarray(newline + 1);
      if (!line.trim()) {
        continue;
      }
      try {
        const response = JSON.parse(line) as EngineResponse;
        if (response.type === "compiled" && Number.isSafeInteger(response.pdfLength) && response.pdfLength! >= 0) {
          this.binaryResponse = { response, length: response.pdfLength! };
        } else {
          this.resolveResponse(response);
        }
      } catch {
        continue;
      }
    }
  }

  private resolveResponse(response: EngineResponse): void {
    const pending = this.pending.get(response.id);
    if (pending) {
      this.pending.delete(response.id);
      pending.resolve(response);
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
