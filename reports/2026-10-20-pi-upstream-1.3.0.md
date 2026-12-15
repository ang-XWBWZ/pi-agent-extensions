# Pi upstream source baseline: v1.3.0

## Scope

Synchronize the existing official source checkout and inspect the current native
capabilities before revising the desktop UI and remote-control bridge design.
Application dependency upgrades and compatibility changes are outside this step.

## Source update

- Checkout: `/mnt/data/demo/pi-agent-extensions/pi-main`
- Remote: `https://github.com/earendil-works/pi.git`
- Previous commit: `8676a0dcd8f9f6bca78835e63c8cd31493c4154d`
- Previous coding-agent version: `0.87.1`
- Target release: `v1.3.0`
- Target commit: `71023aec1546d6d677a65669c5665c0927ce0dd0`
- Official release: <https://github.com/earendil-works/pi/releases/tag/v1.3.0>
- GitHub latest-release metadata and npm's `latest` tag both reported `1.3.0`.

The update used `git fetch --no-recurse-submodules origin tag v1.3.0`, followed
by `git merge --ff-only --no-edit --stat v1.3.0`. The checkout was clean before
the update. No local upstream patches required merging.

## Verified native capabilities and design implications

| Native capability | Evidence in the updated checkout | Implication |
| --- | --- | --- |
| SDK integration | `packages/coding-agent/src/core/sdk.ts`, `docs/sdk.md` | Use the current `CreateAgentSessionOptions`; model/auth ownership is now expressed through `ModelRuntime`. The old desktop bridge requires a separate migration. |
| Session lifecycle | `packages/coding-agent/docs/sdk.md` | Reuse persistent `SessionManager` history and `AgentSessionRuntime` replacement flows. Rebind subscriptions and extension interactions after session replacement. |
| RPC commands and events | `packages/coding-agent/docs/rpc.md`, `docs/rpc-commands.md` | Pi already supplies subprocess JSONL control and an exported `RpcClient`. A network gateway can reuse this control boundary instead of inventing equivalent agent commands. |
| Extension UI requests | `packages/coding-agent/docs/rpc-extension-ui.md` | Select, confirm, input, editor, notifications, statuses, and text widgets already have a request/event protocol. TUI component factories, custom UI, and footers still need presentation adapters. |
| MCP, codemode, tool search | `packages/coding-agent/docs/mcp.md`, `docs/sdk.md`, `src/index.ts` | Reassess overlap with the custom MCP bridge and capability router. SDK hosts explicitly add the built-in extension factories and bind extensions; CLI defaults are not automatically equivalent to SDK defaults. |
| Run completion | `packages/coding-agent/docs/sdk.md` | Use `agent_settled` for the end of automatic continuation; `agent_end` alone is not a complete host-idle signal. |

The previous experimental `packages/client`, `packages/server`, and
`packages/protocol` trees were removed by upstream between the old checkout and
this release. They must not be treated as supported v1.3.0 integration packages.
The supported RPC boundary documented here is subprocess JSONL, not an HTTP or
WebSocket network service. Device authentication, remote transport, event replay,
and coordination between connected clients remain host-application concerns.

## Verification and untouched runtime installations

Source synchronization: **verified**. `HEAD` exactly matches `v1.3.0`,
`git diff --exit-code HEAD v1.3.0` succeeds, and the source checkout is clean.
The parent extension working-tree changes were preserved.

Installed runtime versions remain:

- Extension development dependencies: `0.87.1`
- Desktop UI dependencies: `0.75.4`
- Globally installed Pi: `1.2.0`

No dependency installation, build, runtime compatibility test, provider request,
global configuration change, or network listener was part of this source update.

## Activity record

Verification recorded at `2026-10-20T06:49:44Z`; phase `WORK / GUARDED`.
The tool was the shell executor, the persistent effect was a fast-forward of the
official source checkout, and the target was the `pi-main` path above.
