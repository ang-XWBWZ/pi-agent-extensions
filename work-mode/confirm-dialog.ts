/**
 * confirm-dialog.ts — 确认弹窗助手（主 Agent / 子 Agent 双路径）
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { requestConfirm, requestInput } from "../lib/confirm-bus.js";
import { wildcardMatch, guessPathPattern, guessCmdPattern } from "./path-guard.js";
import { updateAutoStatusBar } from "./auto-status.js";

/**
 * 判断终端输入事件是否属于上下选择导航按键（包括方向键、vim键、翻页键及鼠标滚轮）
 */
export function isNavigationKey(data: string): boolean {
  if (!data) return false;
  try {
    const kb = getKeybindings();
    if (
      kb.matches(data, "tui.select.up") ||
      kb.matches(data, "tui.select.down") ||
      kb.matches(data, "tui.select.pageUp") ||
      kb.matches(data, "tui.select.pageDown")
    ) {
      return true;
    }
  } catch {
    // 忽略异常，降级到标准按键检测
  }

  // 终端上下方向键（ANSI / SS3）与 vim 导航键
  if (
    data === "\x1b[A" ||
    data === "\x1bOA" ||
    data === "\x1b[B" ||
    data === "\x1bOB" ||
    data === "k" ||
    data === "j" ||
    data === "K" ||
    data === "J" ||
    data === "\x1b[5~" ||
    data === "\x1b[6~"
  ) {
    return true;
  }

  // 鼠标滚轮向上/向下滚动
  if (
    data.startsWith("\x1b[<64;") ||
    data.startsWith("\x1b[<65;") ||
    data.startsWith("\x1b[M`") ||
    data.startsWith("\x1b[Ma")
  ) {
    return true;
  }

  return false;
}

export interface RejectionDecision {
  rejected: true;
  reason: string;
}

export type ConfirmationResult = "dialog" | "silent" | false | RejectionDecision;

type ConfirmationChoice =
  | "yes"
  | "always"
  | "no"
  | "edit"
  | RejectionDecision;

function shortPurpose(purpose: string | undefined): string {
  const value = purpose?.replace(/\s+/g, " ").trim();
  if (!value) return "";
  return value.length > 180 ? value.slice(0, 177) + "..." : value;
}

function shouldUseBusFallback(ctx: ExtensionContext, isSubAgent: boolean): boolean {
  return isSubAgent && (ctx as { mode?: string }).mode !== "rpc";
}

async function rejectionChoice(
  ctx: ExtensionContext,
  isSubAgent: boolean,
): Promise<RejectionDecision> {
  const reason = shouldUseBusFallback(ctx, isSubAgent)
    ? await requestInput("拒绝原因（必填）", "请说明为什么拒绝此审批")
    : await ctx.ui.input("拒绝原因（必填）", "请说明为什么拒绝此审批");
  return {
    rejected: true,
    reason: reason?.trim() || "审批人拒绝，但未提供具体原因",
  };
}

export async function showActionConfirm(
  ctx: ExtensionContext,
  kind: "command" | "action",
  label: string,
  target: string,
  purpose: string | undefined,
  isSubAgent: boolean,
  allowRemember = true,
): Promise<ConfirmationChoice> {
  const short = target.length > 100 ? target.slice(0, 97) + "..." : target;
  const purposeText = shortPurpose(purpose);
  const title = `${label}  —  ${short}${purposeText ? `\n用途: ${purposeText}` : ""}`;
  const options =
    kind === "command"
      ? allowRemember
        ? ["仅允许本次", "始终允许同类命令", "编辑后执行", "拒绝并说明原因"]
        : ["仅允许本次", "编辑后执行", "拒绝并说明原因"]
      : allowRemember
        ? ["仅允许本次", "始终允许此操作", "拒绝并说明原因"]
        : ["仅允许本次", "拒绝并说明原因"];

  if (shouldUseBusFallback(ctx, isSubAgent)) {
    const choice = await requestConfirm("bash", title, target, options);
    if (choice === "仅允许本次") return "yes";
    if (choice === "拒绝并说明原因") return rejectionChoice(ctx, true);
    if (choice === "阻止") return "no";
    if (choice === undefined) return "no";
    if (choice === "编辑后执行") return "edit";
    return "always";
  }

  if (typeof ctx.ui?.select !== "function") return "no";
  const choice = await ctx.ui.select(title, options);
  if (choice === "仅允许本次") return "yes";
  if (choice === "拒绝并说明原因") return rejectionChoice(ctx, isSubAgent);
  if (choice === "阻止") return "no";
  if (choice === undefined) return "no";
  if (choice === "编辑后执行") return "edit";
  return "always";
}

