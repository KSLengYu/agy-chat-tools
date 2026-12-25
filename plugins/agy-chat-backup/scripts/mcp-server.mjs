#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgyDataDir, getPlatformKind } from '../lib/core/agy-paths.mjs';
import { exportConversationMarkdown } from '../lib/core/conv-snapshot.mjs';
import { listAllLocalConversations } from '../lib/core/local-index.mjs';
import { createMcpStdioServer, loadAppHtmlWithEnvFallback } from '../lib/core/mcp-stdio.mjs';
import { createTransport, findRcloneBinary, isLocalRemoteSpec } from '../lib/core/rclone-transport.mjs';
import { getSqliteAvailability } from '../lib/core/sqlite-backup.mjs';
import { checkForUpdates, readCachedUpdateInfo, readInstalledVersion } from '../lib/core/update-checker.mjs';
import { runBackup } from '../lib/backup-engine.mjs';
import { clearBackupLock, getActiveLockInfo, getConfigPath, loadConfig, loadState, saveConfig } from '../lib/config.mjs';
import { listRemoteBackups, runRestore } from '../lib/restore-engine.mjs';
import { getSchedulePaths, getScheduleStatus, installSchedule, uninstallSchedule } from '../lib/scheduler.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const CURRENT_VERSION = readInstalledVersion(PLUGIN_ROOT);
const CLI_PATH = path.join(__dirname, 'cli.mjs');
const BUNDLED_HTML = path.join(__dirname, '..', 'ui', 'app.html');
const APP_URI = 'ui://agy-chat-backup/app.html';
const APP_ONLY = { ui: { visibility: ['app'] } };

const jobs = new Map();
let activeJobId = null;
let activeAbortController = null;

function buildExternalJob(lock, id = 'external') {
  return {
    id,
    external: true,
    kind: lock.mode || 'backup',
    source: lock.source || 'background',
    pid: lock.pid || null,
    running: true,
    startedAt: lock.startedAt || null,
    updatedAt: lock.updatedAt || lock.startedAt || null,
    finishedAt: null,
    result: null,
    error: null,
  };
}

function readTailLog(logPath, maxLines = 60) {
  try {
    if (!logPath || !fs.existsSync(logPath)) return '';
    const lines = fs.readFileSync(logPath, 'utf8').split('\n');
    return lines.slice(-maxLines).join('\n').trim();
  } catch {
    return '';
  }
}

async function buildDoctorData() {
  const cfg = loadConfig();
  const agyDir = getAgyDataDir();
  const sqlite = await getSqliteAvailability();
  const rclone = findRcloneBinary(cfg.rclonePath);
  let remoteCheck = { ok: false, reason: 'remote not configured' };
  if (cfg.remote) {
    try {
      remoteCheck = createTransport(cfg.remote, { rclonePath: cfg.rclonePath }).check();
    } catch (err) {
      remoteCheck = { ok: false, reason: err.message };
    }
  }
  const localConvs = fs.existsSync(agyDir) ? await listAllLocalConversations(agyDir) : [];
  const ok = (sqlite.nodeSqliteBackup || sqlite.sqlite3Cli || sqlite.python3)
    && fs.existsSync(agyDir)
    && (!cfg.remote || isLocalRemoteSpec(cfg.remote) || rclone.found);
  return {
    ok,
    platform: getPlatformKind(),
    nodeVersion: process.version,
    agyDataDir: agyDir,
    agyDataDirExists: fs.existsSync(agyDir),
    localConversations: localConvs.length,
    sqlite,
    rclone,
    remoteConfigured: Boolean(cfg.remote),
    remoteCheck,
    configPath: getConfigPath(),
  };
}

async function buildDashboardState() {
  const cfg = loadConfig();
  const state = loadState();
  const agyDir = getAgyDataDir();
  const localConvs = fs.existsSync(agyDir) ? await listAllLocalConversations(agyDir) : [];
  const schedule = getScheduleStatus();
  const doctor = await buildDoctorData();
  let recentSnapshots = [];
  let snapshotCount = 0;
  if (cfg.remote && doctor.remoteCheck?.ok) {
    try {
      const catalog = createTransport(cfg.remote, { rclonePath: cfg.rclonePath }).readJson('catalog.json');
      const snaps = Array.isArray(catalog?.snapshots) ? catalog.snapshots.slice().reverse() : [];
      snapshotCount = snaps.length;
      recentSnapshots = snaps.slice(0, 6);
    } catch {
      // keep empty when unreachable
    }
  }
  const logPath = getSchedulePaths().macLog;
  const memJob = activeJobId ? jobs.get(activeJobId) : null;
  let activeJob = memJob ? { ...memJob } : null;
  if (!activeJob || !activeJob.running || activeJob.attachedExternal) {
    const extLock = getActiveLockInfo();
    if (extLock) activeJob = buildExternalJob(extLock, memJob?.attachedExternal ? memJob.id : 'external');
    else if (memJob?.attachedExternal) activeJob = null;
  }
  return {
    version: CURRENT_VERSION,
    updateInfo: readCachedUpdateInfo('agy-chat-backup', CURRENT_VERSION),
    configPath: getConfigPath(),
    configured: Boolean(cfg.remote),
    config: cfg,
    localConversations: localConvs.length,
    trackedConversations: Object.keys(state.conversations || {}).length,
    lastBackupAt: state.lastBackupAt,
    lastSnapshotId: state.lastSnapshotId || null,
    snapshotCount,
    recentSnapshots,
    schedule,
    doctor,
    recentLog: readTailLog(logPath),
    activeJob: activeJob ? { ...activeJob } : null,
  };
}

