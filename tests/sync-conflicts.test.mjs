import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applyStaged, peekConversation, runSync } from '../plugins/agy-chat-sync/lib/sync-engine.mjs';
import { ensureSummariesDbSchema, readAnnotationFile, readLocalSummaryRow, writeAnnotationFile } from '../shared/local-index.mjs';
import { extractMetadataInfo, parseAgyhubSummaries, encodeFields, WIRE_LEN, WIRE_VARINT } from '../shared/protobuf-wire.mjs';
import { readConversationLogicalStats, verifySqliteIntegrity } from '../shared/sqlite-backup.mjs';

function makeDevice(root, name, homeDir, pathMap) {
  const agyDir = path.join(root, name, 'agy');
  const pluginData = path.join(root, name, 'plugin_data', 'agy-chat-sync');
  fs.mkdirSync(path.join(agyDir, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(agyDir, 'brain'), { recursive: true });
  fs.mkdirSync(path.join(agyDir, 'annotations'), { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  return {
    agyDir,
    pluginData,
    cfg: {
      deviceId: `dev-${name}`,
      deviceName: name,
      profile: 'core',
      maxBrainFileMb: 50,
      walQuietSec: 0, // tests set explicit mtime when testing WAL busy guard
      pathMap,
      gitScanRoots: [],
      fallbackWorkspace: homeDir,
      projectIdMap: {},
      trashRetentionDays: 30,
      leaseTtlSec: 120,
    },
  };
}

function seedConversation(dev, cid, { title, steps, workspaceUri, lastModifiedTime }) {
  const dbPath = path.join(dev.agyDir, 'conversations', `${cid}.db`);
  const brainDir = path.join(dev.agyDir, 'brain', cid);
  fs.mkdirSync(path.join(brainDir, '.system_generated', 'logs'), { recursive: true });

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
  steps.forEach((s, idx) => ins.run(idx, Buffer.from(s, 'utf8')));

  const tmb = encodeFields([
    { fieldNumber: 6, wireType: WIRE_LEN, value: Buffer.from(cid, 'utf8') },
    { fieldNumber: 7, wireType: WIRE_LEN, value: Buffer.from(workspaceUri, 'utf8') },
  ]);
  db.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob VALUES ('main', ?)").run(tmb);
  db.close();

  const lines = steps.map((s, idx) => JSON.stringify({ type: idx % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE', content: s }));
  fs.writeFileSync(path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl'), `${lines.join('\n')}\n`);
  writeAnnotationFile(dev.agyDir, cid, { title, pinned: false, archived: false });

  const ts = lastModifiedTime || new Date().toISOString();
  const rawSummary = encodeFields([
    { fieldNumber: 1, wireType: WIRE_LEN, value: Buffer.from(title, 'utf8') },
    { fieldNumber: 2, wireType: WIRE_VARINT, value: BigInt(steps.length) },
    { fieldNumber: 4, wireType: WIRE_LEN, value: Buffer.from(`traj-${cid}`, 'utf8') },
    { fieldNumber: 15, wireType: WIRE_LEN, value: encodeFields([{ fieldNumber: 1, wireType: WIRE_LEN, value: Buffer.from(title, 'utf8') }]) },
    { fieldNumber: 17, wireType: WIRE_LEN, value: tmb },
  ]);

  const sdb = new DatabaseSync(path.join(dev.agyDir, 'conversation_summaries.db'));
  ensureSummariesDbSchema(sdb);
  sdb.prepare(`
    INSERT OR REPLACE INTO conversation_summaries
    (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, last_user_input_time, app_data_dir, raw_summary)
    VALUES (?, ?, '', ?, ?, ?, ?, 'antigravity', ?)
  `).run(cid, title, steps.length, ts, JSON.stringify([workspaceUri]), ts, rawSummary);
  sdb.close();
}

function appendSteps(dev, cid, newSteps, lastModifiedTime) {
  const dbPath = path.join(dev.agyDir, 'conversations', `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  const maxRow = db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM steps;').get();
  let nextIdx = Number(maxRow.m) + 1;
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 1, 2, ?)');
  for (const s of newSteps) {
    ins.run(nextIdx++, Buffer.from(s, 'utf8'));
  }
  db.close();
  const sdb = new DatabaseSync(path.join(dev.agyDir, 'conversation_summaries.db'));
  sdb.prepare('UPDATE conversation_summaries SET step_count = ?, last_modified_time = ? WHERE conversation_id = ?').run(
    nextIdx,
    lastModifiedTime || new Date().toISOString(),
    cid,
  );
  sdb.close();
  const tp = path.join(dev.agyDir, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
  const lines = newSteps.map((s) => JSON.stringify({ type: 'PLANNER_RESPONSE', content: s }));
  fs.appendFileSync(tp, `${lines.join('\n')}\n`);
}

async function syncAs(dev, remoteDir, overrides = {}) {
  const prevAgy = process.env.AGY_DATA_DIR;
  const prevPd = process.env.PLUGIN_DATA;
  process.env.AGY_DATA_DIR = dev.agyDir;
  process.env.PLUGIN_DATA = dev.pluginData;
  try {
    return await runSync({
      remote: `local:${remoteDir}`,
      agyDataDir: dev.agyDir,
      configOverrides: { ...dev.cfg, ...overrides },
    });
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = prevAgy;
    if (prevPd === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPd;
  }
}

test('2-device simulation: union merge, path mapping, fast-forward, fork-on-conflict, metadata LWW, tombstones, edit-after-delete, staging & peek', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-e2e-'));
  try {
    const remoteDir = path.join(root, 'remote');
    const mac = makeDevice(root, 'MacBook', '/Users/alice', { proj: '/Users/alice/Desktop/proj' });
    const win = makeDevice(root, 'WindowsPC', 'C:/Users/Alice', { proj: 'D:/Code/proj' });

    const cidA = '20000000-0000-4000-8000-000000000001';
    const cidB = '20000000-0000-4000-8000-000000000002';
    const cidDel = '20000000-0000-4000-8000-000000000003';
    const cidRevive = '20000000-0000-4000-8000-000000000004';
    const cidOrphan = '20000000-0000-4000-8000-000000000099';

    // Simulate orphaned incomplete upload blob with no index/<uuid>.json commit
    fs.mkdirSync(path.join(remoteDir, 'blobs', cidOrphan), { recursive: true });
    fs.writeFileSync(path.join(remoteDir, 'blobs', cidOrphan, 'partial.tar.gz'), 'half-uploaded');

    // 1. Disjoint conversations created on Mac and Windows -> clean union merge + path rewrite
    seedConversation(mac, cidA, { title: 'Shared Topic', steps: ['mac-0', 'mac-1'], workspaceUri: 'file:///Users/alice/Desktop/proj', lastModifiedTime: '2026-12-19T10:00:00.000Z' });
    seedConversation(win, cidB, { title: 'Win Only', steps: ['win-0'], workspaceUri: 'file:///D:/Code/proj', lastModifiedTime: '2026-12-19T10:00:00.000Z' });
    seedConversation(mac, cidDel, { title: 'To Delete', steps: ['d-0'], workspaceUri: 'file:///Users/alice/Desktop/proj', lastModifiedTime: '2026-12-19T09:00:00.000Z' });
    seedConversation(mac, cidRevive, { title: 'Edit After Delete', steps: ['r-0'], workspaceUri: 'file:///Users/alice/Desktop/proj', lastModifiedTime: '2026-12-19T09:00:00.000Z' });

    const rMac1 = await syncAs(mac, remoteDir);
    assert.equal(rMac1.pushed, 3);
    assert.equal(rMac1.errors.length, 0);

    const rWin1 = await syncAs(win, remoteDir);
    assert.equal(rWin1.pushed, 1);
    assert.equal(rWin1.pulled, 3); // orphan blob ignored!
    assert.equal(fs.existsSync(path.join(win.agyDir, 'conversations', `${cidOrphan}.db`)), false);

    // Check Windows materialized workspace_uris to D:/Code/proj & updated agyhub_summaries_proto.pb
    const winRowA = await readLocalSummaryRow(win.agyDir, cidA);
    assert.equal(winRowA.workspace_uris, JSON.stringify(['file:///D:/Code/proj']));
    const winHub = parseAgyhubSummaries(fs.readFileSync(path.join(win.agyDir, 'agyhub_summaries_proto.pb')));
    assert.equal(winHub.entries.has(cidA), true);

    const rMac2 = await syncAs(mac, remoteDir);
    assert.equal(rMac2.pulled, 1);
    const macRowB = await readLocalSummaryRow(mac.agyDir, cidB);
    assert.equal(macRowB.workspace_uris, JSON.stringify(['file:///Users/alice/Desktop/proj']));

    // 2. Fast-Forward sequential edit (Mac adds 2 steps -> Windows pulls cleanly)
    appendSteps(mac, cidA, ['mac-2', 'mac-3'], '2026-12-19T10:10:00.000Z');
    const rMacFF = await syncAs(mac, remoteDir);
    assert.equal(rMacFF.pushed, 1);
    const rWinFF = await syncAs(win, remoteDir);
    assert.equal(rWinFF.pulled, 1);
    assert.equal((await readConversationLogicalStats(path.join(win.agyDir, 'conversations', `${cidA}.db`))).stepCount, 4);

    // 3. Metadata-only conflict (Mac pins while Windows renames -> LWW merge without fork!)
    writeAnnotationFile(mac.agyDir, cidA, { title: 'Shared Topic', pinned: true, archived: false });
    writeAnnotationFile(win.agyDir, cidA, { title: 'Renamed On Win', pinned: false, archived: false });
    const rMacMeta = await syncAs(mac, remoteDir);
    assert.equal(rMacMeta.mergedMeta, 1);
    assert.equal(rMacMeta.conflicts, 0);
    const rWinMeta = await syncAs(win, remoteDir);
    assert.equal(rWinMeta.mergedMeta, 1);
    assert.equal(rWinMeta.conflicts, 0);
    const rMacMeta2 = await syncAs(mac, remoteDir);
    assert.equal(rMacMeta2.mergedMeta, 1);
    assert.equal(readAnnotationFile(mac.agyDir, cidA).parsed.pinned, true);
    assert.equal(readAnnotationFile(mac.agyDir, cidA).parsed.title, 'Renamed On Win');
    assert.equal(readAnnotationFile(win.agyDir, cidA).parsed.pinned, true);
    assert.equal(readAnnotationFile(win.agyDir, cidA).parsed.title, 'Renamed On Win');

    // 4. Concurrent offline divergence -> Zero-Data-Loss Fork-on-Conflict
    appendSteps(mac, cidA, ['mac-branch-1'], '2026-12-19T10:20:00.000Z'); // 5 steps (loser)
    appendSteps(win, cidA, ['win-branch-1', 'win-branch-2'], '2026-12-19T10:21:00.000Z'); // 6 steps (winner)

    await syncAs(win, remoteDir); // pushes 6-step winner first
    const rMacConflict = await syncAs(mac, remoteDir); // detects divergence!
    assert.equal(rMacConflict.conflicts, 1);
    const forkAction = rMacConflict.actions.find((a) => a.action === 'forked-conflict');
    assert.ok(forkAction);
    assert.equal(forkAction.winner, 'remote');
    assert.match(forkAction.forkTitle, /^\[冲突副本 - MacBook\]/);

    // Verify original UUID now has 6-step winner and fork UUID has 5-step Mac branch with distinct valid metadata
    const origStats = await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${cidA}.db`));
    const forkDbPath = path.join(mac.agyDir, 'conversations', `${forkAction.forkConversationId}.db`);
    assert.equal(origStats.stepCount, 6);
    assert.equal((await verifySqliteIntegrity(forkDbPath)).ok, true);
    const forkStats = await readConversationLogicalStats(forkDbPath);
    assert.equal(forkStats.stepCount, 5);
    assert.equal(forkStats.cascadeId, forkAction.forkConversationId);
    assert.notEqual(forkStats.trajectoryId, origStats.trajectoryId);
    assert.equal(extractMetadataInfo(forkStats.trajectoryMetadataBlob).conversationId, forkAction.forkConversationId);

    // Windows pulls the pushed conflict fork so BOTH machines see both branches
    const rWinGetsFork = await syncAs(win, remoteDir);
    assert.equal(rWinGetsFork.pulled, 1);
    assert.equal(fs.existsSync(path.join(win.agyDir, 'conversations', `${forkAction.forkConversationId}.db`)), true);

    // 5. Deletion Tombstone (normal delete on Mac propagates to Windows)
    fs.unlinkSync(path.join(mac.agyDir, 'conversations', `${cidDel}.db`));
    const rMacDel = await syncAs(mac, remoteDir);
    assert.equal(rMacDel.deletedRemote, 1);
    const rWinDel = await syncAs(win, remoteDir);
    assert.equal(rWinDel.deletedLocal, 1);
    assert.equal(fs.existsSync(path.join(win.agyDir, 'conversations', `${cidDel}.db`)), false);
    assert.equal(await readLocalSummaryRow(win.agyDir, cidDel), null);

    // 6. Edit-after-Delete wins (Mac deletes cidRevive, Windows edits it later -> revived!)
    fs.unlinkSync(path.join(mac.agyDir, 'conversations', `${cidRevive}.db`));
    await syncAs(mac, remoteDir); // pushes tombstone with deletedAt = now
    const futureTs = new Date(Date.now() + 60000).toISOString();
    appendSteps(win, cidRevive, ['saved-after-delete'], futureTs);
    const rWinRev = await syncAs(win, remoteDir);
    assert.equal(rWinRev.revived, 1);
    const rMacRev = await syncAs(mac, remoteDir);
    assert.equal(rMacRev.pulled, 1);
    assert.equal((await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${cidRevive}.db`))).stepCount, 2);

    // 7. Active/WAL-hot conversation protection -> staging + peek + apply-staged
    appendSteps(mac, cidB, ['mac-update-while-win-busy'], '2026-12-19T11:00:00.000Z');
    await syncAs(mac, remoteDir);
    // Touch Windows cidB.db mtime to simulate live WAL write
    const now = new Date();
    fs.utimesSync(path.join(win.agyDir, 'conversations', `${cidB}.db`), now, now);
    const rWinStage = await syncAs(win, remoteDir, { walQuietSec: 3600 });
    assert.equal(rWinStage.staged, 1);
    // Local DB must remain untouched at 1 step!
    assert.equal((await readConversationLogicalStats(path.join(win.agyDir, 'conversations', `${cidB}.db`))).stepCount, 1);

    // Peek reads staged update without modifying live DB
    const prevPd = process.env.PLUGIN_DATA;
    process.env.PLUGIN_DATA = win.pluginData;
    try {
      const peeked = await peekConversation(cidB, { agyDataDir: win.agyDir, tail: 5 });
      assert.equal(peeked.source, 'staged');
      assert.ok(peeked.messages.some((m) => m.content.includes('mac-update-while-win-busy')));

      // After conversation goes idle, apply-staged applies cleanly
      const applied = await applyStaged({ agyDataDir: win.agyDir, configOverrides: { ...win.cfg, walQuietSec: 0 } });
      assert.equal(applied.results[0].action, 'applied');
      assert.equal((await readConversationLogicalStats(path.join(win.agyDir, 'conversations', `${cidB}.db`))).stepCount, 2);
    } finally {
      if (prevPd === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevPd;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
