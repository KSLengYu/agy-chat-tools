# PRODUCT.md

## Product
`agy-chat-tools` packages two independent Antigravity plugins with native graphical consoles mounted inside Antigravity's left sidebar (`global`) and auxiliary side pane (`aux_pane`):

- **Chat Backup (`agy-chat-backup`)**: One-way incremental backup, snapshot browsing, point-in-time/single-chat restore (with automatic pre-restore rollback), Markdown export, scheduling, and diagnostics over `rclone` or local mounted paths.
- **Chat Sync (`agy-chat-sync`)**: Two-way multi-device conversation sync across macOS, Windows, and Linux with 3-way conflict detection, zero-data-loss fork-on-conflict, tombstones, write-ahead intent journals, deferred staging queue, offline conversation peek, Git remote / `pathMap` management, scheduling, and diagnostics.

## Users & Mode
- **Users**: Individual Antigravity power users switching between multiple workstations (e.g., macOS, Windows, Linux).
- **Surface mode**: **Operate** — precision, scannability, consistent macOS-style inset grouped controls, immediate state feedback, and zero decorative clutter.

## Hard Constraints
- Each plugin remains standalone and zero-dependency at runtime (`node_modules/` is strictly build-time only for compiling single-file `ui/app.html`).
- Single-file self-contained HTML per app (< 10 MiB, zero external scripts/fonts/CDN requests).
- Works across both light and dark host themes automatically without exposing an app-specific theme switch.
- Destructive actions (overwrite restore) require explicit confirmation explaining automatic rollback safety.
- Never print or expose OAuth tokens or `client_secret` values in UI or tool text output.
