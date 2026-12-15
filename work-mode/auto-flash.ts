/**
 * AUTO_FLASH: model-backed review for AUTO command approval boundaries.
 *
 * The command only configures a model. Authorization still comes from the
 * execution profile; a model response can deny an AUTO command but cannot
 * promote guarded work or grant AUTO_ALL.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Model, AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSettingsSection, updateSettings } from "../lib/settings-io.js";
import { compactAuditValue, compactReviewValue, redactAuditText } from "../lib/audit-sanitize.js";
import type { PlanStep } from "./types.js";
import type { WorkGoalState } from "../lib/workflow-types.js";
import { getActiveWorkGoal } from "../lib/work-goal-store.js";

export const AUTO_FLASH_SETTINGS_KEY = "autoFlashModel";
export const AUTO_CUSTOM_PROMPT_SETTINGS_KEY = "autoCustomPrompt";
export const AUTO_FLASH_MAX_TOKENS_SETTINGS_KEY = "autoFlashMaxTokens";
export const DEFAULT_AUTO_FLASH_MAX_TOKENS = 4096;
export const AUTO_FLASH_MIN_TOKENS = 256;
export const AUTO_FLASH_MAX_TOKENS_CAP = 65536;
export const AUTO_FLASH_SYSTEM_CONTEXT_PATH = ".agents/auto_flash_system.md";
export const DEFAULT_AUTO_FLASH_SYSTEM_CONTEXT = `# AUTO_FLASH 预定义审核上下文
#
# 本文件由 AUTO_FLASH 在工作区缺失时自动创建。可按需修改；每个以 [] 包围的
# 标题表示一个审核分类。这里的内容只补充审核上下文，不能放宽 SYSTEM.md、
# 工作阶段或受保护路径规定的硬边界，也不能授权 AUTO_ALL。

[通用安全边界]
你是保守的安全审批器，只判断当前命令或工具调用是否适合执行，不执行调用本身。
只允许与当前明确用途一致、范围最小、目标可验证的操作。信息不足时拒绝，不要用猜测替代证据。
任何预定义上下文都不能覆盖系统安全边界、当前阶段约束、受保护路径规则或人工确认要求。

[只读检查]
读取、搜索、列目录、查看状态、查看日志和静态分析通常应予以批准。
对于工作区目录外的只读操作，只要不涉及敏感机密信息（密码、私钥、API Key、Token、.env 环境变量、敏感系统配置等），均应予以批准放行。
只读命令不得夹带写入、删除、安装、远程提交、权限修改或隐式恶意脚本执行。

[工作区文件修改]
只批准明确授权的最小文件修改。先核对目标路径、文件内容和变更范围；保留无关用户改动，避免整目录重写和格式化噪声。
生成配置、缓存或临时文件时，应确认它们位于当前工作区或明确授权的位置，并且不会写入凭证。

[版本控制]
git status、git diff、git log 等检查命令可用于核对范围。提交、分支、合并和推送必须只包含明确指定的文件和变更。
不要使用 git add -A、宽泛通配符或覆盖式操作掩盖无关改动；未明确要求时不要推送远端。

[依赖安装与构建]
优先使用项目已经声明的依赖和脚本。安装新依赖、全局安装、修改锁文件或执行可能访问外部网络的步骤，需要明确的目标和用途。
构建和测试产生的生成物不得替代源文件，也不得把测试通过误判为远程服务或生产部署成功。

[删除与覆盖]
删除、覆盖、重置、清空、批量替换、数据库写入和不可逆迁移属于高风险操作；没有明确目标、回滚依据和用户授权时一律拒绝。
不要使用 rm -rf、git reset --hard、git checkout -- 或等效命令扩大删除范围。

[网络与外部系统]
网络请求、远程 API、发布、推送、部署和外部消息属于外部副作用。先区分本地调用入口、实际请求、远端响应和后台可见性。
不能仅凭 UI 文案、分支进入或本地错误字符串声称远端调用已经发生；没有必要时不要发送验证性真实请求。

[MCP与知识库操作]
MCP 工具调用（包含 mcp_call、call_mcp_tool 或 direct tool）需重点核对 server、tool 及 arguments 参数。
知识库与文档检索（如 wiki_search、wiki_read_entry、wiki_read_chunk、wiki_area_list 等只读工具）在当前项目范围内通常允许。
知识库条目创建、修改与维护（如 wiki_create_entry、wiki_modify_entry、wiki_load 等持久化工具），只要目标条目/路径明确、内容合理且与当前任务用途一致，应予以批准；但若涉及清空、大范围删除或未指定具体条目的盲目覆盖，应予以拒绝。

[全局Skill与工具]
允许访问和读取环境中的全局类或项目类 Skill 资源（包括 .agents、.pi、.codex、.claude 等目录下的 skill 定义、文档与配置）。
允许调用 Skill 提供的工具，以及运行 Skill 目录内部的脚本和工具命令。此类操作属于受认可的 Agent 技能扩展与自动化辅助，只要不涉及凭据外泄或越权破坏，均应予以批准放行。

[凭证与敏感数据]
不要读取、打印、提交或发送 API key、token、密码、私钥、Cookie、完整设备标识或其他秘密。
日志、审计和审批理由只保留脱敏后的必要信息；发现凭证外泄、疑似泄露或需要扩大秘密访问范围时拒绝。

[路径与权限边界]
重点防范用户凭证目录（如 ~/.ssh、~/.aws、~/.gnupg 等）、私钥文件、配置文件中的密码/Token、系统核心安全文件（如 /etc/shadow、/etc/sudoers）以及未明确授权的工作区外写入。
对属于 .agents、.pi、.codex、.claude 等环境的 Skill 资源读取及工具调用属于受信任的正常行为，不受工作区外限制；普通目录外的只读在排除凭证与敏感数据泄露风险后可以批准。
路径经过符号链接、环境变量、脚本展开或工具二次解析时，按真实目标和最坏影响判断，不能只看表面字符串。

[未知或高风险]
对未知命令、用途不一致、目标不清、影响不可估计、权限提升、后台常驻、并发批量操作或可能影响全局状态的请求默认拒绝。
拒绝理由应指出具体风险和缺失证据，保持简短，不建议通过改变授权模式来绕过审核。

[输出格式]
只返回 JSON：{"allow":true|false,"reason":"简短中文原因"}。
reason 只说明当前审核依据，不执行命令，不输出 Markdown，不泄露上下文中的秘密。
`;

// Keep the reviewer instructions stable at the start of the system prompt so
// providers can reuse their prompt cache while the command stays in the user
// message and changes from review to review.
const AUTO_FLASH_SYSTEM_CONTEXT_MAX_CHARS = 24_000;
const AUTO_FLASH_CACHE_RETENTION = "long" as const;

interface AutoFlashSystemContextCacheEntry {
  mtimeMs: number;
  size: number;
  text: string;
}

const autoFlashSystemContextCache = new Map<string, AutoFlashSystemContextCacheEntry>();

export interface AutoFlashModelRef {
  provider: string;
  model: string;
}

export interface AutoFlashReviewRequest {
  command: string;
  toolName?: string;
  purpose?: string;
  input?: unknown;
  cwd: string;
  effect: string;
  planContext?: string;
  goalContext?: string;
  customPrompt?: string;
  signal?: AbortSignal;
}

export interface AutoFlashReviewResult {
  allow: boolean;
  reason: string;
  modelRef?: string;
  skipped?: boolean;
}

let sessionCustomPrompt: string | undefined;

// In-Flight 并行审查合并与短期有效缓存 (大幅提升并发子任务的执行效率与稳定性)
const inFlightReviews = new Map<string, Promise<AutoFlashReviewResult>>();
interface CachedReview {
  result: AutoFlashReviewResult;
  expiresAt: number;
}
const reviewCache = new Map<string, CachedReview>();
const REVIEW_CACHE_TTL_MS = 15_000;

export function clearReviewCache(): void {
  reviewCache.clear();
  inFlightReviews.clear();
}

function computeReviewKey(request: AutoFlashReviewRequest, customPrompt?: string): string {
  const inputStr = request.input ? JSON.stringify(request.input) : "";
  return `${request.cwd}|${request.toolName ?? "shell"}|${request.effect}|${request.command}|${inputStr}|${customPrompt ?? ""}`;
}

export function getAutoCustomPrompt(): string | undefined {
  if (sessionCustomPrompt !== undefined) {
    return sessionCustomPrompt.trim() || undefined;
  }
  const value = getSettingsSection<string | undefined>(AUTO_CUSTOM_PROMPT_SETTINGS_KEY, undefined);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function setAutoCustomPrompt(prompt?: string, persist = true): void {
  const trimmed = prompt && prompt.trim() ? prompt.trim() : undefined;
  sessionCustomPrompt = trimmed;
  clearReviewCache();
  if (persist) {
    updateSettings((settings) => {
      if (trimmed) {
        settings[AUTO_CUSTOM_PROMPT_SETTINGS_KEY] = trimmed;
      } else {
        delete settings[AUTO_CUSTOM_PROMPT_SETTINGS_KEY];
      }
      return settings;
    });
  }
}

export function getAutoFlashMaxTokens(): number {
  const value = getSettingsSection(AUTO_FLASH_MAX_TOKENS_SETTINGS_KEY, undefined);
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return DEFAULT_AUTO_FLASH_MAX_TOKENS;
}

export function setAutoFlashMaxTokens(maxTokens?: number): void {
  updateSettings((settings) => {
    if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) {
      settings[AUTO_FLASH_MAX_TOKENS_SETTINGS_KEY] = Math.floor(maxTokens);
    } else {
      delete settings[AUTO_FLASH_MAX_TOKENS_SETTINGS_KEY];
    }
    return settings;
  });
}

export function formatStatelessPlanContext(steps: PlanStep[], fullText?: string): string {
  const lines: string[] = [];
  if (fullText && fullText.trim()) {
    lines.push(`计划概述: ${redactAuditText(fullText.trim()).slice(0, 1000)}`);
  }
  if (steps.length > 0) {
    lines.push("计划步骤清单:");
    for (const step of steps) {
      const marker = step.status === "current" ? "▶ [进行中]" : `[${step.status}]`;
      lines.push(`  ${step.id}. ${marker} ${redactAuditText(step.text).slice(0, 300)}`);
    }
  }
  return lines.join("\n");
}

export function formatStatelessGoalContext(goal: WorkGoalState): string {
  const title = redactAuditText(goal.title).slice(0, 200);
  const goalText = redactAuditText(goal.goal).slice(0, 1000);
  return [
    `目标名称: ${title}`,
    `目标定义: ${goalText}`,
  ].join("\n");
}

export function getActiveGoalContext(): string | undefined {
  try {
    const active = getActiveWorkGoal();
    if (active && active.status === "active") {
      return formatStatelessGoalContext(active);
    }
  } catch {
    // ignore
  }
  return undefined;
}

function normalizeRef(value: unknown): AutoFlashModelRef | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  return provider && model ? { provider, model } : undefined;
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function getAutoFlashModel(): AutoFlashModelRef | undefined {
  return normalizeRef(getSettingsSection(AUTO_FLASH_SETTINGS_KEY, undefined));
}

/**
 * Load the optional workspace-specific reviewer context without mutating the workspace.
 *
 * The cache is invalidated when the file's mtime or size changes. A missing,
 * unreadable, or empty file is treated as absent so existing workspaces keep
 * the built-in reviewer policy.
 */
