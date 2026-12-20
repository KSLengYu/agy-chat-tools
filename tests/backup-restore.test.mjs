import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runBackup } from '../plugins/agy-chat-backup/lib/backup-engine.mjs';
import { listRemoteBackups, runRestore } from '../plugins/agy-chat-backup/lib/restore-engine.mjs';
import { extractTarGz } from '../shared/archive-bundle.mjs';
import { ensureSummariesDbSchema, readAnnotationFile } from '../shared/local-index.mjs';
import { encodeFields, WIRE_LEN, WIRE_VARINT } from '../shared/protobuf-wire.mjs';
import { readConversationLogicalStats } from '../shared/sqlite-backup.mjs';

function makeFakeConv(agyDir, cid, { title, steps, withScratch = false }) {
  const convDir = path.join(agyDir, 'conversations');
  const brainDir = path.join(agyDir, 'brain', cid);
  const annDir = path.join(agyDir, 'annotations');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(path.join(brainDir, '.system_generated', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(brainDir, '.system_generated', 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(brainDir, '.user_uploaded'), { recursive: true });
  fs.mkdirSync(annDir, { recursive: true });

  const dbPath = path.join(convDir, `${cid}.db`);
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
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run(`traj-${cid}`, cid);
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 1, 2, ?)');
  for (let i = 0; i < steps.length; i++) {
    ins.run(i, Buffer.from(steps[i], 'utf8'));
  }
  const tmb = encodeFields([
    { fieldNumber: 6, wireType: WIRE_LEN, value: Buffer.from(cid, 'utf8') },
    { fieldNumber: 7, wireType: WIRE_LEN, value: Buffer.from('file:///Users/alice/Desktop/proj', 'utf8') },
  ]);
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(tmb);
  db.close();

  fs.writeFileSync(path.join(brainDir, 'plan.md'), `# Plan for ${title}\n`);
  fs.writeFileSync(path.join(brainDir, '.user_uploaded', 'note.txt'), 'uploaded-content');
  fs.writeFileSync(
    path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl'),
    `${JSON.stringify({ type: 'USER_INPUT', content: `Hello ${title}` })}\n${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Hi there!' })}\n`,
  );
  fs.writeFileSync(path.join(brainDir, '.system_generated', 'tasks', 'heavy.log'), 'task-noise');
  if (withScratch) {
    fs.mkdirSync(path.join(brainDir, 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(brainDir, 'scratch', 'big.bin'), Buffer.alloc(1024, 0x42));
  }

  fs.writeFileSync(path.join(annDir, `${cid}.pbtxt`), `title:"${title}" last_user_view_time:{seconds:1797695000 nanos:0}`);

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
  `).run(
    cid,
    title,
    steps.length,
    new Date().toISOString(),
    JSON.stringify(['file:///Users/alice/Desktop/proj']),
    new Date().toISOString(),
    rawSummary,
  );
  sdb.close();
}

test('incremental backup, profile filtering, markdown export, retention pruning, and restore with rollback', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bkp-e2e-'));
  const prevAgy = process.env.AGY_DATA_DIR;
  const prevPluginData = process.env.PLUGIN_DATA;
  try {
    const agyDir = path.join(root, 'agy');
    const pluginData = path.join(root, 'plugin_data', 'agy-chat-backup');
    const remoteDir = path.join(root, 'remote');
    process.env.AGY_DATA_DIR = agyDir;
    process.env.PLUGIN_DATA = pluginData;

    const cid1 = '10000000-0000-4000-8000-000000000001';
    const cid2 = '10000000-0000-4000-8000-000000000002';
    makeFakeConv(agyDir, cid1, { title: 'Chat One', steps: ['s0', 's1'], withScratch: true });
    makeFakeConv(agyDir, cid2, { title: 'Chat Two', steps: ['a0'], withScratch: false });

    // 1. Core backup uploads both conversations and exports Markdown
    const r1 = await runBackup({ remote: `local:${remoteDir}`, profile: 'core', exportMarkdown: true, keepSnapshots: 2 });
    assert.equal(r1.uploaded, 2);
    assert.equal(r1.errors.length, 0);
    assert.equal(fs.existsSync(path.join(remoteDir, 'markdown', `${cid1}.md`)), true);

    // Verify scratch/ and .system_generated/tasks/ were excluded in core profile
    const latest1 = JSON.parse(fs.readFileSync(path.join(remoteDir, 'conversations', cid1, 'latest.json'), 'utf8'));
    const exCore = extractTarGz(path.join(remoteDir, latest1.bundleRel), path.join(root, 'ex-core'));
    assert.ok(exCore.includes('brain/plan.md'));
    assert.ok(exCore.includes('brain/.user_uploaded/note.txt'));
    assert.ok(exCore.includes('brain/.system_generated/logs/transcript.jsonl'));
    assert.ok(!exCore.some((p) => p.includes('scratch/')));
    assert.ok(!exCore.some((p) => p.includes('.system_generated/tasks/')));

    // 2. Second backup with no changes uploads 0 conversations
    const r2 = await runBackup({ remote: `local:${remoteDir}`, profile: 'core', exportMarkdown: true, keepSnapshots: 2 });
    assert.equal(r2.uploaded, 0);
    assert.equal(r2.skippedUnchanged, 2);

    // 3. Full profile backup includes scratch/ and triggers retention pruning (keepSnapshots=2 -> drops snap 1)
    const r3 = await runBackup({ remote: `local:${remoteDir}`, profile: 'full', exportMarkdown: true, keepSnapshots: 2 });
    assert.equal(r3.uploaded, 2);
    assert.equal(r3.prunedSnapshots, 1);
    const latestFull = JSON.parse(fs.readFileSync(path.join(remoteDir, 'conversations', cid1, 'latest.json'), 'utf8'));
    const exFull = extractTarGz(path.join(remoteDir, latestFull.bundleRel), path.join(root, 'ex-full'));
    assert.ok(exFull.includes('brain/scratch/big.bin'));

    // 4. Delete cid1 locally and restore from remote
    const listed = listRemoteBackups({ remote: `local:${remoteDir}` });
    assert.equal(listed.snapshots.length, 2);
    fs.unlinkSync(path.join(agyDir, 'conversations', `${cid1}.db`));
    fs.rmSync(path.join(agyDir, 'brain', cid1), { recursive: true, force: true });

    const rst1 = await runRestore({ remote: `local:${remoteDir}`, conversationId: cid1 });
    assert.equal(rst1.restored, 1);
    assert.equal((await readConversationLogicalStats(path.join(agyDir, 'conversations', `${cid1}.db`))).stepCount, 2);
    assert.equal(readAnnotationFile(agyDir, cid1).parsed.title, 'Chat One');

    // 5. Overwrite restore creates pre-restore-backup rollback copy
    const rst2 = await runRestore({ remote: `local:${remoteDir}`, conversationId: cid1, overwrite: true });
    assert.equal(rst2.results[0].action, 'overwritten');
    assert.ok(rst2.results[0].rollbackDir && fs.existsSync(rst2.results[0].rollbackDir));
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = prevAgy;
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
