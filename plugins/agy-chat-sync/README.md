# agy-chat-sync

双端或多端同步 Antigravity 本地聊天记录（macOS / Windows / Linux），后端走 `rclone`，和 `agy-chat-backup` 独立安装、使用独立的远端目录。

## 冲突与安全机制

按每个会话 UUID 维护三方基线（`base` / `local` / `remote`）：
- 不同会话在双端各自新建或续聊：按 UUID 并集合并，自动 upsert 进本机 `conversation_summaries.db`、`conversations_fts` 和 `agyhub_summaries_proto.pb`。
- 同一会话先后在两端续聊：Fast-Forward 自动快进。
- 同一会话双端离线分叉：步数多的一方（平手按修改时间，再按 `deviceId`）保留原 UUID，另一方克隆为新 UUID，标题加前缀 `[冲突副本 - 设备名]`，重写 `trajectory_meta`、`trajectory_metadata_blob` 和 `raw_summary` 里的 ID 与路径，两条分支都推回远端，旧本地副本存进 `sync-trash/` 保留 30 天。
- 仅标题/置顶/归档/标签变化：按字段 LWW 合并，不分叉也不重传大包。
- 删除：走 Tombstone 墓碑同步；但如果另一端在删除时间之后又写入了新步骤，按“编辑胜过删除”保留并复活该会话。
- 运行态保护：通过 `ConversationService/GetConversation` 和 `-wal` 最近修改时间检测活跃会话；远端更新遇到正在使用的会话时写入 `staging/`，等空闲或跑 `apply-staged` 再落盘。
- 软租约：更新已有共享会话时写 `leases/<uuid>.json` 做并发预警；新 UUID 首次推送跳过租约往返。

## 并发与断电冗余

- 远端 `index/*.json` 用单次 `rclone copy --fast-list --transfers 16` 批量拉取；上传/下载默认 4 并发（`init --concurrency <1-8>` 可调）。
- 每完成 1 个会话立即原子落盘 `sync-state.json`，中途断电或收到 `SIGTERM`/`SIGINT` 后下次启动直接续传。
- 本地替换、删除或冲突克隆前先写 `journal/<uuid>.json` 意图日志（同时保留暂存包和 `sync-trash/` 副本）；如果写到一半关机，下次 `sync` 或 `apply-staged` 会自动校验并回滚或补完，顺便清理 `tmp/` 孤立临时文件。

## 跨系统路径处理

上传时把 `workspace_uris` 和 protobuf 里的工作区路径规范化为：
1. 手动 `pathMap`（`map:<key>/sub`）
2. 自动识别的 Git `origin` remote（`git:<url>#sub`）
3. 相对主目录（`home:<rel>`）

下载时按本机配置还原成对应系统的 `file://` URI（兼容 macOS `/Users/...`、Linux `/home/...`、Windows `C:/...` 和 `c%3A/...`）。历史 `steps` 正文里的路径保持原样，避免双端哈希不一致。

## 快速开始

在每台电脑上各跑一次：
1. 安装并配置 `rclone`（Google Drive 示例：`gdrive:AGY-Chat-Sync`，不要与备份目录共用）。
2. 初始化（macOS 用 `~/.gemini/config/plugins/agy-chat-sync/scripts/cli.mjs`，Windows 用 `%USERPROFILE%\.gemini\config\plugins\agy-chat-sync\scripts\cli.mjs`）：
   `node .../cli.mjs init --remote gdrive:AGY-Chat-Sync --device-name MacBook`
3. 试运行与同步：
   `node .../cli.mjs sync --dry-run`
   `node .../cli.mjs sync`

## 常用命令

- 查看状态 / 暂存队列：`cli.mjs status`
- 合入暂存更新：`cli.mjs apply-staged`
- 不重启直接看新同步的聊天：`cli.mjs peek --id <uuid> --tail 20`
- 看冲突记录：`cli.mjs conflicts`
- 配置路径映射：`cli.mjs map-path set work ~/Code/work`、`cli.mjs map-path add-git-root ~/Code`、`cli.mjs map-path discover`
- 定时同步：`cli.mjs schedule install --interval-min 15`
- 会话结束自动防抖同步：`init --auto-hook`（默认关闭，开启后每 5 分钟最多后台触发一次）

## 局限

- Antigravity 没有将外部历史步骤热注入内存会话的接口；两台电脑同时打开同一条会话无法实时跳字，需通过 `peek` 预览或在空闲/重启后在侧边栏查看。
- 跨机同步不含 `scratch/`、`browser_sandbox/` 和 `browser_evidence/`（可在 `config.json` 把 `profile` 改为 `full`）。
- 刚拉下来的新会话或已更新会话，若侧边栏未立刻刷新，重启一次 Antigravity 即可完整显示。
