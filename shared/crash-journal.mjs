import fs from 'node:fs';
import path from 'node:path';

/**
 * Simple FIFO promise-chain mutex to serialize shared local writes across concurrent workers.
 */
export function createAsyncMutex() {
  let chain = Promise.resolve();
  return function runExclusive(fn) {
    const next = chain.then(() => fn(), () => fn());
    chain = next.catch(() => {});
    return next;
  };
}

/**
 * Runs workerFn over items with bounded concurrency (1..8, default 4).
 * Stops launching new items once shouldStopFn() returns true, and waits for in-flight workers to finish.
 */
export async function runWithConcurrency(items, concurrency = 4, workerFn, shouldStopFn = () => false) {
  const limit = Math.max(1, Math.min(8, Math.floor(Number(concurrency) || 4)));
  let cursor = 0;
  let stoppedEarly = false;

  const runner = async () => {
    while (true) {
      if (shouldStopFn()) {
        stoppedEarly = true;
        return;
      }
      const idx = cursor++;
      if (idx >= items.length) return;
      await workerFn(items[idx], idx);
    }
  };

  const workers = [];
  const count = Math.min(limit, Math.max(1, items.length));
  for (let i = 0; i < count; i++) {
    workers.push(runner());
  }
  await Promise.all(workers);
  return { stoppedEarly, dispatched: cursor, total: items.length };
}

/**
 * Graceful shutdown controller handling SIGINT, SIGTERM, SIGHUP (plus optional AbortSignal for tests).
 * First signal requests graceful stop; second signal allows default termination.
 */
export function createShutdownController(externalSignal = null) {
  let stopping = Boolean(externalSignal?.aborted);
  let signalName = stopping ? 'abort' : null;
  const listeners = new Map();

  const onSignal = (sig) => {
    if (stopping) {
      process.exit(130);
    }
    stopping = true;
    signalName = sig;
  };

  const onAbort = () => {
    stopping = true;
    signalName = 'abort';
  };

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const handler = () => onSignal(sig);
    listeners.set(sig, handler);
    try {
      process.on(sig, handler);
    } catch {
      // Some signals may be unavailable on Windows
    }
  }

  if (externalSignal) {
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }

  return {
    isStopping: () => stopping,
    signalName: () => signalName,
    dispose: () => {
      for (const [sig, handler] of listeners.entries()) {
        try { process.removeListener(sig, handler); } catch { /* ignore */ }
      }
      if (externalSignal) {
        try { externalSignal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
    },
  };
}

export function getJournalDir(pluginDataDir) {
  return path.join(pluginDataDir, 'journal');
}

export function getManagedTempRoot(pluginDataDir) {
  return path.join(pluginDataDir, 'tmp');
}

export function writeJournal(pluginDataDir, cid, record) {
  const dir = getJournalDir(pluginDataDir);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${cid}.json`);
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({
    ...record,
    conversationId: cid,
    writtenAt: record.writtenAt || new Date().toISOString(),
  }, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return filePath;
}

export function clearJournal(pluginDataDir, cid) {
  const filePath = path.join(getJournalDir(pluginDataDir), `${cid}.json`);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

export function listJournals(pluginDataDir) {
  const dir = getJournalDir(pluginDataDir);
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      entries.push({ ...parsed, journalPath: full });
    } catch {
      // Remove unreadable half-written temp file? Leave only .json; skip corrupt
    }
  }
  return entries.sort((a, b) => String(a.writtenAt || '').localeCompare(String(b.writtenAt || '')));
}

export function createManagedTempDir(pluginDataDir, prefix = 'work') {
  const root = getManagedTempRoot(pluginDataDir);
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, `${prefix}-`));
}

/**
 * Cleans orphaned files/directories under <pluginDataDir>/tmp/ except any paths
 * currently referenced by pending write-ahead journal records.
 */
export function cleanupStaleTempDirs(pluginDataDir) {
  const root = getManagedTempRoot(pluginDataDir);
  if (!fs.existsSync(root)) return 0;

  const protectedPaths = new Set();
  for (const j of listJournals(pluginDataDir)) {
    if (j.stagedBundlePath) {
      protectedPaths.add(path.resolve(j.stagedBundlePath));
    }
  }

  let removed = 0;
  for (const name of fs.readdirSync(root)) {
    const full = path.resolve(root, name);
    if (protectedPaths.has(full)) continue;
    let containsProtected = false;
    for (const p of protectedPaths) {
      if (p.startsWith(full + path.sep)) {
        containsProtected = true;
        break;
      }
    }
    if (containsProtected) continue;
    try {
      fs.rmSync(full, { recursive: true, force: true });
      removed++;
    } catch {
      // ignore
    }
  }
  return removed;
}
