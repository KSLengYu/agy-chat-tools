#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgyDataDir, getPlatformKind } from '../lib/core/agy-paths.mjs';
import { exportConversationMarkdown } from '../lib/core/conv-snapshot.mjs';
import { listAllLocalConversations } from '../lib/core/local-index.mjs';
import { createTransport, findRcloneBinary, isLocalRemoteSpec } from '../lib/core/rclone-transport.mjs';
import { getSqliteAvailability } from '../lib/core/sqlite-backup.mjs';
import { checkForUpdates, readInstalledVersion } from '../lib/core/update-checker.mjs';
import { runBackup } from '../lib/backup-engine.mjs';
import { clearBackupLock, getConfigPath, loadConfig, loadState, saveConfig } from '../lib/config.mjs';
import { listRemoteBackups, runRestore } from '../lib/restore-engine.mjs';
import { getScheduleStatus, installSchedule, uninstallSchedule } from '../lib/scheduler.mjs';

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

function output(data, asJson, humanLines) {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(humanLines.join('\n'));
  }
}

function formatBytes(n) {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

async function main() {
  const { cmd, args, flags } = parseArgs(process.argv.slice(2));
  const asJson = Boolean(flags.json);
  const quiet = Boolean(flags.quiet);

  if (cmd === 'help' || flags.help) {
    console.log([
      'agy-chat-backup CLI',
      'Commands:',
      '  init --remote <gdrive:AGY-Chat-Backup|local:/path> [--profile core|standard|full] [--auto-hook] [--keep 30] [--no-markdown]',
      '  status [--json]',
      '  doctor [--json]',
      '  backup [--remote ...] [--profile ...] [--only <uuid>] [--dry-run] [--json] [--quiet]',
      '  list [--remote ...] [--json]',
      '  restore (--id <uuid> | --snapshot <id|latest>) [--version <ver>] [--overwrite] [--dry-run] [--remote ...] [--json]',
      '  export-md --id <uuid> --out <file.md> [--json]',
      '  schedule (install|uninstall|status) [--interval-min 60] [--dry-run] [--json]',
      '  check-update [--cached] [--repo <owner/name>] [--json]',
      '  unlock [--force] [--json]',
    ].join('\n'));
    return;
  }

  if (cmd === 'init') {
    const cfg = loadConfig();
    if (flags.remote) cfg.remote = String(flags.remote);
    if (flags.profile) cfg.profile = String(flags.profile);
    if (flags.keep !== undefined) cfg.keepSnapshots = Number(flags.keep);
    if (flags['max-brain-mb'] !== undefined) cfg.maxBrainFileMb = Number(flags['max-brain-mb']);
    if (flags['auto-hook']) cfg.autoHook = true;
    if (flags['no-auto-hook']) cfg.autoHook = false;
    if (flags['no-markdown']) cfg.exportMarkdown = false;
    if (flags.markdown) cfg.exportMarkdown = true;
    if (flags['hook-interval-min'] !== undefined) cfg.hookMinIntervalMin = Number(flags['hook-interval-min']);
    if (flags.concurrency !== undefined) cfg.concurrency = Number(flags.concurrency);
    if (flags['rclone-path']) cfg.rclonePath = String(flags['rclone-path']);
    if (flags['device-name']) cfg.deviceName = String(flags['device-name']);
    const saved = saveConfig(cfg);
    output({ ok: true, configPath: saved, config: cfg }, asJson, [
      `Saved config: ${saved}`,
      `remote=${cfg.remote || '(unset)'} profile=${cfg.profile} autoHook=${cfg.autoHook} keepSnapshots=${cfg.keepSnapshots}`,
    ]);
    return;
  }

  if (cmd === 'status') {
    const cfg = loadConfig();
    const state = loadState();
    const agyDir = getAgyDataDir();
    const localConvs = await listAllLocalConversations(agyDir);
    const data = {
      version: readInstalledVersion(PLUGIN_ROOT),
      configPath: getConfigPath(),
      configured: Boolean(cfg.remote),
      remote: cfg.remote,
      profile: cfg.profile,
      autoHook: cfg.autoHook,
      agyDataDir: agyDir,
      localConversations: localConvs.length,
      trackedConversations: Object.keys(state.conversations || {}).length,
      lastBackupAt: state.lastBackupAt,
      lastSnapshotId: state.lastSnapshotId || null,
      schedule: getScheduleStatus(),
    };
    output(data, asJson, [
      `AGY Chat Backup (${getPlatformKind()})`,
      `  Config: ${data.configPath} (remote=${data.remote || 'unset'})`,
      `  Profile: ${data.profile} | autoHook: ${data.autoHook}`,
      `  Local conversations: ${data.localConversations} | Backed up: ${data.trackedConversations}`,
      `  Last backup: ${data.lastBackupAt || 'never'} (${data.lastSnapshotId || '-'})`,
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
      agyDataDir: agyDir,
      agyDataDirExists: fs.existsSync(agyDir),
      localConversations: localConvs.length,
      sqlite,
      rclone,
      remoteConfigured: Boolean(cfg.remote),
      remoteCheck,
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

  if (cmd === 'backup') {
    const onlyIds = flags.only ? String(flags.only).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    let res;
    try {
      res = await runBackup({
        remote: flags.remote ? String(flags.remote) : undefined,
        profile: flags.profile ? String(flags.profile) : undefined,
        concurrency: flags.concurrency !== undefined ? Number(flags.concurrency) : undefined,
        dryRun: Boolean(flags['dry-run']),
        onlyIds,
        exportMarkdown: flags['no-markdown'] ? false : undefined,
        source: flags.source ? String(flags.source) : (quiet ? 'schedule' : 'cli'),
      });
    } catch (err) {
      if (err?.code === 'LOCK_HELD' && quiet) return;
      throw err;
    }
    if (!quiet) {
      output(res, asJson, [
        `${res.dryRun ? '[DRY-RUN] ' : ''}${res.interrupted ? '[INTERRUPTED] ' : ''}Backup finished: scanned=${res.scanned} uploaded=${res.uploaded} unchanged=${res.skippedUnchanged} errors=${res.errors.length}`,
        `  remote=${res.remote} profile=${res.profile} concurrency=${res.concurrency} bytes=${formatBytes(res.dryRun ? res.approxUploadBytes : res.actualUploadBytes)}`,
        res.snapshotId ? `  snapshotId=${res.snapshotId}` : '',
        res.prunedSnapshots ? `  pruned snapshots=${res.prunedSnapshots} versions=${res.prunedVersions}` : '',
        ...res.errors.map((e) => `  ERROR ${e.conversationId}: ${e.error}`),
      ].filter(Boolean));
    }
    if (res.interrupted) process.exitCode = 130;
    else if (res.errors.length > 0 && !res.dryRun) process.exitCode = 1;
    return;
  }

  if (cmd === 'list') {
    const res = listRemoteBackups({ remote: flags.remote ? String(flags.remote) : undefined });
    output(res, asJson, [
      `Remote: ${res.remote}`,
      `Snapshots (${res.snapshots.length}):`,
      ...res.snapshots.slice(0, 20).map((s) => `  - ${s.snapshotId} (${s.conversationCount} convs, ${s.profile}, ${s.deviceName})`),
      `Conversations (${res.conversations.length}):`,
      ...res.conversations.slice(0, 20).map((c) => `  - ${c.conversationId} | ${c.stepCount} steps | ${c.title}`),
    ]);
    return;
  }

  if (cmd === 'restore') {
    const res = await runRestore({
      remote: flags.remote ? String(flags.remote) : undefined,
      conversationId: flags.id ? String(flags.id) : undefined,
      snapshotId: flags.snapshot ? String(flags.snapshot) : undefined,
      versionId: flags.version ? String(flags.version) : undefined,
      overwrite: Boolean(flags.overwrite),
      dryRun: Boolean(flags['dry-run']),
    });
    output(res, asJson, [
      `${res.dryRun ? '[DRY-RUN] ' : ''}Restore finished: targets=${res.totalTargets} restored=${res.restored} skipped=${res.skipped} errors=${res.errors.length}`,
      ...res.results.map((r) => `  - ${r.conversationId}: ${r.action}${r.error ? ` (${r.error})` : ''}`),
    ]);
    if (res.errors.length > 0) process.exitCode = 1;
    return;
  }

  if (cmd === 'export-md') {
    if (!flags.id || !flags.out) {
      throw new Error('Usage: export-md --id <uuid> --out <file.md>');
    }
    const outPath = await exportConversationMarkdown(getAgyDataDir(), String(flags.id), path.resolve(String(flags.out)));
    output({ ok: true, outPath }, asJson, [`Exported Markdown: ${outPath}`]);
    return;
  }

  if (cmd === 'schedule') {
    const sub = args[0] || 'status';
    if (sub === 'install') {
      const res = installSchedule(__filename, {
        intervalMin: flags['interval-min'] ? Number(flags['interval-min']) : 60,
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
      pluginName: 'agy-chat-backup',
      pluginRootDir: PLUGIN_ROOT,
      force: !flags.cached,
      repo: flags.repo ? String(flags.repo) : undefined,
    });
    output(res, asJson, res.ok ? [
      `agy-chat-backup current=v${res.currentVersion} latest=v${res.latestVersion} source=${res.source}${res.fromCache ? ' (cached)' : ''}`,
      res.hasUpdate ? `  Update available: ${res.releaseUrl}` : '  Up to date.',
      res.hasUpdate ? `  Run: ${res.updateCommand}` : '',
    ].filter(Boolean) : [
      `Update check failed (current=v${res.currentVersion}): ${res.error}`,
    ]);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'unlock') {
    const res = clearBackupLock({ killIfAlive: Boolean(flags.force) });
    output(res, asJson, [
      res.cleared
        ? `Cleared backup lock (wasStale=${Boolean(res.wasStale)}${res.killedPid ? `, killedPid=${res.killedPid}` : ''}).`
        : `Lock not cleared: ${res.reason}`,
    ]);
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run with --help for usage.`);
}

main().catch((err) => {
  console.error(`[agy-chat-backup] ${err.message}`);
  process.exit(1);
});
