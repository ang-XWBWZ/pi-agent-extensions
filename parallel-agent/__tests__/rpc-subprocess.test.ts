import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcSubprocessClient, setParentUiBridge } from "../lib/rpc-subprocess.ts";

test("RpcSubprocessClient executes isolated subprocess, handles extension_ui_request, and settles cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-rpc-subproc-"));
  const mockCli = join(dir, "mock-pi-rpc.mjs");

  writeFileSync(
    mockCli,
    `
import { StringDecoder } from "node:string_decoder";

const decoder = new StringDecoder("utf8");
let buf = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingUi = null;

process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      send({ id: msg.id, type: "response", command: "get_state", success: true, data: { model: { contextWindow: 128000 } } });
    } else if (msg.type === "prompt") {
      send({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      send({ type: "agent_start" });
      // Request approval via official extension_ui_request
      pendingUi = "ui-1";
      send({
        type: "extension_ui_request",
        id: "ui-1",
        method: "select",
        title: "Allow test command?",
        options: ["仅允许本次", "阻止"],
      });
    } else if (msg.type === "extension_ui_response" && msg.id === "ui-1") {
      const text = "approved:" + msg.value + "\\u2028line2";
      send({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: text },
      });
      const assistantMsg = {
        role: "assistant",
        content: [{ type: "text", text }],
        stopReason: "stop",
        usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, cost: { total: 0.001 } },
      };
      send({ type: "message_end", message: assistantMsg });
      send({ type: "agent_end", messages: [assistantMsg] });
      send({ type: "agent_settled" });
    } else if (msg.type === "get_session_stats") {
      send({
        id: msg.id,
        type: "response",
        command: "get_session_stats",
        success: true,
        data: { tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, total: 17 }, cost: 0.001 },
      });
    } else if (msg.type === "get_messages") {
      send({ id: msg.id, type: "response", command: "get_messages", success: true, data: { messages: [] } });
    }
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
`,
    "utf8",
  );

  const prevCli = process.env.PI_CLI_PATH;
  process.env.PI_CLI_PATH = mockCli;

  const uiCalls: Array<{ title: string; options: string[] }> = [];
  setParentUiBridge("parent-session-1", {
    select: async (title: string, options: string[]) => {
      uiCalls.push({ title, options });
      return "仅允许本次";
    },
    confirm: async () => true,
    input: async () => undefined,
    editor: async () => undefined,
    notify: () => {},
  } as any);

  const client = new RpcSubprocessClient({
    cwd: dir,
    taskId: "sub-1",
    ownerSessionId: "parent-session-1",
    env: { PI_SUBAGENT: "1" },
  });

  try {
    await client.start();
    const events: string[] = [];
    let settledResolve!: () => void;
    const settledPromise = new Promise<void>((r) => { settledResolve = r; });

    client.subscribe((ev) => {
      events.push(String(ev.type));
      if (ev.type === "agent_settled") settledResolve();
    });

    await client.prompt("hello");
    await settledPromise;
    await client.refreshStatsAndMessages();

    assert.equal(uiCalls.length, 1);
    assert.match(uiCalls[0].title, /\[子任务 sub-1\] Allow test command\?/);
    assert.ok(events.includes("agent_settled"));
    assert.equal(client.getSessionStats().tokens.output, 5);
    assert.equal(client.getContextUsage()?.contextWindow, 128000);
    assert.equal(client.state.messages.length, 1);

    await client.dispose();
  } finally {
    setParentUiBridge("parent-session-1", undefined);
    if (prevCli === undefined) delete process.env.PI_CLI_PATH;
    else process.env.PI_CLI_PATH = prevCli;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-bus syncs child panels from disk and drains cross-process IPC inbox", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "pi-bus-ipc-"));
  const prevDir = process.env.PI_AGENT_DATA_DIR;
  process.env.PI_AGENT_DATA_DIR = dataRoot;

  try {
    const bus = await import("../../lib/agent-bus.ts");
    const job = bus.createJob([{ id: "worker-1", prompt: "do work" }], "owner-1");

    const updated = bus.syncAgentTaskPanelFromDisk(job.jobId, "worker-1");
    assert.equal(updated?.taskId, "worker-1");

    const received: string[] = [];
    const unsub = bus.onMessage("main", (msg) => {
      received.push(`${msg.from}:${msg.payload}`);
    });

    try {
      bus.appendSubagentIpcMessage(job.jobId, {
        from: "worker-1",
        to: "main",
        type: "info",
        payload: "cross-process ping",
        ownerSessionId: "owner-1",
      });
      const deliveries = bus.drainSubagentIpcMessages(job.jobId);
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0].status, "queued");
      assert.deepEqual(received, ["worker-1:cross-process ping"]);
      // Draining again returns empty
      assert.equal(bus.drainSubagentIpcMessages(job.jobId).length, 0);
    } finally {
      unsub();
    }
  } finally {
    if (prevDir === undefined) delete process.env.PI_AGENT_DATA_DIR;
    else process.env.PI_AGENT_DATA_DIR = prevDir;
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
