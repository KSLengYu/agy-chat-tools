---
name: chat-sync
description: Two-way sync Antigravity conversations across macOS, Windows, and Linux via rclone with 3-way conflict detection, zero-data-loss fork-on-conflict, tombstones, soft leases, staging, and path mapping.
---

# AGY Chat Sync

Use this skill when the user wants to sync Antigravity conversations across devices, inspect staged updates or conflicts, peek at a synced chat without restarting Antigravity, or configure cross-OS workspace path mappings.

## Graphical UI

Call `open_chat_sync` (tool on `agy-chat-sync_chat_sync`) when the user asks to open the visual sync dashboard. It also mounts directly in the left sidebar (**Chat Sync**) and side pane `+` menu.

## CLI

Always invoke the bundled standalone CLI with `node`:

```bash
node "<PLUGIN_ROOT>/scripts/cli.mjs" <command> [flags]
```

## Commands

- Diagnostics:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" doctor --json`
- Status (tracked count, staged updates, recent conflicts, schedule):
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" status --json`
- Initialize on each machine (use a dedicated remote directory separate from `agy-chat-backup`):
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" init --remote gdrive:AGY-Chat-Sync --device-name MacBook`
- Dry-run two-way sync:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" sync --dry-run --json`
- Run sync / push / pull:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" sync --json`
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" push --json`
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" pull --json`
- Apply updates that were staged because a conversation was active/WAL-busy:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" apply-staged --json`
- View conflict audit log:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" conflicts --json`
- Read a synced or staged conversation without restarting Antigravity:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" peek --id <uuid> --tail 20 --json`
- Configure cross-OS path mapping / Git remote discovery:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" map-path list --json`
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" map-path set <key> <localPath>`
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" map-path add-git-root <dir>`
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" map-path discover --json`
- Manage scheduled background sync:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" schedule status --json`
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" schedule install --interval-min 15`
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" schedule uninstall`

## Conflict & safety rules

1. Do not pass `--force-apply` unless the user confirms the target conversation is idle.
2. When both devices modify the same conversation offline, the plugin keeps the branch with more steps (tie-break: newer timestamp, then device ID) at the original UUID and clones the other branch into a new UUID titled `[冲突副本 - <device>] <title>`. Both branches are pushed so neither device loses data.
3. Ask before enabling `--auto-hook` or running `schedule install`.
4. After pulling new conversations or applying staged updates, remind the user that restarting Antigravity (or switching projects/refreshing) ensures the sidebar displays newly synced chats.
