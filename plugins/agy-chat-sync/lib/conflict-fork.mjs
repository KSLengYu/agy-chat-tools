import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAgyPaths } from './core/agy-paths.mjs';
import {
  parsePbtxtAnnotations,
  upsertLocalSummaryAndHub,
  writeAnnotationFile,
} from './core/local-index.mjs';
import { rewriteRawSummary, rewriteTrajectoryMetadata } from './core/protobuf-wire.mjs';
import { openSqliteReadWrite, verifySqliteIntegrity } from './core/sqlite-backup.mjs';

const EPHEMERAL_BRAIN_DIRS = new Set([
  'scratch',
  'browser_sandbox',
  'browser_evidence',
  '.system_generated/tasks',
  '.system_generated/steps',
  '.system_generated/messages',
]);

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, entry.name);
    const dp = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(sp, dp);
    else if (entry.isFile()) fs.copyFileSync(sp, dp);
  }
}

function copyDirRecursiveFiltered(src, dst, skipRelDirs = EPHEMERAL_BRAIN_DIRS, relPrefix = '') {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const sp = path.join(src, entry.name);
    const dp = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      if (skipRelDirs.has(rel)) continue;
      copyDirRecursiveFiltered(sp, dp, skipRelDirs, rel);
    } else if (entry.isFile()) {
      fs.copyFileSync(sp, dp);
    }
  }
}

export function moveConversationToTrash(agyDataDir, cid, trashDir, tag = 'backup', opts = {}) {
  const paths = getAgyPaths(agyDataDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(trashDir, `${stamp}-${tag}-${cid}`);
  let movedAny = false;

  const tryCopy = (src, targetRel) => {
    if (!fs.existsSync(src)) return;
    const out = path.join(dest, targetRel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(src, out);
    movedAny = true;
  };

  tryCopy(paths.conversationDb(cid), `${cid}.db`);
  tryCopy(`${paths.conversationDb(cid)}-wal`, `${cid}.db-wal`);
  tryCopy(`${paths.conversationDb(cid)}-shm`, `${cid}.db-shm`);
  tryCopy(paths.annotationPbtxt(cid), 'annotation.pbtxt');
  tryCopy(paths.chapterTitlePb(cid), 'chapter_title.pb');

  if (fs.existsSync(paths.conversationBrainDir(cid))) {
    if (opts.includeFullBrain) {
      copyDirRecursive(paths.conversationBrainDir(cid), path.join(dest, 'brain'));
    } else {
      copyDirRecursiveFiltered(paths.conversationBrainDir(cid), path.join(dest, 'brain'));
    }
    movedAny = true;
  }

  return movedAny ? dest : null;
}

/**
 * Clones a conflicting conversation branch into a brand-new UUID with rewritten:
 *  - SQLite trajectory_meta (cascade_id, trajectory_id)
 *  - SQLite trajectory_metadata_blob protobuf (field 6 = newCid, optional uriRewriter)
 *  - annotation.pbtxt (title prefixed with "[冲突副本 - <conflictDeviceName>] ")
 *  - raw_summary protobuf (field 1 title, field 4 trajectory_id, field 15.1 title, field 17.6 newCid)
 *  - conversation_summaries.db + agyhub_summaries_proto.pb + conversations_fts
 */
export async function cloneAsConflictCopy(agyDataDir, {
  sourceDbPath,
  sourceBrainDir,
  sourceAnnPath,
  sourceChapterPath,
  sourceSummaryRow,
  sourceRawSummaryBytes,
  conflictDeviceName,
  uriRewriter,
  projectId,
}) {
  const paths = getAgyPaths(agyDataDir);
  const newCid = crypto.randomUUID();
  const newTrajectoryId = crypto.randomUUID();
  const destDbPath = paths.conversationDb(newCid);
  const destBrainDir = paths.conversationBrainDir(newCid);
  const destChapterPath = paths.chapterTitlePb(newCid);

  fs.mkdirSync(paths.conversationsDir, { recursive: true });
  fs.copyFileSync(sourceDbPath, destDbPath);

  let db;
  try {
    db = await openSqliteReadWrite(destDbPath);
    try {
      db.prepare('UPDATE trajectory_meta SET cascade_id = ?, trajectory_id = ?;').run(newCid, newTrajectoryId);
    } catch {
      // Tolerate minimal schemas in synthetic tests
    }
    try {
      const tmbRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1;").get();
      if (tmbRow && tmbRow.data) {
        const rewritten = rewriteTrajectoryMetadata(Buffer.from(tmbRow.data), {
          conversationId: newCid,
          uriRewriter,
          projectId,
        });
        db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main';").run(rewritten);
      }
    } catch {
      // Tolerate missing trajectory_metadata_blob
    }
    db.exec('PRAGMA journal_mode = DELETE;');
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  const check = await verifySqliteIntegrity(destDbPath);
  if (!check.ok) {
    try { fs.unlinkSync(destDbPath); } catch { /* ignore */ }
    throw new Error(`Cloned conflict DB failed PRAGMA quick_check: ${check.reason}`);
  }

  if (sourceBrainDir && fs.existsSync(sourceBrainDir)) {
    copyDirRecursive(sourceBrainDir, destBrainDir);
  }
  if (sourceChapterPath && fs.existsSync(sourceChapterPath)) {
    fs.mkdirSync(paths.chapterTitlesDir, { recursive: true });
    fs.copyFileSync(sourceChapterPath, destChapterPath);
  }

  const origAnn = sourceAnnPath && fs.existsSync(sourceAnnPath)
    ? parsePbtxtAnnotations(fs.readFileSync(sourceAnnPath, 'utf8'))
    : {};
  const origTitle = origAnn.title || sourceSummaryRow?.title || 'Untitled';
  const conflictTitle = `[冲突副本 - ${conflictDeviceName || 'device'}] ${origTitle}`;

  writeAnnotationFile(agyDataDir, newCid, {
    ...origAnn,
    title: conflictTitle,
    last_user_view_time: {
      seconds: Math.floor(Date.now() / 1000),
      nanos: (Date.now() % 1000) * 1e6,
    },
  });

  let newRawSummary = sourceRawSummaryBytes ? Buffer.from(sourceRawSummaryBytes) : null;
  if (newRawSummary && newRawSummary.length > 0) {
    try {
      newRawSummary = rewriteRawSummary(newRawSummary, {
        title: conflictTitle,
        trajectoryId: newTrajectoryId,
        conversationId: newCid,
        uriRewriter,
        projectId,
      });
    } catch {
      // Keep original bytes if malformed
    }
  }

  const nowIso = new Date().toISOString();
  const newSummaryRow = {
    ...(sourceSummaryRow || {}),
    conversation_id: newCid,
    title: conflictTitle,
    last_modified_time: sourceSummaryRow?.last_modified_time || nowIso,
    last_user_input_time: sourceSummaryRow?.last_user_input_time || sourceSummaryRow?.last_modified_time || nowIso,
    app_data_dir: 'antigravity',
    project_id: projectId !== undefined ? projectId : (sourceSummaryRow?.project_id || ''),
    raw_summary: newRawSummary,
  };

  const transcriptPath = path.join(destBrainDir, '.system_generated', 'logs', 'transcript.jsonl');
  const transcriptText = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, 'utf8') : undefined;

  await upsertLocalSummaryAndHub(agyDataDir, {
    summaryRow: newSummaryRow,
    rawSummaryBytes: newRawSummary,
    transcriptText,
    archived: Boolean(origAnn.archived),
  });

  return {
    conversationId: newCid,
    trajectoryId: newTrajectoryId,
    title: conflictTitle,
    dbPath: destDbPath,
  };
}
