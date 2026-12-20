---
name: chat-backup
description: Back up, inspect, export to Markdown, schedule, and restore Antigravity conversations using rclone (Google Drive, WebDAV, S3) or a local directory.
---

# AGY Chat Backup

Use this skill when the user asks to back up, inspect backup snapshots, restore conversations, export a chat to Markdown, or configure scheduled backups.

## Graphical UI

Call `open_chat_backup` (tool on `agy-chat-backup_chat_backup`) when the user asks to open the visual backup dashboard. It also mounts directly in the left sidebar (**Chat Backup**) and side pane `+` menu.

## CLI

Always invoke the bundled standalone CLI with `node`:

```bash
node "<PLUGIN_ROOT>/scripts/cli.mjs" <command> [flags]
```

## Commands

- Diagnose environment, SQLite backup capability, and `rclone`:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" doctor --json`
- Show current config, local conversation count, last backup, and schedule status:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" status --json`
- Configure backup target (one-time setup):
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" init --remote gdrive:AGY-Chat-Backup --profile core`
  (Use `local:/path/to/dir` for a mounted cloud folder or local drive.)
- Dry-run incremental backup scan:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" backup --dry-run --json`
- Run incremental backup now:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" backup --json`
- List remote snapshots and backed-up conversations:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" list --json`
- Preview restore without modifying local files:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" restore --id <uuid> --dry-run --json`
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" restore --snapshot latest --dry-run --json`
- Restore (always ask user confirmation before passing `--overwrite`):
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" restore --id <uuid> --json`
- Export a single conversation to Markdown:
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" export-md --id <uuid> --out <file.md>`
- Manage scheduled background backups (`launchd` on macOS, `schtasks` on Windows, `systemd --user` on Linux):
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" schedule status --json`
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" schedule install --interval-min 60`
  `node "<PLUGIN_ROOT>/scripts/cli.mjs" schedule uninstall`

## Safety rules

1. Ask before enabling `--auto-hook`, running `schedule install`, or restoring with `--overwrite`.
2. Overwritten files during restore are automatically saved under `<PLUGIN_DATA>/pre-restore-backup/<timestamp>/`.
3. Never delete remote snapshots manually without explicit user confirmation.
