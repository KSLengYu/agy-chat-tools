import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPluginDataDir } from './core/agy-paths.mjs';
import { acquireJobLock, forceClearLock, getActiveLock } from './core/job-lock.mjs';

export const PLUGIN_NAME = 'agy-chat-sync';
export const CONFLICT_POLICIES = ['keep-winner', 'manual', 'fork'];

export function getSyncDataDir() {
  return getPluginDataDir(PLUGIN_NAME);
}

export function getConfigPath() {
  return path.join(getSyncDataDir(), 'config.json');
}

export function getStatePath() {
  return path.join(getSyncDataDir(), 'sync-state.json');
}

export function getConflictsPath() {
  return path.join(getSyncDataDir(), 'conflicts.json');
}

export function getStagingDir() {
  return path.join(getSyncDataDir(), 'staging');
}

export function getTrashDir() {
  return path.join(getSyncDataDir(), 'sync-trash');
}

export function getLockPath() {
  return path.join(getSyncDataDir(), 'sync.lock');
}

export function getHookStatePath() {
  return path.join(getSyncDataDir(), 'hook-state.json');
}

export function defaultConfig() {
  const host = os.hostname() || 'device';
  const safeHost = host.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase().slice(0, 24) || 'device';
  return {
    remote: '',
    deviceId: `${safeHost}-${crypto.randomBytes(4).toString('hex')}`,
    deviceName: host,
    profile: 'core',
    maxBrainFileMb: 50,
    pathMap: {},
    gitScanRoots: [path.join(os.homedir(), 'Desktop')],
    fallbackWorkspace: os.homedir(),
    projectIdMap: {},
    leaseTtlSec: 120,
    walQuietSec: 15,
    trashRetentionDays: 7,
    maxTrashMb: 512,
    conflictPolicy: 'keep-winner',
    autoHook: false,
    hookMinIntervalMin: 5,
    concurrency: 4,
    rclonePath: '',
  };
}

export function loadConfig() {
  const p = getConfigPath();
  if (!fs.existsSync(p)) return defaultConfig();
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    const defaults = defaultConfig();
    return {
      ...defaults,
      ...parsed,
      conflictPolicy: CONFLICT_POLICIES.includes(parsed.conflictPolicy) ? parsed.conflictPolicy : defaults.conflictPolicy,
      deviceId: parsed.deviceId || defaults.deviceId,
      deviceName: parsed.deviceName || defaults.deviceName,
    };
  } catch (err) {
    throw new Error(`Failed to parse ${p}: ${err.message}`);
  }
}

export function saveConfig(cfg) {
  const p = getConfigPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, p);
  return p;
}

export function acquireLock(opts = {}) {
  const normalized = typeof opts === 'number' ? { maxAgeMs: opts } : (opts || {});
  return acquireJobLock(getLockPath(), { label: 'sync', ...normalized });
}

export function getActiveLockInfo(opts = {}) {
  return getActiveLock(getLockPath(), opts);
}

export function isLockActive(opts = {}) {
  return Boolean(getActiveLockInfo(opts));
}

export function clearSyncLock(opts = {}) {
  return forceClearLock(getLockPath(), opts);
}
