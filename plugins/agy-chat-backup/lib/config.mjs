import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPluginDataDir } from './core/agy-paths.mjs';

export const PLUGIN_NAME = 'agy-chat-backup';

export function getBackupDataDir() {
  return getPluginDataDir(PLUGIN_NAME);
}

export function getConfigPath() {
  return path.join(getBackupDataDir(), 'config.json');
}

export function getStatePath() {
  return path.join(getBackupDataDir(), 'backup-state.json');
}

export function getLockPath() {
  return path.join(getBackupDataDir(), 'backup.lock');
}

export function getHookStatePath() {
  return path.join(getBackupDataDir(), 'hook-state.json');
}

export function getPreRestoreDir() {
  return path.join(getBackupDataDir(), 'pre-restore-backup');
}

export function defaultConfig() {
  return {
    remote: '',
    profile: 'core',
    maxBrainFileMb: 50,
    exportMarkdown: true,
    keepSnapshots: 30,
    autoHook: false,
    hookMinIntervalMin: 15,
    concurrency: 4,
    rclonePath: '',
    deviceName: os.hostname(),
    pathMap: {},
    gitScanRoots: [path.join(os.homedir(), 'Desktop')],
    fallbackWorkspace: os.homedir(),
  };
}

export function loadConfig() {
  const p = getConfigPath();
  if (!fs.existsSync(p)) return defaultConfig();
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return { ...defaultConfig(), ...parsed };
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

export function loadState() {
  const p = getStatePath();
  if (!fs.existsSync(p)) {
    return { formatVersion: 1, lastBackupAt: null, conversations: {} };
  }
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return { formatVersion: 1, lastBackupAt: null, conversations: {} };
  }
}

export function saveState(state) {
  const p = getStatePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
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
    throw new Error(`Another backup job is already running (lock: ${lockPath}).`);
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
