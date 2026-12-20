#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgyDataDir, getPlatformKind } from '../lib/core/agy-paths.mjs';
import { listAllLocalConversations } from '../lib/core/local-index.mjs';
import { createMcpStdioServer, loadAppHtmlWithEnvFallback } from '../lib/core/mcp-stdio.mjs';
import { discoverGitRemotes } from '../lib/core/path-mapper.mjs';
import { createTransport, findRcloneBinary, isLocalRemoteSpec } from '../lib/core/rclone-transport.mjs';
import { getSqliteAvailability } from '../lib/core/sqlite-backup.mjs';
import { getConfigPath, loadConfig, saveConfig } from '../lib/config.mjs';
import { getScheduleStatus, installSchedule, uninstallSchedule } from '../lib/scheduler.mjs';
import { getPendingJournals, listStagedEntries, loadConflicts, loadSyncState } from '../lib/state-store.mjs';
import { applyStaged, peekConversation, runSync } from '../lib/sync-engine.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.join(__dirname, 'cli.mjs');
const BUNDLED_HTML = path.join(__dirname, '..', 'ui', 'app.html');
const APP_URI = 'ui://agy-chat-sync/app.html';
const APP_ONLY = { ui: { visibility: ['app'] } };

const jobs = new Map();
let activeJobId = null;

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
    deviceId: cfg.deviceId,
    deviceName: cfg.deviceName,
    agyDataDir: agyDir,
    agyDataDirExists: fs.existsSync(agyDir),
    localConversations: localConvs.length,
    sqlite,
    rclone,
    remoteConfigured: Boolean(cfg.remote),
    remoteCheck,
    pendingJournals: getPendingJournals().length,
    configPath: getConfigPath(),
  };
}

async function buildDashboardState() {
  const cfg = loadConfig();
  const state = loadSyncState();
  const staged = listStagedEntries();
  const conflicts = loadConflicts();
  const pendingJournals = getPendingJournals();
  const agyDir = getAgyDataDir();
  const localConvs = fs.existsSync(agyDir) ? await listAllLocalConversations(agyDir) : [];
  const doctor = await buildDoctorData();

  let devices = [];
  if (cfg.remote && doctor.remoteCheck?.ok) {
    try {
      const devMap = await createTransport(cfg.remote, { rclonePath: cfg.rclonePath }).readAllJsonInDirAsync('devices');
      devices = [...devMap.values()].sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')));
    } catch {
      devices = [];
    }
  }

  const activeJob = activeJobId ? jobs.get(activeJobId) : null;
  return {
    configPath: getConfigPath(),
    configured: Boolean(cfg.remote),
    config: cfg,
    localConversations: localConvs.length,
    trackedConversations: Object.keys(state.conversations || {}).length,
    lastSyncAt: state.lastSyncAt,
    pendingJournals: pendingJournals.length,
    stagedCount: staged.length,
    staged: staged.map((s) => ({
      conversationId: s.conversationId,
      title: s.title,
      reason: s.reason,
      stagedAt: s.stagedAt,
    })),
    conflictCount: conflicts.length,
    devices,
    schedule: getScheduleStatus(),
    doctor,
    activeJob: activeJob ? { ...activeJob } : null,
  };
}