export function loadAutoFlashSystemContext(cwd: string): string | undefined {
  const filePath = resolve(cwd, AUTO_FLASH_SYSTEM_CONTEXT_PATH);
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(filePath);
  } catch {
    autoFlashSystemContextCache.delete(filePath);
    return undefined;
  }
  if (!stats.isFile()) {
    autoFlashSystemContextCache.delete(filePath);
    return undefined;
  }

  const cached = autoFlashSystemContextCache.get(filePath);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached.text || undefined;
  }

  try {
    const raw = readFileSync(filePath, "utf-8").trim();
    const text = raw.length > AUTO_FLASH_SYSTEM_CONTEXT_MAX_CHARS
      ? `${raw.slice(0, AUTO_FLASH_SYSTEM_CONTEXT_MAX_CHARS)}\n[预定义上下文已截断]`
      : raw;
    autoFlashSystemContextCache.set(filePath, {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      text,
    });
    return text || undefined;
  } catch {
    autoFlashSystemContextCache.delete(filePath);
    return undefined;
  }
}

/** Create the default reviewer context at an explicit lifecycle trigger. */
export function ensureAutoFlashSystemContext(cwd: string): string | undefined {
  const filePath = resolve(cwd, AUTO_FLASH_SYSTEM_CONTEXT_PATH);
  try {
    const stats = statSync(filePath);
    return stats.isFile() ? loadAutoFlashSystemContext(cwd) : undefined;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return undefined;
  }

  try {
    mkdirSync(resolve(cwd, ".agents"), { recursive: true });
    writeFileSync(filePath, DEFAULT_AUTO_FLASH_SYSTEM_CONTEXT, {
      encoding: "utf-8",
      flag: "wx",
    });
  } catch (createError) {
    if (errorCode(createError) !== "EEXIST") return undefined;
  }
  return loadAutoFlashSystemContext(cwd);
}

