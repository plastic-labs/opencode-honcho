# Changelog

## Unreleased

### Added

- `skipSubagents` setting in `hosts.opencode` or a project's `.honcho/config.json` leaves subagent sessions out of Honcho: their messages are not saved or imported and `honcho_*` tools are disabled there. Defaults to `false`, keeping the labeled behavior from 0.3.1. A project's `true` or `false` overrides the global value.

## 0.3.1

### Changed

- Subagent sessions are saved and imported instead of skipped. Their prompts, written by the parent agent, carry `subagent: true` and `parent_session_id`, and the first one `handoff: true`, the keys claude-honcho and codex-honcho use.
- `/honcho:login` uses only the `opencode-honcho` OAuth client; the `honcho-cli` fallback is gone.

### Added

- A project's `.honcho/config.json`, the file claude-honcho and codex-honcho read, sets that project's workspace, peers, server and key, shares one session across its chats (`sessionName`, or `sessionStrategy` `per-repo` / `per-directory`), and can turn memory (`enabled`) or saving (`saveMessages`) off there. A file git tracks can't set the server or key, so a cloned repository can't redirect memory. `/honcho:import` sends each transcript where its project says.
- `hosts.opencode.sessionStrategy` (`per-repo` or `per-directory`) shares sessions outside such projects.
- A toast at launch says when memory is off: not signed in, sign-in expired, or only the Honcho CLI signed in.
- `/honcho:status` and `honcho_status` link to the session: app.honcho.dev on Honcho Cloud, `dashboardUrl` on a self-hosted server.

### Fixed

