[English](README.md) | 简体中文

# agy-chat-tools

两个独立的 Antigravity 插件，给需要用 `rclone` 做聊天记录单向网盘备份或多机双向同步的用户使用，支持 macOS、Windows 和 Linux。

- `agy-chat-backup`（**v0.2.1**）：单向增量备份、快照浏览、时间点或单会话还原（覆盖前自动保存回滚副本）以及导出 Markdown。
- `agy-chat-sync`（**v0.2.1**）：双端或多端双向同步，含三方冲突检测、步骤前缀快进、可切换冲突策略（默认 `keep-winner` 保留步数更多或更新端并将败方归档至 `sync-trash/`，支持 `manual` 与 `fork`）、删除墓碑（删除后再编辑会保留）、活跃会话暂存队列、软租约与跨系统路径映射。

共用逻辑放在 `shared/`，由 **scripts/sync-shared.mjs** 复制进各自插件的 `lib/core/`。安装后两个插件互不依赖，也不需要 `node_modules/`。

## 图形界面

每个插件都内置一个单文件 MCP App（**ui/app.html**），开发期用 **npm run build-ui** 打包。安装后左侧边栏和右侧辅助面板 `+` 菜单会出现 Chat Backup 和 Chat Sync，自动跟随客户端浅色或深色主题。

- Chat Backup 提供总览、快照与还原（覆盖前二次确认、Markdown 预览）、定时任务与日志、配置和环境诊断。
- Chat Sync 提供已接入设备列表、免重启预览（peek）、暂存队列与冲突双边对比/一键解决/归档恢复、Git 仓库自动发现与 `pathMap` 路径映射、定时同步和诊断。

## 安装

推荐 Node.js >= 22.5（内置 `node:sqlite` 和在线 `backup()`）；更低版本会回退到 `sqlite3` CLI 或 `python3`。

```bash
node scripts/install.mjs
```

只装其中一个：

```bash
node scripts/install.mjs --backup-only
node scripts/install.mjs --sync-only
```

安装目录：

- macOS / Linux：`~/.gemini/config/plugins/`
- Windows：`%USERPROFILE%\.gemini\config\plugins\`

安装器不修改 `~/.gemini/config/config.json`。卸载运行 **node scripts/install.mjs --uninstall**。

## 配置 rclone

- macOS：`brew install rclone`
- Windows：`winget install Rclone.Rclone`
- Linux：通过发行版包管理器或官方脚本安装

运行 **rclone config** 新建一个名为 `gdrive` 的 `drive` remote（也支持 WebDAV、S3 等其他 `rclone` 后端）。两个插件不要共用远端目录：

- 备份：`gdrive:AGY-Chat-Backup`
- 同步：`gdrive:AGY-Chat-Sync`

本地挂盘或测试可直接写 `local:/绝对路径`（Windows 如 `local:D:\AGY-Backup`）。

Google Drive 提示：`rclone` 默认公共 OAuth 客户端容易撞 `403 rate_limit_exceeded`。在 Google Cloud Console 建一个免费的桌面端 OAuth 客户端并发布到正式版（测试版 refresh token 每 7 天过期）。

## 快速开始

macOS / Linux：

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

Windows PowerShell 把 `~/.gemini/config/plugins/` 换成 `$HOME\.gemini\config\plugins\`。`init` 时加 `--auto-hook` 可开启对话结束后的防抖 `Stop` Hook（默认关闭）。

## 并发与断电恢复

- `agy-chat-sync` 启动时用单次 `rclone copy --fast-list --transfers 16` 拉取全部远端索引 JSON，新 UUID 首次推送跳过租约往返，默认 4 并发传输（`--concurrency <1-8>` 可调）。
- 两台 Mac 实测：154 个会话（`core` 档压缩后约 914 MB）首次拉取到第二台机器耗时 2 分 19 秒，稳态增量扫描 24-35 秒。
- 两个插件每处理完一条会话就原子保存 **backup-state.json** 或 **sync-state.json**，收到 `SIGTERM` / `SIGINT` 后优雅退出，下次启动直接续传剩余会话。
- `agy-chat-sync` 在替换、删除或冲突克隆本地库前先写 `journal/<uuid>.json` 意图日志；中途断电后下次运行会自动回滚或补完，并清理 `tmp/` 残留。
- 打包与解压改为流式 zlib 读写（170 个会话实测峰值 footprint 135-165 MB），`sync-trash` 默认保留 7 天并受 512 MB 上限约束；任务锁带 15 秒心跳与 token 归属校验，后台任务运行时侧边栏自动接入进度（CLI 支持 `check-update` 与 `unlock`）。

## 测试

```bash
npm run sync-shared:check
npm test
```

23 项测试都在临时目录运行，不改动 `~/.gemini/antigravity/`。修改 `shared/` 或 `ui-src/` 后请运行 **npm run sync-shared && npm run build-ui**。

## 局限

- 默认 `core` 档跳过 `scratch/`、`browser_sandbox/`、`browser_evidence/`、`.system_generated/tasks/` 和 `.system_generated/steps/`；传 `--profile full` 包含全部文件。
- Antigravity 没有向已打开会话热注入历史步骤的接口；双端同时编辑同一会话时，远端更新先写入 `staging/`，可用 `peek` 查看或等空闲/关闭后跑 `apply-staged`。
- 新拉下来的会话如果侧边栏没立刻出现，重启一次 Antigravity 即可显示。

## 许可证

MIT，见 [LICENSE](LICENSE)。
