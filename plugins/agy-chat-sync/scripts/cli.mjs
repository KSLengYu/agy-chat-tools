#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgyDataDir, getPlatformKind } from '../lib/core/agy-paths.mjs';
import { listAllLocalConversations } from '../lib/core/local-index.mjs';
import { discoverGitRemotes } from '../lib/core/path-mapper.mjs';
import { createTransport, findRcloneBinary, isLocalRemoteSpec } from '../lib/core/rclone-transport.mjs';
import { getSqliteAvailability } from '../lib/core/sqlite-backup.mjs';
import { checkForUpdates, readInstalledVersion } from '../lib/core/update-checker.mjs';
import { clearSyncLock, CONFLICT_POLICIES, getConfigPath, loadConfig, saveConfig } from '../lib/config.mjs';
import {
  listConflictOverview,
  resolveForkConversation,
  resolveStagedConflict,
  restoreArchivedConflict,
} from '../lib/conflict-resolver.mjs';
import { getScheduleStatus, installSchedule, uninstallSchedule } from '../lib/scheduler.mjs';
import { getPendingJournals, listStagedEntries, loadConflicts, loadSyncState } from '../lib/state-store.mjs';
import { applyStaged, peekConversation, runSync } from '../lib/sync-engine.mjs';

const __filename = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = path.resolve(path.dirname(__filename), '..');

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { cmd: positionals[0] || 'status', args: positionals.slice(1), flags };
}

function output(data, asJson, lines) {
  if (asJson) console.log(JSON.stringify(data, null, 2));
  else console.log(lines.join('\n'));
}

