English | [简体中文](README.zh-CN.md)

# agy-chat-tools

Two independent Antigravity plugins for users who want cloud backups of local conversations or two-way chat sync across macOS, Windows, and Linux machines via `rclone`.

- `agy-chat-backup` (**v0.2.1**): one-way incremental backup, snapshot browsing, point-in-time or single-chat restore (with automatic pre-restore rollback), and Markdown export.
- `agy-chat-sync` (**v0.2.1**): multi-device two-way sync with 3-way conflict detection, step-prefix fast-forward, configurable conflict policies (`keep-winner` default archiving the loser to `sync-trash/`, `manual`, or `fork`), deletion tombstones (edit-after-delete wins), deferred staging for open chats, soft leases, and cross-OS path mapping.

Shared code lives in `shared/` and is copied into each plugin's `lib/core/` by `scripts/sync-shared.mjs`. Once installed, neither plugin depends on the other or on `node_modules/`.

## Sidebar UI

Each plugin bundles a single-file MCP App (**ui/app.html**) built with **npm run build-ui** during development. After installation, **Chat Backup** and **Chat Sync** appear in Antigravity's left sidebar and right auxiliary pane `+` menu, following the host light or dark theme automatically.

- Chat Backup covers overview metrics, snapshots and restore (with confirmation before overwriting and Markdown preview), scheduled runs with logs, and environment diagnostics.
- Chat Sync shows connected devices, offline conversation peek without restarting Antigravity, the staging queue with side-by-side conflict comparison/resolution and branch restore, Git remote auto-discovery with `pathMap` rules, schedules, and diagnostics.

## Install

Requires Node.js >= 22.5 for built-in `node:sqlite` online `backup()` (older versions fall back to the `sqlite3` CLI or `python3`).

```bash
node scripts/install.mjs
```

Install only one plugin:

```bash
node scripts/install.mjs --backup-only
node scripts/install.mjs --sync-only
```

Install locations:

- macOS / Linux: `~/.gemini/config/plugins/`
- Windows: `%USERPROFILE%\.gemini\config\plugins\`

The installer does not modify `~/.gemini/config/config.json`. To remove the plugins, run **node scripts/install.mjs --uninstall**.

## Configure rclone

Install `rclone` on each machine:

- macOS: `brew install rclone`
- Windows: `winget install Rclone.Rclone`
- Linux: install from your package manager or the official install script

Run **rclone config** and add a `drive` remote named `gdrive` (WebDAV, S3, or any `rclone` backend also works). Use separate directories for the two plugins:

- Backup: `gdrive:AGY-Chat-Backup`
- Sync: `gdrive:AGY-Chat-Sync`

For local drives or testing, pass `local:/absolute/path` (Windows: `local:D:\AGY-Backup`).

Tip for Google Drive: `rclone`'s shared default OAuth client often returns `403 rate_limit_exceeded`. Create a free Desktop OAuth client in Google Cloud Console and publish the app to Production so refresh tokens do not expire after 7 days in Testing mode.

## Quick start

macOS / Linux:

```bash
node ~/.gemini/config/plugins/agy-chat-backup/scripts/cli.mjs init --remote gdrive:AGY-Chat-Backup --profile core
node ~/.gemini/config/plugins/agy-chat-backup/scripts/cli.mjs doctor
node ~/.gemini/config/plugins/agy-chat-backup/scripts/cli.mjs backup --dry-run
node ~/.gemini/config/plugins/agy-chat-backup/scripts/cli.mjs backup
node ~/.gemini/config/plugins/agy-chat-backup/scripts/cli.mjs schedule install --interval-min 60

node ~/.gemini/config/plugins/agy-chat-sync/scripts/cli.mjs init --remote gdrive:AGY-Chat-Sync --device-name MacBook
node ~/.gemini/config/plugins/agy-chat-sync/scripts/cli.mjs doctor
node ~/.gemini/config/plugins/agy-chat-sync/scripts/cli.mjs sync --dry-run
node ~/.gemini/config/plugins/agy-chat-sync/scripts/cli.mjs sync
node ~/.gemini/config/plugins/agy-chat-sync/scripts/cli.mjs schedule install --interval-min 15
```

On Windows PowerShell, replace `~/.gemini/config/plugins/` with `$HOME\.gemini\config\plugins\`. Add `--auto-hook` during `init` to enable debounced `Stop` Hook triggers after a chat turn ends (off by default).

## Concurrency and crash recovery

- `agy-chat-sync` fetches remote index metadata in one `rclone copy --fast-list --transfers 16` call, skips lease round-trips for brand-new UUIDs, and transfers 4 conversations concurrently by default (adjust with `--concurrency <1-8>`).
- In testing across two Macs, 154 chats (~914 MB in `core` profile) synced to a second machine in 2m 19s; steady-state scans take 24-35s.
- Both plugins flush **backup-state.json** and **sync-state.json** atomically after each conversation and handle `SIGTERM` / `SIGINT` so interrupted runs resume without re-uploading completed chats.
- Before replacing, deleting, or cloning a local database, `agy-chat-sync` writes a write-ahead intent log at `journal/<uuid>.json`. If the machine loses power mid-operation, the next run rolls back or finishes the operation and clears orphaned files under `tmp/`.
- Packing and extraction stream through zlib instead of buffering entire SQLite databases in RAM (135-165 MB peak footprint across 170 chats); job locks use 15-second heartbeats, token ownership checks, and auto-attach in the sidebar UI (run `cli.mjs unlock` or `cli.mjs check-update` from the terminal).

## Tests

```bash
npm run sync-shared:check
npm test
```

All 23 tests run inside isolated temporary directories and do not touch `~/.gemini/antigravity/`. If you edit files under `shared/` or `ui-src/`, run **npm run sync-shared && npm run build-ui** before committing.

## Limitations

- The default `core` profile skips `scratch/`, `browser_sandbox/`, `browser_evidence/`, `.system_generated/tasks/`, and `.system_generated/steps/`; pass `--profile full` to include them.
- Antigravity has no external API to hot-inject steps into an already open conversation. Concurrent updates to an open chat go to `staging/`; inspect them with `peek` or run `apply-staged` once the chat is idle or closed.
- Newly pulled conversations may not show up in the sidebar until Antigravity restarts.

## License

MIT — see [LICENSE](LICENSE).
