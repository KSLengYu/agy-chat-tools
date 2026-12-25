import fs from 'node:fs';
import path from 'node:path';
import { listJournals } from './core/crash-journal.mjs';
import { getConflictsPath, getStagingDir, getStatePath, getSyncDataDir, getTrashDir } from './config.mjs';

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function loadSyncState() {
  const p = getStatePath();
  if (!fs.existsSync(p)) {
    return { formatVersion: 1, lastSyncAt: null, conversations: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!parsed.conversations || typeof parsed.conversations !== 'object') {
      parsed.conversations = {};
    }
    return parsed;
  } catch {
    return { formatVersion: 1, lastSyncAt: null, conversations: {} };
  }
}

export function saveSyncState(state) {
  writeJsonAtomic(getStatePath(), state);
}

export function loadConflicts() {
  const p = getConflictsPath();
  if (!fs.existsSync(p)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function appendConflict(entry) {
  const list = loadConflicts();
  list.push({
    ...entry,
    recordedAt: entry.recordedAt || new Date().toISOString(),
  });
  // Keep latest 500 records
  const trimmed = list.length > 500 ? list.slice(-500) : list;
  writeJsonAtomic(getConflictsPath(), trimmed);
}

export function markConflictResolved(matcherFn, resolutionMeta = {}) {
  if (typeof matcherFn !== 'function') return 0;
  const list = loadConflicts();
  const resolvedAt = resolutionMeta.resolvedAt || new Date().toISOString();
  let updated = 0;
  const next = list.map((entry) => {
    if (!matcherFn(entry)) return entry;
    updated++;
    return {
      ...entry,
      ...resolutionMeta,
      resolved: true,
      resolvedAt,
    };
  });
  if (updated > 0) writeJsonAtomic(getConflictsPath(), next);
  return updated;
}

export function listStagedEntries() {
  const dir = getStagingDir();
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    const metaPath = path.join(dir, name, 'stage.json');
    if (!fs.existsSync(metaPath)) continue;
    try {
      entries.push({ ...JSON.parse(fs.readFileSync(metaPath, 'utf8')), stageDir: path.join(dir, name) });
    } catch {
      // ignore corrupted stage meta
    }
  }
  return entries.sort((a, b) => String(b.stagedAt || '').localeCompare(String(a.stagedAt || '')));
}

export function removeStagedEntry(cid) {
  const stageDir = path.join(getStagingDir(), cid);
  if (fs.existsSync(stageDir)) {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

export function getPendingJournals() {
  return listJournals(getSyncDataDir());
}

function dirSizeBytes(targetPath) {
  let total = 0;
  try {
    const st = fs.lstatSync(targetPath);
    if (!st.isDirectory()) return st.size;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      const child = path.join(targetPath, entry.name);
      if (entry.isDirectory()) total += dirSizeBytes(child);
      else if (entry.isFile()) total += fs.lstatSync(child).size;
    }
  } catch {
    // ignore vanished entries
  }
  return total;
}

export function pruneExpiredTrash(retentionDays = 7, maxTrashMb = 512, protectedPaths = null) {
  const root = getTrashDir();
  if (!fs.existsSync(root)) return 0;

  const protectedSet = new Set();
  if (protectedPaths) {
    for (const p of protectedPaths) {
      if (p) protectedSet.add(path.resolve(p));
    }
  }
  for (const j of getPendingJournals()) {
    if (j.trashPath) protectedSet.add(path.resolve(j.trashPath));
  }

  const hasAgeLimit = Number(retentionDays) > 0;
  const cutoffMs = hasAgeLimit ? Date.now() - Number(retentionDays) * 24 * 60 * 60 * 1000 : 0;
  const maxBytes = Number(maxTrashMb) > 0 ? Number(maxTrashMb) * 1024 * 1024 : Infinity;
  let removed = 0;
  const remaining = [];

  for (const name of fs.readdirSync(root)) {
    const full = path.resolve(root, name);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (hasAgeLimit && st.mtimeMs < cutoffMs && !protectedSet.has(full)) {
      try {
        fs.rmSync(full, { recursive: true, force: true });
        removed++;
        continue;
      } catch {
        // fall through to size accounting
      }
    }
    remaining.push({ full, mtimeMs: st.mtimeMs, protected: protectedSet.has(full) });
  }

  if (Number.isFinite(maxBytes)) {
    let totalBytes = 0;
    for (const item of remaining) {
      item.sizeBytes = dirSizeBytes(item.full);
      totalBytes += item.sizeBytes;
    }
    if (totalBytes > maxBytes) {
      remaining.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of remaining) {
        if (totalBytes <= maxBytes) break;
        if (item.protected) continue;
        try {
          fs.rmSync(item.full, { recursive: true, force: true });
          totalBytes -= item.sizeBytes;
          removed++;
        } catch {
          // ignore
        }
      }
    }
  }
  return removed;
}