const server = createMcpStdioServer({
  name: 'agy-chat-sync',
  version: '0.2.0',
  resources: [
    {
      uri: APP_URI,
      name: 'Chat Sync UI',
      description: 'Graphical control center for AGY Chat Sync.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: false } },
      read: () => loadAppHtmlWithEnvFallback('AGY_SYNC_APP_HTML', BUNDLED_HTML),
    },
  ],
  tools: [
    {
      name: 'open_chat_sync',
      title: 'Chat Sync',
      description: 'Open the Chat Sync graphical dashboard in the sidebar or side pane.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'Chat Sync' },
            { type: 'aux_pane', title: 'Chat Sync' },
          ],
        },
      },
      handler: async () => {
        const dash = await buildDashboardState();
        return {
          content: [{ type: 'text', text: `Chat Sync ready (${dash.trackedConversations}/${dash.localConversations} tracked, staged=${dash.stagedCount}, conflicts=${dash.conflictCount}).` }],
          structuredContent: dash,
        };
      },
    },
    {
      name: 'sync_dashboard_state',
      title: 'Get sync dashboard state',
      description: 'Read current Chat Sync status, devices, staging queue, journals, conflicts, and diagnostics.',
      inputSchema: { type: 'object', properties: {} },
      _meta: APP_ONLY,
      handler: async () => buildDashboardState(),
    },
    {
      name: 'sync_start_job',
      title: 'Start sync job',
      description: 'Launch an async two-way sync, pull, push, or dry-run.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['sync', 'push', 'pull'] },
          dryRun: { type: 'boolean' },
          onlyIds: { type: 'array', items: { type: 'string' } },
        },
      },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        if (activeJobId && jobs.get(activeJobId)?.running) {
          throw new Error('A sync job is already running.');
        }
        const mode = args.mode || 'sync';
        const jobId = crypto.randomUUID();
        const job = { id: jobId, mode: args.dryRun ? 'dry-run' : mode, running: true, startedAt: new Date().toISOString(), finishedAt: null, result: null, error: null };
        jobs.set(jobId, job);
        activeJobId = jobId;
        runSync({
          mode,
          dryRun: Boolean(args.dryRun),
          onlyIds: Array.isArray(args.onlyIds) ? args.onlyIds : undefined,
        }).then((result) => {
          job.running = false;
          job.finishedAt = new Date().toISOString();
          job.result = result;
        }).catch((err) => {
          job.running = false;
          job.finishedAt = new Date().toISOString();
          job.error = err?.message || String(err);
        });
        return { jobId, startedAt: job.startedAt, running: true };
      },
    },
    {
      name: 'sync_job_status',
      title: 'Poll sync job status',
      description: 'Return status and final report for a sync job.',
      inputSchema: { type: 'object', properties: { jobId: { type: 'string' } } },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        const id = args.jobId || activeJobId;
        const job = id ? jobs.get(id) : null;
        if (!job) return { running: false, id: null, result: null, error: null };
        return { ...job };
      },
    },
    {
      name: 'sync_apply_staged',
      title: 'Apply staged sync updates',
      description: 'Merge staged updates into local conversations once they are idle.',
      inputSchema: { type: 'object', properties: { forceApply: { type: 'boolean' } } },
      _meta: APP_ONLY,
      handler: async (args = {}) => applyStaged({ forceApply: Boolean(args.forceApply) }),
    },
    {
      name: 'sync_list_conversations',
      title: 'List local and staged conversations for peek',
      description: 'List conversations sorted by recency with staged status flags.',
      inputSchema: { type: 'object', properties: {} },
      _meta: APP_ONLY,
      handler: async () => {
        const staged = listStagedEntries();
        const stagedMap = new Map(staged.map((s) => [s.conversationId, s]));
        const local = await listAllLocalConversations(getAgyDataDir());
        const map = new Map();
        for (const c of local) {
          const cid = c.conversationId;
          map.set(cid, {
            conversationId: cid,
            title: c.summary?.title || cid,
            stepCount: c.summary?.step_count ?? 0,
            lastModifiedTime: c.summary?.last_modified_time || '',
            staged: stagedMap.has(cid),
          });
        }
        for (const s of staged) {
          if (!map.has(s.conversationId)) {
            map.set(s.conversationId, {
              conversationId: s.conversationId,
              title: s.title || s.conversationId,
              stepCount: s.stepCount ?? 0,
              lastModifiedTime: s.updatedAt || s.stagedAt || '',
              staged: true,
            });
          }
        }
        const conversations = [...map.values()].sort((a, b) => {
          if (a.staged !== b.staged) return a.staged ? -1 : 1;
          return String(b.lastModifiedTime || '').localeCompare(String(a.lastModifiedTime || ''));
        });
        return { conversations };
      },
    },
    {
      name: 'sync_peek',
      title: 'Peek at a conversation',
      description: 'Read latest messages from a local or staged conversation without restarting Antigravity.',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string' },
          tail: { type: 'number' },
        },
        required: ['conversationId'],
      },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        const cid = String(args.conversationId || '').trim();
        if (!cid) throw new Error('conversationId is required');
        return peekConversation(cid, { tail: args.tail ? Number(args.tail) : 30 });
      },
    },
    {
      name: 'sync_list_conflicts',
      title: 'List sync conflicts',
      description: 'Read recorded fork-on-conflict entries from conflicts.json.',
      inputSchema: { type: 'object', properties: {} },
      _meta: APP_ONLY,
      handler: async () => {
        const list = loadConflicts();
        return { count: list.length, conflicts: list };
      },
    },
    {
      name: 'sync_manage_paths',
      title: 'Manage path mappings and Git roots',
      description: 'List, set, remove pathMap entries, add gitScanRoots, or discover Git repos.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'set', 'remove', 'add-git-root', 'discover'] },
          key: { type: 'string' },
          localPath: { type: 'string' },
          dir: { type: 'string' },
        },
      },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        const cfg = loadConfig();
        const action = args.action || 'list';
        if (action === 'set') {
          if (!args.key || !args.localPath) throw new Error('key and localPath are required');
          cfg.pathMap = { ...(cfg.pathMap || {}), [String(args.key)]: String(args.localPath) };
          saveConfig(cfg);
        } else if (action === 'remove') {
          if (!args.key) throw new Error('key is required');
          const next = { ...(cfg.pathMap || {}) };
          delete next[String(args.key)];
          cfg.pathMap = next;
          saveConfig(cfg);
        } else if (action === 'add-git-root') {
          if (!args.dir) throw new Error('dir is required');
          const set = new Set(cfg.gitScanRoots || []);
          set.add(String(args.dir));
          cfg.gitScanRoots = [...set];
          saveConfig(cfg);
        }
        const discovered = discoverGitRemotes(cfg.gitScanRoots || []);
        return {
          pathMap: cfg.pathMap || {},
          gitScanRoots: cfg.gitScanRoots || [],
          fallbackWorkspace: cfg.fallbackWorkspace || '',
          repos: discovered.byPath,
        };
      },
    },
    {
      name: 'sync_update_config',
      title: 'Update sync configuration',
      description: 'Persist updated Chat Sync settings to config.json.',
      inputSchema: { type: 'object', properties: {} },
      _meta: APP_ONLY,
      handler: async (args = {}) => {
        const cfg = loadConfig();
        const allowed = ['remote', 'deviceName', 'profile', 'concurrency', 'walQuietSec', 'trashRetentionDays', 'autoHook', 'hookMinIntervalMin'];
        for (const key of allowed) {
          if (args[key] !== undefined) cfg[key] = args[key];
        }
        const saved = saveConfig(cfg);
        return { ok: true, configPath: saved, config: cfg };
      },
    },
    {
      name: 'sync_manage_schedule',
      title: 'Manage scheduled sync',
      description: 'Install, uninstall, or inspect OS scheduled sync task.',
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
          const intervalMin = Math.max(5, Number(args.intervalMin) || 15);
          return installSchedule(CLI_PATH, { intervalMin });
        }
        if (action === 'uninstall') {
          return uninstallSchedule();
        }
        return getScheduleStatus();
      },
    },
  ],
});

server.start();
