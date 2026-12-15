/**
 * stream-compat/lib/tolerant-stream.ts — 副轨高容错直连流解析器
 *
 * 核心针对第三方中转站的常见缺陷设计：
 * 1. 自动从 TranscriptContext 提取工具与系统提示词（避免丢 tools / systemPrompt）
 * 2. 容忍中转站不返回终止标记（缺失 finish_reason 或不发 [DONE] 时自适应平稳终结）
 * 3. 避免对纯工具调用（content 为空但有 tool_calls）产生二次非流式误判
 * 4. reasoning_content 当作 thinking block 处理
 */

import {
  createAssistantMessageEventStream,
  getCurrentTools,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  OpenAICompletionsCompat,
  Model,
  SimpleStreamOptions,
  Context,
  Tool,
} from "@earendil-works/pi-ai";
import { clampOpenAIPromptCacheKey } from "../../provider-manager/lib/config.js";
import {
  parseOpenAIUsage,
  ensureToolCallId,
  parseToolArguments,
  finalizeToolCallBlock,
  convertMessagesForUpstream,
  applyCustomProviderContextUsage,
} from "../../provider-manager/lib/message-utils.js";
import { resolveRequestMaxTokens } from "../../provider-manager/lib/request-limits.js";
import {
  awaitWithAbort,
  cancelReader,
  createRequestAbortError,
} from "../../provider-manager/lib/abortable-request.js";

const PI_TO_OPENAI_REASONING_EFFORT: Record<string, string> = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

function resolveStreamIdleTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  }
  if (value >= 2_000_000_000) return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  return Math.floor(value);
}