export async function showPathConfirm(
  ctx: ExtensionContext,
  label: string,
  path: string,
  purpose: string | undefined,
  isSubAgent: boolean,
  allowRemember = true,
): Promise<ConfirmationChoice> {
  const short = path.length > 80 ? "..." + path.slice(-77) : path;
  const purposeText = shortPurpose(purpose);
  const title = label + " 确认  —  " + short + (purposeText ? `\n用途: ${purposeText}` : "");
  const options = allowRemember
    ? ["仅允许本次", "始终允许此路径", "拒绝并说明原因"]
    : ["仅允许本次", "拒绝并说明原因"];

  if (shouldUseBusFallback(ctx, isSubAgent)) {
    const choice = await requestConfirm("path", title, path, options);
    if (choice === "仅允许本次") return "yes";
    if (choice === "始终允许此路径") return "always";
    if (choice === "拒绝并说明原因") return rejectionChoice(ctx, true);
    if (choice === "阻止") return "no";
    return "no";
  }

  if (typeof ctx.ui?.select !== "function") return "no";
  const choice = await ctx.ui.select(title, options);
  if (choice === "仅允许本次") return "yes";
  if (choice === "始终允许此路径") return "always";
  if (choice === "拒绝并说明原因") return rejectionChoice(ctx, isSubAgent);
  if (choice === "阻止") return "no";
  return "no";
}

export interface AutoFlashFallbackResult {
  action: "allow" | "deny";
  reason?: string;
  timeout?: boolean;
}

