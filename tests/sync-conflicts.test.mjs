import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  compareConflictPair,
  listConflictOverview,
  resolveForkConversation,
  resolveStagedConflict,
  restoreArchivedConflict,
} from '../plugins/agy-chat-sync/lib/conflict-resolver.mjs';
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

    await syncAs(win, remoteDir, { conflictPolicy: 'fork' }); // pushes 6-step winner first
    const rMacConflict = await syncAs(mac, remoteDir, { conflictPolicy: 'fork' }); // detects divergence!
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

test('step-prefix fast-forward resolves cleanly with zero conflict', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-prefix-ff-'));
  try {
    const remoteDir = path.join(root, 'remote');
    const mac = makeDevice(root, 'MacBook', '/Users/alice', { proj: '/Users/alice/Desktop/proj' });
    const win = makeDevice(root, 'WindowsPC', 'C:/Users/Alice', { proj: 'D:/Code/proj' });
    const cid = '30000000-0000-4000-8000-000000000001';

    seedConversation(mac, cid, { title: 'Prefix FF', steps: ['s0', 's1'], workspaceUri: 'file:///Users/alice/Desktop/proj', lastModifiedTime: '2026-12-20T10:00:00.000Z' });
    await syncAs(mac, remoteDir);
    await syncAs(win, remoteDir);

    // Mac pushes s2; Windows independently has identical s2 plus s3 -> prefix fast-forward push!
    appendSteps(mac, cid, ['s2'], '2026-12-20T10:05:00.000Z');
    await syncAs(mac, remoteDir);
    appendSteps(win, cid, ['s2', 's3'], '2026-12-20T10:06:00.000Z');

    const rWin = await syncAs(win, remoteDir);
    assert.equal(rWin.conflicts, 0);
    assert.equal(rWin.pushed, 1);
    assert.equal(rWin.actions[0].action, 'pushed-prefix-ff');

    // Now Mac pulls win's longer prefix without conflict (add different local metadata/step check via pulled-prefix-ff)
    appendSteps(mac, cid, ['s3'], '2026-12-20T10:07:00.000Z');
    appendSteps(win, cid, ['s4'], '2026-12-20T10:08:00.000Z');
    await syncAs(win, remoteDir);
    const rMac = await syncAs(mac, remoteDir);
    assert.equal(rMac.conflicts, 0);
    assert.equal(rMac.pulled, 1);
    assert.equal(rMac.actions[0].action, 'pulled-prefix-ff');
    assert.equal((await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${cid}.db`))).stepCount, 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('keep-winner default archives loser without fork and restores archived branch safely', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-keep-winner-'));
  try {
    const remoteDir = path.join(root, 'remote');
    const mac = makeDevice(root, 'MacBook', '/Users/alice', { proj: '/Users/alice/Desktop/proj' });
    const win = makeDevice(root, 'WindowsPC', 'C:/Users/Alice', { proj: 'D:/Code/proj' });
    const cid = '30000000-0000-4000-8000-000000000002';

    seedConversation(mac, cid, { title: 'Keep Winner Chat', steps: ['base-0', 'base-1'], workspaceUri: 'file:///Users/alice/Desktop/proj', lastModifiedTime: '2026-12-20T10:00:00.000Z' });
    await syncAs(mac, remoteDir);
    await syncAs(win, remoteDir);

    // Diverge: Win has 4 steps (winner), Mac has 3 steps (loser)
    appendSteps(mac, cid, ['mac-div'], '2026-12-20T10:10:00.000Z');
    appendSteps(win, cid, ['win-div-1', 'win-div-2'], '2026-12-20T10:11:00.000Z');
    await syncAs(win, remoteDir);

    // Default policy is keep-winner (no override)
    const rMac = await syncAs(mac, remoteDir);
    assert.equal(rMac.conflicts, 1);
    const keepAction = rMac.actions.find((a) => a.action === 'resolved-keep-winner');
    assert.ok(keepAction);
    assert.equal(keepAction.winner, 'remote');
    assert.equal(keepAction.policy, 'keep-winner');
    assert.equal(keepAction.resolved, true);
    assert.equal(keepAction.forkConversationId, null);
    assert.ok(keepAction.trashPath && fs.existsSync(keepAction.trashPath));
    assert.equal((await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${cid}.db`))).stepCount, 4);

    // Test local-wins archiving remote bundle too
    appendSteps(mac, cid, ['mac-win-1', 'mac-win-2'], '2026-12-20T10:20:00.000Z'); // 6 steps
    appendSteps(win, cid, ['win-lose-1'], '2026-12-20T10:21:00.000Z'); // 5 steps
    await syncAs(win, remoteDir);
    const rMacLocalWin = await syncAs(mac, remoteDir);
    const localKeepAction = rMacLocalWin.actions.find((a) => a.action === 'resolved-keep-winner');
    assert.ok(localKeepAction);
    assert.equal(localKeepAction.winner, 'local');
    assert.ok(localKeepAction.trashPath && fs.existsSync(localKeepAction.trashPath));

    const prevPd = process.env.PLUGIN_DATA;
    process.env.PLUGIN_DATA = mac.pluginData;
    try {
      const overview = await listConflictOverview(mac.agyDir);
      assert.equal(overview.activeForks.length, 0);
      assert.equal(overview.history.length, 2);
      assert.equal(overview.history[0].trashExists, true);
      assert.equal(overview.history[1].trashExists, true);

      // Path traversal outside sync-trash must be rejected
      await assert.rejects(
        () => restoreArchivedConflict(mac.agyDir, { trashPath: root }),
        /sync-trash/,
      );

      // Restore losing local branch (3 steps) as a new "[已恢复分支]" conversation
      const restoredLocal = await restoreArchivedConflict(mac.agyDir, { trashPath: keepAction.trashPath });
      assert.match(restoredLocal.title, /^\[已恢复分支\]/);
      assert.equal((await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${restoredLocal.restoredConversationId}.db`))).stepCount, 3);

      // Restore losing remote branch (5 steps) as a new "[已恢复分支]" conversation
      const restoredRemote = await restoreArchivedConflict(mac.agyDir, { trashPath: localKeepAction.trashPath });
      assert.match(restoredRemote.title, /^\[已恢复分支\]/);
      assert.equal((await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${restoredRemote.restoredConversationId}.db`))).stepCount, 5);
    } finally {
      if (prevPd === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevPd;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manual policy stages, skips apply-staged, compares, and resolves conflicts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-manual-'));
  try {
    const remoteDir = path.join(root, 'remote');
    const mac = makeDevice(root, 'MacBook', '/Users/alice', { proj: '/Users/alice/Desktop/proj' });
    const win = makeDevice(root, 'WindowsPC', 'C:/Users/Alice', { proj: 'D:/Code/proj' });
    const cidA = '30000000-0000-4000-8000-000000000010';
    const cidB = '30000000-0000-4000-8000-000000000011';
    const cidC = '30000000-0000-4000-8000-000000000012';

    for (const [cid, title] of [[cidA, 'Manual Keep Local'], [cidB, 'Manual Use Remote'], [cidC, 'Manual Fork']]) {
      seedConversation(mac, cid, { title, steps: ['init'], workspaceUri: 'file:///Users/alice/Desktop/proj', lastModifiedTime: '2026-12-20T10:00:00.000Z' });
    }
    await syncAs(mac, remoteDir);
    await syncAs(win, remoteDir);

    for (const cid of [cidA, cidB, cidC]) {
      appendSteps(mac, cid, ['mac-edit'], '2026-12-20T10:10:00.000Z');
      appendSteps(win, cid, ['win-edit-1', 'win-edit-2'], '2026-12-20T10:11:00.000Z');
    }
    await syncAs(win, remoteDir);
    const rMac = await syncAs(mac, remoteDir, { conflictPolicy: 'manual' });
    assert.equal(rMac.conflicts, 3);
    assert.equal(rMac.staged, 3);
    assert.ok(rMac.actions.every((a) => a.action === 'conflict-staged-manual'));

    const prevPd = process.env.PLUGIN_DATA;
    process.env.PLUGIN_DATA = mac.pluginData;
    try {
      // applyStaged must skip manual-review items
      const applied = await applyStaged({ agyDataDir: mac.agyDir, configOverrides: mac.cfg });
      assert.equal(applied.results.length, 3);
      assert.ok(applied.results.every((r) => r.action === 'needs-manual-review'));

      const cmp = await compareConflictPair(mac.agyDir, { stagedCid: cidA, tail: 5 });
      assert.equal(cmp.kind, 'staged');
      assert.equal(cmp.diff.commonPrefix, 1);
      assert.equal(cmp.left.stepCount, 2);
      assert.equal(cmp.right.stepCount, 3);

      // Resolve A: keep-local
      const resA = await resolveStagedConflict(mac.agyDir, { cid: cidA, choice: 'keep-local', cfg: { ...mac.cfg, remote: `local:${remoteDir}` } });
      assert.equal(resA.ok, true);
      assert.equal((await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${cidA}.db`))).stepCount, 2);
      assert.ok(resA.trashPath && fs.existsSync(resA.trashPath));

      // Resolve B: use-remote
      const resB = await resolveStagedConflict(mac.agyDir, { cid: cidB, choice: 'use-remote', cfg: { ...mac.cfg, remote: `local:${remoteDir}` } });
      assert.equal(resB.ok, true);
      assert.equal((await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${cidB}.db`))).stepCount, 3);
      assert.ok(resB.trashPath && fs.existsSync(resB.trashPath));

      // Resolve C: fork
      const resC = await resolveStagedConflict(mac.agyDir, { cid: cidC, choice: 'fork', cfg: { ...mac.cfg, remote: `local:${remoteDir}` } });
      assert.equal(resC.ok, true);
      assert.ok(resC.forkConversationId);
      assert.equal((await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${cidC}.db`))).stepCount, 3);
      assert.equal((await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${resC.forkConversationId}.db`))).stepCount, 2);
    } finally {
      if (prevPd === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevPd;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listConflictOverview matches synced forks and resolveForkConversation handles keep-both, keep-original, and use-fork', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-fork-resolve-'));
  try {
    const remoteDir = path.join(root, 'remote');
    const mac = makeDevice(root, 'MacBook', '/Users/alice', { proj: '/Users/alice/Desktop/proj' });
    const win = makeDevice(root, 'WindowsPC', 'C:/Users/Alice', { proj: 'D:/Code/proj' });
    const orig1 = '40000000-0000-4000-8000-000000000001';
    const fork1 = '40000000-0000-4000-8000-000000000011';
    const orig2 = '40000000-0000-4000-8000-000000000002';
    const fork2 = '40000000-0000-4000-8000-000000000012';
    const orig3 = '40000000-0000-4000-8000-000000000003';
    const fork3 = '40000000-0000-4000-8000-000000000013';

    // Simulate forks created on the other machine (not present in Mac's conflicts.json)
    seedConversation(mac, orig1, { title: 'Fork Keep Both', steps: ['a0', 'a1'], workspaceUri: 'file:///Users/alice/Desktop/proj' });
    seedConversation(mac, fork1, { title: '[冲突副本 - WindowsPC] Fork Keep Both', steps: ['a0', 'b1'], workspaceUri: 'file:///Users/alice/Desktop/proj' });

    seedConversation(mac, orig2, { title: 'Fork Keep Orig', steps: ['c0', 'c1', 'c2'], workspaceUri: 'file:///Users/alice/Desktop/proj' });
    seedConversation(mac, fork2, { title: '[冲突副本 - WindowsPC] Fork Keep Orig', steps: ['c0', 'd1'], workspaceUri: 'file:///Users/alice/Desktop/proj' });

    seedConversation(mac, orig3, { title: 'Fork Use Fork', steps: ['e0', 'e1'], workspaceUri: 'file:///Users/alice/Desktop/proj' });
    seedConversation(mac, fork3, { title: '[冲突副本 - WindowsPC] Fork Use Fork', steps: ['e0', 'f1', 'f2', 'f3'], workspaceUri: 'file:///Users/alice/Desktop/proj' });

    await syncAs(mac, remoteDir);
    await syncAs(win, remoteDir);

    const prevPd = process.env.PLUGIN_DATA;
    process.env.PLUGIN_DATA = mac.pluginData;
    try {
      const ov = await listConflictOverview(mac.agyDir);
      assert.equal(ov.activeForks.length, 3);
      assert.ok(ov.activeForks.every((f) => f.matchedBy === 'title-match'));

      const cmp = await compareConflictPair(mac.agyDir, { originalCid: orig3, forkCid: fork3, tail: 5 });
      assert.equal(cmp.kind, 'fork');
      assert.equal(cmp.diff.commonPrefix, 1);
      assert.equal(cmp.left.stepCount, 2);
      assert.equal(cmp.right.stepCount, 4);

      const resBoth = await resolveForkConversation(mac.agyDir, {
        originalCid: orig1,
        forkCid: fork1,
        action: 'keep-both',
        cfg: { ...mac.cfg, remote: `local:${remoteDir}` },
      });
      assert.match(resBoth.newTitle, /^\[独立分支\]/);
      assert.equal((await listConflictOverview(mac.agyDir)).activeForks.length, 2);

      const resOrig = await resolveForkConversation(mac.agyDir, {
        originalCid: orig2,
        forkCid: fork2,
        action: 'keep-original',
        cfg: { ...mac.cfg, remote: `local:${remoteDir}` },
      });
      assert.equal(resOrig.tombstonePushed, true);
      assert.equal(fs.existsSync(path.join(mac.agyDir, 'conversations', `${fork2}.db`)), false);
      assert.ok(resOrig.trashPath && fs.existsSync(resOrig.trashPath));

      const resUse = await resolveForkConversation(mac.agyDir, {
        originalCid: orig3,
        forkCid: fork3,
        action: 'use-fork',
        cfg: { ...mac.cfg, remote: `local:${remoteDir}` },
      });
      assert.equal(resUse.tombstonePushed, true);
      assert.equal(fs.existsSync(path.join(mac.agyDir, 'conversations', `${fork3}.db`)), false);
      assert.equal((await readConversationLogicalStats(path.join(mac.agyDir, 'conversations', `${orig3}.db`))).stepCount, 4);
      assert.equal(readAnnotationFile(mac.agyDir, orig3).parsed.title, 'Fork Use Fork');
      assert.equal((await listConflictOverview(mac.agyDir)).activeForks.length, 0);

      // Tombstones propagate cleanly to Windows
      const rWin = await syncAs(win, remoteDir);
      assert.equal(rWin.deletedLocal, 2);
      assert.equal(fs.existsSync(path.join(win.agyDir, 'conversations', `${fork2}.db`)), false);
      assert.equal(fs.existsSync(path.join(win.agyDir, 'conversations', `${fork3}.db`)), false);
      assert.equal((await readConversationLogicalStats(path.join(win.agyDir, 'conversations', `${orig3}.db`))).stepCount, 4);
    } finally {
      if (prevPd === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevPd;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
