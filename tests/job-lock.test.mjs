import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  acquireJobLock,
  forceClearLock,
  getActiveLock,
} from '../shared/job-lock.mjs';

test('acquireJobLock records metadata, rejects concurrent holder with LOCK_HELD, and releases cleanly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lock-basic-'));
  const lockPath = path.join(root, 'sync.lock');
  try {
    const release = acquireJobLock(lockPath, { label: 'sync', source: 'hook', mode: 'sync', heartbeatMs: 0 });
    const active = getActiveLock(lockPath);
    assert.ok(active);
    assert.equal(active.pid, process.pid);
    assert.equal(active.source, 'hook');
    assert.equal(active.mode, 'sync');
    assert.ok(active.token);
    assert.ok(active.updatedAt);

    assert.throws(
      () => acquireJobLock(lockPath, { label: 'sync', source: 'mcp-ui', mode: 'sync', heartbeatMs: 0 }),
      (err) => err.code === 'LOCK_HELD' && err.message.includes('source: hook'),
    );

    release();
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(getActiveLock(lockPath), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('acquireJobLock reclaims dead-PID, recycled-PID, and stale-heartbeat locks without deleting new owner', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lock-stale-'));
  const lockPath = path.join(root, 'backup.lock');
  try {
    // 1. Dead PID
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: 99999999,
      token: 'dead-tok',
      source: 'hook',
      mode: 'backup',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    const rel1 = acquireJobLock(lockPath, { label: 'backup', source: 'cli', heartbeatMs: 0 });
    assert.equal(getActiveLock(lockPath).source, 'cli');
    rel1();

    // 2. Recycled PID (alive PID running an unrelated command)
    if (process.platform !== 'win32') {
      fs.writeFileSync(lockPath, JSON.stringify({
        pid: process.pid,
        token: 'recycled-tok',
        source: 'schedule',
        mode: 'backup',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }));
      const rel2 = acquireJobLock(lockPath, {
        label: 'backup',
        source: 'mcp-ui',
        heartbeatMs: 0,
        expectedHints: ['__unlikely_unrelated_binary__'],
      });
      assert.equal(fs.existsSync(lockPath), true);
      rel2();
    }

    // 3. Stale heartbeat + token ownership protection
    const oldHolderRelease = acquireJobLock(lockPath, { label: 'backup', source: 'old', heartbeatMs: 0 });
    const oldDoc = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    oldDoc.updatedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    fs.writeFileSync(lockPath, JSON.stringify(oldDoc));

    const newHolderRelease = acquireJobLock(lockPath, {
      label: 'backup',
      source: 'new',
      heartbeatMs: 0,
      staleHeartbeatMs: 60 * 1000,
    });
    const activeNew = getActiveLock(lockPath);
    assert.equal(activeNew.source, 'new');

    // Old holder calling release() must NOT delete new holder's lock
    oldHolderRelease();
    assert.equal(getActiveLock(lockPath)?.source, 'new');
    newHolderRelease();
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('forceClearLock removes stale locks and refuses to kill current process', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lock-clear-'));
  const lockPath = path.join(root, 'sync.lock');
  try {
    assert.equal(forceClearLock(lockPath).reason, 'no-lock');

    fs.writeFileSync(lockPath, JSON.stringify({
      pid: 99999999,
      token: 'stale-1',
      source: 'hook',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    const cleared = forceClearLock(lockPath);
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.wasStale, true);
    assert.equal(fs.existsSync(lockPath), false);

    fs.writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      token: 'self-1',
      source: 'mcp-ui',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    const selfRes = forceClearLock(lockPath, { killIfAlive: true });
    assert.equal(selfRes.cleared, false);
    assert.equal(selfRes.reason, 'owned-by-current-process');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
