/** Append extension context as native, durable conversation messages. */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  CustomMessageEntryDraft,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export const STABLE_CONTEXT_ENTRY = "pi-stable-context";

interface ContextUpdate {
  content?: string;
  inactiveContent?: string;
  repeat?: boolean;
  onAppend?: () => void;
}

type ContextBuilder = (
  ctx: ExtensionContext,
  messages: readonly AgentMessage[],
  prompt?: string,
  afterCompaction?: boolean,
) => ContextUpdate | undefined;

type ContextMessageDraft = Omit<CustomMessageEntryDraft, "content" | "details"> & {
  content: string;
  details: { version: 2; channel: string };
};

interface AppenderState {
  sessionId: string;
  startEvent?: object;
  compactEvent?: object;
  inAgentLoop: boolean;
  builders: Map<string, ContextBuilder>;
}

// Separately loaded extensions share only their live appenders, never a history
// journal. Compaction snapshots use one queued message even in one-at-a-time mode.
const globals = globalThis as Record<string, unknown>;
const states = (globals.__pi_context_appenders ??= new WeakMap<object, AppenderState>()) as WeakMap<object, AppenderState>;

function stateFor(ctx: ExtensionContext): AppenderState {
  const manager = ctx.sessionManager;
  const sessionId = manager.getSessionId();
  let state = states.get(manager);
  if (!state || state.sessionId !== sessionId) {
    state = { sessionId, inAgentLoop: false, builders: new Map() };
    states.set(manager, state);
  }
  return state;
}

function channelContent(message: AgentMessage, channel: string): string | undefined {
  if (message.role !== "custom" || message.customType !== STABLE_CONTEXT_ENTRY) return;
  const details = message.details as { channel?: string; channels?: string[] } | undefined;
  if (details?.channel === channel && typeof message.content === "string") return message.content;
  const index = details?.channels?.indexOf(channel) ?? -1;
  const part = index >= 0 && Array.isArray(message.content) ? message.content[index] : undefined;
  return part?.type === "text" ? part.text : undefined;
}

function nextMessage(
  messages: readonly AgentMessage[],
  channel: string,
  update: ContextUpdate | undefined,
): ContextMessageDraft | undefined {
  if (!update) return;
  let previous: string | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    previous = channelContent(messages[index], channel);
    if (previous !== undefined) break;
  }
  const content = update.content ?? (previous !== undefined ? update.inactiveContent : undefined);
  if (content === undefined || (!update.repeat && previous === content)) return;
  update.onAppend?.();
  return {
    type: "custom_message", customType: STABLE_CONTEXT_ENTRY, display: false,
    content, details: { version: 2, channel },
  };
}

/**
 * Pi persists before_agent_start messages and commits turn_end drafts after all
 * tool results. The SDK owns their order, reload, branching and compaction.
 * We only decide whether to append one new message; no context transform, hash
 * journal or reconstruction of previously sent text participates in a request.
 */
export function registerContextAppender(pi: ExtensionAPI, channel: string, build: ContextBuilder): void {
  const bind = (ctx: ExtensionContext) => {
    const state = stateFor(ctx);
    state.builders.set(channel, build);
    return state;
  };
  pi.on("session_start", (event, ctx) => {
    const state = stateFor(ctx);
    if (state.startEvent !== event) {
      state.builders.clear();
      state.startEvent = event;
    }
    bind(ctx);
  });
  pi.on("agent_start", (_event, ctx) => { bind(ctx).inAgentLoop = true; });
  pi.on("agent_end", (_event, ctx) => { bind(ctx).inAgentLoop = false; });

  pi.on("before_agent_start", (event, ctx) => {
    bind(ctx);
    const messages = ctx.sessionManager.buildSessionProjection().messages;
    const prompt = "prompt" in event ? event.prompt : undefined;
    const draft = nextMessage(messages, channel, build(ctx, messages, prompt));
    if (!draft) return;
    const { type: _type, ...message } = draft;
    return { message };
  });

  pi.on("turn_end", (event, ctx) => {
    bind(ctx);
    const messages = event.context.contextMessages;
    const draft = nextMessage(messages, channel, build(ctx, messages));
    if (draft) return { entries: [...event.entries, draft] };
    // Never force a provider request just to deliver a runtime reminder.
  });

  pi.on("session_compact", (event, ctx) => {
    const state = bind(ctx);
    if (state.compactEvent === event) return;
    state.compactEvent = event;
    const messages = ctx.sessionManager.buildSessionProjection().messages;
    const drafts = [...state.builders].flatMap(([name, builder]) => {
      const draft = nextMessage(messages, name, builder(ctx, messages, undefined, true));
      return draft ? [draft] : [];
    });
    if (drafts.length === 0) return;
    pi.sendMessage({
      customType: STABLE_CONTEXT_ENTRY, display: false,
      content: drafts.map((draft) => ({ type: "text", text: draft.content })),
      details: { version: 2, channels: drafts.map((draft) => draft.details.channel) },
    }, state.inAgentLoop || event.willRetry ? { deliverAs: "steer" } : { triggerTurn: false });
    // A running loop picks up the single snapshot before its next request. An
    // idle/post-run compaction persists it quietly without starting another turn.
  });
}
