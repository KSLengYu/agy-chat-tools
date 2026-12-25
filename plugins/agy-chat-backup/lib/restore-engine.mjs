import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAgyDataDir, getAgyPaths } from './core/agy-paths.mjs';
import { extractTarGzStream, sha256FileSync } from './core/archive-bundle.mjs';
import {
  upsertLocalSummaryAndHub,
  writeAnnotationFile,
  parsePbtxtAnnotations,
} from './core/local-index.mjs';
import {
  buildPathMapperContext,
  buildUriRewriterToLocal,
  materializeWorkspaceUris,
} from './core/path-mapper.mjs';
import { rewriteRawSummary, rewriteTrajectoryMetadata } from './core/protobuf-wire.mjs';
import { createTransport } from './core/rclone-transport.mjs';
import {
  openSqliteReadWrite,
  replaceIdleSqliteAtomically,
  verifySqliteIntegrity,
} from './core/sqlite-backup.mjs';
import { getPreRestoreDir, loadConfig } from './config.mjs';

export function listRemoteBackups(opts = {}) {
  const cfg = { ...loadConfig(), ...(opts.configOverrides || {}) };
  const remote = opts.remote || cfg.remote;
  const transport = createTransport(remote, { rclonePath: cfg.rclonePath });
  const catalog = transport.readJson('catalog.json') || { snapshots: [], conversations: {} };
  return {
    remote,
    snapshots: (catalog.snapshots || []).slice().reverse(),
    conversations: Object.entries(catalog.conversations || {})
      .map(([cid, info]) => ({ conversationId: cid, ...info }))
      .sort((a, b) => String(b.lastModifiedTime || '').localeCompare(String(a.lastModifiedTime || ''))),
  };
}

const EPHEMERAL_BRAIN_DIRS = new Set(['scratch', 'browser_sandbox', 'browser_evidence']);

function copyDirRecursive(src, dst, skipTopDirs = null) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipTopDirs && entry.isDirectory() && skipTopDirs.has(entry.name)) continue;
    const sp = path.join(src, entry.name);
    const dp = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(sp, dp);
    } else if (entry.isFile()) {
      fs.copyFileSync(sp, dp);
    }
  }
}