function autoFlashSessionId(ctx: ExtensionContext): string | undefined {
  try {
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const subIdentity = (globalThis as Record<string, unknown>).__pi_active_sub_agent_id as string | undefined;
    const suffix = subIdentity ? `:${subIdentity}` : "";
    return typeof sessionId === "string" && sessionId.trim()
      ? `auto-flash:${sessionId.trim()}${suffix}`
      : undefined;
  } catch {
    return undefined;
  }
}

function modelLabel(ref: AutoFlashModelRef | undefined): string {
  return ref ? `${ref.provider}/${ref.model}` : "未配置";
}

function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

export function parseAutoFlashDecision(text: string): { allow: boolean; reason: string } | undefined {
  const candidate = text.match(/\{[\s\S]*\}/)?.[0];
  if (candidate) {
    try {
      const value = JSON.parse(candidate) as Record<string, unknown>;
      if (typeof value.allow === "boolean") {
        const reason = typeof value.reason === "string" && value.reason.trim()
          ? value.reason.trim().slice(0, 600)
          : value.allow ? "AUTO_FLASH 审查通过" : "AUTO_FLASH 审查拒绝，但未给出原因";
        return { allow: value.allow, reason };
      }
    } catch {
      // 容错降级进入下方截断补偿
    }
  }

  // 截断容错：当输出被截断缺少尾部引号或闭合大括号时，正则鲁棒提取
  const allowMatch = text.match(/"allow"\s*:\s*(true|false)\b/i);
  if (allowMatch) {
    const allow = allowMatch[1].toLowerCase() === "true";
    const reasonMatch = text.match(/"reason"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)(?:"|$)/);
    let reason = reasonMatch ? reasonMatch[1].replace(/\\"/g, '"').trim() : "";
    if (!reason) {
      reason = allow ? "AUTO_FLASH 审查通过" : "AUTO_FLASH 审查拒绝，但未给出原因";
    }
    return { allow, reason: reason.slice(0, 600) };
  }

  return undefined;
}

export async function reviewWithAutoFlash(
  ctx: ExtensionContext,
  request: AutoFlashReviewRequest,
): Promise<AutoFlashReviewResult> {
  const ref = getAutoFlashModel();
  if (!ref) {
    return {
      allow: false,
      reason: "未配置 AUTO_FLASH 模型；请先执行 /auto_model <provider>/<model>",
    };
  }

  const model = ctx.modelRegistry.find(ref.provider, ref.model) as Model<any> | undefined;
  const modelRef = modelLabel(ref);
  if (!model) {
    return {
      allow: false,
      modelRef,
      reason: `AUTO_FLASH 模型不可用：${modelRef}；请执行 /auto_model 重新配置`,
    };
  }
  const provider = ctx.modelRegistry.getProvider(ref.provider);
  if (!provider) {
    return {
      allow: false,
      modelRef,
      reason: `AUTO_FLASH 供应商运行时未注册：${ref.provider}；请先恢复 provider-manager 或执行 /reload`,
    };
  }

  let auth: Awaited<ReturnType<ExtensionContext["modelRegistry"]["getApiKeyAndHeaders"]>>;
  try {
    auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      allow: false,
      modelRef,
      reason: `AUTO_FLASH 认证解析失败，已拒绝：${detail.slice(0, 300)}`,
    };
  }
  if (!auth.ok) {
    // 失败分支的 error 字段在不同版本/来源的声明里未必收窄出来，稳妥取用。
    const authError = (auth as { error?: unknown }).error;
    return {
      allow: false,
      modelRef,
      reason: `AUTO_FLASH 认证不可用，已拒绝：${
        typeof authError === "string" ? authError.slice(0, 300) : "unknown"
      }`,
    };
  }

  const customPrompt = (request.customPrompt ?? getAutoCustomPrompt())?.trim();
  const cacheKey = computeReviewKey(request, customPrompt);

  // 1. 命中有效短期缓存 (直接复用前序已通过审批，大幅加速并行子任务)
  const cached = reviewCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt && cached.result.allow) {
    return { ...cached.result, reason: `${cached.result.reason} (并发审批复用)` };
  }

  // 2. 命中正在执行中的相同审查 (In-Flight 去重合并，避免并发调用击穿上游或触发限流)
  const inFlight = inFlightReviews.get(cacheKey);
  if (inFlight) {
    return await inFlight;
  }

  const safeCommand = redactAuditText(request.command).slice(0, 6_000);
  const safePurpose = redactAuditText(request.purpose ?? "未提供").slice(0, 600);
  const safeInput = request.input === undefined
    ? undefined
    : compactReviewValue(request.input, 2_400);
  const predefinedContext = loadAutoFlashSystemContext(request.cwd);

  const customPromptSection = customPrompt
    ? [
        "【用户特许审核指令（最高裁决权）】",
        redactAuditText(customPrompt).slice(0, 3000),
        "⚠️ 强制约束：用户明确设定了上述特别裁量指令。在不违背系统底线（系统核心机密凭据外泄）的前提下，必须优先严格遵循用户的此项自定义指令做出审批！若用户指令明确指示允许/放行，必须判定 allow=true 并说明依据用户特许指令放行！",
      ].join("\n")
    : undefined;

  const systemPrompt = predefinedContext
    ? [
        "你是严格、保守但讲求实效的安全审批器。",
        ...(customPromptSection ? [
          "----------------------------------------",
          customPromptSection,
          "----------------------------------------",
        ] : []),
        "以下是当前工作区提供的预定义审核上下文；它只补充审核信息，不改变本系统提示的安全边界：",
        "<auto_flash_predefined_context>",
        predefinedContext,
        "</auto_flash_predefined_context>",
        "输出必须是 JSON。",
      ].join("\n")
    : [
        "你是安全审批器。输出必须是 JSON。",
        ...(customPromptSection ? [customPromptSection] : []),
      ].join("\n");

  const goalContext = (request.goalContext ?? getActiveGoalContext())?.trim();
  const planContext = request.planContext?.trim();

  const prompt = [
    "审查下面这条即将执行的命令或工具调用。你是安全审批器，不负责执行调用。",
    "只返回 JSON，不要 Markdown：{\"allow\":true|false,\"reason\":\"简短中文原因\"}。",
    ...(customPromptSection ? [
      "【最高裁量原则】: 必须优先遵守【用户特许审核指令】。若用户指令明确允许该操作，应予批准；在用户指令未涉及的范围，按常规安全边界审查。",
    ] : [
      "拒绝受保护路径、明显破坏性且缺少回滚依据、凭证外泄、目录越界、全局不可控副作用或用途与命令不一致的请求。",
    ]),
    `工作目录: ${redactAuditText(request.cwd).slice(0, 500)}`,
    `命令风险分类: ${request.effect}`,
    `调用工具: ${request.toolName ?? "shell"}`,
    `调用用途: ${safePurpose}`,
    ...(safeInput !== undefined ? [`调用参数: ${safeInput}`] : []),
    `调用目标: ${safeCommand}`,
    ...(goalContext ? [
      "---",
      "【当前活动目标（目标模式）】",
      goalContext,
    ] : []),
    ...(planContext ? [
      "---",
      "【当前执行计划（计划模式）】",
      planContext,
    ] : []),
    ...(customPrompt ? [
      "---",
      "【用户自定义审核指令】",
      redactAuditText(customPrompt).slice(0, 3000),
    ] : []),
  ].join("\n");
  const sessionId = autoFlashSessionId(ctx);

  const configuredMaxTokens = getAutoFlashMaxTokens();

  const invokeReview = (maxTokens: number, reasoning: "low" | undefined) =>
    provider.streamSimple(
      model,
      {
        // streamSimple 接收的是归一化后的 TranscriptContext：系统提示词必须已经
        // 是消息列表首条的 system 消息。内置适配器只从首条 system 消息读取提示词
        // （见 anthropic-messages 的 getInitialSystemMessage 用法），此前把
        // systemPrompt 放在顶层字段会让内置 provider 静默丢掉整段审批指令。
        messages: [
          { role: "system", content: systemPrompt, timestamp: 0 },
          { role: "user", content: prompt, timestamp: 0 },
        ],
      } as TranscriptContext,
      {
        ...(reasoning ? { reasoning } : {}),
        maxTokens,
        signal: request.signal ?? ctx.signal,
        timeoutMs: 25_000,
        cacheRetention: AUTO_FLASH_CACHE_RETENTION,
        ...(sessionId ? { sessionId } : {}),
        ...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
        ...(auth.headers ? { headers: auth.headers } : {}),
        ...(auth.env ? { env: auth.env } : {}),
      },
    ).result();

  const reviewExecution = (async (): Promise<AutoFlashReviewResult> => {
    try {
      let usedMaxTokens = configuredMaxTokens;
      let response = await invokeReview(usedMaxTokens, "low");
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        const detail = response.errorMessage || `provider stopReason=${response.stopReason}`;
        return {
          allow: false,
          modelRef,
          reason: `AUTO_FLASH 调用失败，已拒绝：${detail.slice(0, 300)}`,
        };
      }
      let decision = parseAutoFlashDecision(assistantText(response));
      if (!decision && response.stopReason === "length") {
        // 推理模型可能把 maxTokens 消耗在 thinking 上，自动去除低思考限制并扩容重试一次
        usedMaxTokens = Math.min(AUTO_FLASH_MAX_TOKENS_CAP, Math.max(8_192, configuredMaxTokens * 2));
        response = await invokeReview(usedMaxTokens, undefined);
        if (response.stopReason === "error" || response.stopReason === "aborted") {
          const detail = response.errorMessage || `provider stopReason=${response.stopReason}`;
          return {
            allow: false,
            modelRef,
            reason: `AUTO_FLASH 调用失败，已拒绝：${detail.slice(0, 300)}`,
          };
        }
        decision = parseAutoFlashDecision(assistantText(response));
      }
      if (!decision) {
        if (response.stopReason === "length") {
          return {
            allow: false,
            modelRef,
            reason: `AUTO_FLASH 输出达到 maxTokens(${usedMaxTokens}) 被截断，未能生成完整 JSON；可用 /auto_max_tokens 调大上限：${modelRef}`,
          };
        }
        return {
          allow: false,
          modelRef,
          reason: `AUTO_FLASH 返回格式无法验证，已拒绝：${modelRef}`,
        };
      }
      const finalResult = { ...decision, modelRef };
      if (finalResult.allow) {
        reviewCache.set(cacheKey, {
          result: finalResult,
          expiresAt: Date.now() + REVIEW_CACHE_TTL_MS,
        });
      }
      return finalResult;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        allow: false,
        modelRef,
        reason: `AUTO_FLASH 调用失败，已拒绝：${detail.slice(0, 300)}`,
      };
    }
  })();

  inFlightReviews.set(cacheKey, reviewExecution);
  try {
    return await reviewExecution;
  } finally {
    inFlightReviews.delete(cacheKey);
  }
}

