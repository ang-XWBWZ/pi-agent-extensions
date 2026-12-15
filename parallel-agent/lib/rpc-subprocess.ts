/**
 * rpc-subprocess.ts — 基于 Pi 官方 RPC JSONL 协议的独立子进程客户端
 *
 * 严格遵循 packages/coding-agent/docs/rpc.md 与 rpc-extension-ui.md：
 *   - 每个子 Agent 运行在独立 OS 进程（`pi --mode rpc --no-session`）
 *   - 仅按 `\n` 切分 JSONL 帧（不使用会按 U+2028/U+2029 断行的 readline）
 *   - `extension_ui_request` 串行转发给主进程原生 `ctx.ui` 并回传 `extension_ui_response`
 *   - 子进程 stderr 仅作有界缓存用于故障诊断，绝不直接写入父进程 stderr 污染终端
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { AgentMessage as SessionMessage } from "@earendil-works/pi-agent-core";

export interface ParentUiBridge {
  ui: ExtensionUIContext;
}

const PARENT_UI_KEY = "__pi_parallel_agent_parent_ui_bridges";
const DEFAULT_UI_KEY = "__default__";

type UiRegistry = {
  bySession: Map<string, ExtensionUIContext>;
  latest?: ExtensionUIContext;
  queue: Promise<void>;
};

function uiRegistry(): UiRegistry {
  const g = globalThis as Record<string, unknown>;
  if (!g[PARENT_UI_KEY]) {
    g[PARENT_UI_KEY] = {
      bySession: new Map<string, ExtensionUIContext>(),
      latest: undefined,
      queue: Promise.resolve(),
    } satisfies UiRegistry;
  }
  return g[PARENT_UI_KEY] as UiRegistry;
}

export function setParentUiBridge(
  sessionId: string | undefined,
  ui: ExtensionUIContext | undefined,
): void {
  const reg = uiRegistry();
  if (!ui) {
    if (sessionId) reg.bySession.delete(sessionId);
    if (reg.bySession.size === 0) reg.latest = undefined;
    return;
  }
  const key = sessionId || DEFAULT_UI_KEY;
  reg.bySession.set(key, ui);
  reg.latest = ui;
}

function getParentUi(sessionId?: string): ExtensionUIContext | undefined {
  const reg = uiRegistry();
  if (sessionId && reg.bySession.has(sessionId)) {
    return reg.bySession.get(sessionId);
  }
  return reg.latest;
}

function enqueueParentUiPrompt<T>(fn: () => Promise<T>): Promise<T> {
  const reg = uiRegistry();
  const next = reg.queue.then(fn, fn);
  reg.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export function resolvePiCliInvocation(args: string[]): {
  command: string;
  args: string[];
} {
  const explicit = process.env.PI_CLI_PATH?.trim();
  if (explicit && existsSync(explicit)) {
    return /\.(?:js|mjs|cjs|ts)$/i.test(explicit)
      ? { command: process.execPath, args: [explicit, ...args] }
      : { command: explicit, args };
  }

  const currentScript = process.argv[1];
  if (currentScript?.startsWith("/$bunfs/root/")) {
    return { command: process.execPath, args };
  }
  if (
    currentScript &&
    /(?:^|[\\/])(cli|main)\.(?:js|mjs|ts)$/i.test(currentScript) &&
    existsSync(currentScript)
  ) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  try {
    const req = createRequire(import.meta.url);
    const entry = req.resolve("@earendil-works/pi-coding-agent");
    const distDir = dirname(entry);
    for (const candidate of [
      join(distDir, "bundle", "cli.js"),
      join(distDir, "cli.js"),
      resolve(distDir, "..", "dist", "bundle", "cli.js"),
    ]) {
      if (existsSync(candidate)) {
        return { command: process.execPath, args: [candidate, ...args] };
      }
    }
  } catch {
    // 退回 PATH 中的 pi
  }

  return { command: "pi", args };
}

export interface RpcExtensionUiRequest {
  type: "extension_ui_request";
  id: string;
  method:
    | "select"
    | "confirm"
    | "input"
    | "editor"
    | "notify"
    | "setStatus"
    | "setWidget"
    | "setTitle"
    | "set_editor_text";
  title?: string;
  options?: string[];
  message?: string;
  placeholder?: string;
  prefill?: string;
  notifyType?: "info" | "warning" | "error";
  timeout?: number;
}

export interface RpcSubprocessOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  taskId: string;
  ownerSessionId?: string;
}

export interface RpcSessionStats {
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number;
}

export interface RpcContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export type RpcEventHandler = (event: Record<string, unknown>) => void;

const MAX_STDERR_CHARS = 32_768;

function attachStrictJsonlReader(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): () => void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const emit = (line: string) => {
    onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  };
  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    for (
      let nl = text.indexOf("\n");
      nl !== -1;
      nl = text.indexOf("\n", start)
    ) {
      const line = buffer + text.slice(start, nl);
      buffer = "";
      start = nl + 1;
      emit(line);
    }
    buffer += text.slice(start);
  };
  const onEnd = () => {
    const tail = buffer + decoder.end();
    buffer = "";
    if (tail.length > 0) emit(tail);
  };
  stream.on("data", onData);
  stream.on("end", onEnd);
  return () => {
    stream.off("data", onData);
    stream.off("end", onEnd);
  };
}

export class RpcSubprocessClient {
  private child: ChildProcess | null = null;
  private stopReading: (() => void) | null = null;
  private listeners = new Set<RpcEventHandler>();
  private pending = new Map<
    string,
    { resolve: (res: any) => void; reject: (err: Error) => void }
  >();
  private reqSeq = 0;
  private stderrBuf = "";
  private exitError: Error | null = null;
  private disposed = false;
  private cachedMessages: SessionMessage[] = [];
  private cachedStats: RpcSessionStats = {
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  };
  private cachedContextUsage: RpcContextUsage | undefined;
  private knownContextWindow = 0;
  private isStreaming = false;

  readonly state: { readonly messages: SessionMessage[] };

  private readonly options: RpcSubprocessOptions;

  constructor(options: RpcSubprocessOptions) {
    this.options = options;
    const self = this;
    this.state = {
      get messages(): SessionMessage[] {
        return self.cachedMessages;
      },
    };
  }

  async start(): Promise<void> {
    if (this.child) throw new Error("RPC subprocess already started");

    const cliArgs = ["--mode", "rpc", "--no-session"];
    if (this.options.provider) {
      cliArgs.push("--provider", this.options.provider);
    }
    if (this.options.model) {
      cliArgs.push("--model", this.options.model);
    }
    if (this.options.thinkingLevel) {
      cliArgs.push("--thinking", this.options.thinkingLevel);
    }

    const invocation = resolvePiCliInvocation(cliArgs);
    const mergedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) mergedEnv[k] = v;
    }
    if (this.options.env) {
      for (const [k, v] of Object.entries(this.options.env)) {
        if (v === undefined) delete mergedEnv[k];
        else mergedEnv[k] = v;
      }
    }

    const child = spawn(invocation.command, invocation.args, {
      cwd: this.options.cwd,
      env: mergedEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrBuf = (this.stderrBuf + text).slice(-MAX_STDERR_CHARS);
    });

    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      const err = new Error(
        `Subagent process exited (code=${code} signal=${signal})${
          this.stderrBuf ? `: ${this.stderrBuf.slice(-500)}` : ""
        }`,
      );
      this.exitError = err;
      this.rejectAllPending(err);
      this.emit({ type: "subprocess_exit", code, signal, stderr: this.stderrBuf });
    });

    child.once("error", (err) => {
      if (this.child !== child) return;
      const wrapped = new Error(`Subagent spawn error: ${err.message}`);
      this.exitError = wrapped;
      this.rejectAllPending(wrapped);
      this.emit({ type: "subprocess_error", error: err.message });
    });

    child.stdin?.on("error", (err) => {
      if (this.child !== child || this.disposed) return;
      const wrapped =
        this.exitError ?? new Error(`Subagent stdin error: ${err.message}`);
      this.exitError = wrapped;
      this.rejectAllPending(wrapped);
    });

    if (child.stdout) {
      this.stopReading = attachStrictJsonlReader(child.stdout, (line) => {
        this.handleLine(line);
      });
    }

    // 探针式等待进程初始化就绪（发 get_state 确认 JSONL 通道可用，并缓存 contextWindow）
    const initState = await this.send<{ model?: { contextWindow?: number } }>(
      { type: "get_state" },
      30_000,
    );
    if (typeof initState?.model?.contextWindow === "number") {
      this.knownContextWindow = initState.model.contextWindow;
    }
  }

  getStderr(): string {
    return this.stderrBuf;
  }

  subscribe(listener: RpcEventHandler): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 隔离单个监听器异常
      }
    }
  }

  private writeLine(payload: Record<string, unknown>): void {
    const child = this.child;
    if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (
      data.type === "response" &&
      typeof data.id === "string" &&
      this.pending.has(data.id)
    ) {
      const entry = this.pending.get(data.id)!;
      this.pending.delete(data.id);
      entry.resolve(data);
      return;
    }

    if (data.type === "extension_ui_request") {
      void this.handleUiRequest(data as unknown as RpcExtensionUiRequest);
      return;
    }

    if (data.type === "agent_start") {
      this.isStreaming = true;
    } else if (data.type === "agent_end") {
      this.isStreaming = false;
      if (Array.isArray(data.messages)) {
        this.cachedMessages = data.messages as SessionMessage[];
      }
    } else if (data.type === "agent_settled") {
      this.isStreaming = false;
    } else if (data.type === "message_end" && data.message) {
      const msg = data.message as SessionMessage & {
        role?: string;
        usage?: {
          input?: number;
          output?: number;
          cacheRead?: number;
          cacheWrite?: number;
          totalTokens?: number;
          cost?: { total?: number };
        };
      };
      this.cachedMessages = [...this.cachedMessages, msg];
      if (msg.role === "assistant" && msg.usage) {
        const u = msg.usage;
        this.cachedStats.tokens.input += u.input ?? 0;
        this.cachedStats.tokens.output += u.output ?? 0;
        this.cachedStats.tokens.cacheRead += u.cacheRead ?? 0;
        this.cachedStats.tokens.cacheWrite += u.cacheWrite ?? 0;
        this.cachedStats.tokens.total +=
          u.totalTokens ??
          (u.input ?? 0) +
            (u.output ?? 0) +
            (u.cacheRead ?? 0) +
            (u.cacheWrite ?? 0);
        this.cachedStats.cost += u.cost?.total ?? 0;
        const turnContextTokens =
          (u.input ?? 0) +
          (u.output ?? 0) +
          (u.cacheRead ?? 0) +
          (u.cacheWrite ?? 0);
        if (this.knownContextWindow > 0 && turnContextTokens > 0) {
          this.cachedContextUsage = {
            tokens: turnContextTokens,
            contextWindow: this.knownContextWindow,
            percent: (turnContextTokens / this.knownContextWindow) * 100,
          };
        }
      }
    }

    this.emit(data);
  }

  private async handleUiRequest(req: RpcExtensionUiRequest): Promise<void> {
    const ui = getParentUi(this.options.ownerSessionId);
    const prefix = `[子任务 ${this.options.taskId}] `;

    // Fire-and-forget notifications/status
    if (req.method === "notify") {
      if (
        req.message &&
        (req.notifyType === "warning" || req.notifyType === "error")
      ) {
        try {
          ui?.notify?.(`${prefix}${req.message}`, req.notifyType);
        } catch {
          // ignore
        }
      }
      return;
    }
    if (
      req.method === "setStatus" ||
      req.method === "setWidget" ||
      req.method === "setTitle" ||
      req.method === "set_editor_text"
    ) {
      return;
    }

    // Dialog methods require an extension_ui_response back to child stdin
    const sendResponse = (resp: Record<string, unknown>) => {
      if (this.disposed) return;
      this.writeLine({ type: "extension_ui_response", id: req.id, ...resp });
    };

    if (!ui) {
      sendResponse({ cancelled: true });
      return;
    }

    const signal =
      typeof req.timeout === "number" && req.timeout > 0
        ? AbortSignal.timeout(req.timeout)
        : undefined;

    try {
      await enqueueParentUiPrompt(async () => {
        if (this.disposed || signal?.aborted) {
          sendResponse({ cancelled: true });
          return;
        }
        const title = `${prefix}${req.title ?? "请确认"}`;
        if (req.method === "select") {
          const value =
            typeof ui.select === "function"
              ? await ui.select(title, req.options ?? [], signal ? { signal } : undefined)
              : undefined;
          if (value === undefined) sendResponse({ cancelled: true });
          else sendResponse({ value });
          return;
        }
        if (req.method === "confirm") {
          const confirmed =
            typeof ui.confirm === "function"
              ? await ui.confirm(title, req.message ?? "", signal ? { signal } : undefined)
              : false;
          sendResponse({ confirmed });
          return;
        }
        if (req.method === "input") {
          const value =
            typeof ui.input === "function"
              ? await ui.input(title, req.placeholder, signal ? { signal } : undefined)
              : undefined;
          if (value === undefined) sendResponse({ cancelled: true });
          else sendResponse({ value });
          return;
        }
        if (req.method === "editor") {
          const value =
            typeof ui.editor === "function"
              ? await ui.editor(title, req.prefill)
              : undefined;
          if (value === undefined) sendResponse({ cancelled: true });
          else sendResponse({ value });
          return;
        }
        sendResponse({ cancelled: true });
      });
    } catch {
      sendResponse({ cancelled: true });
    }
  }

  private rejectAllPending(error: Error): void {
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
  }

  async send<T = any>(
    command: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw this.exitError ?? new Error("Subagent RPC stdin unavailable");
    }
    if (this.exitError) throw this.exitError;
    if (child.exitCode !== null) {
      throw new Error(`Subagent process already exited (code=${child.exitCode})`);
    }

    const id = `sub_${++this.reqSeq}`;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`RPC command ${String(command.type)} timed out`));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          if (!res.success) {
            rejectPromise(new Error(res.error || `RPC ${String(command.type)} failed`));
          } else {
            resolvePromise(res.data as T);
          }
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        },
      });

      try {
        this.writeLine({ ...command, id });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async prompt(message: string): Promise<unknown> {
    return this.send({ type: "prompt", message });
  }

  async sendUserMessage(message: string): Promise<unknown> {
    if (this.isStreaming) {
      return this.send({ type: "steer", message });
    }
    return this.send({ type: "prompt", message });
  }

  async steer(message: string): Promise<unknown> {
    if (!this.isStreaming) {
      return this.send({ type: "prompt", message });
    }
    return this.send({ type: "steer", message });
  }

  async abort(): Promise<void> {
    if (!this.child || this.child.exitCode !== null) return;
    try {
      await this.send({ type: "abort" }, 5_000);
    } catch {
      // ignore if process is already shutting down
    }
  }

  async refreshStatsAndMessages(): Promise<void> {
    if (!this.child || this.child.exitCode !== null) return;
    try {
      const stats = await this.send<RpcSessionStats>(
        { type: "get_session_stats" },
        5_000,
      );
      if (stats?.tokens) this.cachedStats = stats;
    } catch {
      // keep cached stats
    }
    try {
      const state = await this.send<{
        model?: { contextWindow?: number };
      }>({ type: "get_state" }, 5_000);
      const cw = state?.model?.contextWindow ?? 0;
      const lastTokens = this.cachedStats.tokens.total || this.cachedStats.tokens.input;
      if (cw > 0) {
        this.cachedContextUsage = {
          tokens: lastTokens,
          contextWindow: cw,
          percent: (lastTokens / cw) * 100,
        };
      }
    } catch {
      // ignore
    }
    try {
      const msgRes = await this.send<{ messages?: SessionMessage[] }>(
        { type: "get_messages" },
        5_000,
      );
      if (Array.isArray(msgRes?.messages) && msgRes.messages.length > 0) {
        this.cachedMessages = msgRes.messages;
      }
    } catch {
      // keep cached messages
    }
  }

  getSessionStats(): RpcSessionStats {
    return this.cachedStats;
  }

  getContextUsage(): RpcContextUsage | undefined {
    return this.cachedContextUsage;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    if (!child) return;

    this.stopReading?.();
    this.stopReading = null;

    if (child.exitCode !== null || child.signalCode !== null) {
      this.child = null;
      return;
    }

    await new Promise<void>((resolveDispose) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        this.child = null;
        resolveDispose();
      };

      child.once("exit", done);

      // 按 rpc.md 规范关闭 stdin 请求有序退出
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }

      const termTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
      }, 1_500);

      const killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        done();
      }, 3_000);

      (termTimer as unknown as { unref?: () => void }).unref?.();
      (killTimer as unknown as { unref?: () => void }).unref?.();
    });
  }
}