export function createOpenAITolerantStream() {
  return function tolerantStreamSimple(
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const outer = createAssistantMessageEventStream();

    (async () => {
      const output: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      let abortReason: "user" | "idle" | null = null;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let idleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let removeAbortListener: (() => void) | undefined;

      try {
        const apiKey = options?.apiKey;
        if (!apiKey) {
          throw new Error(`No API key for provider: ${model.provider}`);
        }

        const compat = model.compat as OpenAICompletionsCompat | undefined;
        const convertedMessages = convertMessagesForUpstream(context.messages, model);

        // 规范化提取系统提示词（兼顾 Legacy Context 与 Pi TranscriptContext）
        const resolvedSystemPrompt = (context as any).systemPrompt?.trim()
          || (typeof getCurrentSystemPrompt === "function" ? getCurrentSystemPrompt(context.messages ?? []) : "");
        const messages = resolvedSystemPrompt
          ? [
              {
                role: compat?.supportsDeveloperRole ? "developer" : "system",
                content: resolvedSystemPrompt,
              },
              ...convertedMessages,
            ]
          : convertedMessages;

        const reqBody: any = {
          model: model.id,
          messages,
          stream: true,
        };
        if (compat?.supportsUsageInStreaming !== false) {
          reqBody.stream_options = { include_usage: true };
        }

        const cacheRetention = options?.cacheRetention || "short";
        const cacheSessionId = cacheRetention === "none" ? undefined : options?.sessionId;
        const promptCacheKey = clampOpenAIPromptCacheKey(cacheSessionId);
        if (promptCacheKey) {
          reqBody.prompt_cache_key = promptCacheKey;
        }
        if (cacheRetention === "long") {
          reqBody.prompt_cache_retention = "24h";
        }

        if (options?.temperature !== undefined) {
          reqBody.temperature = options.temperature;
        }

        const reasoning = options?.reasoning;
        // 项目级 ThinkingLevel 含 "off"，内核类型不含，因此直接比较会被判定为无重叠。
        // 该分支是活的：model-switch 允许把 thinking level 设为 "off"。
        const reasoningDisabled = reasoning !== undefined && (reasoning as string) === "off";
        if (reasoning && !reasoningDisabled && model.reasoning) {
          reqBody.reasoning_effort = PI_TO_OPENAI_REASONING_EFFORT[reasoning] ?? reasoning;
        }

        // 规范化提取工具定义（兼顾 Legacy Context 与 Pi TranscriptContext）
        const resolvedTools: Tool[] = (context as any).tools
          ?? (typeof getCurrentTools === "function" ? getCurrentTools(context.messages ?? []) : []);
        if (resolvedTools && resolvedTools.length > 0) {
          reqBody.tools = resolvedTools.map((t) => ({
            type: "function",
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }));
        }

        reqBody.max_tokens = resolveRequestMaxTokens(model, options?.maxTokens);

        const baseUrl = model.baseUrl.replace(/\/+$/, "");
        let url = baseUrl;
        if (!url.endsWith("/chat/completions")) {
          if (!url.endsWith("/v1")) url += "/v1";
          url += "/chat/completions";
        }

        const controller = new AbortController();
        idleTimeoutMs = resolveStreamIdleTimeoutMs(options?.timeoutMs);
        const abortWith = (reason: "user" | "idle") => {
          abortReason = abortReason ?? reason;
          controller.abort();
          cancelReader(reader);
        };
        const refreshIdleTimer = () => {
          if (timeoutId) clearTimeout(timeoutId);
          timeoutId = setTimeout(() => abortWith("idle"), idleTimeoutMs);
        };
        if (options?.signal) {
          if (options.signal.aborted) throw new Error("Request was aborted");
          const onUserAbort = () => abortWith("user");
          options.signal.addEventListener("abort", onUserAbort, { once: true });
          removeAbortListener = () => options.signal?.removeEventListener("abort", onUserAbort);
        }
        refreshIdleTimer();

        const reqHeaders: Record<string, string> = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          Accept: "text/event-stream",
          ...(options?.headers || {}),
        };
        if (cacheSessionId) {
          reqHeaders.session_id = reqHeaders.session_id ?? cacheSessionId;
          reqHeaders["x-client-request-id"] = reqHeaders["x-client-request-id"] ?? cacheSessionId;
          reqHeaders["x-session-affinity"] = reqHeaders["x-session-affinity"] ?? cacheSessionId;
        }

        let response = await awaitWithAbort(
          () => fetch(url, {
            method: "POST",
            headers: reqHeaders,
            body: JSON.stringify(reqBody),
            signal: controller.signal,
          }),
          controller.signal,
        );
        refreshIdleTimer();

        // 针对部分中转不支持 stream_options 报 400 的自适应重发
        let responseErrorText: string | undefined;
        if (!response.ok) {
          responseErrorText = await awaitWithAbort(
            () => response.text().catch(() => "Unknown error"),
            controller.signal,
          );
          const usageOptionRejected =
            reqBody.stream_options
            && (response.status === 400 || response.status === 422)
            && /stream[_ ]?options|include[_ ]?usage/i.test(responseErrorText);
          if (usageOptionRejected) {
            delete reqBody.stream_options;
            response = await awaitWithAbort(
              () => fetch(url, {
                method: "POST",
                headers: reqHeaders,
                body: JSON.stringify(reqBody),
                signal: controller.signal,
              }),
              controller.signal,
            );
            responseErrorText = undefined;
            refreshIdleTimer();
          }
        }

        if (!response.ok) {
          const errText = responseErrorText
            ?? await awaitWithAbort(
              () => response.text().catch(() => "Unknown error"),
              controller.signal,
            );
          throw new Error(`API request failed: ${response.status} - ${errText.slice(0, 500)}`);
        }
        if (!response.body) throw new Error("No response body");

        reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let hasFinishReason = false;
        let sawUsage = false;
        let usageGraceDeadline = 0;
        let sawDoneMarker = false;
        let finishReason: string | null = null;
        let textBlock: any = null;
        let thinkingBlock: any = null;
        let pendingTextPrefix = "";
        let seenMeaningfulText = false;
        const toolCallBlocks: any[] = [];
        const toolCallBlocksById = new Map<string, any>();
        const toolCallBlocksByIndex = new Map<number, any>();
        const toolCallBlocksBySignature = new Map<string, any>();

        const getIdx = (b: any) => output.content.indexOf(b);
        const ensureTextBlock = () => {
          if (!textBlock) {
            textBlock = { type: "text", text: "" };
            output.content.push(textBlock);
            outer.push({ type: "text_start", contentIndex: getIdx(textBlock), partial: output });
          }
          return textBlock;
        };
        const ensureThinkingBlock = (signature: string) => {
          if (!thinkingBlock) {
            thinkingBlock = { type: "thinking", thinking: "", thinkingSignature: signature };
            output.content.push(thinkingBlock);
            outer.push({ type: "thinking_start", contentIndex: getIdx(thinkingBlock), partial: output });
          }
          return thinkingBlock;
        };
        const toolCallSignature = (tc: any, index: number): string => {
          const name = String(tc?.function?.name || tc?.name || "tool").replace(/[^a-zA-Z0-9_-]/g, "_");
          return `${name || "tool"}:${index}`;
        };
        const upsertToolCallBlock = (tc: any, index: number, streaming: boolean): any => {
          let block = tc.id ? toolCallBlocksById.get(tc.id) : undefined;
          if (!block && tc.index !== undefined) block = toolCallBlocksByIndex.get(tc.index);
          const signature = toolCallSignature(tc, tc.index ?? index);
          if (!block) block = toolCallBlocksBySignature.get(signature);
          if (!block && toolCallBlocks.length > 0 && !tc.id && tc.index === undefined) {
            block = toolCallBlocks[toolCallBlocks.length - 1];
          }
          if (!block) {
            block = {
              type: "toolCall",
              id: tc.id || ensureToolCallId(tc, tc.index ?? index),
              name: tc.function?.name || tc.name || "",
              arguments: {},
              ...(streaming ? { partialArgs: "" } : {}),
            };
            toolCallBlocks.push(block);
            output.content.push(block);
            outer.push({ type: "toolcall_start", contentIndex: getIdx(block), partial: output });
          }
          if (tc.id) {
            block.id = tc.id;
            toolCallBlocksById.set(tc.id, block);
          }
          const actualIndex = tc.index ?? index;
          if (actualIndex !== undefined) {
            toolCallBlocksByIndex.set(actualIndex, block);
          }
          toolCallBlocksBySignature.set(signature, block);
          if (!block.name && tc.function?.name) {
            block.name = tc.function.name;
          }
          if (block.name && actualIndex !== undefined) {
            toolCallBlocksBySignature.set(`${block.name}:${actualIndex}`, block);
          }
          return block;
        };

        const emitTextDelta = (deltaText: string) => {
          if (deltaText.length === 0) return;
          if (!seenMeaningfulText && deltaText.trim().length === 0) {
            pendingTextPrefix += deltaText;
            return;
          }
          const text = !seenMeaningfulText ? pendingTextPrefix + deltaText : deltaText;
          pendingTextPrefix = "";
          if (text.trim().length > 0) {
            seenMeaningfulText = true;
          }
          const block = ensureTextBlock();
          block.text += text;
          outer.push({ type: "text_delta", contentIndex: getIdx(block), delta: text, partial: output });
        };

        // 仅在流真正缺失任何有效内容时执行的非流式兜底
        const emitNonStreamingFallback = async (): Promise<string | null> => {
          const fallbackBody = { ...reqBody, stream: false };
          delete fallbackBody.stream_options;
          const fallbackHeaders = { ...reqHeaders, Accept: "application/json" };
          refreshIdleTimer();
          const fallbackResponse = await awaitWithAbort(
            () => fetch(url, {
              method: "POST",
              headers: fallbackHeaders,
              body: JSON.stringify(fallbackBody),
              signal: controller.signal,
            }),
            controller.signal,
          );
          refreshIdleTimer();
          if (!fallbackResponse.ok) {
            const errText = await awaitWithAbort(
              () => fallbackResponse.text().catch(() => "Unknown error"),
              controller.signal,
            );
            throw new Error(`API request failed: ${fallbackResponse.status} - ${errText.slice(0, 500)}`);
          }

          const data: any = await awaitWithAbort(
            () => fallbackResponse.json(),
            controller.signal,
          );
          refreshIdleTimer();
          if (data.usage) {
            output.usage = parseOpenAIUsage(data.usage, model);
            sawUsage = true;
          }

          const choice = data.choices?.[0];
          const message = choice?.message;
          if (!message) return choice?.finish_reason ?? null;

          for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
            const val = message[field];
            if (typeof val === "string" && val.length > 0) {
              const block = ensureThinkingBlock(field);
              block.thinking += val;
              outer.push({ type: "thinking_delta", contentIndex: getIdx(block), delta: val, partial: output });
              break;
            }
          }

          if (typeof message.content === "string" && message.content.length > 0) {
            emitTextDelta(message.content);
          }

          if (Array.isArray(message.tool_calls)) {
            for (const [idx, tc] of message.tool_calls.entries()) {
              const block = upsertToolCallBlock(tc, idx, false);
              delete (block as any).partialArgs;
              block.arguments = parseToolArguments(tc.function?.arguments);
            }
          }

          const fallbackToolCalls = toolCallBlocks.filter(finalizeToolCallBlock);
          const hasMeaningfulFallbackText = !!textBlock?.text?.trim();
          const hasMeaningfulFallbackThinking = !!thinkingBlock?.thinking?.trim();

          return choice?.finish_reason
            ?? (fallbackToolCalls.length > 0
              ? "tool_calls"
              : hasMeaningfulFallbackText || hasMeaningfulFallbackThinking
                ? "stop"
                : null);
        };

        let processedSseFrame = false;
        let sawSseHeartbeat = false;
        const processSseFrame = (raw: string) => {
          const trimmed = raw.trim();
          if (!trimmed) return;

          const rawLines = trimmed.split(/\r?\n/);
          if (rawLines.some((line) => line.startsWith(":"))) {
            sawSseHeartbeat = true;
          }
          const dataLines = rawLines
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim());
          if (dataLines.length === 0) return;
          const payload = dataLines.join("\n");
          if (payload === "[DONE]") {
            sawDoneMarker = true;
            processedSseFrame = true;
            return;
          }

          let data: any;
          try { data = JSON.parse(payload); } catch { return; }

          if (data?.error && !data.choices?.length) {
            const errObj = data.error;
            const errMsg = typeof errObj === "string"
              ? errObj
              : errObj?.message || JSON.stringify(errObj);
            throw new Error(`Upstream SSE error: ${String(errMsg).slice(0, 500)}`);
          }

          if (data.usage) {
            output.usage = parseOpenAIUsage(data.usage, model);
            processedSseFrame = true;
            sawUsage = true;
          }

          if (!data.choices?.length) return;
          const choice = data.choices[0];
          if (!choice) return;
          if (!choice.finish_reason && !choice.delta) return;
          processedSseFrame = true;

          if (choice.finish_reason) {
            hasFinishReason = true;
            finishReason = choice.finish_reason;
          }

          if (!choice.delta) return;
          const delta = choice.delta;

          // reasoning_content → thinking block
          for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
            const val = delta[field];
            if (typeof val === "string" && val.length > 0) {
              const block = ensureThinkingBlock(field);
              block.thinking += val;
              outer.push({ type: "thinking_delta", contentIndex: getIdx(block), delta: val, partial: output });
              break;
            }
          }

          // content → text block
          const content = delta.content;
          if (typeof content === "string" && content.length > 0) {
            emitTextDelta(content);
          }

          // tool_calls
          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              const block = upsertToolCallBlock(tc, tc.index ?? toolCallBlocks.length, true);
              if (tc.function?.arguments) {
                block.partialArgs = (block.partialArgs ?? "") + tc.function.arguments;
                try { block.arguments = JSON.parse(block.partialArgs); } catch { /* partial */ }
                outer.push({ type: "toolcall_delta", contentIndex: getIdx(block), delta: tc.function.arguments, partial: output });
              }
            }
          }
        };

        outer.push({ type: "start", partial: output });

        while (true) {
          if (options?.signal?.aborted) throw new Error("Request was aborted");
          // finish_reason may precede a separate usage-only frame. Give that
          // frame a bounded opportunity to arrive, without waiting for socket
          // EOF indefinitely on non-conforming relays.
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          const read = awaitWithAbort(() => reader!.read(), controller.signal);
          const next = usageGraceDeadline > 0
            ? Promise.race([
                read,
                new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
                  graceTimer = setTimeout(() => resolve({ done: true, value: undefined }), Math.max(1, usageGraceDeadline - Date.now()));
                }),
              ])
            : read;
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try { chunk = await next; }
          finally { if (graceTimer) clearTimeout(graceTimer); }
          const { done, value } = chunk;
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const events = buffer.split(/\r?\n\r?\n/);
          buffer = events.pop() || "";

          processedSseFrame = false;
          sawSseHeartbeat = false;
          let reachedTerminalFrame = false;
          for (const raw of events) {
            processSseFrame(raw);
            if (sawDoneMarker) {
              reachedTerminalFrame = true;
              break;
            }
          }
          if (processedSseFrame || sawSseHeartbeat) {
            refreshIdleTimer();
          }
          if (hasFinishReason && (sawUsage || reqBody.stream_options?.include_usage !== true)) {
            reachedTerminalFrame = true;
          }
          if (hasFinishReason && !sawUsage && usageGraceDeadline === 0) {
            usageGraceDeadline = Date.now() + 1_000;
          }
          if (reachedTerminalFrame) {
            cancelReader(reader);
            break;
          }
        }

        if (hasFinishReason) cancelReader(reader);

        if (controller.signal.aborted) throw createRequestAbortError();

        const tail = decoder.decode();
        if (tail) buffer += tail;
        if (buffer.trim()) {
          processSseFrame(buffer);
          buffer = "";
        }

        if (timeoutId) clearTimeout(timeoutId);

        const inspectStreamState = () => {
          const completeToolCalls = toolCallBlocks.filter(finalizeToolCallBlock);
          const hasMeaningfulText = !!textBlock?.text?.trim();
          const hasMeaningfulThinking = !!thinkingBlock?.thinking?.trim();
          return {
            completeToolCalls,
            hasMeaningfulText,
            hasMeaningfulThinking,
            hasTextOrThinking: hasMeaningfulText || hasMeaningfulThinking,
            hasIncompleteToolCalls: completeToolCalls.length !== toolCallBlocks.length,
            onlyThinkingNoAnswer: hasMeaningfulThinking && !hasMeaningfulText && completeToolCalls.length === 0,
          };
        };

        let streamState = inspectStreamState();

        // 仅在尚未产出任何有效内容且未显式命中 length 截断时，才执行非流式兜底；
        // 已有部分流式文本/思考时不再二次请求追加，避免内容重复拼接。
        const isLengthStop = finishReason === "length" || finishReason === "max_tokens";
        if (
          !isLengthStop &&
          !streamState.hasTextOrThinking &&
          toolCallBlocks.length === 0
        ) {
          const fallbackFinishReason = await emitNonStreamingFallback();
          if (fallbackFinishReason) {
            finishReason = fallbackFinishReason;
            hasFinishReason = true;
          }
          streamState = inspectStreamState();
        }

        // ============================================================
        // 核心适应：处理第三方中转站“不返回终止（finish_reason）”的问题
        // ============================================================
        if (!hasFinishReason) {
          if (streamState.completeToolCalls.length > 0 && !streamState.hasIncompleteToolCalls) {
            // 中转虽然没给 finish_reason，但工具调用已经完整闭合：自适应赋 tool_calls
            finishReason = "tool_calls";
            hasFinishReason = true;
          } else if (streamState.hasTextOrThinking) {
            // 中转虽然没给 finish_reason，但文本或思考已正常输出：自适应赋 stop，平稳终结
            finishReason = "stop";
            hasFinishReason = true;
          } else {
            throw new Error("OpenAI-compatible stream ended without finish_reason or meaningful content");
          }
        }

        if (streamState.hasIncompleteToolCalls && !isLengthStop) {
          throw new Error("OpenAI-compatible stream ended with incomplete tool_calls");
        }

        if (!streamState.hasTextOrThinking && streamState.completeToolCalls.length === 0 && !isLengthStop) {
          throw new Error("OpenAI-compatible stream ended without meaningful content");
        }

        if (streamState.onlyThinkingNoAnswer && !isLengthStop) {
          throw new Error("OpenAI-compatible stream ended after reasoning without final answer content");
        }

        if (timeoutId) clearTimeout(timeoutId);

        if (thinkingBlock) {
          outer.push({ type: "thinking_end", contentIndex: getIdx(thinkingBlock), content: thinkingBlock.thinking, partial: output });
        }
        if (textBlock) {
          outer.push({ type: "text_end", contentIndex: getIdx(textBlock), content: textBlock.text, partial: output });
        }
        for (const b of toolCallBlocks) {
          delete (b as any).partialArgs;
          outer.push({ type: "toolcall_end", contentIndex: getIdx(b), toolCall: b, partial: output });
        }

        // 收窄为 done 事件 reason 允许的取值，避免裸 string 流入事件类型。
        let mapped: "stop" | "length" | "toolUse" | "deferred" = "stop";
        if (finishReason === "length" || finishReason === "max_tokens") mapped = "length";
        else if (finishReason === "tool_calls" || finishReason === "function_call") mapped = "toolUse";
        else if (finishReason === "end" || finishReason === "stop") mapped = "stop";

        output.usage = applyCustomProviderContextUsage(
          output.usage,
          { messages: reqBody.messages, tools: reqBody.tools },
          output.content,
        );

        output.stopReason = mapped as any;
        outer.push({ type: "done", reason: mapped, message: output });
      } catch (err: any) {
        if (timeoutId) clearTimeout(timeoutId);
        cancelReader(reader);
        const mappedError = abortReason === "idle"
          ? new Error(`Provider stream idle timeout after ${idleTimeoutMs}ms`)
          : err;
        output.stopReason = abortReason ? "aborted" : "error";
        output.errorMessage = mappedError?.message || String(mappedError);
        outer.push({ type: "error", reason: output.stopReason, error: output });
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
        removeAbortListener?.();
        outer.end();
      }
    })();

    return outer;
  };
}