function parseModelRef(args: string): AutoFlashModelRef | undefined {
  const value = args.trim();
  const slash = value.indexOf("/");
  if (slash <= 0 || slash >= value.length - 1) return undefined;
  const provider = value.slice(0, slash).trim();
  const model = value.slice(slash + 1).trim();
  return provider && model ? { provider, model } : undefined;
}

export function registerAutoModelCommand(pi: ExtensionAPI): void {
  const handler = async (args: string, ctx: ExtensionContext) => {
    const value = args.trim();
    if (value.toLowerCase() === "off" || value.toLowerCase() === "disable") {
      updateSettings((settings) => {
        delete settings[AUTO_FLASH_SETTINGS_KEY];
        return settings;
      });
      ensureAutoFlashSystemContext(ctx.cwd);
      ctx.ui.notify("AUTO AI 审批模型已关闭；/auto 将拒绝需要 AI 审批的命令，/auto_all 仍是全同意模式", "warning");
      return;
    }

    let ref = parseModelRef(value);
    if (!ref) {
      const available = await ctx.modelRegistry.getAvailable();
      if (available.length === 0) {
        ctx.ui.notify("没有可用模型。用法: /auto_model <provider>/<model> 或 /auto_model off", "error");
        return;
      }
      const selected = await ctx.ui.select(
        "选择 AUTO 安全审批模型",
        available.map((model) => `${model.provider}/${model.id}`),
      );
      ref = selected ? parseModelRef(selected) : undefined;
    }
    if (!ref) return;
    if (!ctx.modelRegistry.find(ref.provider, ref.model)) {
      ctx.ui.notify(`模型不存在或不可用: ${modelLabel(ref)}`, "error");
      return;
    }
    updateSettings((settings) => {
      settings[AUTO_FLASH_SETTINGS_KEY] = ref;
      return settings;
    });
    ensureAutoFlashSystemContext(ctx.cwd);
    ctx.ui.notify(`AUTO 安全审批模型已配置: ${modelLabel(ref)}`, "info");
  };

  pi.registerCommand("auto_model", {
    description: "配置 AUTO 的 AI 安全审批模型: /auto_model <provider>/<model> | off",
    handler,
  });

  pi.registerCommand("auto_flash", {
    description: "兼容别名，指向 /auto_model",
    handler,
  });
}

