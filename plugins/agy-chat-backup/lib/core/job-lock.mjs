import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_HEARTBEAT_MS = 15 * 1000;
export const DEFAULT_STALE_HEARTBEAT_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;

function readProcessCommand(pid) {
  if (process.platform === 'win32') return null;
  try {
    const res = spawnSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    if (res.status !== 0) return '';
    return String(res.stdout || '').trim();
  } catch {
    return null;
  }
}

export function isProcessAlive(pid, expectedHints = []) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err && err.code === 'ESRCH') return false;
    // EPERM or other errors imply process exists
  }

  if (process.platform !== 'win32' && Array.isArray(expectedHints) && expectedHints.length > 0) {
    const cmd = readProcessCommand(pid);
    if (cmd !== null) {
      if (!cmd) return false;
      const lower = cmd.toLowerCase();
      if (!expectedHints.some((h) => lower.includes(String(h).toLowerCase()))) {
        return false;
      }
    }
  }
  return true;
}

export function readLockInfo(lockPath, opts = {}) {
  const staleHeartbeatMs = opts.staleHeartbeatMs ?? DEFAULT_STALE_HEARTBEAT_MS;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const expectedHints = opts.expectedHints ?? ['node'];

  if (!fs.existsSync(lockPath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return { corrupted: true, stale: true, alive: false, lockPath };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { corrupted: true, stale: true, alive: false, lockPath };
  }

  const pid = Number(parsed.pid);
  const alive = isProcessAlive(pid, expectedHints);
  const startedMs = Date.parse(parsed.startedAt || '');
  const beatMs = Date.parse(parsed.updatedAt || parsed.startedAt || '');
  const now = Date.now();
  const ageMs = Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : Infinity;
  const heartbeatAgeMs = Number.isFinite(beatMs) ? Math.max(0, now - beatMs) : Infinity;
  const stale = !alive || (parsed.updatedAt ? heartbeatAgeMs > staleHeartbeatMs : ageMs > maxAgeMs);

  return {
    ...parsed,
    pid,
    lockPath,
    alive,
    stale,
    ageMs,
    heartbeatAgeMs,
  };
}

function unlinkIfSameLock(lockPath, expectedToken, expectedPid) {
  try {
    if (!fs.existsSync(lockPath)) return;
    let cur;
    try {
      cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch {
      fs.unlinkSync(lockPath);
      return;
    }
    const tokenMatch = expectedToken && cur?.token === expectedToken;
    const pidMatch = !expectedToken && Number(cur?.pid) === Number(expectedPid);
    if (tokenMatch || pidMatch) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // ignore vanished file
  }
}

function writeLockAtomic(lockPath, payload) {
  const tmp = `${lockPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmp, lockPath);
}

export function getActiveLock(lockPath, opts = {}) {
  const info = readLockInfo(lockPath, opts);
  if (!info) return null;
  if (info.stale) {
    unlinkIfSameLock(lockPath, info.token, info.pid);
    return null;
  }
  return info;
}

export function acquireJobLock(lockPath, rawOpts = {}) {
  const opts = typeof rawOpts === 'number' ? { maxAgeMs: rawOpts } : (rawOpts || {});
  const label = opts.label || 'job';
  const source = opts.source || 'cli';
  const mode = opts.mode || 'run';
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const staleHeartbeatMs = opts.staleHeartbeatMs ?? DEFAULT_STALE_HEARTBEAT_MS;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const expectedHints = opts.expectedHints ?? ['node'];

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const basePayload = { pid: process.pid, token, source, mode, startedAt };

  const tryOpen = () => {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify({ ...basePayload, updatedAt: startedAt }), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  };

  let acquired = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      tryOpen();
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const info = readLockInfo(lockPath, { staleHeartbeatMs, maxAgeMs, expectedHints });
      if (!info || info.stale) {
        if (info) unlinkIfSameLock(lockPath, info.token, info.pid);
        continue;
      }
      const lockErr = new Error(`Another ${label} job is already running (source: ${info.source || 'background'}, pid: ${info.pid}).`);
      lockErr.code = 'LOCK_HELD';
      lockErr.lockInfo = info;
      throw lockErr;
    }
  }

  if (!acquired) {
    const info = readLockInfo(lockPath, { staleHeartbeatMs, maxAgeMs, expectedHints });
    const lockErr = new Error(`Another ${label} job is already running${info?.pid ? ` (source: ${info.source || 'background'}, pid: ${info.pid})` : ''}.`);
    lockErr.code = 'LOCK_HELD';
    lockErr.lockInfo = info;
    throw lockErr;
  }

  let released = false;
  const timer = heartbeatMs > 0
    ? setInterval(() => {
      if (released) return;
      try {
        if (!fs.existsSync(lockPath)) return;
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (cur?.token !== token) return;
        writeLockAtomic(lockPath, { ...basePayload, updatedAt: new Date().toISOString() });
      } catch {
        // ignore transient heartbeat failure
      }
    }, heartbeatMs)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  return () => {
    if (released) return;
    released = true;
    if (timer) clearInterval(timer);
    unlinkIfSameLock(lockPath, token, process.pid);
  };
}

export function forceClearLock(lockPath, opts = {}) {
  const killIfAlive = Boolean(opts.killIfAlive);
  const expectedHints = opts.expectedHints ?? ['node'];
  const killHints = opts.killHints ?? ['agy-chat-'];
  const info = readLockInfo(lockPath, {
    staleHeartbeatMs: opts.staleHeartbeatMs,
    maxAgeMs: opts.maxAgeMs,
    expectedHints,
  });
  if (!info) return { cleared: false, reason: 'no-lock' };

  if (info.stale || !info.alive) {
    unlinkIfSameLock(lockPath, info.token, info.pid);
    return { cleared: true, wasStale: true, killedPid: null, previous: info };
  }

  if (info.pid === process.pid) {
    return { cleared: false, reason: 'owned-by-current-process', previous: info };
  }

  if (killIfAlive && info.alive) {
    const cmd = readProcessCommand(info.pid);
    const lowerCmd = String(cmd || '').toLowerCase();
    const safeToKill = process.platform === 'win32'
      ? false
      : Boolean(
        cmd
        && !lowerCmd.includes('mcp-server.mjs')
        && killHints.some((h) => lowerCmd.includes(String(h).toLowerCase())),
      );
    if (safeToKill) {
      try {
        process.kill(info.pid, 'SIGTERM');
      } catch {
        // ignore if exited right before kill
      }
      unlinkIfSameLock(lockPath, info.token, info.pid);
      return { cleared: true, wasStale: false, killedPid: info.pid, previous: info };
    }
    return { cleared: false, reason: 'unsafe-to-kill', previous: info };
  }

  return { cleared: false, reason: 'active-process', previous: info };
}