const server = createMcpStdioServer({
  name: 'agy-chat-backup',
  version: CURRENT_VERSION,
  resources: [
    {
      uri: APP_URI,
      name: 'Chat Backup UI',
      description: 'Graphical control center for AGY Chat Backup.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: false } },
      read: () => loadAppHtmlWithEnvFallback('AGY_BACKUP_APP_HTML', BUNDLED_HTML),
    },
  ],
  tools: [
    {
      name: 'open_chat_backup',
      title: 'Chat Backup',
      description: 'Open the Chat Backup graphical dashboard in the sidebar or side pane.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'Chat Backup' },
            { type: 'aux_pane', title: 'Chat Backup' },
          ],
        },
      },
      handler: async () => {
        const dash = await buildDashboardState();
        return {
          content: [{ type: 'text', text: `Chat Backup ready (${dash.trackedConversations}/${dash.localConversations} backed up, remote=${dash.config.remote || 'unset'}).` }],
          structuredContent: dash,
        };
      },
    },
    {
      name: 'backup_dashboard_state',
      title: 'Get backup dashboard state',
      description: 'Read current Chat Backup status, config, diagnostics, schedule, and recent snapshots.',
      inputSchema: { type: 'object', properties: {} },
      _meta: APP_ONLY,
      handler: async () => buildDashboardState(),
    },
    {
      name: 'backup_start_job',
      title: 'Start backup job',
      description: 'Launch an incremental backup or dry-run scan asynchronously.',
      inputSchema: {
        type: 'object',
        properties: {
          dryRun: { type: 'boolean' },
          profile: { type: 'string' },
          onlyIds: { type: 'array', items: { type: 'string' } },
        },
      },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        const memJob = activeJobId ? jobs.get(activeJobId) : null;
        if (memJob?.running && !memJob.attachedExternal) {
          return { jobId: activeJobId, startedAt: memJob.startedAt, running: true, attached: true, external: false, source: 'mcp-ui' };
        }
        if (!args.dryRun) {
          const extLock = getActiveLockInfo();
          if (extLock) {
            return {
              jobId: 'external',
              startedAt: extLock.startedAt,
              running: true,
              attached: true,
              external: true,
              source: extLock.source || 'background',
              pid: extLock.pid || null,
            };
          }
        }
        const jobId = crypto.randomUUID();
        const ac = new AbortController();
        activeAbortController = ac;
        const job = { id: jobId, kind: args.dryRun ? 'dry-run' : 'backup', external: false, attachedExternal: false, source: 'mcp-ui', running: true, startedAt: new Date().toISOString(), finishedAt: null, result: null, error: null };
        jobs.set(jobId, job);
        while (jobs.size > 10) {
          const oldest = jobs.keys().next().value;
          if (oldest === jobId) break;
          jobs.delete(oldest);
        }
        activeJobId = jobId;
        runBackup({
          dryRun: Boolean(args.dryRun),
          profile: args.profile || undefined,
          onlyIds: Array.isArray(args.onlyIds) ? args.onlyIds : undefined,
          source: 'mcp-ui',
          abortSignal: ac.signal,
        }).then((result) => {
          job.running = false;
          job.finishedAt = new Date().toISOString();
          job.result = result;
        }).catch((err) => {
          if (err?.code === 'LOCK_HELD') {
            job.attachedExternal = true;
            job.external = true;
            job.source = err.lockInfo?.source || 'background';
            job.pid = err.lockInfo?.pid || null;
            job.error = null;
            return;
          }
          job.running = false;
          job.finishedAt = new Date().toISOString();
          job.error = err?.message || String(err);
        }).finally(() => {
          if (activeAbortController === ac) activeAbortController = null;
        });
        return { jobId, startedAt: job.startedAt, running: true, attached: false, external: false, source: 'mcp-ui' };
      },
    },
    {
      name: 'backup_job_status',
      title: 'Poll backup job status',
      description: 'Return status and final summary for a launched backup job.',
      inputSchema: { type: 'object', properties: { jobId: { type: 'string' } } },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        const id = args.jobId || activeJobId;
        const job = id && id !== 'external' ? jobs.get(id) : null;
        if (id === 'external' || job?.attachedExternal) {
          const extLock = getActiveLockInfo();
          if (extLock) return buildExternalJob(extLock, id || 'external');
          if (job) {
            job.running = false;
            job.finishedAt = job.finishedAt || new Date().toISOString();
          }
          return { id: id || 'external', external: true, running: false, finishedAt: job?.finishedAt || new Date().toISOString(), result: null, error: null };
        }
        if (!job) {
          const extLock = getActiveLockInfo();
          if (extLock) return buildExternalJob(extLock, 'external');
          return { running: false, id: null, result: null, error: null };
        }
        return { ...job };
      },
    },
    {
      name: 'backup_clear_lock',
      title: 'Stop active backup or clear stale lock',
      description: 'Abort an in-process backup job or release a stale/stuck backup.lock.',
      inputSchema: { type: 'object', properties: { force: { type: 'boolean' } } },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        const memJob = activeJobId ? jobs.get(activeJobId) : null;
        if (memJob?.running && !memJob.attachedExternal && activeAbortController) {
          activeAbortController.abort();
          return { ok: true, action: 'abort-requested' };
        }
        const res = clearBackupLock({ killIfAlive: Boolean(args.force) });
        if (res.cleared && memJob?.attachedExternal) {
          memJob.running = false;
          memJob.finishedAt = new Date().toISOString();
        }
        return { ok: true, ...res };
      },
    },
    {
      name: 'backup_list_remote',
      title: 'List remote backup snapshots and conversations',
      description: 'Fetch catalog.json snapshot and conversation list from the configured remote.',
      inputSchema: { type: 'object', properties: {} },
      _meta: APP_ONLY,
      handler: async () => listRemoteBackups({}),
    },
    {
      name: 'backup_restore',
      title: 'Restore conversations from backup',
      description: 'Restore a single conversation or snapshot (overwrite saves original files in pre-restore-backup/).',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string' },
          snapshotId: { type: 'string' },
          versionId: { type: 'string' },
          overwrite: { type: 'boolean' },
          dryRun: { type: 'boolean' },
        },
      },
      _meta: APP_ONLY,
      handler: async (args = {}) => runRestore({
        conversationId: args.conversationId || undefined,
        snapshotId: args.snapshotId || undefined,
        versionId: args.versionId || undefined,
        overwrite: Boolean(args.overwrite),
        dryRun: Boolean(args.dryRun),
      }),
    },
    {
      name: 'backup_export_markdown',
      title: 'Export conversation to Markdown',
      description: 'Generate a readable Markdown transcript for a conversation and return its contents.',
      inputSchema: { type: 'object', properties: { conversationId: { type: 'string' } }, required: ['conversationId'] },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        const cid = String(args.conversationId || '').trim();
        if (!cid) throw new Error('conversationId is required');
        const outDir = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-chat-backup', 'exports');
        fs.mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `${cid}.md`);
        await exportConversationMarkdown(getAgyDataDir(), cid, outPath);
        const markdown = fs.readFileSync(outPath, 'utf8');
        return { conversationId: cid, outPath, markdown: markdown.slice(0, 120000) };
      },
    },
    {
      name: 'backup_update_config',
      title: 'Update backup configuration',
      description: 'Persist updated Chat Backup settings to config.json.',
      inputSchema: { type: 'object', properties: {} },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        const cfg = loadConfig();
        const allowed = ['remote', 'profile', 'concurrency', 'keepSnapshots', 'maxBrainFileMb', 'exportMarkdown', 'deviceName', 'autoHook', 'hookMinIntervalMin'];
        for (const key of allowed) {
          if (args[key] !== undefined) cfg[key] = args[key];
        }
        const saved = saveConfig(cfg);
        return { ok: true, configPath: saved, config: cfg };
      },
    },
    {
      name: 'backup_manage_schedule',
      title: 'Manage scheduled backup',
      description: 'Install, uninstall, or inspect OS scheduled backup task.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['install', 'uninstall', 'status'] },
          intervalMin: { type: 'number' },
        },
      },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        const action = args.action || 'status';
        if (action === 'install') {
          const intervalMin = Math.max(5, Number(args.intervalMin) || 60);
          return installSchedule(CLI_PATH, { intervalMin });
        }
        if (action === 'uninstall') {
          return uninstallSchedule();
        }
        return getScheduleStatus();
      },
    },
    {
      name: 'backup_check_update',
      title: 'Check for plugin updates',
      description: 'Check GitHub for a newer version of agy-chat-backup.',
      inputSchema: {
        type: 'object',
        properties: {
          force: { type: 'boolean' },
        },
      },
      _meta: APP_ONLY,
      handler: async (args = {}) => checkForUpdates({
        pluginName: 'agy-chat-backup',
        pluginRootDir: PLUGIN_ROOT,
        currentVersion: CURRENT_VERSION,
        force: Boolean(args.force),
      }),
    },
  ],
});

server.start();
