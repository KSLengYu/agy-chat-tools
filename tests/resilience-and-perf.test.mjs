import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runBackup } from '../plugins/agy-chat-backup/lib/backup-engine.mjs';
import { moveConversationToTrash } from '../plugins/agy-chat-sync/lib/conflict-fork.mjs';
import { pruneExpiredTrash } from '../plugins/agy-chat-sync/lib/state-store.mjs';
import { runSync } from '../plugins/agy-chat-sync/lib/sync-engine.mjs';
import { createTarGzStream, extractTarGzStream, sha256FileSync } from '../shared/archive-bundle.mjs';
import { packConversationBundle } from '../shared/conv-snapshot.mjs';
import {
  cleanupStaleTempDirs,
  createManagedTempDir,
  listJournals,
  writeJournal,
} from '../shared/crash-journal.mjs';
import {
  ensureSummariesDbSchema,
  readLocalSummaryRow,
  writeAnnotationFile,
} from '../shared/local-index.mjs';
import { decodeFields, encodeFields, parseAgyhubSummaries, WIRE_LEN, WIRE_VARINT } from '../shared/protobuf-wire.mjs';
import { readConversationLogicalStats, verifySqliteIntegrity } from '../shared/sqlite-backup.mjs';

function makeConv(agyDir, cid, title, steps) {
  const convDir = path.join(agyDir, 'conversations');
  const brainDir = path.join(agyDir, 'brain', cid);
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(path.join(brainDir, '.system_generated', 'logs'), { recursive: true });

  const dbPath = path.join(convDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0,
      has_subtrajectory NUMERIC NOT NULL DEFAULT false, metadata BLOB, error_details BLOB,
      permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `);
  db.prepare('DELETE FROM trajectory_meta;').run();
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run(`traj-${cid}`, cid);
  db.prepare('DELETE FROM steps;').run();
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 1, 2, ?)');
  steps.forEach((s, i) => ins.run(i, Buffer.from(s, 'utf8')));
  const tmb = encodeFields([
    { fieldNumber: 6, wireType: WIRE_LEN, value: Buffer.from(cid, 'utf8') },
    { fieldNumber: 7, wireType: WIRE_LEN, value: Buffer.from('file:///Users/alice/Desktop/proj', 'utf8') },
  ]);
  db.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob VALUES ('main', ?)").run(tmb);
  db.close();

  fs.writeFileSync(
    path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl'),
    steps.map((s, i) => JSON.stringify({ type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE', content: s })).join('\n') + '\n',
  );
  writeAnnotationFile(agyDir, cid, { title, pinned: false, archived: false });

  const ts = new Date().toISOString();
  const rawSummary = encodeFields([
    { fieldNumber: 1, wireType: WIRE_LEN, value: Buffer.from(title, 'utf8') },
    { fieldNumber: 2, wireType: WIRE_VARINT, value: BigInt(steps.length) },
    { fieldNumber: 4, wireType: WIRE_LEN, value: Buffer.from(`traj-${cid}`, 'utf8') },
    { fieldNumber: 15, wireType: WIRE_LEN, value: encodeFields([{ fieldNumber: 1, wireType: WIRE_LEN, value: Buffer.from(title, 'utf8') }]) },
    { fieldNumber: 17, wireType: WIRE_LEN, value: tmb },
  ]);

  const sdb = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
  ensureSummariesDbSchema(sdb);
  sdb.prepare(`
    INSERT OR REPLACE INTO conversation_summaries
    (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, last_user_input_time, app_data_dir, raw_summary)
    VALUES (?, ?, '', ?, ?, ?, ?, 'antigravity', ?)
  `).run(cid, title, steps.length, ts, JSON.stringify(['file:///Users/alice/Desktop/proj']), ts, rawSummary);
  sdb.close();
}

test('mid-backup and mid-sync interruption checkpoint progress and resume with 0 re-uploads', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-'));
  const prevAgy = process.env.AGY_DATA_DIR;
  const prevPd = process.env.PLUGIN_DATA;
  try {
    const agyDir = path.join(root, 'agy');
    const bkpRemote = path.join(root, 'bkp-remote');
    const syncRemote = path.join(root, 'sync-remote');
    process.env.AGY_DATA_DIR = agyDir;
    delete process.env.PLUGIN_DATA;

    for (let i = 1; i <= 6; i++) {
      makeConv(agyDir, `30000000-0000-4000-8000-00000000000${i}`, `Chat ${i}`, [`u-${i}`, `a-${i}`]);
    }

    // Immediate abort before loop starts -> 0 uploaded, interrupted=true
    const ac1 = new AbortController();
    ac1.abort();
    const bInt = await runBackup({ remote: `local:${bkpRemote}`, concurrency: 2, abortSignal: ac1.signal });
    assert.equal(bInt.interrupted, true);
    assert.equal(bInt.uploaded, 0);

    // Run full concurrent backup (c=4), then verify 2nd run skips all 6
    const b1 = await runBackup({ remote: `local:${bkpRemote}`, concurrency: 4 });
    assert.equal(b1.interrupted, false);
    assert.equal(b1.uploaded, 6);
    assert.equal(b1.errors.length, 0);
    const b2 = await runBackup({ remote: `local:${bkpRemote}`, concurrency: 4 });
    assert.equal(b2.uploaded, 0);
    assert.equal(b2.skippedUnchanged, 6);

    // Sync: abort immediately -> interrupted=true, 0 pushed
    const ac2 = new AbortController();
    ac2.abort();
    const sInt = await runSync({
      remote: `local:${syncRemote}`,
      agyDataDir: agyDir,
      abortSignal: ac2.signal,
      configOverrides: { deviceId: 'dev-a', deviceName: 'A', walQuietSec: 0, concurrency: 2 },
    });
    assert.equal(sInt.interrupted, true);
    assert.equal(sInt.pushed, 0);

    // Partial resume: simulate 3 chats already checkpointed in sync-state and remote
    const s1 = await runSync({
      remote: `local:${syncRemote}`,
      agyDataDir: agyDir,
      onlyIds: [
        '30000000-0000-4000-8000-000000000001',
        '30000000-0000-4000-8000-000000000002',
        '30000000-0000-4000-8000-000000000003',
      ],
      configOverrides: { deviceId: 'dev-a', deviceName: 'A', walQuietSec: 0, concurrency: 2 },
    });
    assert.equal(s1.pushed, 3);

    // Resume full sync -> MUST push only remaining 3, NOT re-upload first 3
    const s2 = await runSync({
      remote: `local:${syncRemote}`,
      agyDataDir: agyDir,
      configOverrides: { deviceId: 'dev-a', deviceName: 'A', walQuietSec: 0, concurrency: 4 },
    });
    assert.equal(s2.pushed, 3);
    assert.equal(s2.unchanged, 3);
    assert.equal(s2.errors.length, 0);
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = prevAgy;
    if (prevPd === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPd;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('write-ahead intent journal recovers corrupt apply, interrupted delete, and cleans stale tmp safely', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-jrn-'));
  const prevAgy = process.env.AGY_DATA_DIR;
  const prevPd = process.env.PLUGIN_DATA;
  try {
    const agyDir = path.join(root, 'agy');
    const remoteDir = path.join(root, 'remote');
    const srcAgy = path.join(root, 'src-agy');
    const syncPd = path.join(agyDir, 'plugin_data', 'agy-chat-sync');
    process.env.AGY_DATA_DIR = agyDir;
    delete process.env.PLUGIN_DATA;

    const cidApply = '40000000-0000-4000-8000-000000000001';
    const cidDel = '40000000-0000-4000-8000-000000000002';

    // Prepare valid original local DB + trash backup + valid newer bundle to replay
    makeConv(agyDir, cidApply, 'Old Version', ['old-0']);
    const trashPath = moveConversationToTrash(agyDir, cidApply, path.join(syncPd, 'sync-trash'), 'pre-apply');
    // Corrupt live DB to simulate mid-write power loss!
    fs.writeFileSync(path.join(agyDir, 'conversations', `${cidApply}.db`), Buffer.from('CORRUPT-HALF-WRITE'));

    // Build newer valid staged bundle in managed tmp dir
    makeConv(srcAgy, cidApply, 'Recovered New Version', ['new-0', 'new-1', 'new-2']);
    const tmpRoot = path.join(syncPd, 'tmp');
    fs.mkdirSync(tmpRoot, { recursive: true });
    const stagedBundlePath = path.join(tmpRoot, `journal-bundle-${cidApply}.tar.gz`);
    const packed = await packConversationBundle(srcAgy, cidApply, stagedBundlePath);
    const bundleSha = sha256FileSync(stagedBundlePath);
    writeJournal(syncPd, cidApply, {
      op: 'apply',
      trashPath,
      stagedBundlePath,
      bundleSha256: bundleSha,
      remoteIdx: {
        conversationId: cidApply,
        rev: 2,
        contentHash: packed.manifest.contentHash,
        bundleSha256: bundleSha,
        title: 'Recovered New Version',
        canonicalWorkspaceUris: packed.manifest.canonicalWorkspaceUris,
      },
    });

    // Also create an orphaned stale tmp dir that SHOULD be cleaned, while journal bundle is protected
    const orphanDir = createManagedTempDir(syncPd, 'orphan');
    fs.writeFileSync(path.join(orphanDir, 'junk.tmp'), 'delete-me');
    const cleanedBefore = cleanupStaleTempDirs(syncPd);
    assert.equal(cleanedBefore, 1);
    assert.equal(fs.existsSync(orphanDir), false);
    assert.equal(fs.existsSync(stagedBundlePath), true);

    // Prepare interrupted delete journal
    makeConv(agyDir, cidDel, 'Half Deleted', ['d-0']);
    writeJournal(syncPd, cidDel, { op: 'delete', remoteRev: 3 });

    // Run sync -> must auto-recover BOTH pending journals cleanly!
    const res = await runSync({
      remote: `local:${remoteDir}`,
      agyDataDir: agyDir,
      configOverrides: { deviceId: 'dev-r', deviceName: 'R', walQuietSec: 0, concurrency: 4 },
    });
    assert.equal(res.errors.length, 0);
    assert.equal(listJournals(syncPd).length, 0);
    assert.equal(res.recovered.length, 2);

    // Verify cidApply is healthy, has all 3 new steps, and summary/hub updated
    const healedDb = path.join(agyDir, 'conversations', `${cidApply}.db`);
    assert.equal((await verifySqliteIntegrity(healedDb)).ok, true);
    assert.equal((await readConversationLogicalStats(healedDb)).stepCount, 3);
    assert.equal((await readLocalSummaryRow(agyDir, cidApply)).title, 'Recovered New Version');
    const hub = parseAgyhubSummaries(fs.readFileSync(path.join(agyDir, 'agyhub_summaries_proto.pb')));
    assert.equal(hub.entries.has(cidApply), true);

    // Verify interrupted delete finished completely
    assert.equal(fs.existsSync(path.join(agyDir, 'conversations', `${cidDel}.db`)), false);
    assert.equal(await readLocalSummaryRow(agyDir, cidDel), null);
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = prevAgy;
    if (prevPd === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPd;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent 2-device sync across 10 conversations produces 0 errors and valid indexes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-conc-'));
  const prevAgy = process.env.AGY_DATA_DIR;
  const prevPd = process.env.PLUGIN_DATA;
  try {
    const macAgy = path.join(root, 'mac');
    const winAgy = path.join(root, 'win');
    const remoteDir = path.join(root, 'remote');
    delete process.env.PLUGIN_DATA;

    for (let i = 0; i < 10; i++) {
      const cid = `50000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      makeConv(macAgy, cid, `Parallel ${i}`, [`u-${i}`, `a-${i}`]);
    }

    process.env.AGY_DATA_DIR = macAgy;
    const pushRes = await runSync({
      remote: `local:${remoteDir}`,
      agyDataDir: macAgy,
      configOverrides: { deviceId: 'mac', deviceName: 'Mac', walQuietSec: 0, concurrency: 4 },
    });
    assert.equal(pushRes.pushed, 10);
    assert.equal(pushRes.errors.length, 0);

    process.env.AGY_DATA_DIR = winAgy;
    const pullRes = await runSync({
      remote: `local:${remoteDir}`,
      agyDataDir: winAgy,
      configOverrides: { deviceId: 'win', deviceName: 'Win', walQuietSec: 0, concurrency: 4 },
    });
    assert.equal(pullRes.pulled, 10);
    assert.equal(pullRes.errors.length, 0);

    const winHub = parseAgyhubSummaries(fs.readFileSync(path.join(winAgy, 'agyhub_summaries_proto.pb')));
    assert.equal(winHub.entries.size, 10);
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = prevAgy;
    if (prevPd === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPd;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subagent field 6 parent UUID stays intact across sync, pre-apply trash is removed, and second sync is a no-op', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sub-loop-'));
  const prevAgy = process.env.AGY_DATA_DIR;
  const prevPd = process.env.PLUGIN_DATA;
  try {
    const devA = path.join(root, 'dev-a');
    const devB = path.join(root, 'dev-b');
    const remoteDir = path.join(root, 'remote');
    delete process.env.PLUGIN_DATA;

    const cid = '60000000-0000-4000-8000-000000000001';
    const parentCid = '60000000-0000-4000-8000-999999999999';
    makeConv(devA, cid, 'Subagent Chat', ['u-0', 'a-0']);
    // Set trajectory_metadata_blob field 6 to parentCid (different from cid)
    const dbA = new DatabaseSync(path.join(devA, 'conversations', `${cid}.db`));
    const tmbWithParent = encodeFields([
      { fieldNumber: 6, wireType: WIRE_LEN, value: Buffer.from(parentCid, 'utf8') },
      { fieldNumber: 7, wireType: WIRE_LEN, value: Buffer.from('file:///Users/alice/Desktop/proj', 'utf8') },
    ]);
    dbA.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob VALUES ('main', ?)").run(tmbWithParent);
    dbA.close();

    process.env.AGY_DATA_DIR = devA;
    const push1 = await runSync({
      remote: `local:${remoteDir}`,
      agyDataDir: devA,
      configOverrides: { deviceId: 'dev-a', deviceName: 'A', walQuietSec: 0, concurrency: 2 },
    });
    assert.equal(push1.pushed, 1);
    assert.equal(push1.errors.length, 0);

    // Pull on Device B
    process.env.AGY_DATA_DIR = devB;
    const pull1 = await runSync({
      remote: `local:${remoteDir}`,
      agyDataDir: devB,
      configOverrides: { deviceId: 'dev-b', deviceName: 'B', walQuietSec: 0, concurrency: 2 },
    });
    assert.equal(pull1.pulled, 1);
    assert.equal(pull1.errors.length, 0);

    // Field 6 MUST remain parentCid on Device B
    const bStats = await readConversationLogicalStats(path.join(devB, 'conversations', `${cid}.db`));
    const f6 = decodeFields(bStats.trajectoryMetadataBlob).find((f) => f.fieldNumber === 6 && f.wireType === WIRE_LEN);
    assert.equal(f6?.value.toString('utf8'), parentCid);

    // Update Device A (rev 2) so Device B triggers fast-forward pull with transient pre-apply trash
    const dbA2 = new DatabaseSync(path.join(devA, 'conversations', `${cid}.db`));
    dbA2.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (2, 1, 2, ?)').run(Buffer.from('a-1', 'utf8'));
    dbA2.close();
    process.env.AGY_DATA_DIR = devA;
    const push2 = await runSync({
      remote: `local:${remoteDir}`,
      agyDataDir: devA,
      configOverrides: { deviceId: 'dev-a', deviceName: 'A', walQuietSec: 0, concurrency: 2 },
    });
    assert.equal(push2.pushed, 1);

    process.env.AGY_DATA_DIR = devB;
    const pull2 = await runSync({
      remote: `local:${remoteDir}`,
      agyDataDir: devB,
      configOverrides: { deviceId: 'dev-b', deviceName: 'B', walQuietSec: 0, concurrency: 2 },
    });
    assert.equal(pull2.pulled, 1);
    assert.equal(pull2.errors.length, 0);

    const bTrashDir = path.join(devB, 'plugin_data', 'agy-chat-sync', 'sync-trash');
    const bTrashItems = fs.existsSync(bTrashDir) ? fs.readdirSync(bTrashDir) : [];
    assert.deepEqual(bTrashItems, []);

    // Second consecutive sync on Device B MUST converge cleanly with 0 pulls/pushes
    const pull3 = await runSync({
      remote: `local:${remoteDir}`,
      agyDataDir: devB,
      configOverrides: { deviceId: 'dev-b', deviceName: 'B', walQuietSec: 0, concurrency: 2 },
    });
    assert.equal(pull3.pulled, 0);
    assert.equal(pull3.pushed, 0);
    assert.equal(pull3.unchanged, 1);
    assert.equal(pull3.errors.length, 0);
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = prevAgy;
    if (prevPd === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPd;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneExpiredTrash enforces maxTrashMb while preserving journal-protected paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-trash-cap-'));
  const prevAgy = process.env.AGY_DATA_DIR;
  const prevPd = process.env.PLUGIN_DATA;
  try {
    const agyDir = path.join(root, 'agy');
    const syncPd = path.join(agyDir, 'plugin_data', 'agy-chat-sync');
    const trashRoot = path.join(syncPd, 'sync-trash');
    process.env.AGY_DATA_DIR = agyDir;
    delete process.env.PLUGIN_DATA;
    fs.mkdirSync(trashRoot, { recursive: true });

    const makeEntry = (name, bytes, ageSec) => {
      const dir = path.join(trashRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.alloc(bytes, 0x33));
      const t = (Date.now() - ageSec * 1000) / 1000;
      fs.utimesSync(dir, t, t);
      return dir;
    };

    const protectedDir = makeEntry('00-protected', 600 * 1024, 300);
    const oldDir = makeEntry('01-old', 600 * 1024, 200);
    const midDir = makeEntry('02-mid', 600 * 1024, 100);
    const newestDir = makeEntry('03-newest', 300 * 1024, 10);

    writeJournal(syncPd, '70000000-0000-4000-8000-000000000001', { op: 'apply', trashPath: protectedDir });

    const removed = pruneExpiredTrash(30, 1); // 1 MB cap
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(protectedDir), true);
    assert.equal(fs.existsSync(oldDir), false);
    assert.equal(fs.existsSync(midDir), false);
    assert.equal(fs.existsSync(newestDir), true);
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = prevAgy;
    if (prevPd === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPd;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createTarGzStream and extractTarGzStream round-trip Unicode/binary/empty entries and honor filter', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stream-tar-'));
  try {
    const srcBin = path.join(root, 'data.bin');
    const payload = Buffer.alloc(1024 * 1024 + 37);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    fs.writeFileSync(srcBin, payload);

    const archive = path.join(root, 'test.tar.gz');
    const packed = await createTarGzStream([
      { name: 'db/conversation.db', filePath: srcBin },
      { name: 'brain/.system_generated/logs/transcript.jsonl', data: '{"type":"USER_INPUT","content":"hi"}\n' },
      { name: 'brain/中文目录/笔记说明-很长的名字-为了触发PAX扩展头部测试.md', data: '你好世界' },
      { name: 'brain/empty.txt', data: Buffer.alloc(0) },
    ], archive);
    assert.equal(packed.entryCount, 4);
    assert.equal(packed.sha256, sha256FileSync(archive));

    const outAll = path.join(root, 'out-all');
    const extracted = await extractTarGzStream(archive, outAll);
    assert.equal(extracted.length, 4);
    assert.ok(fs.readFileSync(path.join(outAll, 'db', 'conversation.db')).equals(payload));
    assert.equal(fs.readFileSync(path.join(outAll, 'brain/中文目录/笔记说明-很长的名字-为了触发PAX扩展头部测试.md'), 'utf8'), '你好世界');
    assert.equal(fs.readFileSync(path.join(outAll, 'brain/empty.txt')).length, 0);

    const outFiltered = path.join(root, 'out-filtered');
    const filtered = await extractTarGzStream(archive, outFiltered, {
      filter: (rel) => rel === 'brain/.system_generated/logs/transcript.jsonl',
    });
    assert.deepEqual(filtered, ['brain/.system_generated/logs/transcript.jsonl']);
    assert.equal(fs.existsSync(path.join(outFiltered, 'db', 'conversation.db')), false);
    assert.equal(fs.readFileSync(path.join(outFiltered, 'brain/.system_generated/logs/transcript.jsonl'), 'utf8'), '{"type":"USER_INPUT","content":"hi"}\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
