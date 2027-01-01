# Personal Fork Feature Inventory

Active personal capabilities maintained on top of upstream `getpaseo/paseo` (`v0.23.2`, commit `c5fe6c9d1b3555a069217630cb24a47bd1f29877`).
Every single-parent commit after the pinned upstream base carries one or more `Private-Feature:` trailers matching the headings below so `scripts/personal/history-audit.mjs` and `scripts/personal/verify-private-wiring.mjs` can track capability retention across upstream upgrades.

## Product & Host Capabilities

### provider-usage

- Capability ID: `provider-usage`
- Exposes compact provider usage and quota summaries across local and connected remote hosts.

### model-preferences

- Capability ID: `model-preferences`
- Retains personal model and provider option preferences across composer drafts and agent creation.

### schedule-responses

- Capability ID: `schedule-responses`
- Projects structured schedule run logs (`projectScheduleLogs`) for the `schedule_logs` MCP tool and CLI.

### schedule-thinking

- Capability ID: `schedule-thinking`
- Supports explicit thinking-level options on schedules and clears stale thinking presets when switching models without inheriting the caller model.

### schedule-agent-settings

- Capability ID: `schedule-agent-settings`
- Supports `inheritCallerSettings`, `mode`, and explicit `features` overrides when creating or updating scheduled runs.

### agent-auto-title

- Capability ID: `agent-auto-title`
- Generates default agent and workspace titles asynchronously without overwriting user-edited titles (`setTitleIfUnchanged`).

### mcp-orchestration-ergonomics

- Capability ID: `mcp-orchestration-ergonomics`
- Supports bounded `agentIds` pagination and legacy unbound agent inclusion in directory queries and MCP orchestration helpers.

### connected-host-availability

- Capability ID: `connected-host-availability`
- Tracks live connected-host acceptance generations (`live?.accepted`, `generation === epoch`, `lastOnlineAt`) accurately across reconnects.

### mcp-remote-profiles

- Capability ID: `mcp-remote-profiles`
- Allows `list_profiles` and remote host operations to query connected remote daemon profiles, config, and usage reports with disconnect guards.

### mcp-remote-archive

- Capability ID: `mcp-remote-archive`
- Supports remote agent archival across connected hosts.

### mcp-pure-unarchive

- Capability ID: `mcp-pure-unarchive`
- Provides a dedicated `unarchive_agent` lifecycle command and client/MCP RPC without spawning a new turn.

### revision-downloads

- Capability ID: `revision-downloads`
- Adds revision-scoped `file_download_token_request` / `file_download_token_response` download flows (`DownloadFlow`) for reliable client file retrieval.

### codex-archived-import

- Capability ID: `codex-archived-import`
- Imports both active and archived Codex thread windows (`[false, true]`) with archived state preserved.

### codex-mcp-approval

- Capability ID: `codex-mcp-approval`
- Enforces user-only Codex MCP persistence approvals (`mcp_persist_session`, `mcp_persist_always`) and blocks delegated agents from granting persistence beyond a single request.

### codex-context-window

- Capability ID: `codex-context-window`
- Supports configurable Codex context window selection (`contextWindowConfig`) and exposes context-window meter/details in the app UI.

### workspace-tab-width

- Capability ID: `workspace-tab-width`
- Keeps tiered desktop workspace tab widths and compact layout behavior.

### windows-acp-path-preview

- Capability ID: `windows-acp-path-preview`
- Normalizes leading-slash Windows drive paths (`/C:/...`, `/D:/...`) from ACP tool calls on `win32` and keeps historical tool cards and subdirectory-scoped file links opening cleanly without weakening server workspace boundary checks.

## Packaging, Identity & Cloud Release

### personal-identity

- Capability ID: `personal-identity`
- Keeps personal build identity isolated from upstream auto-updaters (`isPersonalBuild`, lazy `auto-updater` import, `packages/app/app.config.js` `sh.paseo.personal`, and `packages/desktop/electron-builder.personal.cjs` targeting `yinaoxiong/paseo`).

### portable-builds

- Capability ID: `portable-builds`
- Produces reproducible personal npm packages (`@yinaoxiong/paseo-*`), Windows NSIS + Scoop ZIP archives, macOS ARM64 ad-hoc signed bundles, and Android ARM64 APKs from committed inputs.

### upstream-migration

- Capability ID: `upstream-migration`
- Tracks upstream base upgrades, workspace version alignment, lockfile/Nix pin updates, and backward-compatible SQLite store schema repairs (such as repairing missing `author_json` in legacy v2 queues).

### cloud-ci-release

- Capability ID: `cloud-ci-release`
- Runs multi-OS CI (`personal-ci.yml`) and two-phase protected release builds (`personal-release.yml`) on GitHub Actions with minimal workflow permissions, zero secrets in build/dry-run jobs, and Environment-gated publishing.
