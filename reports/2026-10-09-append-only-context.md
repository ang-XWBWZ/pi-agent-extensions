# Native append-only extension context — 2026-10-09

## Outcome and scope

Runtime directives, requirements anchors, PS reminders and agent-message batches
now enter Pi's native conversation history as persistent `custom_message` entries.
This replaces the v7.1.2 hash journal and per-request history reconstruction.
Previously sent messages stay at their native positions. A changed runtime or
requirements state appends a new message; unchanged state appends none. Clearing
state adds an inactive notice. PS reminders retain their selection/repeat policy.

The five implementation files are `extensions/lib/stable-context.ts`,
`extensions/work-mode/core.ts`,
`extensions/work-mode/requirements-continuity.ts`,
`extensions/long-attention-ps.ts` and `extensions/parallel-agent.ts`.
Four regression suites and the manual live-acceptance script were updated for
native persistence. System prompt and native tool definitions retain their
existing ownership and authorization rules.

## Native lifecycle

- `before_agent_start` returns a native custom message. Pi saves it alongside the
  new user message, before the first provider request.
- `turn_end` returns a `custom_message` draft after the assistant and all tool
  results have been persisted. Earlier handlers' drafts are retained. No injected
  message can split a tool call from its results or force a reminder-only turn.
- `session_compact` restores any missing current snapshots as a single native
  message. An active tool loop or overflow retry receives it through the SDK's
  steering queue before the next request. Idle and post-run compaction persist it
  without triggering a provider request. Batching only these new snapshot blocks
  also handles the SDK's one-at-a-time queue mode without extra model turns.
- The shared weak registry contains only live, session-scoped appenders and
  lifecycle flags. It contains no historical message journal, prefix hash or
  source-length index. The SDK owns history projection, branching and compaction.
- Requirements use the newly prepared checkpoint during compaction even if another
  extension delivers the shared snapshot before the checkpoint-persistence hook.
- Runtime profiles are rendered once per distinct profile. PS counters advance
  on assistant messages, so native reminder messages cannot advance their own
  cooldown or expiry. Relevance reads native text blocks as well as string content.

## Verification

**Local implementation: verified.**

Final overall command: `npm test`, with `PI_AGENT_DATA_DIR` and
`PI_CODING_AGENT_DIR` isolated in a fresh directory under `/tmp`.

- Strict TypeScript check passed.
- Full suite: **217 passing tests** (61 parallel-agent + 156 other tests), no
  failures or skips. The cache-prefix suite contains five passing tests.
- The native `AgentSession`, extension runner, real read tool, provider registration
  and tolerant HTTP serializer execute the offline integration. Only fetch
  responses are mocked; historical injections are never manually reinserted.
- A tool call, its result, authorization/contract updates, delivered agent messages,
  PS clearing and a later user turn retain the complete preceding HTTP message
  prefix. Tools and cache key remain stable. All four channels are native session
  entries rather than non-model journal records.
- Real automatic and manual compaction paths are covered with one-at-a-time
  steering enabled. A deterministic summary is supplied through the supported
  compaction hook; summary generation itself is not a live model call. The first
  post-compaction request already contains current authorization, requirements
  and fresh file evidence. Compaction restores these without extra turns.
- Native history checks cover unchanged-state deduplication, inactive notices,
  branches, reload, new sessions, compaction and intentional reminder repetition.
- `git diff --check` passed.

Full run output: `/tmp/pi-append-context-npm-test-20261009.log`.

No paid provider request was made for this follow-up. HTTP-prefix preservation and
native persistence are verified locally; this is not a measurement of upstream
cache counters or routing behavior.

## Activation and existing sessions

The global Pi package configuration points at this development workspace. Running
instances need `/reload` or a restart to load the new handlers.

Legacy v7.1.2 non-model projection records are left in the session tree but are no
longer reconstructed into requests. The next native boundary adds the current
state. Switching an existing session from that representation may rebuild its
cache once. Subsequent requests extend native history. Compaction and intentional
branch/history changes remain legitimate changes to the cached prefix.

## Audit

Verification checkpoint: 2026-10-09T08:33:36Z, Work / Guarded.
Effects: scoped workspace implementation, tests, manual acceptance script and
reports; isolated temporary test artifacts. Early fixture/type-check failures were
corrected (bus message type, provider auth registration and assertion typing)
before the passing overall run. Native lifecycle review found and repaired the
post-compaction snapshot gap, then the expanded overall suite passed.
No user configuration edit, commit, push or release was performed in this follow-up.
