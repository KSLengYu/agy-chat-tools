# agy-chat-backup

单向增量备份 Antigravity 本地聊天记录到 `rclone` 网盘（Google Drive、WebDAV、S3）或本地目录。

## 备份范围

默认 `core` 档：
- 备份 `conversations/<uuid>.db`（走 SQLite 在线快照，备份后跑 `PRAGMA quick_check`）、`annotations/<uuid>.pbtxt`、`chapter_titles/<uuid>.pb`、索引元数据、以及 `brain/<uuid>/` 里的文档、`.user_uploaded/` 和 `.system_generated/logs/transcript.jsonl`。
- 跳过 `scratch/`、`browser_sandbox/`、`browser_evidence/`、`.system_generated/tasks/`、`.system_generated/steps/` 和超过 `maxBrainFileMb`（默认 50 MB）的大附件；`.db` 本身不受大小上限限制。
- 需要全部临时文件时传 `--profile full`。

去重靠逻辑哈希（基于 `steps` 等表内容与过滤后文件 SHA-256），SQLite WAL 页布局变动不会触发重复上传。

## 并发与断点续传

- 默认 4 并发打包和上传（可通过 `init --concurrency <1-8>` 或 `backup --concurrency <n>` 调整）。
- 每上传完 1 个会话就原子保存一次 `backup-state.json`；中途断电或收到 `SIGTERM`/`SIGINT` 后，已完成的会话直接跳过，下次启动自动续传剩余部分。

## 快速开始

1. 配置 `rclone`（以 Google Drive 为例）：
   - macOS：`brew install rclone`
   - Windows：`winget install Rclone.Rclone`
   - 终端运行 `rclone config`，建一个名为 `gdrive` 的 remote。
2. 初始化备份目标：
   `node ~/.gemini/config/plugins/agy-chat-backup/scripts/cli.mjs init --remote gdrive:AGY-Chat-Backup --profile core`
   Windows 路径用 `%USERPROFILE%\.gemini\config\plugins\agy-chat-backup\scripts\cli.mjs`。
3. 跑自检和试运行：
   `node ~/.gemini/config/plugins/agy-chat-backup/scripts/cli.mjs doctor`
   `node ~/.gemini/config/plugins/agy-chat-backup/scripts/cli.mjs backup --dry-run`
4. 正式备份：
   `node ~/.gemini/config/plugins/agy-chat-backup/scripts/cli.mjs backup`

## 常用命令

- 查看远端快照：`cli.mjs list`
- 还原单个会话：`cli.mjs restore --id <uuid>`（覆盖本地需加 `--overwrite`，原文件自动存进 `pre-restore-backup/`）
- 还原最新快照：`cli.mjs restore --snapshot latest`
- 导出 Markdown：`cli.mjs export-md --id <uuid> --out ./chat.md`
- 定时备份：`cli.mjs schedule install --interval-min 60`（macOS 写 `LaunchAgents`，Windows 写计划任务，Linux 写 `systemd --user`）
- 会话结束自动防抖备份：初始化时加 `--auto-hook`（默认关闭，开启后每 15 分钟最多后台触发一次）

## 局限

- 还原已打开的会话前需先关闭或切走该会话，否则目标库可能被进程占用。
- `Stop` Hook 默认关闭，未跑 `init --remote ...` 时不会执行任何上传。
