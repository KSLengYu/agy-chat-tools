import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

let sqliteModPromise = null;
async function loadNodeSqlite() {
  if (!sqliteModPromise) {
    sqliteModPromise = import('node:sqlite').catch(() => null);
  }
  return sqliteModPromise;
}

export async function openSqliteReadOnly(dbPath) {
  const mod = await loadNodeSqlite();
  if (!mod || !mod.DatabaseSync) {
    throw new Error('node:sqlite is not available in this Node.js version (requires Node >= 22.5)');
  }
  const db = new mod.DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
  } catch {
    // Some read-only environments disallow pragma changes; ignore
  }
  return db;
}

export async function openSqliteReadWrite(dbPath) {
  const mod = await loadNodeSqlite();
  if (!mod || !mod.DatabaseSync) {
    throw new Error('node:sqlite is not available in this Node.js version (requires Node >= 22.5)');
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new mod.DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

export async function verifySqliteIntegrity(dbPath) {
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: `file missing: ${dbPath}` };
  }
  const mod = await loadNodeSqlite();
  if (mod && mod.DatabaseSync) {
    let db;
    try {
      db = new mod.DatabaseSync(dbPath, { readOnly: true });
      const row = db.prepare('PRAGMA quick_check;').get();
      const val = row ? (row.quick_check ?? Object.values(row)[0]) : '';
      if (String(val).toLowerCase() === 'ok') {
        return { ok: true, method: 'node:sqlite' };
      }
      return { ok: false, reason: String(val), method: 'node:sqlite' };
    } catch (err) {
      return { ok: false, reason: err.message, method: 'node:sqlite' };
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  const cli = spawnSync('sqlite3', ['-readonly', dbPath, 'PRAGMA quick_check;'], { encoding: 'utf8' });
  if (cli.status === 0) {
    const out = (cli.stdout || '').trim();
    return out.toLowerCase() === 'ok'
      ? { ok: true, method: 'sqlite3' }
      : { ok: false, reason: out, method: 'sqlite3' };
  }
  return { ok: false, reason: cli.stderr || 'no sqlite checker available' };
}

function removeSidecars(dbPath) {
  for (const suffix of ['-wal', '-shm']) {
    try {
      if (fs.existsSync(`${dbPath}${suffix}`)) fs.unlinkSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
}

function flattenJournalModeToDelete(dbPath, mod) {
  if (mod && mod.DatabaseSync) {
    let db;
    try {
      db = new mod.DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      // ignore if locked/readonly
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  removeSidecars(dbPath);
}

/**
 * Takes a consistent online snapshot of a potentially live WAL SQLite DB.
 * Priority: node:sqlite backup() -> sqlite3 CLI VACUUM INTO -> python3 sqlite3.backup().
 * Always runs PRAGMA quick_check on the destination snapshot.
 */
export async function backupSqliteToFile(srcDbPath, destDbPath) {
  fs.mkdirSync(path.dirname(destDbPath), { recursive: true });
  try {
    if (fs.existsSync(destDbPath)) fs.unlinkSync(destDbPath);
  } catch { /* ignore */ }
  removeSidecars(destDbPath);

  const errors = [];
  const mod = await loadNodeSqlite();

  // 1. Primary: node:sqlite online backup()
  if (mod && mod.DatabaseSync && typeof mod.backup === 'function') {
    let ro;
    try {
      ro = new mod.DatabaseSync(srcDbPath, { readOnly: true });
      try { ro.exec('PRAGMA busy_timeout = 5000;'); } catch { /* ignore */ }
      await mod.backup(ro, destDbPath);
      ro.close();
      ro = null;
      flattenJournalModeToDelete(destDbPath, mod);
      const check = await verifySqliteIntegrity(destDbPath);
      if (check.ok) return { ok: true, method: 'node:sqlite' };
      errors.push(`node:sqlite integrity failed: ${check.reason}`);
    } catch (err) {
      errors.push(`node:sqlite backup failed: ${err.message}`);
    } finally {
      try { ro?.close(); } catch { /* ignore */ }
    }
  }

  // 2. Fallback 1: sqlite3 CLI VACUUM INTO
  try {
    try { if (fs.existsSync(destDbPath)) fs.unlinkSync(destDbPath); } catch { /* ignore */ }
    removeSidecars(destDbPath);
    const escapedDest = destDbPath.replace(/'/g, "''");
    const res = spawnSync(
      'sqlite3',
      ['-readonly', srcDbPath, `VACUUM INTO '${escapedDest}';`],
      { encoding: 'utf8', timeout: 120000 },
    );
    if (res.status === 0 && fs.existsSync(destDbPath)) {
      flattenJournalModeToDelete(destDbPath, mod);
      const check = await verifySqliteIntegrity(destDbPath);
      if (check.ok) return { ok: true, method: 'sqlite3-cli' };
      errors.push(`sqlite3 integrity failed: ${check.reason}`);
    } else {
      errors.push(`sqlite3 cli failed: ${res.stderr || res.error?.message || res.status}`);
    }
  } catch (err) {
    errors.push(`sqlite3 fallback error: ${err.message}`);
  }

  // 3. Fallback 2: python3 sqlite3.Connection.backup()
  for (const py of ['python3', 'python']) {
    try {
      try { if (fs.existsSync(destDbPath)) fs.unlinkSync(destDbPath); } catch { /* ignore */ }
      removeSidecars(destDbPath);
      const script = [
        'import sqlite3, sys, urllib.parse',
        'src, dst = sys.argv[1], sys.argv[2]',
        'uri = "file:" + urllib.parse.quote(src, safe="/:\\\\") + "?mode=ro"',
        's = sqlite3.connect(uri, uri=True, timeout=5.0)',
        'd = sqlite3.connect(dst)',
        's.backup(d)',
        'd.execute("PRAGMA journal_mode=DELETE;")',
        'd.commit(); d.close(); s.close()',
      ].join('\n');
      const res = spawnSync(py, ['-c', script, srcDbPath, destDbPath], { encoding: 'utf8', timeout: 120000 });
      if (res.status === 0 && fs.existsSync(destDbPath)) {
        removeSidecars(destDbPath);
        const check = await verifySqliteIntegrity(destDbPath);
        if (check.ok) return { ok: true, method: py };
        errors.push(`${py} integrity failed: ${check.reason}`);
      } else {
        errors.push(`${py} failed: ${res.stderr || res.error?.message || res.status}`);
      }
    } catch (err) {
      errors.push(`${py} fallback error: ${err.message}`);
    }
  }

  throw new Error(`All SQLite online backup methods failed for ${srcDbPath}:\n  - ${errors.join('\n  - ')}`);
}

export function isWalRecentlyModified(dbPath, quietMs = 15000, nowMs = Date.now()) {
  let latestMtimeMs = 0;
  // Intentionally omit -shm: read-only SQLite opens recreate/touch -shm even with zero writes.
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = fs.statSync(p);
      // Ignore empty 0-byte WAL files touched only when opening read-only
      if (p.endsWith('-wal') && st.size === 0) continue;
      if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
    } catch {
      // missing file is fine
    }
  }
  if (latestMtimeMs === 0) return false;
  return nowMs - latestMtimeMs < quietMs;
}

function hashValue(hash, value) {
  if (value === null || value === undefined) {
    hash.update('\x00');
  } else if (typeof value === 'string') {
    hash.update('s:');
    hash.update(String(Buffer.byteLength(value, 'utf8')));
    hash.update(':');
    hash.update(value);
  } else if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    hash.update('b:');
    hash.update(String(value.byteLength));
    hash.update(':');
    hash.update(value);
  } else {
    hash.update('n:');
    hash.update(String(value));
  }
  hash.update('|');
}

function tableExists(db, tableName) {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?;")
    .get(tableName);
  return Boolean(row);
}

/**
 * Reads logical conversation metadata and computes a deterministic hash over
 * logical step & metadata contents (immune to SQLite WAL/page layout differences).
 */
export async function readConversationLogicalStats(dbPath) {
  const db = await openSqliteReadOnly(dbPath);
  try {
    let trajectoryId = '';
    let cascadeId = '';
    let trajectoryType = 0;
    let source = 0;
    if (tableExists(db, 'trajectory_meta')) {
      const meta = db.prepare('SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta LIMIT 1;').get();
      if (meta) {
        trajectoryId = meta.trajectory_id || '';
        cascadeId = meta.cascade_id || '';
        trajectoryType = Number(meta.trajectory_type || 0);
        source = Number(meta.source || 0);
      }
    }

    const hash = crypto.createHash('sha256');
    let stepCount = 0;
    let maxStepIdx = -1;
    if (tableExists(db, 'steps')) {
      const cntRow = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS max_idx FROM steps;').get();
      stepCount = Number(cntRow?.cnt || 0);
      maxStepIdx = Number(cntRow?.max_idx ?? -1);
      const stmt = db.prepare(
        'SELECT idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format FROM steps ORDER BY idx;',
      );
      for (const row of stmt.iterate()) {
        hash.update('STEP:');
        hashValue(hash, row.idx);
        hashValue(hash, row.step_type);
        hashValue(hash, row.status);
        hashValue(hash, row.has_subtrajectory);
        hashValue(hash, row.metadata);
        hashValue(hash, row.error_details);
        hashValue(hash, row.permissions);
        hashValue(hash, row.task_details);
        hashValue(hash, row.render_info);
        hashValue(hash, row.step_payload);
        hashValue(hash, row.step_format);
      }
    }

    if (tableExists(db, 'gen_metadata')) {
      for (const row of db.prepare('SELECT idx, data, size FROM gen_metadata ORDER BY idx;').iterate()) {
        hash.update('GEN:');
        hashValue(hash, row.idx);
        hashValue(hash, row.data);
        hashValue(hash, row.size);
      }
    }

    if (tableExists(db, 'executor_metadata')) {
      for (const row of db.prepare('SELECT idx, data FROM executor_metadata ORDER BY idx;').iterate()) {
        hash.update('EXEC:');
        hashValue(hash, row.idx);
        hashValue(hash, row.data);
      }
    }

    if (tableExists(db, 'parent_references')) {
      for (const row of db.prepare('SELECT idx, data FROM parent_references ORDER BY idx;').iterate()) {
        hash.update('PREF:');
        hashValue(hash, row.idx);
        hashValue(hash, row.data);
      }
    }

    if (tableExists(db, 'battle_mode_infos')) {
      for (const row of db.prepare('SELECT idx, data FROM battle_mode_infos ORDER BY idx;').iterate()) {
        hash.update('BATTLE:');
        hashValue(hash, row.idx);
        hashValue(hash, row.data);
      }
    }

    let trajectoryMetadataBlob = null;
    if (tableExists(db, 'trajectory_metadata_blob')) {
      const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1;").get();
      if (row && row.data) {
        trajectoryMetadataBlob = Buffer.from(row.data);
      }
    }

    return {
      trajectoryId,
      cascadeId,
      trajectoryType,
      source,
      stepCount,
      maxStepIdx,
      stepsHash: hash.digest('hex'),
      trajectoryMetadataBlob,
    };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

function copyFileSafe(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

/**
 * Atomically replaces an idle SQLite database file:
 * 1. Verifies stagedDbPath passes PRAGMA quick_check.
 * 2. Backs up existing targetDbPath (+ -wal/-shm) into rollbackDir.
 * 3. Removes stale -wal/-shm BEFORE placing the new DB file.
 * 4. Replaces targetDbPath cleanly (handles EXDEV and Windows EBUSY/EPERM by rolling back).
 */
export async function replaceIdleSqliteAtomically(stagedDbPath, targetDbPath, rollbackDir) {
  const check = await verifySqliteIntegrity(stagedDbPath);
  if (!check.ok) {
    return { applied: false, reason: 'corrupt-staged', detail: check.reason };
  }

  fs.mkdirSync(path.dirname(targetDbPath), { recursive: true });
  const baseName = path.basename(targetDbPath);
  const hadOriginal = fs.existsSync(targetDbPath);
  const savedSidecars = [];

  if (rollbackDir) {
    fs.mkdirSync(rollbackDir, { recursive: true });
    for (const suffix of ['', '-wal', '-shm']) {
      const p = `${targetDbPath}${suffix}`;
      if (fs.existsSync(p)) {
        copyFileSafe(p, path.join(rollbackDir, `${baseName}${suffix}`));
        if (suffix) savedSidecars.push(suffix);
      }
    }
  }

  const tempTarget = `${targetDbPath}.incoming.${process.pid}.${Date.now()}`;
  try {
    copyFileSafe(stagedDbPath, tempTarget);
  } catch (err) {
    return { applied: false, reason: 'copy-failed', detail: err.message };
  }

  try {
    // Delete stale WAL/SHM first so SQLite never replays old WAL frames over the new DB
    for (const suffix of ['-wal', '-shm']) {
      const p = `${targetDbPath}${suffix}`;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    try {
      fs.renameSync(tempTarget, targetDbPath);
    } catch (err) {
      if (err.code === 'EXDEV' || err.code === 'EEXIST') {
        fs.copyFileSync(tempTarget, targetDbPath);
        fs.unlinkSync(tempTarget);
      } else {
        throw err;
      }
    }
    return { applied: true, rolledBackFrom: rollbackDir || null };
  } catch (err) {
    // Clean up temp incoming file
    try { if (fs.existsSync(tempTarget)) fs.unlinkSync(tempTarget); } catch { /* ignore */ }
    // Restore original files if rollback exists
    if (rollbackDir && hadOriginal) {
      try {
        const origBackup = path.join(rollbackDir, baseName);
        if (fs.existsSync(origBackup)) fs.copyFileSync(origBackup, targetDbPath);
        for (const suffix of savedSidecars) {
          const sb = path.join(rollbackDir, `${baseName}${suffix}`);
          if (fs.existsSync(sb)) fs.copyFileSync(sb, `${targetDbPath}${suffix}`);
        }
      } catch {
        // ignore rollback failure; backup remains in rollbackDir
      }
    }
    const locked = err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES';
    return { applied: false, reason: locked ? 'locked' : 'replace-failed', detail: err.message };
  }
}

export function getSqliteAvailability() {
  return loadNodeSqlite().then((mod) => ({
    nodeSqlite: Boolean(mod && mod.DatabaseSync),
    nodeSqliteBackup: Boolean(mod && typeof mod.backup === 'function'),
    sqlite3Cli: spawnSync('sqlite3', ['--version'], { encoding: 'utf8' }).status === 0,
    python3: spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0,
  }));
}

async function readStepPrefixHashes(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  const db = await openSqliteReadOnly(dbPath);
  try {
    if (!tableExists(db, 'steps')) return [];
    const hashes = [];
    const stmt = db.prepare('SELECT idx, step_type, status, step_payload FROM steps ORDER BY idx;');
    for (const row of stmt.iterate()) {
      const h = crypto.createHash('sha256');
      h.update(`${row.idx}|${row.step_type}|${row.status}|`);
      if (row.step_payload instanceof Uint8Array || Buffer.isBuffer(row.step_payload)) {
        h.update(row.step_payload);
      } else if (typeof row.step_payload === 'string') {
        h.update(row.step_payload, 'utf8');
      } else if (row.step_payload !== null && row.step_payload !== undefined) {
        h.update(String(row.step_payload), 'utf8');
      }
      hashes.push(h.digest('hex').slice(0, 16));
    }
    return hashes;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/**
 * Compares ordered step hashes between two conversation SQLite DBs to detect
 * clean prefix fast-forwards vs true step divergence.
 */
export async function compareConversationStepPrefixes(dbPathA, dbPathB) {
  const [hashesA, hashesB] = await Promise.all([
    readStepPrefixHashes(dbPathA),
    readStepPrefixHashes(dbPathB),
  ]);
  const stepsA = hashesA.length;
  const stepsB = hashesB.length;
  const minLen = Math.min(stepsA, stepsB);

  let commonPrefix = 0;
  while (commonPrefix < minLen && hashesA[commonPrefix] === hashesB[commonPrefix]) {
    commonPrefix++;
  }
  let matchingSteps = commonPrefix;
  for (let i = commonPrefix; i < minLen; i++) {
    if (hashesA[i] === hashesB[i]) matchingSteps++;
  }

  return {
    stepsA,
    stepsB,
    commonPrefix,
    minLen,
    matchingSteps,
    diffTail: minLen - commonPrefix,
    isAPrefixOfB: commonPrefix === stepsA,
    isBPrefixOfA: commonPrefix === stepsB,
  };
}