- Upgrading from 0.2.1 logs why a capitalised workspace or `aiPeer` became lowercase (0.2.1 sent it that way, so memory stays where it is) instead of changing it silently (#64).
- `/honcho:import` on OpenCode 1.x no longer saves compaction summaries as assistant replies.

## 0.3.0

Breaking: settings move into `hosts.opencode`, and per-turn recall and the `HONCHO_*` shell variables are gone (below).

- Settings live only in `hosts.opencode` (`apiKey` or a `/honcho:login` sign-in, `peerName`, `workspace`, `aiPeer`, `baseUrl`); on first start, older configs get the key, server, workspace and peer the old version used written there, so memory stays under the same `user-<peerName>` peer. `recallMode`, `observationMode`, `sessionStrategy`, `removeUserPrefix` and `agentObserveMe` are gone.
- One Honcho session per OpenCode session, joined to the repository and host scopes when created. Every user and assistant message is saved (long ones split into parts); slash commands (including their expansions on 2.x), goal and scheduled prompts, subagent prompts and tool summaries are not.
- Memory is injected once per session (directives and your peer card); `honcho_chat` takes `scope`, `workspace` and `reasoning_level`. Per-turn recall, automatic conclusions and the `HONCHO_*` shell variables are removed.

- `honcho_set_config` no longer accepts `baseUrl`: the model could otherwise point the saved or env credential at another server. Change the server with `/honcho:setup` or `/honcho:config`.
- `HONCHO_WORKSPACE_ID` still sets the workspace, with 0.2.1's precedence: `HONCHO_WORKSPACE` wins, then `HONCHO_WORKSPACE_ID`, then `hosts.opencode.workspace`. It is never written to the file, so a value set for one project stays in that project. While it is in effect, a warning in the log and a line in `/honcho:status` name its new name, `HONCHO_WORKSPACE`. `HONCHO_URL`, the Honcho SDK's own name, still works alongside `HONCHO_BASE_URL`.

### Fixed

- `/honcho:import` no longer saves a message twice. Import writes to the same Honcho session as live capture, so it now skips any message Honcho already holds, matched by OpenCode message id (live capture stores it too): a chat captured live, or imported and then continued, uploads only what's new. A session with messages saved by an older version (no id) is left alone unless `force` is set.
- A `hosts.opencode` block written by hand as the README shows (with `peerName` or `baseUrl`, no `schemaVersion`) is taken as written. It used to be re-read the way 0.2.1 read the file, which turned `peerName` into `user-user` and dropped `baseUrl`, sending a self-hosted user's key to Honcho Cloud.
- Long messages split into parts keep the whitespace at each split, so the parts rejoin to the original text exactly. Imported transcripts are split the same way.
- Imported sessions join the repository and host scopes, as live sessions do, when Honcho doesn't have them yet.
- OpenCode 2.x: a session whose lookup fails is not treated as a top-level session. Nothing is saved or injected for it until a lookup succeeds, so a subagent's prompts are never saved as the user's and it never gets the peer card. The context hook now classifies a session before it adds the peer card.
- OpenCode 2.x: matching a prompt against custom command templates no longer backtracks; a template with adjacent placeholders (`$1$2$3`) can't stall a long prompt. JSONC trailing commas are removed only outside strings, so a template containing `,}` is matched as written.
- Closing the sign-in dialog while the last token request is in flight no longer saves the grant.
- The `OPENCODE_HONCHO_TRACE_EVENTS` log records a prompt's length, not its text.
- A prompt is skipped as generated only when its `metadata.source` is one OpenCode or a plugin uses for generated prompts (`goal`, `command`, `mcp`, `skill`) or it carries `metadata.schedule`. Any other source used to drop the prompt, so a tagged typed prompt would have stopped being saved.
- A finished session's saved assistant-message ids are dropped with the session instead of being kept for the life of the process.

## 0.2.1

- OpenCode 2.x: act only on sessions that belong to the plugin instance's location. OpenCode 2 runs one plugin instance per location but its event stream is server-wide, so with several directories open each assistant reply was hydrated and captured once per directory and landed in every per-directory Honcho session. Events without a location (`session.execution.*`) follow the directory recorded for their session (#55).
- OpenCode 2.x: flush the assistant reply before `opencode run --standalone` exits, so one-shot runs capture the assistant message (#54, fixes #49).
- Honor `endpoint.baseUrl` from shared configs written by other Honcho integrations. `baseUrl` now resolves as top-level `baseUrl`, else `hosts.opencode.endpoint.baseUrl`, else `endpoint.baseUrl`, in the runtime and in the TUI status, settings, import and configured checks. Self-hosted setups no longer fall back to `https://api.honcho.dev`. `HONCHO_URL` still overrides everything (#56, fixes #48).
- Add `OPENCODE_HONCHO_CONFIG_PATH` to point the plugin at a Honcho config file outside the default location (#51).
- Stamp `source=opencode` on recorded messages (#47).
- Add npm keywords, homepage and repository metadata (#53).

## 0.2.0

- Support OpenCode 2.x (`@opencode/cli`, `@opencode/plugin` 2.0.x) alongside 1.x from one package. The `./server` and `./tui` entries default-export `{ id, server, setup }` / `{ id, tui, setup }`: 1.x calls `server()`/`tui()`, 2.x calls `setup()`. Fixes the `Plugin must export a default definition with an id and an effect or setup function` load failure (#46).
- Split the runtime into a host-agnostic core (`createHonchoCore`) with the 1.x hook map and the 2.x `setup` as thin adapters over it. Behaviour on 1.x is unchanged.
- OpenCode 2.x runtime: user turns are captured from `session.hook("prompt")`; the memory instruction, stable snapshot, and prompt-specific recall are added in `session.hook("context")`; compaction continuity in `session.hook("compaction")`; tool activity via `tool.hook("execute.after")`; `HONCHO_*` shell variables via `shell.hook("create.before")`; the seven `honcho_*` tools via `tool.transform` (zod schemas are accepted as Standard Schema). Assistant replies are assembled from `session.text.ended` and written at `session.step.ended`, with a turn-boundary flush on `session.execution.*`. `X-Honcho-Host` uses `ctx.app.version`.
- OpenCode 2.x TUI: `/honcho:setup`, `/honcho:status`, `/honcho:settings`, and `/honcho:config` use the 2.x dialog API. `/honcho:import` reads the 2.x session store through the 2.x client (all sessions, newest first, paged by cursor) and uploads the same way as on 1.x.
- Ship root `server.js` and `tui.js` shims so a local checkout or unpacked tarball loads on 2.x, which resolves plugin directories by root module rather than the `exports` map.
- `zod` is the only new runtime dependency. Both OpenCode plugin packages are type-only devDependencies (`@opencode/plugin` for the 2.x adapter, `@opencode-ai/plugin` for the 1.x one); neither is imported at runtime, so consumers install neither. Build the bundles for the Node target so they run under both the Bun and Node OpenCode runtimes. 2.x plugin logs go to stderr, never stdout (the server may use stdout as its RPC transport).

## 0.1.4

- Inject memory through OpenCode hooks. The system prompt always carries the Honcho memory instruction; with `recallMode` `hybrid` or `context`, a stable memory snapshot is added once per session and prompt-specific recall is retrieved for user turns, then appended when new (unchanged blocks are deduplicated within the session). `tools` injects the instruction only. Recalled memory is presented as untrusted reference data.
- Record significant tool activity (shell commands, file edits, delegated tasks) to Honcho via `tool.execute.after`. Read-only and trivial calls are skipped; shell arguments that may carry credentials are redacted down to the executable name.
- Ship a `honcho-memory` skill and install it to `~/.config/opencode/skills/honcho-memory` (or `$OPENCODE_CONFIG_DIR/skills/honcho-memory`) on session start and after setup. An unchanged file is left untouched.
- Every Honcho request carries `X-Honcho-Host` (OpenCode version and platform), `X-Honcho-Plugin` (plugin version), and `X-Honcho-Agent-Model` (the session's current `providerID/modelID`) headers via `@honcho-ai/harness-plugin-core`, so server-side telemetry can attribute traffic to the plugin, host harness, and agent model. `honcho_status` reports the identity being sent.
- Update `@honcho-ai/sdk` to 2.4.0.
- Honor `hosts.opencode.apiKey` as an override of the root `apiKey`. Setup preserves a host-scoped key instead of copying or dropping it.
- Add `hosts.opencode.observationMode`. New installs default to `unified`; configs that omit the field stay `directional`. `honcho_chat`, `honcho_create_conclusion`, and targeted prompt recall follow the mode.
- Prompt on upgrade (`/honcho:setup`, `/honcho:status`, `/honcho:config`, and TUI launch) to keep directional or switch to unified, and suggest `/honcho:import` after switching so local history can be reingested.
- Add `/honcho:import` to preview/import local OpenCode SQLite transcripts into Honcho, including after switching to unified. Import and live capture trust OpenCode's `ignored` parts and do not drop messages that start with `/`.
- Add `hosts.opencode.agentObserveMe` (default `false`). Set `true` to opt into self-observation / peer-card derivation on the root agent peer.

## 0.1.3

- Add `hosts.opencode.removeUserPrefix` to control how the user peer id is derived. New installs use the bare `<peerName>` peer, while existing installs default to the legacy `user-<peerName>` peer so previously accumulated memory is never orphaned on upgrade.
- Enforce distinct user and agent peer ids to prevent collisions that would split memory across peers.
- Refactoring and cleanup work.

## 0.1.2

- Allow self-hosted and localhost Honcho setups to run without a Honcho API key.
- Inject Honcho memory when OpenCode calls the system hook without prompt text, including stable no-prompt context refreshes.
- Make the install command safe to re-run for updates by replacing stale Honcho `.tgz` and versioned plugin entries while preserving plugin options.
- Switch installation and update instructions to OpenCode's native `opencode plugin` command.

## 0.1.1

- Align Honcho runtime with shared config.
- Slash command clean-up.

## 0.1.0

- Initial standalone OpenCode Honcho plugin runtime package.
- TypeScript-native OpenCode plugin runtime built on the Honcho TypeScript SDK.
- Native OpenCode tools, prompt injection, compaction support, and multi-agent peer/session mapping.
- Shared OpenCode Honcho config at `~/.honcho/config.json`.
- Terminal/TUI surfaces clarify status vs settings, make `/honcho:setup` the primary setup path and distinguish session-message search from durable conclusion capture.
