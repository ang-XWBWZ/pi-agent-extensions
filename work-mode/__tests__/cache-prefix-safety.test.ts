import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { setupCore } from "../core.js";
import { setupRequirementsContinuity } from "../requirements-continuity.js";
import { getExecutionContext, initializeExecutionContext, setExecutionContext } from "../../lib/execution-context.js";
import { STABLE_CONTEXT_ENTRY } from "../../lib/stable-context.js";
import { deliverAgentMessage } from "../../lib/agent-bus.js";
import registerParallelAgent from "../../parallel-agent.js";
import registerLongAttentionPs from "../../long-attention-ps.js";
import { createOpenAITolerantStream } from "../../stream-compat/lib/tolerant-stream.js";

type Handler = (event: any, ctx: any) => any;

function harness() {
  const manager = SessionManager.inMemory("/workspace");
  initializeExecutionContext({ phase: "work", autonomy: "guarded", cwd: "/workspace", ledger: "off" }, manager);
  const handlers = new Map<string, Handler[]>();
  const pi: any = {
    on: (name: string, handler: Handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand: () => {}, registerTool: () => {}, appendEntry: () => {},
    setActiveTools: () => {}, getActiveTools: () => [],
  };
  const ctx: any = { cwd: "/workspace", sessionManager: manager, ui: { setStatus: () => {}, notify: () => {} } };
  setupCore(pi, { phase: "work", isSubAgent: false }, { resetForNewTurn: () => {} });
  const before = async (prompt = "task") => {
    const event: any = { prompt, systemPrompt: "BASE", systemPromptOptions: { sections: {} } };
    const messages: any[] = [];
    for (const handler of handlers.get("before_agent_start") ?? []) {
      const result = await handler(event, ctx);
      assert.equal(result?.systemPrompt, undefined);
      if (result?.message) messages.push(result.message);
    }
    return { event, messages };
  };
  const commit = (messages: any[]) => {
    for (const m of messages) manager.appendCustomMessageEntry(m.customType, m.content, m.display, m.details);
  };
  const setRuntime = (patch: Record<string, unknown>) => setExecutionContext({ ...getExecutionContext(manager), ...patch } as any, manager);
  return { manager, before, commit, setRuntime, handlers };
}

test("before_agent_start appends a native directive without replacing the system prompt head", async () => {
  const h = harness();
  const result = await h.before();
  assert.equal(result.event.systemPromptOptions.forceSystemPrompt, undefined);
  assert.deepEqual(result.event.systemPromptOptions.sections, {});
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].customType, STABLE_CONTEXT_ENTRY);
  assert.equal(h.handlers.has("context"), false, "runtime state must never rewrite request history");
});

test("authorization and audit changes leave the system prompt head byte-identical", async () => {
  const h = harness();
  const guarded = await h.before();
  h.setRuntime({ autonomy: "auto", ledger: "work_goal", goalId: "goal-1", approval: { interactive: false, preauthorized: true, inheritToChildren: true, autoAll: true } });
  const auto = await h.before();
  assert.deepEqual(auto.event, guarded.event);
  assert.notEqual(auto.messages[0].content, guarded.messages[0].content);
});

test("runtime changes append a new message while the native SDK retains the old one", async () => {
  const h = harness();
  h.manager.appendMessage({ role: "user", content: "hi", timestamp: 0 });
  const guarded = await h.before();
  assert.match(guarded.messages[0].content, /approval="ask_risky"/);
  h.commit(guarded.messages);
  const previous = h.manager.buildSessionProjection().messages;
  assert.equal((await h.before()).messages.length, 0, "unchanged profiles must not append another message");
  h.setRuntime({ autonomy: "auto", approval: { interactive: false, preauthorized: true, inheritToChildren: true, autoAll: false } });
  h.manager.appendMessage({ role: "user", content: "continue", timestamp: 1 });
  const auto = await h.before();
  assert.match(auto.messages[0].content, /approval="never_ask"/);
  h.commit(auto.messages);
  assert.deepEqual(h.manager.buildSessionProjection().messages.slice(0, previous.length), previous);
});

