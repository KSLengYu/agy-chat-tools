import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  backupSqliteToFile,
  readConversationLogicalStats,
  replaceIdleSqliteAtomically,
  verifySqliteIntegrity,
} from '../shared/sqlite-backup.mjs';

function createConvDb(dbPath, steps) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0,
      has_subtrajectory NUMERIC NOT NULL DEFAULT false, metadata BLOB, error_details BLOB,
      permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('traj-1', 'cid-1');
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 1, 2, ?)');
  for (const [idx, text] of steps) {
    ins.run(idx, Buffer.from(text, 'utf8'));
  }
  return db;
}

test('backupSqliteToFile captures uncheckpointed WAL rows while live writer stays open', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sql-test-'));
  try {
    const src = path.join(tmp, 'live.db');
    const dst = path.join(tmp, 'snap.db');
    const writer = createConvDb(src, [[0, 'initial']]);
    // Open read-only lock or keep writer open and add uncheckpointed WAL frames
    const ins = writer.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 1, 2, ?)');
    for (let i = 1; i <= 5; i++) {
      ins.run(i, Buffer.from(`wal-step-${i}`, 'utf8'));
    }

    const res = await backupSqliteToFile(src, dst);
    assert.equal(res.ok, true);
    assert.equal((await verifySqliteIntegrity(dst)).ok, true);

    const stats = await readConversationLogicalStats(dst);
    assert.equal(stats.stepCount, 6);
    assert.equal(stats.maxStepIdx, 5);
    assert.equal(fs.existsSync(`${dst}-wal`), false);

    // Logical hash must be identical after VACUUM/page layout change
    const dst2 = path.join(tmp, 'snap2.db');
    writer.close();
    const res2 = await backupSqliteToFile(src, dst2);
    assert.equal(res2.ok, true);
    const stats2 = await readConversationLogicalStats(dst2);
    assert.equal(stats2.stepsHash, stats.stepsHash);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('replaceIdleSqliteAtomically strips stale WAL/SHM and saves rollback copy', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rep-test-'));
  try {
    const target = path.join(tmp, 'conv.db');
    const staged = path.join(tmp, 'staged.db');
    const rollback = path.join(tmp, 'rollback');

    const oldDb = createConvDb(target, [[0, 'old-0'], [1, 'old-1']]);
    // Force a WAL file to exist alongside target
    oldDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (2, 1, 2, ?)').run(Buffer.from('stale-wal', 'utf8'));
    assert.equal(fs.existsSync(`${target}-wal`), true);
    oldDb.close();
    // Re-create dummy stale -wal to simulate leftover sidecar
    fs.writeFileSync(`${target}-wal`, Buffer.from('garbage-wal-bytes'));

    const newDb = createConvDb(staged, [[0, 'new-0'], [1, 'new-1'], [2, 'new-2'], [3, 'new-3']]);
    newDb.exec('PRAGMA journal_mode = DELETE;');
    newDb.close();

    const rep = await replaceIdleSqliteAtomically(staged, target, rollback);
    assert.equal(rep.applied, true);
    assert.equal(fs.existsSync(`${target}-wal`), false);
    assert.equal(fs.existsSync(path.join(rollback, 'conv.db')), true);
    const check = await verifySqliteIntegrity(target);
    assert.equal(check.ok, true);
    const stats = await readConversationLogicalStats(target);
    assert.equal(stats.stepCount, 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
