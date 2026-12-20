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

export function pruneExpiredTrash(retentionDays = 30) {
  const root = getTrashDir();
  if (!fs.existsSync(root) || retentionDays <= 0) return 0;
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const name of fs.readdirSync(root)) {
    const full = path.join(root, name);
    try {
      const st = fs.statSync(full);
      if (st.mtimeMs < cutoffMs) {
        fs.rmSync(full, { recursive: true, force: true });
        removed++;
      }
    } catch {
      // ignore
    }
  }
  return removed;
}
