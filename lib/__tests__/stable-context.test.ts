import test from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { registerContextAppender, STABLE_CONTEXT_ENTRY } from "../stable-context.js";

type Handler = (event: any, ctx: any) => any;

function harness(manager = SessionManager.inMemory("/workspace")) {
  const handlers = new Map<string, Handler[]>();
  const updates = new Map<string, any>();
  const ctx: any = { sessionManager: manager };
  const pi: any = { on: (name: string, handler: Handler) => {
    const list = handlers.get(name) ?? [];
    list.push(handler);
    handlers.set(name, list);
  } };
  for (const channel of ["runtime", "requirements", "ps", "agent-message"]) {
    registerContextAppender(pi, channel, () => updates.get(channel));
  }
  const start = (prompt: string) => {
    const results = (handlers.get("before_agent_start") ?? []).map((handler) => handler({ prompt }, ctx));
    manager.appendMessage({ role: "user", content: prompt, timestamp: 1 });
    for (const result of results) if (result?.message) {
      const { customType, content, display, details } = result.message;
      manager.appendCustomMessageEntry(customType, content, display, details);
    }
  };
  const finish = () => {
    // Pi previews earlier handlers' drafts before invoking the next handler.
    let entries: any[] = [{ type: "custom", customType: "other-boundary-entry", data: {} }];
    for (const handler of handlers.get("turn_end") ?? []) {
      const preview = SessionManager.inMemory("/workspace", undefined, [manager.getHeader()!, ...manager.getBranch()]);
      for (const draft of entries) {
        if (draft.type === "custom_message") preview.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
      }
      const result = handler({ entries, context: { contextMessages: preview.buildSessionProjection().messages } }, ctx);
      assert.equal(result?.continue, undefined, "reminders must not force another provider request");
      if (result?.entries) entries = result.entries;
    }
    assert.equal(entries[0].customType, "other-boundary-entry", "earlier boundary drafts must survive");
    for (const draft of entries) {
      if (draft.type === "custom_message") manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
    }
  };
  assert.equal(handlers.has("context"), false, "appenders must never transform request history");
  return { manager, updates, start, finish, messages: () => manager.buildSessionProjection().messages };
}

test("native messages from all four channels stay in the transcript as history grows", () => {
  const h = harness();
  for (const [channel, content] of [["runtime", "Guarded"], ["requirements", "Contract v1"], ["ps", "Reminder"], ["agent-message", "Agent result"]]) h.updates.set(channel, { content });
  h.start("task");
  const first = h.messages();
  assert.equal(h.manager.getEntries().filter((entry) => entry.type === "custom_message").length, 4);
  h.updates.set("runtime", { content: "Auto" });
  h.updates.set("requirements", { content: "Contract v2" });
  h.updates.delete("agent-message");
  h.manager.appendMessage({ role: "user", content: "tool result", timestamp: 2 });
  h.finish();
  const second = h.messages();
  assert.deepEqual(second.slice(0, first.length), first);
  assert.deepEqual(second.slice(first.length).map((m: any) => m.content), ["tool result", "Auto", "Contract v2"]);
  h.finish();
  assert.deepEqual(h.messages(), second, "unchanged state must not append duplicates");
  assert.equal(h.manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === STABLE_CONTEXT_ENTRY), false);
});

test("clearing a reminder appends a notice without rewriting the old message", () => {
  const h = harness();
  h.updates.set("ps", { content: "Old reminder" });
  h.start("task");
  const first = h.messages();
  h.updates.set("ps", { inactiveContent: "No active reminder" });
  h.finish();
  assert.deepEqual(h.messages().slice(0, first.length), first);
  assert.equal((h.messages().at(-1) as any).content, "No active reminder");
  const count = h.messages().length;
  h.finish();
  assert.equal(h.messages().length, count);
});

test("branching, reload and new sessions use native history without an extension journal", () => {
  const h = harness();
  const fork = h.manager.appendMessage({ role: "user", content: "fork point", timestamp: 1 });
  h.updates.set("runtime", { content: "Auto on abandoned branch" });
  h.finish();
  h.manager.branch(fork);
  h.updates.set("runtime", { content: "Guarded on current branch" });
  h.finish();
  assert.deepEqual(h.messages().map((m: any) => m.content), ["fork point", "Guarded on current branch"]);

  const restored = harness(SessionManager.inMemory("/workspace", undefined, [h.manager.getHeader()!, ...h.manager.getEntries()]));
  restored.updates.set("runtime", { content: "Guarded on current branch" });
  const before = restored.messages();
  restored.finish();
  assert.deepEqual(restored.messages(), before, "reload must not re-render existing context");
  restored.manager.newSession();
  restored.start("new task");
  assert.deepEqual(restored.messages().map((m: any) => m.content), ["new task", "Guarded on current branch"]);
});

test("compaction drops old native messages and allows a current snapshot to be appended", () => {
  const h = harness();
  h.updates.set("requirements", { content: "Current contract" });
  h.start("original task");
  h.manager.appendCompaction("Compacted task", null, 100);
  h.finish();
  const messages = h.messages();
  assert.equal(messages.filter((m: any) => m.content === "Current contract").length, 1);
  assert.equal(messages.some((m: any) => m.content === "original task"), false);
  assert.equal(h.manager.getEntries().filter((entry) => entry.type === "custom_message").length, 2, "original persisted entry remains in the session tree");
});

test("legacy projection records are never resurrected or stitched into new history", () => {
  const h = harness();
  h.manager.appendCustomEntry(STABLE_CONTEXT_ENTRY, { version: 1, channel: "runtime", content: "Old reconstructed directive", prefixHash: "irrelevant", sourceLength: 0 });
  h.updates.set("runtime", { content: "Current directive" });
  h.start("continue");
  assert.deepEqual(h.messages().map((m: any) => m.content), ["continue", "Current directive"]);
});

test("an intentional repeated reminder appends once per conversation boundary", () => {
  const h = harness();
  let appended = 0;
  h.updates.set("ps", { content: "Reminder", repeat: true, onAppend: () => appended++ });
  h.start("task");
  const first = h.messages();
  h.finish();
  assert.deepEqual(h.messages().slice(0, first.length), first);
  assert.equal(appended, 2);
  assert.equal(h.messages().filter((m: any) => m.content === "Reminder").length, 2);
});