async function restoreOneVersion(transport, agyDataDir, cid, versionId, { overwrite, dryRun, pathCtx, rollbackRoot }) {
  const paths = getAgyPaths(agyDataDir);
  const targetDb = paths.conversationDb(cid);
  const targetBrain = paths.conversationBrainDir(cid);
  const targetAnn = paths.annotationPbtxt(cid);
  const targetChapter = paths.chapterTitlePb(cid);

  if (fs.existsSync(targetDb) && !overwrite) {
    return { conversationId: cid, versionId, action: 'skipped-exists' };
  }

  const versionManifest = transport.readJson(`conversations/${cid}/versions/${versionId}/manifest.json`);
  if (!versionManifest) {
    return { conversationId: cid, versionId, action: 'error', error: 'version manifest missing' };
  }

  if (dryRun) {
    return {
      conversationId: cid,
      versionId,
      action: fs.existsSync(targetDb) ? 'would-overwrite' : 'would-restore',
      title: versionManifest.title,
      sizeBytes: versionManifest.sizeBytes,
    };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rst-'));
  try {
    const bundlePath = path.join(tempDir, 'bundle.tar.gz');
    transport.downloadFile(versionManifest.bundleRel, bundlePath);

    if (versionManifest.bundleSha256) {
      const actualSha = sha256FileSync(bundlePath);
      if (actualSha !== versionManifest.bundleSha256) {
        throw new Error(`SHA-256 mismatch for ${cid}/${versionId}: expected ${versionManifest.bundleSha256}, got ${actualSha}`);
      }
    }

    const extractDir = path.join(tempDir, 'extracted');
    await extractTarGzStream(bundlePath, extractDir);

    const stagedDb = path.join(extractDir, 'db', 'conversation.db');
    const integrity = await verifySqliteIntegrity(stagedDb);
    if (!integrity.ok) {
      throw new Error(`Restored DB failed PRAGMA quick_check: ${integrity.reason}`);
    }

    // Rewrite trajectory_metadata_blob URIs to local machine paths
    const manifestPath = path.join(extractDir, 'meta', 'manifest.json');
    const innerManifest = fs.existsSync(manifestPath)
      ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      : versionManifest;

    const uriRewriter = buildUriRewriterToLocal(
      innerManifest.canonicalWorkspaceUris,
      innerManifest.originalWorkspaceUris,
      pathCtx,
    );

    let db;
    try {
      db = await openSqliteReadWrite(stagedDb);
      const tmbRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1;").get();
      if (tmbRow && tmbRow.data) {
        const rewritten = rewriteTrajectoryMetadata(Buffer.from(tmbRow.data), { uriRewriter });
        db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main';").run(rewritten);
      }
      db.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      // Non-fatal if DB lacks trajectory_metadata_blob
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }

    const rollbackDir = fs.existsSync(targetDb) ? path.join(rollbackRoot, cid) : null;
    if (rollbackDir) {
      fs.mkdirSync(rollbackDir, { recursive: true });
      if (fs.existsSync(targetAnn)) fs.copyFileSync(targetAnn, path.join(rollbackDir, 'annotation.pbtxt'));
      if (fs.existsSync(targetChapter)) fs.copyFileSync(targetChapter, path.join(rollbackDir, 'chapter_title.pb'));
      if (fs.existsSync(targetBrain)) {
        const skipDirs = innerManifest.profile === 'full' ? null : EPHEMERAL_BRAIN_DIRS;
        copyDirRecursive(targetBrain, path.join(rollbackDir, 'brain'), skipDirs);
      }
    }

    const replaceRes = await replaceIdleSqliteAtomically(stagedDb, targetDb, rollbackDir);
    if (!replaceRes.applied) {
      return { conversationId: cid, versionId, action: 'error', error: `${replaceRes.reason}: ${replaceRes.detail || ''}` };
    }

    // Restore brain/ files
    const stagedBrain = path.join(extractDir, 'brain');
    if (fs.existsSync(stagedBrain)) {
      copyDirRecursive(stagedBrain, targetBrain);
    }

    // Restore chapter title
    const stagedChapter = path.join(extractDir, 'meta', 'chapter_title.pb');
    if (fs.existsSync(stagedChapter)) {
      fs.mkdirSync(paths.chapterTitlesDir, { recursive: true });
      fs.copyFileSync(stagedChapter, targetChapter);
    }

    // Restore annotation
    const stagedAnn = path.join(extractDir, 'meta', 'annotation.pbtxt');
    let annObj = {};
    if (fs.existsSync(stagedAnn)) {
      annObj = parsePbtxtAnnotations(fs.readFileSync(stagedAnn, 'utf8'));
      writeAnnotationFile(agyDataDir, cid, annObj);
    }

    // Upsert summary & agyhub_summaries_proto.pb
    const summaryPath = path.join(extractDir, 'meta', 'summary.json');
    const rawPbPath = path.join(extractDir, 'meta', 'raw_summary.pb');
    let summaryRow = null;
    let rawSummaryBytes = null;
    if (fs.existsSync(summaryPath)) {
      summaryRow = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
      if (Array.isArray(summaryRow.canonical_workspace_uris) && summaryRow.canonical_workspace_uris.length) {
        summaryRow.workspace_uris = materializeWorkspaceUris(summaryRow.canonical_workspace_uris, pathCtx);
      }
      if (summaryRow.raw_summary_canonical_b64) {
        rawSummaryBytes = Buffer.from(summaryRow.raw_summary_canonical_b64, 'base64');
      }
    }
    if (!rawSummaryBytes && fs.existsSync(rawPbPath)) {
      rawSummaryBytes = fs.readFileSync(rawPbPath);
    }
    if (rawSummaryBytes && rawSummaryBytes.length > 0) {
      try {
        rawSummaryBytes = rewriteRawSummary(rawSummaryBytes, { uriRewriter });
      } catch {
        // Keep original bytes
      }
    }

    const transcriptPath = path.join(targetBrain, '.system_generated', 'logs', 'transcript.jsonl');
    const transcriptText = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, 'utf8') : undefined;

    if (summaryRow) {
      await upsertLocalSummaryAndHub(agyDataDir, {
        summaryRow,
        rawSummaryBytes,
        transcriptText,
        archived: Boolean(annObj.archived),
      });
    }

    return {
      conversationId: cid,
      versionId,
      action: rollbackDir ? 'overwritten' : 'restored',
      title: innerManifest.title || summaryRow?.title || cid,
      rollbackDir,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function runRestore(opts = {}) {
  const cfg = { ...loadConfig(), ...(opts.configOverrides || {}) };
  const remote = opts.remote || cfg.remote;
  const transport = createTransport(remote, { rclonePath: cfg.rclonePath });
  const agyDataDir = opts.agyDataDir || getAgyDataDir();
  const overwrite = Boolean(opts.overwrite);
  const dryRun = Boolean(opts.dryRun);
  const pathCtx = buildPathMapperContext(cfg);

  const catalog = transport.readJson('catalog.json');
  if (!catalog) {
    throw new Error(`No backup catalog.json found at ${remote}`);
  }

  const targets = [];
  if (opts.conversationId) {
    const cid = opts.conversationId;
    let versionId = opts.versionId;
    if (!versionId) {
      const latest = transport.readJson(`conversations/${cid}/latest.json`) || catalog.conversations?.[cid];
      versionId = latest?.versionId;
    }
    if (!versionId) {
      throw new Error(`Conversation ${cid} not found in backup ${remote}`);
    }
    targets.push({ cid, versionId });
  } else {
    const snapId = opts.snapshotId === 'latest' || !opts.snapshotId
      ? catalog.snapshots?.at(-1)?.snapshotId
      : opts.snapshotId;
    if (!snapId) {
      throw new Error(`No snapshots found in backup ${remote}`);
    }
    const snapDoc = transport.readJson(`snapshots/${snapId}.json`);
    if (!snapDoc || !snapDoc.conversations) {
      throw new Error(`Snapshot ${snapId} not found or empty`);
    }
    for (const [cid, info] of Object.entries(snapDoc.conversations)) {
      if (info?.versionId) targets.push({ cid, versionId: info.versionId });
    }
  }

  const rollbackRoot = path.join(getPreRestoreDir(), new Date().toISOString().replace(/[:.]/g, '-'));
  const results = [];
  for (const t of targets) {
    try {
      const res = await restoreOneVersion(transport, agyDataDir, t.cid, t.versionId, {
        overwrite,
        dryRun,
        pathCtx,
        rollbackRoot,
      });
      results.push(res);
    } catch (err) {
      results.push({ conversationId: t.cid, versionId: t.versionId, action: 'error', error: err.message });
    }
  }

  return {
    dryRun,
    remote,
    totalTargets: targets.length,
    restored: results.filter((r) => r.action === 'restored' || r.action === 'overwritten' || r.action === 'would-restore' || r.action === 'would-overwrite').length,
    skipped: results.filter((r) => r.action === 'skipped-exists').length,
    errors: results.filter((r) => r.action === 'error'),
    results,
  };
}