export async function showAutoFlashFallbackConfirm(
  ctx: ExtensionContext,
  request: {
    command: string;
    toolName?: string;
    purpose?: string;
  },
  review: {
    reason: string;
    modelRef?: string;
  },
  isSubAgent: boolean,
  timeoutMs = 10_000,
  resetTimeoutMs = 60_000,
): Promise<AutoFlashFallbackResult> {
  const shortTarget = request.command.length > 120
    ? request.command.slice(0, 117) + "..."
    : request.command;
  const toolName = request.toolName ?? "工具/命令";
  const purposeText = shortPurpose(request.purpose);
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  const resetSeconds = Math.max(1, Math.round(resetTimeoutMs / 1000));

  const title = [
    `⚠️ AI 自动审批已拦截 [${toolName}]${review.modelRef ? ` (${review.modelRef})` : ""}`,
    `目标: ${shortTarget}`,
    `AI 拒绝原因: ${review.reason}`,
    ...(purposeText ? [`用途: ${purposeText}`] : []),
    `⏳ 倒计时 ${seconds}s: 超时未响应将自动拒绝（上下选择可重置为 ${resetSeconds}s）`,
  ].join("\n");

  const options = ["仅允许本次 (推翻AI拦截)", "确认拒绝 (立即终止本次调用)"];

  let choice: string | undefined;
  let hasNavigated = false;

  if (shouldUseBusFallback(ctx, isSubAgent)) {
    // 兼容进程内旧路径：进入前端队列排队，排队等待时间不消耗用户决策倒计时
    choice = await requestConfirm("bash", title, request.command, options, Math.max(timeoutMs, resetTimeoutMs));
  } else if (isSubAgent && (ctx as { mode?: string }).mode === "rpc") {
    // RPC 真实子进程：通过原生 extension_ui_request 排队到主进程 UI，给予排队与决策窗口
    try {
      const rpcBudget = Math.max(timeoutMs, resetTimeoutMs);
      choice = await ctx.ui.select(title, options, {
        signal: AbortSignal.timeout(rpcBudget),
      });
    } catch {
      choice = undefined;
    }
  } else {
    // 主 Agent 本地直接弹窗，启动超时倒计时与上下导航监听
    const timeoutController = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let resolveTimeout: ((val: "__timeout__") => void) | undefined;

    const timeoutPromise = new Promise<"__timeout__">((resolve) => {
      resolveTimeout = resolve;
      timer = setTimeout(() => {
        timeoutController.abort();
        resolve("__timeout__");
      }, timeoutMs);
    });

    const resetTimer = () => {
      hasNavigated = true;
      try {
        updateAutoStatusBar(ctx, `已拦截: ${toolName} | 倒计时已重置为${resetSeconds}s`);
      } catch {
        // ignore
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timeoutController.abort();
        resolveTimeout?.("__timeout__");
      }, resetTimeoutMs);
    };

    let unsubInput: (() => void) | undefined;
    if (typeof ctx.ui?.onTerminalInput === "function") {
      unsubInput = ctx.ui.onTerminalInput((data: string) => {
        if (isNavigationKey(data)) {
          resetTimer();
        }
        return undefined;
      });
    }

    const promptPromise = (async () => {
      try {
        return await ctx.ui.select(title, options, {
          signal: timeoutController.signal,
        });
      } catch {
        return undefined;
      }
    })();

    try {
      choice = await Promise.race([promptPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (typeof unsubInput === "function") {
        try {
          unsubInput();
        } catch {
          // ignore
        }
      }
    }
  }

  if (choice === "仅允许本次 (推翻AI拦截)") {
    ctx.ui.notify("已由人工推翻 AI 拦截，允许本次调用执行", "info");
    return { action: "allow" };
  }

  if (choice === "__timeout__" || choice === undefined) {
    const finalSeconds = hasNavigated ? resetSeconds : seconds;
    ctx.ui.notify(`人工审核已超时（${finalSeconds}s），按 AI 审查意见自动拦截`, "warning");
    return {
      action: "deny",
      reason: `AUTO_FLASH 拒绝：${review.reason}（人工审核超时${finalSeconds}s自动拒绝）`,
      timeout: true,
    };
  }

  return {
    action: "deny",
    reason: `AUTO_FLASH 拒绝：${review.reason}（经人工审核确认拒绝）`,
    timeout: false,
  };
}

interface GlobalAllowlists {
  command: Set<string>;
  path: Set<string>;
  action: Set<string>;
}

function getGlobalAllowlists(): GlobalAllowlists {
  const g = globalThis as Record<string, unknown>;
  if (!g.__pi_global_allowlists) {
    g.__pi_global_allowlists = {
      command: new Set<string>(),
      path: new Set<string>(),
      action: new Set<string>(),
    };
  }
  return g.__pi_global_allowlists as GlobalAllowlists;
}

export async function confirmAndRemember(
  ctx: ExtensionContext,
  allowlist: Set<string>,
  type: "path" | "command" | "action",
  label: string,
  target: string,
  purpose: string | undefined,
  isSubAgent: boolean,
  onEdit?: (edited: string) => boolean,
  allowRemember = true,
): Promise<ConfirmationResult> {
  if (allowRemember) {
    for (const pattern of allowlist) {
      if (wildcardMatch(pattern, target)) return "silent";
    }
    const globalList = getGlobalAllowlists()[type];
    if (globalList) {
      for (const pattern of globalList) {
        if (wildcardMatch(pattern, target)) return "silent";
      }
    }
  }

  let action: ConfirmationChoice;

  if (type === "command" || type === "action") {
    action = await showActionConfirm(
      ctx,
      type,
      label,
      target,
      purpose,
      isSubAgent,
      allowRemember,
    );
    if (action === "edit" && onEdit) {
      if (shouldUseBusFallback(ctx, isSubAgent)) {
        const edited = await requestInput("编辑后执行 (Enter确认/Esc取消)", target);
        if (edited && edited.trim()) {
          onEdit(edited.trim());
          return "dialog";
        }
        return false;
      }
      const edited = typeof ctx.ui?.editor === "function"
        ? await ctx.ui.editor("编辑后执行 (Esc 取消)", target)
        : typeof ctx.ui?.input === "function"
          ? await ctx.ui.input("编辑后执行 (Enter确认/Esc取消)", target)
          : undefined;
      if (edited && edited.trim()) {
        onEdit(edited.trim());
        return "dialog";
      }
      return false;
    }
  } else {
    action = await showPathConfirm(
      ctx,
      label,
      target,
      purpose,
      isSubAgent,
      allowRemember,
    );
  }

  if (typeof action === "object") return action;
  if (action === "yes") return "dialog";
  if (action === "no") return false;

  if (action === "always") {
    const pattern =
      type === "path"
        ? guessPathPattern(target)
        : type === "command"
          ? guessCmdPattern(target)
          : target;
    allowlist.add(pattern);
    const globalList = getGlobalAllowlists()[type];
    globalList?.add(pattern);
    ctx.ui.notify("已记住: " + pattern, "info");
    return "dialog";
  }

  return false;
}