/** Real SDK lifecycle, real stream adapter and real HTTP serialization; only the
 * remote response is offline. No manual reinsertion of extension messages. */
async function verifyNativeContext(compaction: boolean) {
  const directory = mkdtempSync(join(tmpdir(), "pi-native-context-"));
  writeFileSync(join(directory, "fixture.txt"), compaction ? "Synthetic read record\n".repeat(20_000) : "Synthetic read result");
  const settings = SettingsManager.inMemory({ compaction: { enabled: compaction, reserveTokens: 1024, keepRecentTokens: 128 }, steeringMode: "one-at-a-time", retry: { enabled: false }, cacheWarming: "off" });
  const runtime = await ModelRuntime.create({ modelsPath: null, authPath: join(directory, "auth.json"), refreshOnCreate: false });
  runtime.registerProvider("offline", {
    baseUrl: "https://example.invalid/v1", api: "offline-context-tolerant", apiKey: "offline-test",
    streamSimple: createOpenAITolerantStream(),
    models: [{ id: "cache-probe", name: "Offline cache probe", reasoning: false, input: ["text"],
      contextWindow: compaction ? 8192 : 65_536, maxTokens: 256, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });
  const state = { phase: "work" as const, isSubAgent: false };
  const contract = (objective: string) => ({ status: "accepted", objective, scope: [], outOfScope: [], constraints: [], assumptions: [], acceptance: ["Preserve the sent prefix"], risks: [] });
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager: settings,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    systemPrompt: "Fixed offline system prompt",
    extensionFactories: [
      registerLongAttentionPs,
      registerParallelAgent,
      (pi) => { setupRequirementsContinuity(pi); setupCore(pi, state, { resetForNewTurn: () => {} }); },
      (pi) => {
        pi.on("session_start", () => pi.appendEntry("work-contract-state", contract("Original task")));
        if (compaction) {
          pi.on("turn_end", (event) => ({ entries: [...event.entries, { type: "custom", customType: "compact-cut-point" }] }));
          // Only summary generation is offline. The SDK owns the real automatic
          // trigger, persisted compaction and queued continuation.
          pi.on("session_before_compact", (event) => ({ compaction: {
            summary: "Compacted synthetic task", firstKeptEntryId: event.branchEntries.at(-1)!.id,
            tokensBefore: event.preparation.tokensBefore,
          } }));
        }
        pi.on("tool_result", (_event, ctx) => {
          pi.appendEntry("work-contract-state", contract("Updated after read"));
          const current = getExecutionContext(ctx.sessionManager);
          setExecutionContext({ ...current, autonomy: "auto", approval: { ...current.approval, interactive: false, preauthorized: true } }, ctx.sessionManager);
          const delivered = deliverAgentMessage("offline-worker", "main", "response", "Result delivered after read", { ownerSessionId: current.sessionId });
          assert.equal(delivered.status, "queued");
        });
      },
    ],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  for (const extension of loader.getExtensions().extensions) {
    assert.equal(extension.handlers.has("context"), false, "production appenders must not project request messages");
  }
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, modelRuntime: runtime,
    model: runtime.getModel("offline", "cache-probe")!, thinkingLevel: "off", settingsManager: settings,
    sessionManager: SessionManager.inMemory(directory), resourceLoader: loader });
  const errors: unknown[] = [];
  await session.bindExtensions({ onError: (error) => errors.push(error) });
  const payloads: any[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body)));
    const delta = payloads.length === 1
      ? { tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "fixture.txt" }) } }] }
      : { content: "OK" };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: payloads.length === 1 ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })}\n\ndata: [DONE]\n\n`);
  };
  try {
    await session.prompt("/ps clear");
    await session.prompt("/ps add Preserve the cache prefix --priority=critical --expires=session");
    const owner = getExecutionContext(session.sessionManager).sessionId;
    assert.equal(deliverAgentMessage("offline-worker", "main", "response", "Initial worker result", { ownerSessionId: owner }).status, "queued");
    await session.prompt("Read fixture.txt and continue the task");
    assert.deepEqual(errors, []);
    const snapshot = session.sessionManager.buildSessionProjection().messages;
    for (const message of snapshot) {
      if (message.role === "assistant") assert.notEqual(message.stopReason, "error", message.errorMessage ?? "Native provider request failed");
    }
    assert.equal(payloads.length, 2, "boundary messages must not cause an extra request after the final answer");
    const branch = session.sessionManager.getBranch();
    const stored = branch.filter((entry) => entry.type === "custom_message" && entry.customType === STABLE_CONTEXT_ENTRY);
    assert.deepEqual(new Set(stored.flatMap((entry: any) => entry.details.channels ?? [entry.details.channel])), new Set(["runtime", "requirements", "ps", "agent-message"]));
    assert.equal(session.sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === STABLE_CONTEXT_ENTRY), false);
    const transcript: any[] = branch.flatMap((entry: any) => entry.type === "message" ? [entry.message] : entry.type === "custom_message" ? [entry] : []);
    const readResultIndex = transcript.findIndex((m: any) => m.role === "toolResult" && m.toolCallId === "call_read");
    const changedRuntimeIndex = transcript.findIndex((m: any) => m.type === "custom_message" && m.details?.channel === "runtime" && m.content.includes('approval="never_ask"'));
    assert.ok(readResultIndex >= 0 && changedRuntimeIndex > readResultIndex, "updates must land after the completed tool exchange");
    const nativeToolCall = transcript.findIndex((m: any) => m.role === "assistant" && m.stopReason === "toolUse");
    assert.equal(readResultIndex, nativeToolCall + 1, "no custom message may split a tool call from its result");
    if (compaction) {
      assert.equal(branch.filter((entry) => entry.type === "compaction").length, 1);
      const afterCompact = JSON.stringify(payloads[1].messages);
      assert.match(afterCompact, /Compacted synthetic task/);
      assert.match(afterCompact, /approval=\\"never_ask\\"/);
      assert.match(afterCompact, /Updated after read/);
      assert.match(afterCompact, /fixture\.txt/, "the first post-compaction request must include the fresh checkpoint's file evidence");
    }

    await session.prompt("/ps clear");
    await session.prompt("/work");
    await session.prompt("Continue with the same history");
    assert.equal(payloads.length, 3);
    assert.deepEqual(errors, []);
    assert.deepEqual(session.sessionManager.buildSessionProjection().messages.slice(0, snapshot.length), snapshot);
    for (let i = 1; i < payloads.length; i++) {
      const previous = payloads[i - 1];
      if (!compaction || i > 1) assert.equal(JSON.stringify(payloads[i].messages.slice(0, previous.messages.length)), JSON.stringify(previous.messages), `request ${i + 1} must retain the complete preceding HTTP message prefix`);
      assert.deepEqual(payloads[i].tools, previous.tools);
      assert.equal(payloads[i].prompt_cache_key, previous.prompt_cache_key);
    }
    const requestText = JSON.stringify(payloads.at(-1).messages);
    if (!compaction) {
      assert.match(requestText, /Initial worker result/);
      assert.match(requestText, /Result delivered after read/);
      assert.match(requestText, /Original task/);
    }
    assert.match(requestText, /Updated after read/);
    assert.match(requestText, /Earlier PS injections are historical/);
    assert.equal(stored.filter((entry: any) => entry.details.channel === "agent-message").length, 2, "each pending batch must be persisted exactly once");
    if (compaction) {
      await session.compact();
      assert.equal(payloads.length, 3, "manual compaction must restore context without forcing a provider request");
      const restored = session.sessionManager.buildSessionProjection().messages;
      const snapshotMessage = restored.find((m: any) => m.customType === STABLE_CONTEXT_ENTRY && m.details?.channels?.includes("runtime"));
      assert.ok(snapshotMessage, "manual compaction must persist its current snapshot immediately");
    }
  } finally {
    globalThis.fetch = originalFetch;
    session.dispose();
    runtime.unregisterProvider("offline");
  }
}

test("native tool loops preserve complete HTTP prefixes for all four context channels", () => verifyNativeContext(false));
test("native automatic and manual compaction restore context before the next request without extra turns", () => verifyNativeContext(true));