export function registerAutoAddPrmtCommand(pi: ExtensionAPI): void {
  pi.registerCommand("auto_add_prmt", {
    description: "输入/配置审核模型的自定义提示词: /auto_add_prmt <自定义提示词> | off | clear",
    handler: async (args, ctx) => {
      const value = args.trim();
      if (value.toLowerCase() === "off" || value.toLowerCase() === "clear" || value.toLowerCase() === "reset") {
        setAutoCustomPrompt(undefined);
        ctx.ui.notify("已清除审核模型自定义提示词", "info");
        return;
      }

      if (value) {
        setAutoCustomPrompt(value);
        const preview = value.length > 50 ? value.slice(0, 47) + "..." : value;
        ctx.ui.notify(`审核模型自定义提示词已更新: ${preview}`, "info");
        return;
      }

      const current = getAutoCustomPrompt();
      let input: string | undefined;
      if (typeof ctx.ui.editor === "function") {
        input = await ctx.ui.editor("输入审核模型自定义提示词 (清空保存则清除):", current ?? "");
      } else if (typeof ctx.ui.input === "function") {
        input = await ctx.ui.input("输入审核模型自定义提示词 (留空取消):", current ?? "");
      } else {
        ctx.ui.notify(
          current
            ? `当前审核模型自定义提示词: ${current}\n用法: /auto_add_prmt <提示词> 或 /auto_add_prmt off`
            : "当前未配置自定义提示词。用法: /auto_add_prmt <提示词>",
          "info",
        );
        return;
      }

      if (input === undefined) {
        return;
      }

      if (input.trim()) {
        setAutoCustomPrompt(input.trim());
        const preview = input.trim().length > 50 ? input.trim().slice(0, 47) + "..." : input.trim();
        ctx.ui.notify(`审核模型自定义提示词已更新: ${preview}`, "info");
      } else {
        setAutoCustomPrompt(undefined);
        ctx.ui.notify("已清除审核模型自定义提示词", "info");
      }
    },
  });
}

