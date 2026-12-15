/**
 * agent-runner.ts — 基于 Pi 官方 RPC 子进程 (`pi --mode rpc`) 的单子 Agent 执行器
 *
 * 每个子任务运行在独立的操作系统子进程中，彻底隔离上下文、模型状态与扩展运行时：
 *   - 通过环境变量传递只读边界与身份（PI_SUBAGENT=1, PI_PHASE, PI_ALLOWED_TOOLS 等），
 *     彻底消除主进程 globalThis 读写与 sessionChain 串行初始化胶水；
 *   - 通过 RpcSubprocessClient 的 LF-only JSONL 通道流式采集输出、工具事件与统计；
 *   - 子进程中的权限弹窗通过官方 extension_ui_request/response 原生桥接到主进程 UI；
 *   - 监听 `agent_settled` 作为自动续接/重试完成后的权威终态边界；
 *   - 超时/异常先保存状态并同步磁盘面板，再有序关闭子进程 stdin + 限时 SIGTERM/SIGKILL。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { AgentMessage as SessionMessage } from "@earendil-works/pi-agent-core";
import { type Model } from "@earendil-works/pi-ai";
import {
  registerInstance,
  unregisterInstance,
  getInstance,
  getAgentTaskPanel,
  getAgentDataDir,
  syncAgentTaskPanelFromDisk,
  drainSubagentIpcMessages,
  isTaskCancelled,
  saveAgentState,
  appendAgentTaskOutput,
  replaceAgentTaskOutput,
  updateInstanceStatus,
  updateAgentTaskPanel,
  projectTerminalResultToPanel,
  type SubTask,
  type SubResult,
  type AgentInstance,
} from "../../lib/agent-bus.js";
import {
  loadContext,
  loadSkill,
  estimateTokens,
} from "./helpers.js";
import { loadSkillConfig } from "./tier-resolver.js";
import {
  classifyTerminal,
  extractFinalAssistantText,
  readFinalAssistantSignal,
} from "./result-classifier.js";
import { runBoundedCleanup } from "./cleanup.js";
import { RpcSubprocessClient } from "./rpc-subprocess.js";

const OUTPUT_SNAPSHOT_HEAD_CHARS = 48_000;
const OUTPUT_SNAPSHOT_TAIL_CHARS = 15_800;
const FINAL_CONCLUSION_MAX_CHARS = 8_000;
const FINAL_ANSWER_LEAD_CHARS = 8_000;

function normalizeFinalConclusion(conclusion: string | undefined): string | undefined {
  const text = conclusion?.trim();
  if (!text) return undefined;
  return text.length <= FINAL_CONCLUSION_MAX_CHARS
    ? text
    : `${text.slice(0, FINAL_CONCLUSION_MAX_CHARS)}…`;
}

function fallbackFinalConclusion(output: string): string {
  return normalizeFinalConclusion(output) ?? "任务已完成，但未生成文本结论。";
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) {
    return totalSeconds === 0 ? `${ms}毫秒` : `${totalSeconds}秒`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}分钟` : `${minutes}分${seconds}秒`;
}

function buildChildSubprocessEnv(
  jobId: string,
  task: SubTask,
  tools?: string[],
): Record<string, string | undefined> {
  const inherit = task.parentExecutionContext?.approval?.inheritToChildren === true;
  const parentAutonomy = inherit ? task.parentExecutionContext?.autonomy ?? "guarded" : "guarded";
  const parentAutoAll = inherit && task.parentExecutionContext?.approval?.autoAll === true;

  return {
    PI_SUBAGENT: "1",
    PI_SUBAGENT_JOB_ID: jobId,
    PI_SUBAGENT_TASK_ID: task.id,
    PI_AGENT_DATA_DIR: getAgentDataDir(),
    PI_PARENT_SESSION_ID: task.parentExecutionContext?.sessionId,
    PI_PHASE: task.phase || "work",
    PI_ALLOWED_TOOLS: tools && tools.length > 0 ? tools.join(",") : undefined,
    PI_AUTONOMY: parentAutonomy,
    PI_PREAUTHORIZED: parentAutonomy === "auto" ? "1" : "0",
    PI_AUTO_ALL: parentAutoAll ? "1" : "0",
    PI_INHERIT_APPROVAL: inherit ? "1" : "0",
  };
}

export function runSingleAgent(
  task: SubTask,
  order: number,
  jobId: string,
  cwd: string,
  subModel: Model<any>,
  _modelRegistry: ModelRegistry,
  deadline: number,
  _pi: ExtensionAPI,
  thinkingLevel?: string,
  tier?: string,
  tools?: string[],
): Promise<SubResult> {
  const name =
    task.prompt.slice(0, 20).replace(/\n/g, " ").trim() || task.id;

  return new Promise((resolve) => {
    void (async () => {
      let unsubRef: (() => void) | undefined;
      let timerRef: ReturnType<typeof setTimeout> | null = null;
      let warningTimer: ReturnType<typeof setTimeout> | null = null;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let autoContinueTimer: ReturnType<typeof setTimeout> | null = null;
      let instRef: AgentInstance | undefined;
      let clientRef: RpcSubprocessClient | undefined;
      let lastAgentEndMessages: SessionMessage[] | undefined;
      let output = "";
      let outputHead = "";
      let outputTail = "";
      let totalOutputChars = 0;
      let settled = false;
      let abortedExternally = false;
      let lastOutputCheckpointAt = 0;
      let outputLogWritable = true;
      // G04：文本 delta 有界批量刷盘，避免每个 delta 都同步落盘。
      const OUTPUT_FLUSH_THRESHOLD = 4_096;
      const OUTPUT_FLUSH_INTERVAL_MS = 250;
      let outputFlushBuffer = "";
      let outputFlushTimer: ReturnType<typeof setTimeout> | null = null;
      let flushOutputLog: (force?: boolean) => void = () => undefined;
      // C01/C02：活跃执行预算（不含暂停时间）与清理时间边界。
      const CLEANUP_TIMEOUT_MS = 5_000;
      const INIT_TIMEOUT_MS = Math.min(deadline, 120_000);
      let activeElapsedMs = 0;
      let activeStartedAt = 0;

      const clearTimers = () => {
        if (timerRef) {
          clearTimeout(timerRef);
          timerRef = null;
        }
        if (warningTimer) {
          clearTimeout(warningTimer);
          warningTimer = null;
        }
        if (instRef) {
          instRef._warningTimer = null;
        }
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (autoContinueTimer) {
          clearTimeout(autoContinueTimer);
          autoContinueTimer = null;
        }
        if (outputFlushTimer) {
          clearTimeout(outputFlushTimer);
          outputFlushTimer = null;
        }
      };

      const syncCrossProcessArtifacts = () => {
        try {
          syncAgentTaskPanelFromDisk(jobId, task.id);
        } catch {
          // ignore
        }
        try {
          drainSubagentIpcMessages(jobId);
        } catch {
          // ignore
        }
      };

      /**
       * 统一终止边界：先同步子进程面板与消息、保存可恢复状态，再解除事件订阅，最后有序销毁子进程。
       * 任何清理失败都降级为结构化结果，不允许形成未处理拒绝或退出宿主进程。
       */
      const finish = async (result: SubResult) => {
        if (settled) return;
        settled = true;
        flushOutputLog(true);
        syncCrossProcessArtifacts();

        const inst = instRef;
        const cleanupErrors: string[] = [];

        if (inst) {
          inst._settled = true;
          try {
            inst._savedMessages =
              lastAgentEndMessages ?? inst.session.state.messages;
          } catch {
            // session 已退出时沿用上一个快照
          }
        }

        clearTimers();

        try {
          unsubRef?.();
        } catch (error) {
          cleanupErrors.push(
            `unsubscribe: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        projectTerminalResultToPanel(jobId, result, {
          output: output.trim() || undefined,
          outputLength: totalOutputChars,
        });

        const shouldCheckpoint =
          result.errorCode === "timeout" || result.errorCode === "runtime";
        if (inst && shouldCheckpoint) {
          const reason =
            result.errorCode === "timeout" ? "timeout" : "runtime_error";
          const saved = saveAgentState(jobId, task.id, {
            reason,
            output: (result.output ?? output.trim()) || undefined,
            instance: inst,
          });
          if (saved) {
            result.saveId = saved.saveId;
            updateAgentTaskPanel(jobId, task.id, { saveId: saved.saveId });
          } else {
            result.checkpointError = "子 Agent 状态自动落盘失败";
          }
        }

        const disposable = inst?.session ?? clientRef;
        if (disposable) {
          await runBoundedCleanup(
            "abort",
            () => disposable.abort(),
            CLEANUP_TIMEOUT_MS,
            (message) => cleanupErrors.push(message),
          );
          await runBoundedCleanup(
            "dispose",
            () => disposable.dispose(),
            CLEANUP_TIMEOUT_MS,
            (message) => cleanupErrors.push(message),
          );
        }

        try {
          if (getInstance(jobId, task.id)) {
            unregisterInstance(jobId, task.id);
          }
        } catch (error) {
          cleanupErrors.push(
            `unregister: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        if (cleanupErrors.length > 0) result.cleanupErrors = cleanupErrors;
        resolve(result);
      };

      const resetTimer = (
        windowMs: number = deadline,
        terminalReason = "达到活跃执行预算上限",
      ) => {
        if (timerRef) {
          clearTimeout(timerRef);
          timerRef = null;
        }
        if (warningTimer) {
          clearTimeout(warningTimer);
          warningTimer = null;
        }
        if (instRef) {
          instRef._warningTimer = null;
        }

        activeStartedAt = Date.now();
        const halfDeadline = Math.floor(windowMs / 2);
        if (halfDeadline > 0) {
          warningTimer = setTimeout(() => {
            warningTimer = null;
            if (instRef) instRef._warningTimer = null;
            if (settled) return;
            const targetInst = instRef;
            if (!targetInst || targetInst._settled) return;

            const warnMsg = `[任务超时警告] 当前子任务执行时间已达到超时限制的一半（已运行约 ${formatDuration(halfDeadline)}，剩余时间约 ${formatDuration(windowMs - halfDeadline)}，总超时限制 ${formatDuration(windowMs)}）。请评估当前任务进展，加快核心结论收敛，避免陷入冗长重试或死循环，及时通过 update_agent_task 提交阶段性结论并准备输出最终答案。`;

            try {
              if (targetInst.session && !targetInst._settled) {
                void Promise.resolve(targetInst.session.steer(warnMsg)).catch((error) => {
                  console.warn(`[agent-runner] 子任务 ${task.id} 注入超时警告失败:`, error);
                });
              }
            } catch (error) {
              console.warn(`[agent-runner] 子任务 ${task.id} 触发超时警告异常:`, error);
            }

            try {
              updateAgentTaskPanel(jobId, task.id, {
                note: warnMsg,
                noteSource: "system",
              });
            } catch (error) {
              console.warn(`[agent-runner] 子任务 ${task.id} 更新任务面板警告失败:`, error);
            }
          }, halfDeadline);
          (warningTimer as unknown as { unref?: () => void }).unref?.();

          if (instRef) {
            instRef._warningTimer = warningTimer;
          }
        }

        timerRef = setTimeout(() => {
          void finish({
            id: task.id,
            name,
            order,
            ok: false,
            error: "timeout",
            errorCode: "timeout",
            outcome: "timed_out",
            terminalReason,
            lastUsefulConclusion: output.trim() || undefined,
            hasCompletionEvidence: false,
            output: output.trim() || undefined,
          });
        }, Math.max(1, windowMs));
        (timerRef as unknown as { unref?: () => void }).unref?.();
      };

      const pauseTimers = () => {
        if (activeStartedAt > 0) {
          activeElapsedMs += Date.now() - activeStartedAt;
          activeStartedAt = 0;
        }
        flushOutputLog(true);
        clearTimers();
      };

      const resumeTimers = () => {
        activeStartedAt = Date.now();
        const remaining = Math.max(1, deadline - activeElapsedMs);
        resetTimer(remaining);
      };

      resetTimer(INIT_TIMEOUT_MS, "初始化超时");

      try {
        let extra = "";
        if (task.context?.length) extra += await loadContext(task.context, cwd);
        if (task.contextText?.trim()) {
          extra += `\n${task.contextText.trim()}`;
        }
        if (settled) return;
        if (task.skills?.length) {
          const config = loadSkillConfig();
          for (const s of task.skills) {
            if (config.blacklist.includes(s)) continue;
            extra += await loadSkill(s);
            if (settled) return;
          }
        }
        const basePrompt = extra
          ? `${task.prompt}\n\n[注入上下文]\n${extra}`
          : task.prompt;
        const taskPanelProtocol = [
          "[子 Agent 任务面板协议]",
          "你有一个仅属于当前子任务的持久化任务面板。",
          "开始工作时通过 call_capability({capability: 'parallel_agent', operation: 'update_agent_task', arguments: {currentStep: '当前步骤', progress: 0}}) 更新面板。parallel_agent 已为你加载；其他能力先用 load_capability 获取操作 Schema。",
          "每完成一个有意义的阶段、发现可复用结论、遇到阻塞或准备输出最终答案时，主动再次调用 update_agent_task。",
          "每次阶段提交使用 conclusion，说明实际结果、证据、影响或阻塞；结论以能完整说明结果为准，不必刻意压成短摘要。",
          "detail 是可选的详细控制面板，适合写必要的命令、文件、边界或推理；没有有用补充就省略。不要把完整日志或原始输出放进 conclusion/detail。",
          "note 仅用于不属于阶段结论的短暂持久备注；summary 只是兼容旧字段，新调用优先使用 conclusion。",
          `最终回答前必须将状态设为 completed、进度设为 100，并写入不超过 ${FINAL_CONCLUSION_MAX_CHARS} 字的最终 conclusion。结论先写最终结果、完成项、验证证据和阻塞项；detail 按需补充。`,
          `最终回答的前 ${FINAL_ANSWER_LEAD_CHARS} 字也应包含同一结论；详细过程、命令输出和逐行证据放在后面。主 Agent 需要原文时会按需分页读取，不会主动加载完整存档。`,
          "通信与汇报规范：任务完成后系统会自动汇总你的最终回答与面板结论并统一通知主 Agent；严禁调用 send_agent_message 向 main 发送重复的完成汇报。send_agent_message 仅限执行过程中的协作或紧急求助。",
        ].join("\n");
        const prompt = `${basePrompt}\n\n${taskPanelProtocol}`;

        const client = new RpcSubprocessClient({
          cwd,
          provider: subModel.provider,
          model: subModel.id,
          thinkingLevel,
          taskId: task.id,
          ownerSessionId: task.parentExecutionContext?.sessionId,
          env: buildChildSubprocessEnv(jobId, task, tools),
        });
        clientRef = client;

        await client.start();

        if (settled || isTaskCancelled(jobId, task.id)) {
          await client.dispose();
          if (!settled) {
            await finish({
              id: task.id,
              name,
              order,
              ok: false,
              error: "cancelled before start",
              errorCode: "cancelled",
              outcome: "cancelled",
              terminalReason: "在注册实例前发现任务已被取消",
              hasCompletionEvidence: false,
            });
          }
          return;
        }

        // ---- 注册实例 ----
        instRef = {
          jobId,
          taskId: task.id,
          name,
          session: client,
          status: "running",
          detailedStatus: "running",
          currentTool: undefined,
          toolHistory: [],
          lastActivityAt: Date.now(),
          autoContinue: (task as Record<string, unknown>).autoContinue === true,
          autoContinueDelay: ((task as Record<string, unknown>).autoContinueDelay as number) ?? 30,
          startedAt: Date.now(),
          promptLength: prompt.length,
          outputLength: 0,
          model: `${subModel.provider}/${subModel.id}`,
          tier: tier ?? ((task as Record<string, unknown>).tier as string | undefined),
          thinkingLevel,
          inputTokens: estimateTokens(prompt),
          outputTokens: 0,
          cacheTokens: 0,
          cost: 0,
          contextPercent: null,
          contextWindow: 0,
          _abortExternally: () => { abortedExternally = true; },
          _resetTimer: () => {},
        };
        registerInstance(instRef);

        const liveInst: AgentInstance = instRef;

        const rebuildOutputSnapshot = () => {
          const omitted =
            totalOutputChars - outputHead.length - outputTail.length;
          output = omitted > 0
            ? `${outputHead}\n\n... [中间快照截断 ${omitted} 字符；原文可按需展开] ...\n\n${outputTail}`
            : outputHead + outputTail;
        };

        const markOutputLogUnavailable = () => {
          if (!outputLogWritable) return;
          outputLogWritable = false;
          updateAgentTaskPanel(jobId, task.id, {
            note: "原始输出日志写入失败；展开读取将降级为面板快照。",
            noteSource: "system",
          });
        };

        flushOutputLog = (force = false) => {
          if (!outputFlushBuffer) return;
          if (!force && outputFlushBuffer.length < OUTPUT_FLUSH_THRESHOLD) return;
          const chunk = outputFlushBuffer;
          outputFlushBuffer = "";
          if (outputLogWritable && !appendAgentTaskOutput(jobId, task.id, chunk)) {
            markOutputLogUnavailable();
          }
        };

        const scheduleOutputFlush = () => {
          if (outputFlushTimer) return;
          outputFlushTimer = setTimeout(() => {
            outputFlushTimer = null;
            flushOutputLog(true);
          }, OUTPUT_FLUSH_INTERVAL_MS);
          (outputFlushTimer as unknown as { unref?: () => void }).unref?.();
        };

        const appendOutput = (delta: string, persistRawOutput = true) => {
          if (!delta) return;
          if (persistRawOutput && outputLogWritable) {
            outputFlushBuffer += delta;
            if (outputFlushBuffer.length >= OUTPUT_FLUSH_THRESHOLD) {
              flushOutputLog(true);
            } else {
              scheduleOutputFlush();
            }
          }
          totalOutputChars += delta.length;

          let remaining = delta;
          if (outputHead.length < OUTPUT_SNAPSHOT_HEAD_CHARS) {
            const take = Math.min(
              OUTPUT_SNAPSHOT_HEAD_CHARS - outputHead.length,
              remaining.length,
            );
            outputHead += remaining.slice(0, take);
            remaining = remaining.slice(take);
          }
          if (remaining) {
            outputTail = (outputTail + remaining).slice(-OUTPUT_SNAPSHOT_TAIL_CHARS);
          }
          rebuildOutputSnapshot();
        };

        const replaceOutput = (value: string) => {
          output = "";
          outputHead = "";
          outputTail = "";
          totalOutputChars = 0;
          outputFlushBuffer = "";
          if (
            outputLogWritable &&
            !replaceAgentTaskOutput(jobId, task.id, value)
          ) {
            markOutputLogUnavailable();
          }
          appendOutput(value, false);
        };

        const clearIdle = () => {
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
          if (autoContinueTimer) { clearTimeout(autoContinueTimer); autoContinueTimer = null; }
        };

        const startIdleDetection = () => {
          clearIdle();
          if (liveInst.detailedStatus === "done") return;
          idleTimer = setTimeout(() => {
            updateInstanceStatus(jobId, task.id, { detailedStatus: "idle" });
            liveInst._idleTimer = idleTimer;
            if (liveInst.autoContinue && !liveInst._settled) {
              autoContinueTimer = setTimeout(() => {
                if (!liveInst._settled) {
                  void Promise.resolve(
                    client.steer("继续执行未完成的任务。"),
                  ).catch((error) => {
                    updateAgentTaskPanel(jobId, task.id, {
                      status: "blocked",
                      note: `自动续推失败：${
                        error instanceof Error ? error.message : String(error)
                      }`,
                      noteSource: "system",
                    });
                  });
                }
              }, liveInst.autoContinueDelay * 1000);
              (autoContinueTimer as unknown as { unref?: () => void }).unref?.();
            }
          }, 5000);
          (idleTimer as unknown as { unref?: () => void }).unref?.();
          liveInst._idleTimer = idleTimer;
        };

        liveInst._resetTimer = resetTimer;
        liveInst._pauseTimers = pauseTimers;
        liveInst._resumeTimers = resumeTimers;
        liveInst._dispose = async (reason = "disposed") => {
          const killed = reason === "killed by main agent";
          await finish({
            id: task.id,
            name,
            order,
            ok: false,
            error: reason,
            errorCode: killed ? "killed" : "disposed",
            outcome: killed ? "killed" : "cancelled",
            terminalReason: killed ? "被主 Agent 终止" : "会话被显式销毁",
            lastUsefulConclusion: output.trim() || undefined,
            hasCompletionEvidence: false,
            output: output.trim() || undefined,
          });
        };

        resetTimer();

        const checkpointOutput = (force = false) => {
          if (force) flushOutputLog(true);
          const now = Date.now();
          if (!force && now - lastOutputCheckpointAt < 1_500) return;
          lastOutputCheckpointAt = now;
          updateAgentTaskPanel(jobId, task.id, {
            outputSnapshot: output.trim() || undefined,
            outputLength: totalOutputChars,
          });
        };

        const settleFromSubprocessRun = async (messages?: SessionMessage[]) => {
          if (settled) return;
          clearIdle();
          updateInstanceStatus(jobId, task.id, { detailedStatus: "done" });
          syncCrossProcessArtifacts();
          await client.refreshStatsAndMessages();
          try {
            const stats = client.getSessionStats();
            const cu = client.getContextUsage();
            updateInstanceStatus(jobId, task.id, {
              inputTokens: stats.tokens.input || liveInst.inputTokens,
              outputTokens: stats.tokens.output || liveInst.outputTokens,
              cacheTokens: (stats.tokens.cacheRead || 0) + (stats.tokens.cacheWrite || 0),
              cost: stats.cost,
              contextPercent: cu?.percent ?? null,
              contextWindow: cu?.contextWindow ?? 0,
            });
          } catch { /* */ }

          const resolvedMessages = messages ?? lastAgentEndMessages ?? client.state.messages;
          liveInst._savedMessages = resolvedMessages;

          if (abortedExternally) {
            abortedExternally = false;
            return;
          }

          if (!output.trim()) {
            replaceOutput(extractFinalAssistantText(resolvedMessages));
            liveInst.outputLength = totalOutputChars;
          }
          checkpointOutput(true);
          const panelBeforeCompletion = getAgentTaskPanel(jobId, task.id);
          const finalSignal = readFinalAssistantSignal(resolvedMessages);
          const decision = classifyTerminal({
            control: "none",
            finalAssistant: finalSignal,
            panelStatus: panelBeforeCompletion?.status,
            stageReports: panelBeforeCompletion?.stageReports,
            panelSummary: panelBeforeCompletion?.summary,
            output: output.trim() || undefined,
          });
          const finalConclusion =
            normalizeFinalConclusion(decision.lastUsefulConclusion) ??
            fallbackFinalConclusion(output);
          const saved = saveAgentState(jobId, task.id, {
            reason: decision.ok ? "completed" : "runtime_error",
            output: output.trim() || undefined,
            instance: liveInst,
          });
          await finish({
            id: task.id,
            name,
            order,
            ok: decision.ok,
            summary: decision.ok ? finalConclusion : undefined,
            lastUsefulConclusion: decision.lastUsefulConclusion,
            outcome: decision.outcome,
            terminalReason: decision.terminalReason,
            hasCompletionEvidence: decision.hasCompletionEvidence,
            error: decision.ok ? undefined : decision.error,
            errorCode: decision.errorCode,
            output: output.trim() || (decision.ok ? "(无输出)" : undefined),
            outputLength: totalOutputChars,
            saveId: saved?.saveId,
            checkpointError: saved ? undefined : "子 Agent 状态自动落盘失败",
            tokens: {
              input: liveInst.inputTokens,
              output: liveInst.outputTokens,
              cache: liveInst.cacheTokens,
              cost: liveInst.cost,
              contextPercent: liveInst.contextPercent,
              contextWindow: liveInst.contextWindow,
            },
          });
        };

        unsubRef = client.subscribe((event) => {
          void (async () => {
            if (settled) return;
            const type = event.type as string | undefined;

            if (type === "turn_start" || type === "tool_execution_start") {
              if (!getInstance(jobId, task.id)) {
                throw new Error(`${task.id} 的 bus 注册已丢失，已转入受控异常清理`);
              }
            }

            if (type === "message_update") {
              const ame = event.assistantMessageEvent as
                | { type?: string; delta?: string }
                | undefined;
              if (ame?.type === "text_delta" && typeof ame.delta === "string") {
                appendOutput(ame.delta);
                liveInst.outputTokens += estimateTokens(ame.delta);
                liveInst.outputLength = totalOutputChars;
                updateInstanceStatus(jobId, task.id, {
                  detailedStatus: "thinking",
                  outputLength: liveInst.outputLength,
                  outputTokens: liveInst.outputTokens,
                });
                checkpointOutput();
              }
            }

            if (type === "tool_execution_start") {
              const toolName = String(event.toolName ?? "");
              clearIdle();
              checkpointOutput(true);
              updateInstanceStatus(jobId, task.id, {
                detailedStatus: "tool_calling",
                currentTool: toolName,
                logTool: { toolName, status: "started" },
              });
            }

            if (type === "tool_execution_end") {
              const toolName = String(event.toolName ?? "");
              if (toolName === "update_agent_task" || toolName === "call_capability") {
                syncAgentTaskPanelFromDisk(jobId, task.id);
              }
              if (toolName === "send_agent_message" || toolName === "call_capability") {
                drainSubagentIpcMessages(jobId);
              }
              checkpointOutput(true);
              updateInstanceStatus(jobId, task.id, {
                detailedStatus: "thinking",
                currentTool: "",
                logTool: {
                  toolName,
                  status: event.isError ? "error" : "done",
                  error: event.isError ? String(event.result).slice(0, 200) : undefined,
                },
              });
            }

            if (type === "turn_start") {
              clearIdle();
              updateInstanceStatus(jobId, task.id, { detailedStatus: "running" });
            }

            if (type === "turn_end") {
              updateInstanceStatus(jobId, task.id, { detailedStatus: "thinking" });
              checkpointOutput(true);
              startIdleDetection();
            }

            if (type === "message_end") {
              try {
                const stats = client.getSessionStats();
                const cu = client.getContextUsage();
                updateInstanceStatus(jobId, task.id, {
                  inputTokens: stats.tokens.input || liveInst.inputTokens,
                  outputTokens: stats.tokens.output || liveInst.outputTokens,
                  cacheTokens: (stats.tokens.cacheRead || 0) + (stats.tokens.cacheWrite || 0),
                  cost: stats.cost,
                  contextPercent: cu?.percent ?? null,
                  contextWindow: cu?.contextWindow ?? 0,
                });
              } catch { /* */ }
            }

            if (type === "agent_end") {
              if (Array.isArray(event.messages)) {
                lastAgentEndMessages = event.messages as SessionMessage[];
              }
              if (event.willRetry) {
                updateInstanceStatus(jobId, task.id, { detailedStatus: "running" });
                return;
              }
              updateInstanceStatus(jobId, task.id, { detailedStatus: "done" });
            }

            // 官方 RPC 规范：agent_settled 才是自动续接与重试全部完成后的最终空闲边界
            if (type === "agent_settled") {
              await settleFromSubprocessRun(lastAgentEndMessages);
            }

            if (type === "subprocess_exit" || type === "subprocess_error") {
              if (!settled && !abortedExternally) {
                const stderr = client.getStderr().trim();
                const detail =
                  type === "subprocess_error"
                    ? String(event.error ?? "子进程启动/运行异常")
                    : `子进程意外退出 (code=${String(event.code)}, signal=${String(event.signal)})${stderr ? `: ${stderr.slice(-300)}` : ""}`;
                await finish({
                  id: task.id,
                  name,
                  order,
                  ok: false,
                  error: detail,
                  errorCode: "runtime",
                  outcome: "failed",
                  terminalReason: detail,
                  lastUsefulConclusion: output.trim() || undefined,
                  output: output.trim() || undefined,
                });
              }
            }
          })().catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            void finish({
              id: task.id,
              name,
              order,
              ok: false,
              error: message,
              errorCode: "runtime",
              outcome: "failed",
              terminalReason: `运行期异常: ${message}`,
              lastUsefulConclusion: output.trim() || undefined,
              output: output.trim() || undefined,
            });
          });
        });

        const disposition = await client.prompt(prompt);
        if (disposition === "handled" && !settled) {
          await settleFromSubprocessRun(lastAgentEndMessages);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        await finish({
          id: task.id,
          name,
          order,
          ok: false,
          error: message,
          errorCode: "runtime",
          outcome: "failed",
          terminalReason: `初始化异常: ${message}`,
          lastUsefulConclusion: output.trim() || undefined,
          output: output.trim() || undefined,
        });
      }
    })();
  });
}
