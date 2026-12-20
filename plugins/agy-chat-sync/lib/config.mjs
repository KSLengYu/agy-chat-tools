import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPluginDataDir } from './core/agy-paths.mjs';

export const PLUGIN_NAME = 'agy-chat-sync';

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
    trashRetentionDays: 30,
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

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function acquireLock(staleMs = 30 * 60 * 1000) {
  const lockPath = getLockPath();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tryOpen = () => {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8');
    fs.closeSync(fd);
    return () => {
      try {
        if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    };
  };

  try {
    return tryOpen();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    try {
      const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const age = Date.now() - Date.parse(info.startedAt || 0);
      if (!isPidAlive(info.pid) || age > staleMs) {
        fs.unlinkSync(lockPath);
        return tryOpen();
      }
    } catch {
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
      return tryOpen();
    }
    throw new Error(`Another sync job is already running (lock: ${lockPath}).`);
  }
}

export function isLockActive(staleMs = 30 * 60 * 1000) {
  const lockPath = getLockPath();
  if (!fs.existsSync(lockPath)) return false;
  try {
    const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const age = Date.now() - Date.parse(info.startedAt || 0);
    return isPidAlive(info.pid) && age <= staleMs;
  } catch {
    return false;
  }
}