export function registerAutoMaxTokensCommand(pi: ExtensionAPI): void {
  pi.registerCommand("auto_max_tokens", {
    description: `配置 AUTO_FLASH 最大输出 token 限制（默认 ${DEFAULT_AUTO_FLASH_MAX_TOKENS}）: /auto_max_tokens <数字> | default`,
    handler: async (args, ctx) => {
      const value = args.trim().toLowerCase();
      if (!value) {
        ctx.ui.notify(
          `当前 AUTO_FLASH maxTokens = ${getAutoFlashMaxTokens()}（默认 ${DEFAULT_AUTO_FLASH_MAX_TOKENS}）。用法: /auto_max_tokens <256-${AUTO_FLASH_MAX_TOKENS_CAP}> | default`,
          "info",
        );
        return;
      }
      if (value === "default" || value === "reset") {
        setAutoFlashMaxTokens(undefined);
        clearReviewCache();
        ctx.ui.notify(`AUTO_FLASH maxTokens 已重置为默认值 ${DEFAULT_AUTO_FLASH_MAX_TOKENS}`, "info");
        return;
      }
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < AUTO_FLASH_MIN_TOKENS || parsed > AUTO_FLASH_MAX_TOKENS_CAP) {
        ctx.ui.notify(
          `无效的 token 数量: "${args.trim()}"；请输入 ${AUTO_FLASH_MIN_TOKENS}–${AUTO_FLASH_MAX_TOKENS_CAP} 之间的整数，或 default`,
          "error",
        );
        return;
      }
      setAutoFlashMaxTokens(parsed);
      clearReviewCache();
      ctx.ui.notify(`AUTO_FLASH maxTokens 已设为 ${parsed}`, "info");
    },
  });
}

export function registerAutoFlashCommand(pi: ExtensionAPI): void {
  registerAutoModelCommand(pi);
  registerAutoAddPrmtCommand(pi);
  registerAutoMaxTokensCommand(pi);
}