async function main() {
  const { cmd, args, flags } = parseArgs(process.argv.slice(2));
  const asJson = Boolean(flags.json);
  const quiet = Boolean(flags.quiet);

  if (cmd === 'help' || flags.help) {
    console.log([
      'agy-chat-sync CLI',
      'Commands:',
      '  init --remote <gdrive:AGY-Chat-Sync|local:/path> [--device-name <name>] [--profile core|standard|full] [--conflict-policy keep-winner|manual|fork] [--auto-hook]',
      '  status [--json]',
      '  doctor [--json]',
      '  sync|push|pull [--remote ...] [--only <uuid>] [--dry-run] [--force-apply] [--json] [--quiet]',
      '  apply-staged [--force-apply] [--json]',
      '  conflicts [--json]',
      '  resolve-conflict (--fork <uuid> [--orig <uuid>] --action keep-original|use-fork|keep-both | --staged <uuid> --choice keep-local|use-remote|fork | --restore-trash <path>) [--json]',
      '  peek --id <uuid> [--tail 20] [--json]',
      '  map-path (list | set <key> <localPath> | remove <key> | add-git-root <dir> | discover) [--json]',
      '  schedule (install|uninstall|status) [--interval-min 15] [--dry-run] [--json]',
      '  check-update [--cached] [--repo <owner/name>] [--json]',
      '  unlock [--force] [--json]',
    ].join('\n'));
    return;
  }

  if (cmd === 'init') {
    const cfg = loadConfig();
    if (flags.remote) cfg.remote = String(flags.remote);
    if (flags['device-name']) cfg.deviceName = String(flags['device-name']);
    if (flags['device-id']) cfg.deviceId = String(flags['device-id']);
    if (flags.profile) cfg.profile = String(flags.profile);
    if (flags['max-brain-mb'] !== undefined) cfg.maxBrainFileMb = Number(flags['max-brain-mb']);
    if (flags['fallback-workspace']) cfg.fallbackWorkspace = String(flags['fallback-workspace']);
    if (flags['wal-quiet-sec'] !== undefined) cfg.walQuietSec = Number(flags['wal-quiet-sec']);
    if (flags['trash-days'] !== undefined) cfg.trashRetentionDays = Number(flags['trash-days']);
    if (flags['conflict-policy']) {
      const policy = String(flags['conflict-policy']);
      if (!CONFLICT_POLICIES.includes(policy)) {
        throw new Error(`Invalid --conflict-policy "${policy}". Expected one of: ${CONFLICT_POLICIES.join(', ')}`);
      }
      cfg.conflictPolicy = policy;
    }
    if (flags['auto-hook']) cfg.autoHook = true;
    if (flags['no-auto-hook']) cfg.autoHook = false;
    if (flags['hook-interval-min'] !== undefined) cfg.hookMinIntervalMin = Number(flags['hook-interval-min']);
    if (flags.concurrency !== undefined) cfg.concurrency = Number(flags.concurrency);
    if (flags['rclone-path']) cfg.rclonePath = String(flags['rclone-path']);
    const saved = saveConfig(cfg);
    output({ ok: true, configPath: saved, config: cfg }, asJson, [
      `Saved config: ${saved}`,
      `device=${cfg.deviceName} (${cfg.deviceId}) remote=${cfg.remote || '(unset)'} profile=${cfg.profile} autoHook=${cfg.autoHook}`,
    ]);
    return;
  }

  if (cmd === 'status') {
    const cfg = loadConfig();
    const state = loadSyncState();
    const staged = listStagedEntries();
    const conflicts = loadConflicts();
    const pendingJournals = getPendingJournals();
    const localConvs = await listAllLocalConversations(getAgyDataDir());
    const data = {
      version: readInstalledVersion(PLUGIN_ROOT),
      configPath: getConfigPath(),
      configured: Boolean(cfg.remote),
      remote: cfg.remote,
      deviceId: cfg.deviceId,
      deviceName: cfg.deviceName,
      profile: cfg.profile,
      concurrency: cfg.concurrency,
      autoHook: cfg.autoHook,
      localConversations: localConvs.length,
      trackedConversations: Object.keys(state.conversations || {}).length,
      lastSyncAt: state.lastSyncAt,
      pendingJournals: pendingJournals.length,
      stagedCount: staged.length,
      staged: staged.map((s) => ({ conversationId: s.conversationId, title: s.title, reason: s.reason, stagedAt: s.stagedAt })),
      conflictCount: conflicts.length,
      recentConflicts: conflicts.slice(-5),
      schedule: getScheduleStatus(),
    };
    output(data, asJson, [
      `AGY Chat Sync (${getPlatformKind()}) - ${data.deviceName} (${data.deviceId})`,
      `  Config: ${data.configPath} (remote=${data.remote || 'unset'})`,
      `  Profile: ${data.profile} | autoHook: ${data.autoHook}`,
      `  Local: ${data.localConversations} | Tracked: ${data.trackedConversations} | Staged: ${data.stagedCount} | Pending journals: ${data.pendingJournals} | Conflicts logged: ${data.conflictCount}`,
      `  Last sync: ${data.lastSyncAt || 'never'}`,
    ]);
    return;
  }

  if (cmd === 'doctor') {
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
    const data = {
      ok,
      version: readInstalledVersion(PLUGIN_ROOT),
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
    output(data, asJson, [
      `doctor ok=${ok} (${data.platform}, Node ${data.nodeVersion})`,
      `  AGY data: ${agyDir} (exists=${data.agyDataDirExists}, conversations=${data.localConversations})`,
      `  SQLite: node:sqlite=${sqlite.nodeSqliteBackup} sqlite3=${sqlite.sqlite3Cli} python3=${sqlite.python3}`,
      `  rclone: found=${rclone.found} ${rclone.version || ''}`,
      `  remote: ${cfg.remote || '(unset)'} -> ok=${remoteCheck.ok}${remoteCheck.reason ? ` (${remoteCheck.reason})` : ''}`,
    ]);
    return;
  }

  if (cmd === 'sync' || cmd === 'push' || cmd === 'pull') {
    const onlyIds = flags.only ? String(flags.only).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    let res;
    try {
      res = await runSync({
        mode: cmd,
        remote: flags.remote ? String(flags.remote) : undefined,
        concurrency: flags.concurrency !== undefined ? Number(flags.concurrency) : undefined,
        dryRun: Boolean(flags['dry-run']),
        forceApply: Boolean(flags['force-apply']),
        onlyIds,
        source: flags.source ? String(flags.source) : (quiet ? 'schedule' : 'cli'),
      });
    } catch (err) {
      if (err?.code === 'LOCK_HELD' && quiet) return;
      throw err;
    }
    if (!quiet) {
      output(res, asJson, [
        `${res.dryRun ? '[DRY-RUN] ' : ''}${res.interrupted ? '[INTERRUPTED] ' : ''}Sync (${res.mode}, c=${res.concurrency}) finished: pushed=${res.pushed} pulled=${res.pulled} mergedMeta=${res.mergedMeta} conflicts=${res.conflicts} staged=${res.staged} busy=${res.skippedBusy} deletedLocal=${res.deletedLocal} deletedRemote=${res.deletedRemote} revived=${res.revived} recovered=${res.recovered.length} unchanged=${res.unchanged} errors=${res.errors.length}`,
        ...res.warnings.map((w) => `  WARN: ${w}`),
        ...res.errors.map((e) => `  ERROR ${e.conversationId}: ${e.error}`),
      ]);
    }
    if (res.interrupted) process.exitCode = 130;
    else if (res.errors.length > 0 && !res.dryRun) process.exitCode = 1;
    return;
  }

  if (cmd === 'apply-staged') {
    const res = await applyStaged({ forceApply: Boolean(flags['force-apply']) });
    output(res, asJson, [
      `apply-staged: total=${res.totalStaged}`,
      ...res.results.map((r) => `  - ${r.conversationId}: ${r.action}${r.forkConversationId ? ` (fork=${r.forkConversationId})` : ''}${r.reason ? ` (${r.reason})` : ''}${r.error ? ` (${r.error})` : ''}`),
    ]);
    return;
  }

  if (cmd === 'conflicts') {
    const overview = await listConflictOverview(getAgyDataDir());
    const data = {
      count: overview.history.length,
      pendingConflictCount: overview.pendingConflicts.length,
      activeForkCount: overview.activeForks.length,
      busyStagedCount: overview.busyStaged.length,
      conflicts: overview.history,
      ...overview,
    };
    output(data, asJson, [
      `Conflicts overview: pending=${overview.pendingConflicts.length}, activeForks=${overview.activeForks.length}, busyStaged=${overview.busyStaged.length}, history=${overview.history.length}`,
      ...(overview.pendingConflicts.length ? [
        '  Pending manual review:',
        ...overview.pendingConflicts.map((p) => `    - ${p.conversationId} "${p.title}" (local=${p.localStepCount ?? '?'}, remote=${p.stepCount}, by=${p.updatedByName})`),
      ] : []),
      ...(overview.activeForks.length ? [
        '  Active conflict forks:',
        ...overview.activeForks.map((f) => `    - ${f.forkConversationId} "${f.forkTitle}" (${f.forkSteps} steps) vs orig=${f.originalConversationId || 'unmatched'} (${f.originalSteps ?? '?'} steps)`),
      ] : []),
      ...(overview.history.length ? [
        '  Recent history:',
        ...overview.history.slice(0, 20).map((c) => `    - [${c.recordedAt}] orig=${c.originalConversationId} policy=${c.policy || 'fork'} resolved=${Boolean(c.resolved)} winner=${c.winner} fork=${c.forkConversationId || '-'} trash=${c.trashExists ? 'yes' : 'no'}`),
      ] : []),
    ]);
    return;
  }

  if (cmd === 'resolve-conflict') {
    const agyDir = getAgyDataDir();
    let res;
    if (flags.fork) {
      const action = String(flags.action || '');
      if (!action) throw new Error('Usage: resolve-conflict --fork <uuid> [--orig <uuid>] --action keep-original|use-fork|keep-both');
      res = await resolveForkConversation(agyDir, {
        forkCid: String(flags.fork),
        originalCid: flags.orig ? String(flags.orig) : undefined,
        action,
      });
    } else if (flags.staged) {
      const choice = String(flags.choice || '');
      if (!choice) throw new Error('Usage: resolve-conflict --staged <uuid> --choice keep-local|use-remote|fork');
      res = await resolveStagedConflict(agyDir, {
        cid: String(flags.staged),
        choice,
      });
    } else if (flags['restore-trash']) {
      res = await restoreArchivedConflict(agyDir, {
        trashPath: String(flags['restore-trash']),
      });
    } else {
      throw new Error('Usage: resolve-conflict (--fork <uuid> --action ... | --staged <uuid> --choice ... | --restore-trash <path>)');
    }
    output(res, asJson, [
      `Resolved: ${JSON.stringify(res)}`,
    ]);
    return;
  }

  if (cmd === 'peek') {
    if (!flags.id) throw new Error('Usage: peek --id <uuid> [--tail 20]');
    const res = await peekConversation(String(flags.id), { tail: flags.tail ? Number(flags.tail) : 20 });
    output(res, asJson, [
      `Peek ${res.conversationId} (source=${res.source}, title="${res.meta?.title || ''}", messages=${res.totalMessages}):`,
      ...res.messages.map((m) => `\n[${m.role}]${m.createdAt ? ` (${m.createdAt})` : ''}\n${m.content}`),
    ]);
    return;
  }

  if (cmd === 'map-path') {
    const sub = args[0] || 'list';
    const cfg = loadConfig();
    if (sub === 'set') {
      const [key, localPath] = args.slice(1);
      if (!key || !localPath) throw new Error('Usage: map-path set <key> <localPath>');
      cfg.pathMap = { ...(cfg.pathMap || {}), [key]: localPath };
      saveConfig(cfg);
      output({ ok: true, pathMap: cfg.pathMap }, asJson, [`Mapped ${key} -> ${localPath}`]);
      return;
    }
    if (sub === 'remove') {
      const [key] = args.slice(1);
      if (!key) throw new Error('Usage: map-path remove <key>');
      const next = { ...(cfg.pathMap || {}) };
      delete next[key];
      cfg.pathMap = next;
      saveConfig(cfg);
      output({ ok: true, pathMap: cfg.pathMap }, asJson, [`Removed mapping ${key}`]);
      return;
    }
    if (sub === 'add-git-root') {
      const [dir] = args.slice(1);
      if (!dir) throw new Error('Usage: map-path add-git-root <dir>');
      const set = new Set(cfg.gitScanRoots || []);
      set.add(dir);
      cfg.gitScanRoots = [...set];
      saveConfig(cfg);
      output({ ok: true, gitScanRoots: cfg.gitScanRoots }, asJson, [`Added git scan root: ${dir}`]);
      return;
    }
    if (sub === 'discover') {
      const discovered = discoverGitRemotes(cfg.gitScanRoots || []);
      output({ gitScanRoots: cfg.gitScanRoots, repos: discovered.byPath }, asJson, [
        `Discovered Git repos (${discovered.byPath.length}):`,
        ...discovered.byPath.map((r) => `  - ${r.remoteUrl} -> ${r.repoPath}`),
      ]);
      return;
    }
    output({ pathMap: cfg.pathMap, gitScanRoots: cfg.gitScanRoots, fallbackWorkspace: cfg.fallbackWorkspace }, asJson, [
      `pathMap: ${JSON.stringify(cfg.pathMap, null, 2)}`,
      `gitScanRoots: ${JSON.stringify(cfg.gitScanRoots)}`,
      `fallbackWorkspace: ${cfg.fallbackWorkspace}`,
    ]);
    return;
  }

  if (cmd === 'schedule') {
    const sub = args[0] || 'status';
    if (sub === 'install') {
      const res = installSchedule(__filename, {
        intervalMin: flags['interval-min'] ? Number(flags['interval-min']) : 15,
        dryRun: Boolean(flags['dry-run']),
      });
      output(res, asJson, [JSON.stringify(res, null, 2)]);
      return;
    }
    if (sub === 'uninstall') {
      const res = uninstallSchedule();
      output(res, asJson, [JSON.stringify(res, null, 2)]);
      return;
    }
    const res = getScheduleStatus();
    output(res, asJson, [JSON.stringify(res, null, 2)]);
    return;
  }

  if (cmd === 'check-update') {
    const res = await checkForUpdates({
      pluginName: 'agy-chat-sync',
      pluginRootDir: PLUGIN_ROOT,
      force: !flags.cached,
      repo: flags.repo ? String(flags.repo) : undefined,
    });
    output(res, asJson, res.ok ? [
      `agy-chat-sync current=v${res.currentVersion} latest=v${res.latestVersion} source=${res.source}${res.fromCache ? ' (cached)' : ''}`,
      res.hasUpdate ? `  Update available: ${res.releaseUrl}` : '  Up to date.',
      res.hasUpdate ? `  Run: ${res.updateCommand}` : '',
    ].filter(Boolean) : [
      `Update check failed (current=v${res.currentVersion}): ${res.error}`,
    ]);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'unlock') {
    const res = clearSyncLock({ killIfAlive: Boolean(flags.force) });
    output(res, asJson, [
      res.cleared
        ? `Cleared sync lock (wasStale=${Boolean(res.wasStale)}${res.killedPid ? `, killedPid=${res.killedPid}` : ''}).`
        : `Lock not cleared: ${res.reason}`,
    ]);
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run with --help for usage.`);
}

main().catch((err) => {
  console.error(`[agy-chat-sync] ${err.message}`);
  process.exit(1);
});
