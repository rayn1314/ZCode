# ZCode

<div align="center">
  <img src="public/logo/icons/1024x1024.png" alt="ZCode" width="128" height="128" />
</div>
<p align="center">
  <a href="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=47ag983c-8fcb-4d6d-814b-5395193a712c&amp;qr_code=true">Feishu community</a> ·
  <a href="https://discord.gg/z9aBcQXZQ3">Discord</a>
</p>
<p align="center">
  <a href="README.md">简体中文</a> | English
</p>

ZCode is an AI coding workspace with desktop, browser, and terminal interfaces. This repository contains the clients, backend services, shared UI, and Agent CLI and runtime source code.

## Enhancements over Upstream

This repository builds on upstream [zai-org/ZCode](https://github.com/zai-org/ZCode) with continuous enhancements. Highlights are listed below; see `git log origin/main..main` for the full history.

### New features

- **Configurable context compaction**: a dedicated "Context Compaction" settings section with four switches — safety-margin threshold, partial compaction, turn-end compaction (independent threshold), and pre-compaction on model downgrade — all off by default; the context capacity panel gains a manual compaction entry.
- **Auto-continue after announcing next steps**: when the agent states what it will do next but stops without calling any tools, the runtime appends a hidden reminder that makes it carry on; the five keyword lists used to decide this are viewable and editable in settings (the defaults were back-tested on real conversations and the UI advises leaving them alone), the switch is on by default, it nudges at most once per turn, and it does not apply to subagents.
- **Inspectable compaction summary + fork at current state**: the compaction marker on the timeline becomes an expandable summary block that lazily loads the persisted structured summary by ref (collapsed by default; no request until expanded); once the context has been compacted, the message-row fork button turns into a two-item menu — "Fork at current state" copies the **context currently visible to the model** (starting at the last compaction boundary), while "Fork by replaying this turn" is the one that replays pre-compaction history.
- **Extended hook framework**: events expanded to 17 with a single source of truth, full-chain wiring for PreCompact (blockable), PostCompact (with failure outcome), SubagentStart, SubagentStop, SessionEnd and more, `http` and `mcp_tool` handler types with a security model, plus plugin samples; subagent sessions run tool-level hooks the same way as the main session.
- **Subagents as first-class sessions**: subagent sessions become full session records — launch specs persisted, identity reclaimed on cold recovery, shutdown cascades down the agent tree; input surfaces gated by role policy (restricted sessions disable input); the left pane gains a per-parent subagent block with a running-count badge.
- **Cross-session messaging**: agents return a handle immediately on background dispatch with per-call model selection; message delivery spans CLI and Host with normal/guide/immediate tiers and queue promotion, anti-loop protection, and recovery across restarts.
- **Multi-agent runtime governance**: background subagents get an activity watchdog (stuck agents auto-fail instead of pinning the parent session forever) and a process-level FIFO seat gate for the concurrency cap (default 10, configurable; excess dispatch queues without errors); command admission gains an execution-timeout fallback (hung commands settle within 60s), and WebSocket send paths honor backpressure so slow consumers no longer balloon server memory.
- **Open-source Computer Use**: replaces the closed-source Computer Use with open-computer-use (bridging adapter layer implemented: tool-name mapping, parameter whitelisting, response parsing, and semantic local rejections; preset MCP config + a "computer control" skill; the self-built app launcher injects `ZCODE_CUA_BRIDGE_ENABLE=1` to enable it).
- **Multiple API Key presets**: store several keys per provider with custom names and switch via a dropdown in settings; switching reuses the same autosave path as editing the key manually.
- **Usage ledger**: the usage statistics page now includes a more comprehensive usage ledger, displaying call counts, cache reads, outputs, estimated costs, and more, with various filtering methods; session details appear as a collapsible parent-child tree where each row rolls up its own usage plus all descendants, fork branches are detached so source sessions are never double-billed, and hierarchy keys combine source + session id across data roots; manual price-basis sync and a paginated model × provider breakdown are also available; the trend chart gains an hourly "Speed" view plotting average latency and first-token delay over time, with history browsable through the unified range selector.
- **Per-provider rate limiting**: configure a per-minute request cap per provider to avoid quota-type 429s at the source.
- **Identity-scoped data**: client data roots and app identity are isolated per product identity (including remote injection and remote identity merging), with per-domain migration from another identity, so two clients no longer share and corrupt one data root.
- **Task panel and goal deadlines**: a new workspace-level Tasks view spanning projects for listing, creating, editing, pausing, resuming, and clearing the persistent goals attached to sessions; goals accept a wall-clock deadline — one warning and a converge nudge fire before it, the runtime grants one final wrap-up turn when it is reached and then stops hard, and the stop reason (deadline vs. budget) is visible in the goal state; new goals can be saved without starting ("Save") or saved and run immediately ("Save and run").
- **Workflow and task enhancements**: manual workflow start supports pre-selecting the session and subagent model; settings gain an "archive old tasks now" button; the resource manager gains a session-mailbox cleanup category with per-category size display and one-click cleanup.
- **Model fetching**: provider cards in settings can pull available models from the provider API in bulk and add them to the model list with one click, avoiding manual model-name typos.
- **Tool call observability**: tool call cards show read ranges (file line ranges, pagination) and truncation-kind badges, making partial reads obvious at a glance.
- **Project row actions**: sidebar project rows support one-click path copy; the project overflow menu gains "mark all as read" so unread session counts no longer require expanding every entry.
- **Remote update reuses uploaded archives**: when a remote server update fails and is retried, the remote sha256 is compared against the current release before uploading — a cache hit skips the full 90 MB upload; archives are content-addressed in a remote cache directory with the 3 most recent kept by mtime, so remote disk usage stays bounded; hosts without checksum tooling fall back to a normal upload without blocking the update.
- **Task automation**: run sessions on a schedule from the settings page — one-shot tasks and interval/calendar recurrence rules, custom start times and end conditions (run at most N times / until a date), with optional catch-up for missed slots; automations can target remote projects, and the list follows the current workspace (current project / all projects toggle) while showing each task's owning project; the protocol carries structured scheduleRule / endAt / modelSelection / mode with a single scheduling authority.

### Refactoring and engineering governance

- Event roster moved to a single source in `@zcode/shared` and derived at every consumption site; subagent startup disk parsing extracted for reuse.
- Commit gates adopt oxfmt formatting and static checks, pinning newline and formatting contracts.
- Dependency upgrades (axios / undici / form-data / ws / nanoid) fix known network-layer and runtime vulnerabilities.
- Background task waiting switched from busy polling to terminal-state event waiting (shared ticker that stops when idle).

### Fixes (selected)

- Scroll jump on first upward scroll after session switch; false empty-completion detection; AskUserQuestion answers written back to the tool row.
- Click-through when overlays overlap the title-bar drag region; side chats no longer continue the parent task and recognize quoted references.
- Log export no longer bundles crash dumps and the task index database; uncaught main-process exceptions are recorded with a local fallback.
- Subagent authorization aligned with the main agent and auto-rejected on timeout; remote-workspace subagent input surfaces unified; cross-session messaging failures become visible when the target session is missing; plugin marketplace parsing accepts `userConfig` `options`.
- Self-built app remote-update credential paths are derived through one identity-suffix-aware source (same derivation as the core data directory), fixing the case where prepare landed in the official data root and the update rolled back because credentials could not be found after startup.
- DeepSeek reasoning replay is declared per the official rules, fixing repetitive circular thinking and 400s on tool-calling turns; transient relay business errors (retry windows, gateway concurrency, upstream stream read errors, etc.) are correctly classified as retryable instead of ending the whole turn on one blip; session titles are no longer polluted by the first line of the answer; stale running task states left by crashes converge, and running sessions show a spinner instead of a stale unread dot.

## Updates

- **2026-11-23**: Updated to ZCode v4.0.0.
- 2026-11-12: Updated to ZCode v3.18.2.
- 2026-11-12: Updated to ZCode v3.18.1.
- 2026-11-11: Updated to ZCode v3.18.0.
- 2026-11-03: Updated to ZCode v3.17.2.
- 2026-10-30: Updated to ZCode v3.17.1.
- 2026-10-29: Updated to ZCode v3.17.0.
- 2026-10-19: Updated to ZCode v3.16.2.
- 2026-10-16: Updated to ZCode v3.16.1.
- 2026-10-16: Updated to ZCode v3.15.4.
- 2026-10-10: Updated to ZCode v3.15.1.
- 2026-9-23: Updated to ZCode v3.14.3.

## Setup

Install Git, Node.js **24.14.0**, and pnpm **10.33.2**. [mise.toml](mise.toml) is the source of truth for tool versions. Run all development and packaging commands below from the repository root.

```bash
pnpm bootstrap
```

`pnpm bootstrap` installs workspace dependencies, prepares local desktop runtime assets, and runs `build:bootstrap`.

The Agent CLI and runtime source code lives in [apps/zcode-cli/](apps/zcode-cli/) as a regular directory included when you clone this repository. No separate checkout or Git submodule initialization is required.

Additional setup and build commands:

| Command                        | Purpose                                                                                                                             |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install`                 | Install dependencies                                                                                                                |
| `pnpm prepare:desktop-runtime` | Prepare desktop runtime assets, including remote assets by default                                                                  |
| `pnpm prepare:remote-assets`   | Prepare remote runtime assets separately                                                                                            |
| `pnpm bootstrap:with-remote`   | Set up dependencies and local and remote assets, then build the relevant packages sequentially; skip the desktop application bundle |
| `pnpm build`                   | Recursively run each workspace package's build script, including its asset preparation steps                                        |

The default `bootstrap` skips remote asset preparation and is suitable for local desktop development. Run the corresponding preparation command when working with remote workspaces or validating remote distribution assets.

## Development and Usage

### Desktop

```bash
pnpm dev:desktop

# Use the test environment
pnpm dev:desktop:test
```

`pnpm dev:desktop` defaults to `pnpm dev:desktop:prod` and uses production service configuration. The startup script prepares local runtime assets, builds the desktop Agent, then starts Electron and source watchers.

Set `ZCODE_DATA_BASE_DIR` to use a separate development data directory. For example, on macOS / Linux:

```bash
ZCODE_DATA_BASE_DIR="$HOME/.zcode-dev-home" pnpm dev:desktop:test
```

### Web Development

Use development mode when editing Web or backend source code:

```bash
pnpm dev:web

# Set the backend workspace (macOS / Linux)
ZCODE_SERVER_WORKSPACE=/path/to/project pnpm dev:web
```

This starts both the Web development server (default: `http://localhost:5173`) and the backend (default: `http://localhost:3030`). Open the Web development server in your browser. `/ws` and general `/api` requests are proxied to the local backend; `/api/v1/oauth/token` is proxied separately to the configured product service.

After changing Agent source code, run `pnpm --filter @zcode/cli... build` and restart the service. To validate the complete distribution, extract and run it as described under Packaging → ZCode CLI distribution below.

### ZCode CLI distribution

The command-line distribution includes the TUI, Web client, and Agent behind one `zcode` command. With no arguments it starts the TUI; a leading `--web` starts Web mode; all other arguments go to the existing Agent CLI. Both modes run locally without Electron.

```bash
# Start the terminal UI by default
zcode

# Start the Web interface
zcode --web

# Set the project and port without opening a browser automatically
zcode --web --workspace /path/to/project --port 3030 --no-open

# Show CLI or Web options
zcode --help
zcode --web --help
```

In Web mode, it uses the current directory as the workspace, listens on `127.0.0.1` without token authentication by default, selects an available port, and opens a browser. Use the URL printed in the terminal and press `Ctrl+C` to stop the service. For LAN access, use `--host 0.0.0.0`; listening on a non-local address generates an access token by default. Use the token-bearing URL printed in the terminal. Set a token with `--token`, or disable token authentication with `--no-token`.

When starting the general Web service's HTTP entry directly, configure API/WebSocket authentication with `ZCODE_SERVER_AUTH_TOKEN`. When creating the service programmatically, use the `authToken` option.

See Packaging below for build instructions. `pnpm build:zcode` only creates the distribution; it does not replace an existing `zcode` on `PATH`. If the command still points to an older installation or another checkout, check it with `command -v zcode` on macOS / Linux or `where.exe zcode` on Windows.

### CLI Source Development

See the [CLI usage guide (Chinese)](apps/zcode-cli/docs/usage/README.md) for model configuration, non-interactive runs, tools and extensions, batch evaluation, and trajectory capture.

Use the source entry when developing the TUI or Agent:

```bash
pnpm --filter @zcode/cli dev --help
pnpm --filter @zcode/cli dev

# Build the CLI and its workspace dependencies
pnpm --filter @zcode/cli... build
node apps/zcode-cli/packages/cli/dist/zcode.cjs --help
```

This entry runs the Agent CLI directly and does not handle the distribution's `--web` switch. Use `pnpm dev:web` for Web development, or the extracted `bin/zcode.mjs` shown below to test the unified command.

### UI Plugin development

See the [UI Plugin guide](UI_PLUGIN.en.md) for the Excalidraw workflow, supported APIs, plugin installation and updates, and host debugging.

**Plugin PRs in `zcode-plugins` must declare whether they affect a UI Plugin and list the plugin names in the PR template.** See the [required plugin-type declaration](UI_PLUGIN.en.md#declare-the-plugin-type-in-pull-requests).

## Configuration

The root [.env.example](.env.example) provides sample service URLs and build configuration. Copy it to `.env` as needed and place local overrides in `.env.local`. Select the Desktop development environment with `dev:desktop:test` or `dev:desktop:prod`.

| Setting                              | Purpose                                                                                 |
| ------------------------------------ | --------------------------------------------------------------------------------------- |
| `ZCODE_DATA_BASE_DIR`                | Base directory for application data, stored under its `.zcode/` subdirectory            |
| `ZCODE_SERVER_WORKSPACE`             | Workspace path for the Web backend                                                      |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` | Path to a local provider configuration file; uses the built-in configuration when unset |
| `ZCODE_DIST_BASE_URL`                | Download base URL used by the CLI distribution installer                                |

Runtime variables can be set explicitly in the environment of the startup command. See [config/README.md](config/README.md) for the default configuration shipped with the client.

## Packaging

See [third-party/README.md](third-party/README.md) for notice generation, distribution checks, and where the notices are included in each distribution.

### Desktop

```bash
pnpm bundle:desktop

# Set the target platform and CPU architecture
pnpm bundle:desktop -- --os win --arch x64

pnpm bundle:desktop -- --help
```

The default target is macOS arm64, and the default output directory is `packages/desktop/dist/`. `--os` accepts `mac`, `win`, or `linux`; `--arch` accepts `x64` or `arm64`. Packaging and signing require the tools and configuration for the target platform.

### Self-built app (fork artifact, Windows)

Build the "ZCode Rayn" self-built client from this fork: a separate product name / AppId / data root (`~/.zcode-rayn`), installed and running side by side with the official client.

**Follow-along version — two commands, that's all**

First time, build:

```bash
pnpm package:desktop
```

When it finishes it prints the output path and **automatically creates** the "ZCode Rayn" shortcut in the Start Menu and on the Desktop. Double-click to launch — local sessions and WSL/SSH remote control both work.

Later, to update the self-built app after code changes:

```bash
# 1. Quit the running self-built app first: right-click the tray icon → Exit
#    (closing the window only hides it to the tray)
# 2. Rebuild:
pnpm package:desktop
# 3. Double-click the "ZCode Rayn" shortcut again
```

The shortcut points at the repo-level launcher and always resolves to the latest build output, so shortcuts never need reinstalling after a rebuild.

**Details and switches**

- To skip automatic shortcut creation, set `ZCODE_SKIP_SHORTCUTS=1`; create them manually by pointing a shortcut at `wscript //nologo <repo>\packages\desktop\scripts\launch-packaged-app.vbs`.
- Why not shortcut the exe directly: the self-built app needs `ZCODE_REMOTE_ASSET_LOCAL_DIR` pointing at this repo's `packages/desktop/mock-cdn` when connecting to WSL/SSH. Without it the app falls back to the official CDN, whose bundles do not recognize fork-only protocol fields, so the first remote sync fails. The launcher injects that variable, along with `ZCODE_CUA_BRIDGE_ENABLE=1` to enable the open-source Computer Use bridge.
- `pnpm package:desktop` runs, in order: bootstrap (install dependencies + build packages) → remote assets (for WSL/SSH deployment) → electron-builder packaging + exe version-info backfill. Output lands in `packages/desktop/dist/win-unpacked/` (unpacked, no registry writes). Before packing it refreshes the agent-bundle staging and checks that no process is holding the output directory, so a complete package is produced regardless of step order.
- Identity defaults (product name / AppId / preview flavor / backend environment) live in `scripts/fork-build-env.mjs` and can each be overridden by the same-named environment variable. The identity suffix is baked in at build time, so the whole chain shares this one set of defaults.
- Packaging works without a Visual Studio C++ toolset: source builds of the Windows native tools (runtime host, native search) accept `ZCODE_WINDOWS_CXX` to select a compiler and build via Ninja + MinGW; `fork-build-env.mjs` ships a default of `g++` (provided by Strawberry Perl already on PATH). Without the variable the build falls back to the VS generator (which requires a local VS environment that CMake recognizes).
- Dev mode (source changes apply immediately) must be started with the same identity environment variables; see the defaults in `scripts/fork-build-env.mjs`. Dev mode and the packaged app share one data root, so avoid running both at once.

### ZCode CLI distribution

Run `pnpm build:zcode` to build the CLI/TUI, backend, and Web client, collect the TUI native libraries, workers, and runtime dependencies, then assemble the distribution. Running the distribution still requires Node.js; use the version specified in `mise.toml`.

Before packaging, set the download base URL with `ZCODE_DIST_BASE_URL` in `.env`, `.env.local`, or the process environment, or pass it through `--base-url`. The URL below is a placeholder; replace it with your hosting URL when publishing:

```bash
pnpm build:zcode --base-url https://downloads.example.com/zcode/

# When ZCODE_DIST_BASE_URL is already configured
pnpm build:zcode

# Repackage existing Agent, backend, and Web build outputs
pnpm build:zcode --skip-build

# Show options for the version, output directory, and more
pnpm build:zcode --help
```

The version defaults to the root `package.json` version. Output is written to `dist/zcode/`:

- `releases/<version>/zcode-<version>.tar.gz`: runtime package.
- `releases/<version>/sha256.txt`: checksum file.
- `latest.json` and `install.sh`: version index and installer.

Upload the entire directory to the configured download base URL. The installer downloads the runtime package from that URL, installs it to `~/.zcode/runtime` by default, and creates the `zcode` command in `~/.local/bin`. Override these directories with `ZCODE_DIST_HOME` and `ZCODE_DIST_BIN_DIR`, respectively.

Existing Lite users should switch to the new build command, environment variables, and installer. Installation does not remove old Lite directories or migrate/delete session data.

To test a packaged build locally, extract and run it directly without uploading or installing it:

```bash
zcode_version=$(node -p "require('./dist/zcode/latest.json').version")
mkdir -p dist/zcode/debug
tar -xzf "dist/zcode/releases/$zcode_version/zcode-$zcode_version.tar.gz" \
  -C dist/zcode/debug
# Start the TUI by default
node dist/zcode/debug/zcode/bin/zcode.mjs

# Start Web mode
node dist/zcode/debug/zcode/bin/zcode.mjs --web \
  --workspace "$PWD" --port 3030 --no-open
```

Open `http://127.0.0.1:3030` to validate the complete flow, with one backend serving the Web pages and running the Agent. The port must be available; if `pnpm dev:web` is already running, choose another `--port`.

## Repository Structure

| Directory                                            | Responsibility                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `packages/desktop`                                   | Electron Main, Host, Renderer, and desktop packaging                                    |
| `packages/web`                                       | Web client                                                                              |
| `packages/server`                                    | HTTP / WebSocket services and remote connections                                        |
| `packages/zcode-server-cli`                          | Standalone server startup and process management                                        |
| `packages/ui`                                        | Shared React components, hooks, and Zustand state                                       |
| `packages/services`                                  | Business services and persistence                                                       |
| `packages/shared`, `packages/rpc`, `packages/client` | Shared protocols and types, RPC framework, and Agent client SDK                         |
| `packages/provider`, `packages/provider-node`        | Common provider capabilities and Node implementations                                   |
| `apps/zcode-cli`                                     | Agent CLI, TUI, runtime, and tools                                                      |
| `scripts`, `config`, `third-party`                   | Build and maintenance scripts, built-in configuration, and third-party notice materials |

## Project Notice

See [NOTICE.md](NOTICE.md) for feature and promotion scope, maintenance policy, execution and data risks, licensing, and third-party copyright information.
