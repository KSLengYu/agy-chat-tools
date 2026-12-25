import fs from 'node:fs';
import path from 'node:path';
import { getAgyDataDir, getAgyPaths, isValidUuid } from './core/agy-paths.mjs';
import { extractTarGzStream, sha256Buffer, sha256FileSync } from './core/archive-bundle.mjs';
import {
  computeConversationFingerprint,
  packConversationBundle,
  PROFILES,
} from './core/conv-snapshot.mjs';
import {
  cleanupStaleTempDirs,
  clearJournal,
  createAsyncMutex,
  createManagedTempDir,
  createShutdownController,
  getManagedTempRoot,
  listJournals,
  runWithConcurrency,
  writeJournal,
} from './core/crash-journal.mjs';
import {
  deleteLocalConversationFromIndex,
  listAllLocalConversations,
  mergeAnnotationsLww,
  normalizeAnnotationsForHash,
  parsePbtxtAnnotations,
  readLocalSummaryRow,
  upsertLocalSummaryAndHub,
  writeAnnotationFile,
} from './core/local-index.mjs';
import {
  buildPathMapperContext,
  buildUriRewriterToLocal,
  materializeWorkspaceUris,
} from './core/path-mapper.mjs';
import { rewriteRawSummary, rewriteTrajectoryMetadata } from './core/protobuf-wire.mjs';
import { createTransport } from './core/rclone-transport.mjs';
import {
  compareConversationStepPrefixes,
  openSqliteReadWrite,
  replaceIdleSqliteAtomically,
  verifySqliteIntegrity,
} from './core/sqlite-backup.mjs';
import { acquireLock, CONFLICT_POLICIES, getStagingDir, getSyncDataDir, getTrashDir, loadConfig } from './config.mjs';
import { archiveExtractedBundleToTrash, cloneAsConflictCopy, moveConversationToTrash } from './conflict-fork.mjs';
import {
  clearRemoteLease,
  isConversationBusyLocally,
  readRemoteLease,
  writeRemoteLease,
} from './lease.mjs';
import {
  appendConflict,
  listStagedEntries,
  loadSyncState,
  pruneExpiredTrash,
  removeStagedEntry,
  saveSyncState,
} from './state-store.mjs';

export const SYNC_PROTOCOL_VERSION = 1;
const PROTOCOL_VERSION = SYNC_PROTOCOL_VERSION;

export function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, entry.name);
    const dp = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(sp, dp);
    else if (entry.isFile()) fs.copyFileSync(sp, dp);
  }
}

function restoreConversationFromTrash(agyDataDir, cid, trashPath) {
  if (!trashPath || !fs.existsSync(trashPath)) return false;
  const paths = getAgyPaths(agyDataDir);
  const savedDb = path.join(trashPath, `${cid}.db`);
  if (!fs.existsSync(savedDb)) return false;
  fs.mkdirSync(paths.conversationsDir, { recursive: true });
  // Remove corrupt/stale sidecars before restoring backup
  for (const suffix of ['-wal', '-shm']) {
    const p = `${paths.conversationDb(cid)}${suffix}`;
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
  }
  fs.copyFileSync(savedDb, paths.conversationDb(cid));
  for (const suffix of ['-wal', '-shm']) {
    const s = path.join(trashPath, `${cid}.db${suffix}`);
    if (fs.existsSync(s)) fs.copyFileSync(s, `${paths.conversationDb(cid)}${suffix}`);
  }
  const savedAnn = path.join(trashPath, 'annotation.pbtxt');
  if (fs.existsSync(savedAnn)) {
    fs.mkdirSync(paths.annotationsDir, { recursive: true });
    fs.copyFileSync(savedAnn, paths.annotationPbtxt(cid));
  }
  const savedChapter = path.join(trashPath, 'chapter_title.pb');
  if (fs.existsSync(savedChapter)) {
    fs.mkdirSync(paths.chapterTitlesDir, { recursive: true });
    fs.copyFileSync(savedChapter, paths.chapterTitlePb(cid));
  }
  const savedBrain = path.join(trashPath, 'brain');
  if (fs.existsSync(savedBrain)) {
    copyDirRecursive(savedBrain, paths.conversationBrainDir(cid));
  }
  return true;
}

export function removeLocalConversationFiles(agyDataDir, cid) {
  const paths = getAgyPaths(agyDataDir);
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${paths.conversationDb(cid)}${suffix}`;
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
  }
  if (fs.existsSync(paths.conversationBrainDir(cid))) {
    fs.rmSync(paths.conversationBrainDir(cid), { recursive: true, force: true });
  }
  if (fs.existsSync(paths.annotationPbtxt(cid))) {
    try { fs.unlinkSync(paths.annotationPbtxt(cid)); } catch { /* ignore */ }
  }
  if (fs.existsSync(paths.chapterTitlePb(cid))) {
    try { fs.unlinkSync(paths.chapterTitlePb(cid)); } catch { /* ignore */ }
  }
}

export function parseMs(ts) {
  const n = Date.parse(ts || '');
  return Number.isFinite(n) ? n : 0;
}

function annotationsHashOf(annObj, fallbackTitle = '') {
  const norm = normalizeAnnotationsForHash(annObj || {});
  if (!norm.title && fallbackTitle) norm.title = fallbackTitle;
  return sha256Buffer(Buffer.from(JSON.stringify(norm), 'utf8'));
}

function mapProjectId(remoteProjectId, cfg) {
  if (!remoteProjectId) return '';
  if (cfg.projectIdMap && cfg.projectIdMap[remoteProjectId]) {
    return cfg.projectIdMap[remoteProjectId];
  }
  return remoteProjectId;
}

function pickDivergenceWinner(localFp, localDeviceId, remoteIdx) {
  if (localFp.stepCount !== Number(remoteIdx.stepCount || 0)) {
    return localFp.stepCount > Number(remoteIdx.stepCount || 0) ? 'local' : 'remote';
  }
  const lMs = parseMs(localFp.lastModifiedTime);
  const rMs = parseMs(remoteIdx.lastModifiedTime || remoteIdx.updatedAt);
  if (lMs !== rMs) {
    return lMs > rMs ? 'local' : 'remote';
  }
  return String(localDeviceId || '') >= String(remoteIdx.updatedBy || '') ? 'local' : 'remote';
}

async function ensureProtocol(transport) {
  const proto = await transport.readJsonAsync('protocol.json');
  if (!proto) {
    await transport.writeJsonAtomicAsync('protocol.json', {
      formatVersion: PROTOCOL_VERSION,
      createdAt: new Date().toISOString(),
    });
    return;
  }
  if (Number(proto.formatVersion || 0) > PROTOCOL_VERSION) {
    throw new Error(`Remote sync protocol v${proto.formatVersion} is newer than this plugin (v${PROTOCOL_VERSION}). Please update agy-chat-sync.`);
  }
}

export async function pushLocalConversation(transport, agyDataDir, cid, fp, prevRemote, cfg, pathCtx, tempDir) {
  const tarPath = path.join(tempDir, `${cid}.tar.gz`);
  let res;
  try {
    res = await packConversationBundle(agyDataDir, cid, tarPath, {
      profile: cfg.profile,
      maxBrainFileMb: cfg.maxBrainFileMb,
      pathMapperCtx: pathCtx,
      fingerprint: fp,
      tempRoot: tempDir,
    });

    const rev = Number(prevRemote?.rev || 0) + 1;
    const blobRel = `blobs/${cid}/${res.bundleSha256.slice(0, 16)}-${fp.stepCount}.tar.gz`;
    // Two-phase commit: upload immutable blob FIRST, then commit index/<uuid>.json LAST
    await transport.uploadFileAsync(tarPath, blobRel);

    const nowIso = new Date().toISOString();
    const indexDoc = {
      formatVersion: PROTOCOL_VERSION,
      conversationId: cid,
      rev,
      deleted: false,
      contentHash: fp.contentHash,
      stepsHash: fp.stepsHash,
      annotationsHash: fp.annotationsHash,
      annotations: fp.annotations,
      annotationsUpdatedAt: nowIso,
      stepCount: fp.stepCount,
      lastModifiedTime: fp.lastModifiedTime,
      title: fp.title,
      blobRel,
      bundleSha256: res.bundleSha256,
      sizeBytes: res.sizeBytes,
      profile: cfg.profile,
      canonicalWorkspaceUris: fp.canonicalWorkspaceUris,
      projectId: fp.summaryRow?.project_id || '',
      updatedAt: nowIso,
      updatedBy: cfg.deviceId,
      updatedByName: cfg.deviceName,
    };
    await transport.writeJsonAtomicAsync(`index/${cid}.json`, indexDoc);
    return { indexDoc, sizeBytes: res.sizeBytes };
  } finally {
    removeFileQuiet(tarPath);
  }
}

export async function downloadAndVerifyBundle(transport, remoteIdx, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const bundlePath = path.join(destDir, 'bundle.tar.gz');
  await transport.downloadFileAsync(remoteIdx.blobRel, bundlePath);
  if (remoteIdx.bundleSha256) {
    const actualSha = sha256FileSync(bundlePath);
    if (actualSha !== remoteIdx.bundleSha256) {
      throw new Error(`SHA-256 mismatch downloading ${remoteIdx.conversationId}: expected ${remoteIdx.bundleSha256}, got ${actualSha}`);
    }
  }
  const extractDir = path.join(destDir, 'extracted');
  await extractTarGzStream(bundlePath, extractDir);
  const stagedDb = path.join(extractDir, 'db', 'conversation.db');
  const check = await verifySqliteIntegrity(stagedDb);
  if (!check.ok) {
    throw new Error(`Downloaded DB failed PRAGMA quick_check for ${remoteIdx.conversationId}: ${check.reason}`);
  }
  return { bundlePath, extractDir, stagedDb };
}

async function saveToStaging(cid, remoteIdx, bundlePath, reason) {
  const stageDir = path.join(getStagingDir(), cid);
  fs.mkdirSync(stageDir, { recursive: true });
  const stagedTar = path.join(stageDir, 'bundle.tar.gz');
  fs.copyFileSync(bundlePath, stagedTar);

  // Extract only transcript.jsonl for read-only `peek` (avoid duplicating 300MB+ SQLite DBs)
  try {
    const tmpExtract = path.join(stageDir, 'preview');
    fs.rmSync(tmpExtract, { recursive: true, force: true });
    await extractTarGzStream(stagedTar, tmpExtract, {
      filter: (relName) => relName === 'brain/.system_generated/logs/transcript.jsonl',
    });
  } catch {
    // non-fatal
  }

  const meta = {
    conversationId: cid,
    rev: remoteIdx.rev,
    title: remoteIdx.title,
    stepCount: remoteIdx.stepCount,
    updatedByName: remoteIdx.updatedByName || remoteIdx.updatedBy,
    updatedAt: remoteIdx.updatedAt,
    reason,
    stagedAt: new Date().toISOString(),
    remoteIdx,
  };
  const metaPath = path.join(stageDir, 'stage.json');
  const tmp = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), 'utf8');
  fs.renameSync(tmp, metaPath);
  return stageDir;
}

export function stageJournalBundle(syncDataDir, cid, srcBundlePath) {
  const tmpRoot = getManagedTempRoot(syncDataDir);
  fs.mkdirSync(tmpRoot, { recursive: true });
  const dst = path.join(tmpRoot, `journal-bundle-${cid}.tar.gz`);
  fs.copyFileSync(srcBundlePath, dst);
  return dst;
}

export function removeFileQuiet(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

export function removeDirQuiet(dirPath) {
  if (!dirPath) return;
  try {
    if (fs.existsSync(dirPath)) fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

export async function applyExtractedBundleLocally(agyDataDir, cid, extractDir, remoteIdx, cfg, pathCtx, { overrideAnnotations, backupLocalTrash = true, precomputedTrashPath = null } = {}) {
  const paths = getAgyPaths(agyDataDir);
  const stagedDb = path.join(extractDir, 'db', 'conversation.db');
  const targetDb = paths.conversationDb(cid);
  const targetBrain = paths.conversationBrainDir(cid);
  const targetChapter = paths.chapterTitlePb(cid);

  const manifestPath = path.join(extractDir, 'meta', 'manifest.json');
  const innerManifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : {};

  const canonUris = remoteIdx.canonicalWorkspaceUris || innerManifest.canonicalWorkspaceUris || [];
  const origUris = innerManifest.originalWorkspaceUris || [];
  const uriRewriter = buildUriRewriterToLocal(canonUris, origUris, pathCtx);
  const origProjectId = remoteIdx.projectId || innerManifest.projectId || '';
  const hasExplicitProjectMap = Boolean(
    origProjectId && cfg.projectIdMap && cfg.projectIdMap[origProjectId] && cfg.projectIdMap[origProjectId] !== origProjectId,
  );
  const mappedProjectId = hasExplicitProjectMap ? cfg.projectIdMap[origProjectId] : origProjectId;

  // Rewrite trajectory_metadata_blob URIs & explicitly mapped project_id for local OS.
  // Preserve field 6 (may reference a parent/branch conversation UUID rather than cid).
  let db;
  try {
    db = await openSqliteReadWrite(stagedDb);
    const tmbRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1;").get();
    if (tmbRow && tmbRow.data) {
      const rewritten = rewriteTrajectoryMetadata(Buffer.from(tmbRow.data), {
        uriRewriter,
        ...(hasExplicitProjectMap ? { projectId: mappedProjectId } : {}),
      });
      db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main';").run(rewritten);
    }
    db.exec('PRAGMA journal_mode = DELETE;');
  } catch {
    // non-fatal if table absent
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  let trashPath = precomputedTrashPath;
  if (!trashPath && backupLocalTrash && fs.existsSync(targetDb)) {
    trashPath = moveConversationToTrash(agyDataDir, cid, getTrashDir(), 'pre-apply');
  }

  const replaceRes = await replaceIdleSqliteAtomically(stagedDb, targetDb, null);
  if (!replaceRes.applied) {
    return { applied: false, reason: replaceRes.reason, detail: replaceRes.detail, trashPath };
  }

  const stagedBrain = path.join(extractDir, 'brain');
  if (fs.existsSync(stagedBrain)) {
    copyDirRecursive(stagedBrain, targetBrain);
  }

  const stagedChapter = path.join(extractDir, 'meta', 'chapter_title.pb');
  if (fs.existsSync(stagedChapter)) {
    fs.mkdirSync(paths.chapterTitlesDir, { recursive: true });
    fs.copyFileSync(stagedChapter, targetChapter);
  }

  const stagedAnnPath = path.join(extractDir, 'meta', 'annotation.pbtxt');
  const bundledAnn = fs.existsSync(stagedAnnPath)
    ? parsePbtxtAnnotations(fs.readFileSync(stagedAnnPath, 'utf8'))
    : (remoteIdx.annotations || {});
  const finalAnn = overrideAnnotations || remoteIdx.annotations || bundledAnn;
  if (finalAnn && Object.keys(finalAnn).length > 0) {
    writeAnnotationFile(agyDataDir, cid, finalAnn);
  }

  const summaryPath = path.join(extractDir, 'meta', 'summary.json');
  const rawPbPath = path.join(extractDir, 'meta', 'raw_summary.pb');
  let summaryRow = null;
  let rawSummaryBytes = null;
  if (fs.existsSync(summaryPath)) {
    summaryRow = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    if (canonUris.length) {
      summaryRow.workspace_uris = materializeWorkspaceUris(canonUris, pathCtx);
    }
    if (mappedProjectId) summaryRow.project_id = mappedProjectId;
    if (finalAnn?.title) summaryRow.title = finalAnn.title;
    if (summaryRow.raw_summary_canonical_b64) {
      rawSummaryBytes = Buffer.from(summaryRow.raw_summary_canonical_b64, 'base64');
    }
  }
  if (!rawSummaryBytes && fs.existsSync(rawPbPath)) {
    rawSummaryBytes = fs.readFileSync(rawPbPath);
  }
  if (rawSummaryBytes && rawSummaryBytes.length > 0) {
    try {
      rawSummaryBytes = rewriteRawSummary(rawSummaryBytes, {
        title: finalAnn?.title || summaryRow?.title || remoteIdx.title,
        uriRewriter,
        ...(hasExplicitProjectMap ? { projectId: mappedProjectId } : {}),
      });
    } catch {
      // keep original bytes
    }
  }

  const transcriptPath = path.join(targetBrain, '.system_generated', 'logs', 'transcript.jsonl');
  const transcriptText = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, 'utf8') : undefined;

  if (summaryRow) {
    await upsertLocalSummaryAndHub(agyDataDir, {
      summaryRow,
      rawSummaryBytes,
      transcriptText,
      archived: Boolean(finalAnn?.archived),
    });
  }

  return { applied: true, trashPath, finalAnn };
}

async function applyMetadataOnlyLocally(agyDataDir, cid, mergedAnn, remoteIdx, cfg, pathCtx) {
  writeAnnotationFile(agyDataDir, cid, mergedAnn);
  const row = await readLocalSummaryRow(agyDataDir, cid);
  if (!row) return;
  const newTitle = mergedAnn.title || row.title || '';
  let rawBytes = row.raw_summary ? Buffer.from(row.raw_summary) : null;
  if (rawBytes && rawBytes.length > 0) {
    try {
      const uriRewriter = buildUriRewriterToLocal(remoteIdx?.canonicalWorkspaceUris || [], [], pathCtx);
      const hasExplicitProjectMap = Boolean(
        row.project_id && cfg.projectIdMap && cfg.projectIdMap[row.project_id] && cfg.projectIdMap[row.project_id] !== row.project_id,
      );
      rawBytes = rewriteRawSummary(rawBytes, {
        title: newTitle,
        uriRewriter,
        ...(hasExplicitProjectMap ? { projectId: cfg.projectIdMap[row.project_id] } : {}),
      });
    } catch {
      // ignore
    }
  }
  await upsertLocalSummaryAndHub(agyDataDir, {
    summaryRow: { ...row, title: newTitle, raw_summary: rawBytes },
    rawSummaryBytes: rawBytes,
    archived: Boolean(mergedAnn.archived),
  });
}

export function recordBaseState(state, cid, fp, remoteIdx) {
  state.conversations[cid] = {
    baseContentHash: fp.contentHash,
    remoteContentHash: remoteIdx?.contentHash || fp.contentHash,
    baseAnnotationsHash: fp.annotationsHash,
    remoteAnnotationsHash: remoteIdx?.annotationsHash || fp.annotationsHash,
    baseAnnotations: fp.annotations,
    baseStepCount: fp.stepCount,
    lastRev: remoteIdx.rev,
    lastSyncedAt: new Date().toISOString(),
    deleted: false,
  };
}

/**
 * Automatically heals interrupted local mutations from write-ahead intent journals
 * left behind by a sudden power loss or forced kill.
 */
export async function recoverPendingJournals(agyDataDir, cfg, pathCtx, state) {
  const syncDataDir = getSyncDataDir();
  const pending = listJournals(syncDataDir);
  if (!pending.length) return [];

  const recovered = [];
  const paths = getAgyPaths(agyDataDir);
  for (const record of pending) {
    const cid = record.conversationId;
    if (!isValidUuid(cid)) {
      if (record.journalPath) removeFileQuiet(record.journalPath);
      continue;
    }

    try {
      if (record.op === 'apply') {
        const targetDb = paths.conversationDb(cid);
        const integrity = fs.existsSync(targetDb)
          ? await verifySqliteIntegrity(targetDb)
          : { ok: false, reason: 'missing' };
        let restoredFromTrash = false;
        if (!integrity.ok && record.trashPath) {
          restoredFromTrash = restoreConversationFromTrash(agyDataDir, cid, record.trashPath);
        }

        const bundleValid = record.stagedBundlePath
          && fs.existsSync(record.stagedBundlePath)
          && (!record.bundleSha256 || sha256FileSync(record.stagedBundlePath) === record.bundleSha256);

        if (bundleValid && record.remoteIdx) {
          const tmpDir = createManagedTempDir(syncDataDir, 'recover');
          try {
            const extractDir = path.join(tmpDir, 'extracted');
            await extractTarGzStream(record.stagedBundlePath, extractDir);
            const applied = await applyExtractedBundleLocally(agyDataDir, cid, extractDir, record.remoteIdx, cfg, pathCtx, {
              overrideAnnotations: record.overrideAnnotations,
              backupLocalTrash: false,
              precomputedTrashPath: record.trashPath || null,
            });
            if (applied.applied) {
              const newFp = await computeConversationFingerprint(agyDataDir, cid, {
                profile: cfg.profile,
                maxBrainFileMb: cfg.maxBrainFileMb,
                pathMapperCtx: pathCtx,
              });
              recordBaseState(state, cid, newFp, record.remoteIdx);
              saveSyncState(state);
              removeStagedEntry(cid);
              removeDirQuiet(record.trashPath);
              recovered.push({ conversationId: cid, op: 'apply', outcome: 'replayed-bundle', restoredFromTrash });
            } else {
              await saveToStaging(cid, record.remoteIdx, record.stagedBundlePath, `recover:${applied.reason}`);
              recovered.push({ conversationId: cid, op: 'apply', outcome: 're-staged', restoredFromTrash });
            }
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            removeFileQuiet(record.stagedBundlePath);
          }
        } else {
          if (record.stagedBundlePath) removeFileQuiet(record.stagedBundlePath);
          recovered.push({
            conversationId: cid,
            op: 'apply',
            outcome: restoredFromTrash ? 'rolled-back-to-trash' : (integrity.ok ? 'kept-intact-db' : 'cleared-unrecoverable'),
          });
        }
        clearJournal(syncDataDir, cid);
      } else if (record.op === 'delete') {
        removeLocalConversationFiles(agyDataDir, cid);
        await deleteLocalConversationFromIndex(agyDataDir, cid);
        state.conversations[cid] = {
          ...(state.conversations[cid] || {}),
          deleted: true,
          lastRev: record.remoteRev ?? state.conversations[cid]?.lastRev ?? 0,
          lastSyncedAt: new Date().toISOString(),
        };
        saveSyncState(state);
        clearJournal(syncDataDir, cid);
        recovered.push({ conversationId: cid, op: 'delete', outcome: 'completed-delete' });
      } else if (record.op === 'conflict-fork') {
        const targetDb = paths.conversationDb(cid);
        const targetOk = fs.existsSync(targetDb) && (await verifySqliteIntegrity(targetDb)).ok;
        let restoredFromTrash = false;
        if (!targetOk && record.trashPath) {
          restoredFromTrash = restoreConversationFromTrash(agyDataDir, cid, record.trashPath);
        }
        if (record.forkCid && isValidUuid(record.forkCid)) {
          const forkDb = paths.conversationDb(record.forkCid);
          const forkOk = fs.existsSync(forkDb) && (await verifySqliteIntegrity(forkDb)).ok;
          if (!forkOk) {
            removeLocalConversationFiles(agyDataDir, record.forkCid);
            await deleteLocalConversationFromIndex(agyDataDir, record.forkCid);
          }
        }
        if (record.stagedBundlePath) removeFileQuiet(record.stagedBundlePath);
        clearJournal(syncDataDir, cid);
        recovered.push({ conversationId: cid, op: 'conflict-fork', outcome: restoredFromTrash ? 'rolled-back-target' : 'cleaned-up' });
      } else {
        clearJournal(syncDataDir, cid);
        recovered.push({ conversationId: cid, op: record.op || 'unknown', outcome: 'cleared' });
      }
    } catch (err) {
      recovered.push({ conversationId: cid, op: record.op, outcome: 'recovery-error', error: err.message });
    }
  }

  return recovered;
}

export async function runSync(opts = {}) {
  const cfg = { ...loadConfig(), ...(opts.configOverrides || {}) };
  const mode = opts.mode || 'sync'; // 'sync' | 'push' | 'pull'
  const dryRun = Boolean(opts.dryRun);
  const forceApply = Boolean(opts.forceApply);
  const concurrency = Math.max(1, Math.min(8, Math.floor(Number(opts.concurrency ?? cfg.concurrency) || 4)));
  const onlyIds = opts.onlyIds && opts.onlyIds.length ? new Set(opts.onlyIds) : null;
  const agyDataDir = opts.agyDataDir || getAgyDataDir();
  const remote = opts.remote || cfg.remote;
  const syncDataDir = getSyncDataDir();

  if (!PROFILES.includes(cfg.profile)) {
    throw new Error(`Invalid profile "${cfg.profile}"`);
  }
  const conflictPolicy = CONFLICT_POLICIES.includes(cfg.conflictPolicy) ? cfg.conflictPolicy : 'keep-winner';

  const releaseLock = dryRun ? () => {} : acquireLock({ source: opts.source || 'cli', mode });
  const shutdown = createShutdownController(opts.abortSignal || null);
  const localMutex = createAsyncMutex();

  try {
    const transport = createTransport(remote, { rclonePath: cfg.rclonePath });
    const state = loadSyncState();
    const pathCtx = buildPathMapperContext(cfg);

    let recovered = [];
    if (!dryRun) {
      recovered = await recoverPendingJournals(agyDataDir, cfg, pathCtx, state);
      cleanupStaleTempDirs(syncDataDir);
      pruneExpiredTrash(cfg.trashRetentionDays, cfg.maxTrashMb);
      transport.mkdir('index');
      transport.mkdir('blobs');
      transport.mkdir('leases');
      transport.mkdir('devices');
      await ensureProtocol(transport);
      await transport.writeJsonAtomicAsync(`devices/${cfg.deviceId}.json`, {
        deviceId: cfg.deviceId,
        deviceName: cfg.deviceName,
        platform: process.platform,
        lastSeenAt: new Date().toISOString(),
        profile: cfg.profile,
      });
    }

    const localList = await listAllLocalConversations(agyDataDir);
    const localMap = new Map(localList.map((c) => [c.conversationId, c]));

    // Batch fetch ALL remote index JSONs in a single parallel rclone call (~2-3s instead of N cold starts!)
    const remoteJsonMap = await transport.readAllJsonInDirAsync('index');
    const remoteMap = new Map();
    for (const [fname, doc] of remoteJsonMap.entries()) {
      const cid = fname.slice(0, -5);
      if (!isValidUuid(cid)) continue;
      if (onlyIds && !onlyIds.has(cid)) continue;
      if (doc) remoteMap.set(cid, doc);
    }

    const allIds = new Set();
    for (const cid of localMap.keys()) if (!onlyIds || onlyIds.has(cid)) allIds.add(cid);
    for (const cid of remoteMap.keys()) if (!onlyIds || onlyIds.has(cid)) allIds.add(cid);
    for (const cid of Object.keys(state.conversations)) {
      if (isValidUuid(cid) && (!onlyIds || onlyIds.has(cid))) allIds.add(cid);
    }

    const report = {
      dryRun,
      interrupted: false,
      signal: null,
      mode,
      concurrency,
      remote,
      deviceId: cfg.deviceId,
      deviceName: cfg.deviceName,
      recovered,
      pushed: 0,
      pulled: 0,
      mergedMeta: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      revived: 0,
      conflicts: 0,
      staged: 0,
      skippedBusy: 0,
      unchanged: 0,
      warnings: [],
      errors: [],
      actions: [],
    };

    const tempDir = createManagedTempDir(syncDataDir, 'sync');
    try {
      const worker = async (cid) => {
        try {
          const localConv = localMap.get(cid) || null;
          const remoteIdx = remoteMap.get(cid) || null;
          const base = state.conversations[cid] || null;
          const paths = getAgyPaths(agyDataDir);

          // Skip stale deleted-everywhere records
          if (!localConv && (!remoteIdx || remoteIdx.deleted)) {
            if (base && !base.deleted && remoteIdx?.deleted) {
              await localMutex(async () => {
                state.conversations[cid] = { ...base, deleted: true, lastRev: remoteIdx.rev };
                saveSyncState(state);
              });
            }
            return;
          }

          // Case C: Local deleted, was previously tracked, remote exists (not deleted)
          if (!localConv && base && !base.deleted && remoteIdx && !remoteIdx.deleted) {
            const remoteChanged = remoteIdx.contentHash !== (base.remoteContentHash || base.baseContentHash);
            const remoteModifiedAfterBase = parseMs(remoteIdx.lastModifiedTime || remoteIdx.updatedAt) > parseMs(base.lastSyncedAt);
            if (remoteChanged && remoteModifiedAfterBase) {
              if (mode === 'push') return;
              if (dryRun) {
                await localMutex(async () => {
                  report.revived++;
                  report.actions.push({ conversationId: cid, action: 'would-revive-from-remote' });
                });
                return;
              }
              const dlDir = path.join(tempDir, `dl-${cid}`);
              try {
                const { bundlePath, extractDir } = await downloadAndVerifyBundle(transport, remoteIdx, dlDir);
                await localMutex(async () => {
                  const journalBundle = stageJournalBundle(syncDataDir, cid, bundlePath);
                  writeJournal(syncDataDir, cid, {
                    op: 'apply',
                    remoteIdx,
                    stagedBundlePath: journalBundle,
                    bundleSha256: remoteIdx.bundleSha256,
                  });
                  const applied = await applyExtractedBundleLocally(agyDataDir, cid, extractDir, remoteIdx, cfg, pathCtx, { backupLocalTrash: false });
                  if (applied.applied) {
                    const newFp = await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
                    recordBaseState(state, cid, newFp, remoteIdx);
                    saveSyncState(state);
                    clearJournal(syncDataDir, cid);
                    removeFileQuiet(journalBundle);
                    report.revived++;
                    report.actions.push({ conversationId: cid, action: 'revived-from-remote', reason: 'edit-after-delete' });
                  } else {
                    clearJournal(syncDataDir, cid);
                    removeFileQuiet(journalBundle);
                  }
                });
              } finally {
                removeDirQuiet(dlDir);
              }
            } else {
              if (mode === 'pull') return;
              if (dryRun) {
                await localMutex(async () => {
                  report.deletedRemote++;
                  report.actions.push({ conversationId: cid, action: 'would-push-tombstone' });
                });
                return;
              }
              const tomb = {
                formatVersion: PROTOCOL_VERSION,
                conversationId: cid,
                rev: Number(remoteIdx.rev || 0) + 1,
                deleted: true,
                deletedAt: new Date().toISOString(),
                deletedBy: cfg.deviceId,
                deletedByName: cfg.deviceName,
                contentHash: remoteIdx.contentHash,
              };
              await transport.writeJsonAtomicAsync(`index/${cid}.json`, tomb);
              await localMutex(async () => {
                state.conversations[cid] = { ...base, deleted: true, lastRev: tomb.rev, lastSyncedAt: tomb.deletedAt };
                saveSyncState(state);
                report.deletedRemote++;
                report.actions.push({ conversationId: cid, action: 'pushed-tombstone' });
              });
            }
            return;
          }

          // Compute local fingerprint if local DB exists
          let localFp = null;
          if (localConv) {
            localFp = await computeConversationFingerprint(agyDataDir, cid, {
              profile: cfg.profile,
              maxBrainFileMb: cfg.maxBrainFileMb,
              pathMapperCtx: pathCtx,
              summaryRow: localConv.summary,
            });
          }

          // Case A: Local-only new (skip remote lease RPCs for brand-new UUIDs -> saves 3 API calls per chat!)
          if (localFp && !remoteIdx) {
            if (mode === 'pull') return;
            const busy = forceApply ? { busy: false } : await isConversationBusyLocally(cid, localConv.dbPath, cfg.walQuietSec);
            if (busy.busy) {
              await localMutex(async () => {
                report.skippedBusy++;
                report.actions.push({ conversationId: cid, action: 'skipped-busy-push', reason: busy.reason });
              });
              return;
            }
            if (dryRun) {
              await localMutex(async () => {
                report.pushed++;
                report.actions.push({ conversationId: cid, action: 'would-push-new', title: localFp.title, stepCount: localFp.stepCount });
              });
              return;
            }
            if (shutdown.isStopping()) return;
            const pushed = await pushLocalConversation(transport, agyDataDir, cid, localFp, null, cfg, pathCtx, tempDir);
            await localMutex(async () => {
              recordBaseState(state, cid, localFp, pushed.indexDoc);
              saveSyncState(state);
              report.pushed++;
              report.actions.push({ conversationId: cid, action: 'pushed-new', title: localFp.title, rev: pushed.indexDoc.rev });
            });
            return;
          }

          // Case B: Remote-only new
          if (!localFp && remoteIdx && !remoteIdx.deleted) {
            if (mode === 'push') return;
            if (dryRun) {
              await localMutex(async () => {
                report.pulled++;
                report.actions.push({ conversationId: cid, action: 'would-pull-new', title: remoteIdx.title, stepCount: remoteIdx.stepCount });
              });
              return;
            }
            if (shutdown.isStopping()) return;
            const dlDir = path.join(tempDir, `dl-${cid}`);
            try {
              const { bundlePath, extractDir } = await downloadAndVerifyBundle(transport, remoteIdx, dlDir);
              await localMutex(async () => {
                const journalBundle = stageJournalBundle(syncDataDir, cid, bundlePath);
                writeJournal(syncDataDir, cid, {
                  op: 'apply',
                  remoteIdx,
                  stagedBundlePath: journalBundle,
                  bundleSha256: remoteIdx.bundleSha256,
                });
                const applied = await applyExtractedBundleLocally(agyDataDir, cid, extractDir, remoteIdx, cfg, pathCtx, { backupLocalTrash: false });
                if (!applied.applied) {
                  await saveToStaging(cid, remoteIdx, bundlePath, applied.reason);
                  clearJournal(syncDataDir, cid);
                  removeFileQuiet(journalBundle);
                  report.staged++;
                  report.actions.push({ conversationId: cid, action: 'staged-new', reason: applied.reason });
                  return;
                }
                const newFp = await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
                recordBaseState(state, cid, newFp, remoteIdx);
                saveSyncState(state);
                clearJournal(syncDataDir, cid);
                removeFileQuiet(journalBundle);
                report.pulled++;
                report.actions.push({ conversationId: cid, action: 'pulled-new', title: remoteIdx.title, rev: remoteIdx.rev });
              });
            } finally {
              removeDirQuiet(dlDir);
            }
            return;
          }

          // Case D: Remote Tombstone, local still exists
          if (localFp && remoteIdx && remoteIdx.deleted) {
            const localChanged = !base || localFp.contentHash !== base.baseContentHash;
            const localNewerThanDelete = parseMs(localFp.lastModifiedTime) > parseMs(remoteIdx.deletedAt);
            if (localChanged && localNewerThanDelete) {
              if (mode === 'pull') return;
              const busy = forceApply ? { busy: false } : await isConversationBusyLocally(cid, localConv.dbPath, cfg.walQuietSec);
              if (busy.busy) {
                await localMutex(async () => {
                  report.skippedBusy++;
                  report.actions.push({ conversationId: cid, action: 'skipped-busy-revive', reason: busy.reason });
                });
                return;
              }
              if (dryRun) {
                await localMutex(async () => {
                  report.revived++;
                  report.actions.push({ conversationId: cid, action: 'would-revive-push', reason: 'edit-after-delete' });
                });
                return;
              }
              if (shutdown.isStopping()) return;
              const pushed = await pushLocalConversation(transport, agyDataDir, cid, localFp, remoteIdx, cfg, pathCtx, tempDir);
              await localMutex(async () => {
                recordBaseState(state, cid, localFp, pushed.indexDoc);
                saveSyncState(state);
                report.revived++;
                report.actions.push({ conversationId: cid, action: 'revived-to-remote', reason: 'edit-after-delete', rev: pushed.indexDoc.rev });
              });
            } else {
              if (mode === 'push') return;
              const busy = forceApply ? { busy: false } : await isConversationBusyLocally(cid, localConv.dbPath, cfg.walQuietSec);
              if (busy.busy) {
                await localMutex(async () => {
                  report.skippedBusy++;
                  report.actions.push({ conversationId: cid, action: 'skipped-busy-delete', reason: busy.reason });
                });
                return;
              }
              if (dryRun) {
                await localMutex(async () => {
                  report.deletedLocal++;
                  report.actions.push({ conversationId: cid, action: 'would-delete-local-tombstone' });
                });
                return;
              }
              if (shutdown.isStopping()) return;
              await localMutex(async () => {
                const trashPath = moveConversationToTrash(agyDataDir, cid, getTrashDir(), 'remote-delete');
                writeJournal(syncDataDir, cid, {
                  op: 'delete',
                  remoteRev: remoteIdx.rev,
                  trashPath,
                });
                removeLocalConversationFiles(agyDataDir, cid);
                await deleteLocalConversationFromIndex(agyDataDir, cid);
                state.conversations[cid] = { ...base, deleted: true, lastRev: remoteIdx.rev, lastSyncedAt: new Date().toISOString() };
                saveSyncState(state);
                clearJournal(syncDataDir, cid);
                report.deletedLocal++;
                report.actions.push({ conversationId: cid, action: 'deleted-local-tombstone' });
              });
            }
            return;
          }

          // Both localFp and non-deleted remoteIdx exist (track local & remote base hashes separately)
          const baseLocalContentHash = base?.baseContentHash || null;
          const baseRemoteContentHash = base?.remoteContentHash || base?.baseContentHash || null;
          const localContentChanged = baseLocalContentHash ? localFp.contentHash !== baseLocalContentHash : localFp.contentHash !== remoteIdx.contentHash;
          const remoteContentChanged = baseRemoteContentHash ? remoteIdx.contentHash !== baseRemoteContentHash : localFp.contentHash !== remoteIdx.contentHash;
          const sameContent = localFp.contentHash === remoteIdx.contentHash || (!localContentChanged && !remoteContentChanged);

          const baseLocalAnnHash = base?.baseAnnotationsHash || null;
          const baseRemoteAnnHash = base?.remoteAnnotationsHash || base?.baseAnnotationsHash || null;
          const localAnnChanged = baseLocalAnnHash ? localFp.annotationsHash !== baseLocalAnnHash : localFp.annotationsHash !== remoteIdx.annotationsHash;
          const remoteAnnChanged = baseRemoteAnnHash ? remoteIdx.annotationsHash !== baseRemoteAnnHash : localFp.annotationsHash !== remoteIdx.annotationsHash;
          const sameAnn = localFp.annotationsHash === remoteIdx.annotationsHash || (!localAnnChanged && !remoteAnnChanged);

          // Fully in sync!
          if (sameContent && sameAnn) {
            await localMutex(async () => {
              if (
                !base
                || base.lastRev !== remoteIdx.rev
                || base.baseContentHash !== localFp.contentHash
                || base.remoteContentHash !== remoteIdx.contentHash
                || base.remoteAnnotationsHash !== remoteIdx.annotationsHash
              ) {
                recordBaseState(state, cid, localFp, remoteIdx);
                saveSyncState(state);
              }
              report.unchanged++;
            });
            return;
          }

          // Case F: Metadata-only LWW merge
          if (sameContent && !sameAnn) {
            const localMtimeMs = parseMs(localFp.lastModifiedTime);
            const remoteMtimeMs = parseMs(remoteIdx.annotationsUpdatedAt || remoteIdx.updatedAt);
            const mergedAnn = mergeAnnotationsLww(
              base?.baseAnnotations || {},
              localFp.annotations,
              remoteIdx.annotations || {},
              localMtimeMs,
              remoteMtimeMs,
            );
            const mergedHash = annotationsHashOf(mergedAnn, localFp.title);
            const needLocalUpdate = mergedHash !== localFp.annotationsHash;
            const needRemoteUpdate = mergedHash !== remoteIdx.annotationsHash;

            if (dryRun) {
              await localMutex(async () => {
                report.mergedMeta++;
                report.actions.push({ conversationId: cid, action: 'would-merge-annotations', needLocalUpdate, needRemoteUpdate });
              });
              return;
            }
            if (shutdown.isStopping()) return;

            let updatedRemote = remoteIdx;
            if (needRemoteUpdate && mode !== 'pull') {
              updatedRemote = {
                ...remoteIdx,
                rev: Number(remoteIdx.rev || 0) + 1,
                annotations: mergedAnn,
                annotationsHash: mergedHash,
                title: mergedAnn.title || remoteIdx.title,
                annotationsUpdatedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                updatedBy: cfg.deviceId,
                updatedByName: cfg.deviceName,
              };
              await transport.writeJsonAtomicAsync(`index/${cid}.json`, updatedRemote);
            }
            await localMutex(async () => {
              if (needLocalUpdate && mode !== 'push') {
                await applyMetadataOnlyLocally(agyDataDir, cid, mergedAnn, remoteIdx, cfg, pathCtx);
              }
              const refreshedFp = await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
              recordBaseState(state, cid, refreshedFp, updatedRemote);
              saveSyncState(state);
              report.mergedMeta++;
              report.actions.push({ conversationId: cid, action: 'merged-annotations', needLocalUpdate, needRemoteUpdate });
            });
            return;
          }

          // Case E1: Fast-Forward PUSH (existing shared conversation -> keep soft lease warning)
          if (localContentChanged && !remoteContentChanged) {
            if (mode === 'pull') return;
            const busy = forceApply ? { busy: false } : await isConversationBusyLocally(cid, localConv.dbPath, cfg.walQuietSec);
            if (busy.busy) {
              await localMutex(async () => {
                report.skippedBusy++;
                report.actions.push({ conversationId: cid, action: 'skipped-busy-push', reason: busy.reason });
              });
              return;
            }
            const remoteLease = readRemoteLease(transport, cid);
            if (remoteLease && remoteLease.active && remoteLease.deviceId !== cfg.deviceId) {
              await localMutex(async () => {
                report.warnings.push(`Lease active on ${remoteLease.deviceName || remoteLease.deviceId} for ${cid}`);
              });
            }
            if (dryRun) {
              await localMutex(async () => {
                report.pushed++;
                report.actions.push({ conversationId: cid, action: 'would-push-ff', title: localFp.title, stepCount: localFp.stepCount });
              });
              return;
            }
            if (shutdown.isStopping()) return;
            let finalFp = localFp;
            if (remoteAnnChanged) {
              await localMutex(async () => {
                const mergedAnn = mergeAnnotationsLww(base?.baseAnnotations || {}, localFp.annotations, remoteIdx.annotations || {}, parseMs(localFp.lastModifiedTime), parseMs(remoteIdx.annotationsUpdatedAt || remoteIdx.updatedAt));
                await applyMetadataOnlyLocally(agyDataDir, cid, mergedAnn, remoteIdx, cfg, pathCtx);
                finalFp = await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
              });
            }
            writeRemoteLease(transport, cid, cfg);
            try {
              const pushed = await pushLocalConversation(transport, agyDataDir, cid, finalFp, remoteIdx, cfg, pathCtx, tempDir);
              await localMutex(async () => {
                recordBaseState(state, cid, finalFp, pushed.indexDoc);
                saveSyncState(state);
                report.pushed++;
                report.actions.push({ conversationId: cid, action: 'pushed-ff', title: finalFp.title, rev: pushed.indexDoc.rev });
              });
            } finally {
              clearRemoteLease(transport, cid, cfg.deviceId);
            }
            return;
          }

          // Case E2: Fast-Forward PULL
          if (!localContentChanged && remoteContentChanged) {
            if (mode === 'push') return;
            const busy = forceApply ? { busy: false } : await isConversationBusyLocally(cid, localConv.dbPath, cfg.walQuietSec);
            if (dryRun) {
              await localMutex(async () => {
                if (busy.busy) {
                  report.staged++;
                  report.actions.push({ conversationId: cid, action: 'would-stage-busy', reason: busy.reason });
                } else {
                  report.pulled++;
                  report.actions.push({ conversationId: cid, action: 'would-pull-ff', title: remoteIdx.title, stepCount: remoteIdx.stepCount });
                }
              });
              return;
            }
            if (shutdown.isStopping()) return;

            const dlDir = path.join(tempDir, `dl-${cid}`);
            let applySucceeded = false;
            let pushMergedMeta = false;
            let finalRemote = remoteIdx;
            try {
              const { bundlePath, extractDir } = await downloadAndVerifyBundle(transport, remoteIdx, dlDir);

              if (busy.busy) {
                await localMutex(async () => {
                  await saveToStaging(cid, remoteIdx, bundlePath, busy.reason);
                  report.staged++;
                  report.actions.push({ conversationId: cid, action: 'staged-busy', reason: busy.reason, title: remoteIdx.title });
                });
                return;
              }

              let overrideAnn;
              if (localAnnChanged) {
                overrideAnn = mergeAnnotationsLww(base?.baseAnnotations || {}, localFp.annotations, remoteIdx.annotations || {}, parseMs(localFp.lastModifiedTime), parseMs(remoteIdx.annotationsUpdatedAt || remoteIdx.updatedAt));
                const mergedHash = annotationsHashOf(overrideAnn, remoteIdx.title);
                if (mergedHash !== remoteIdx.annotationsHash) pushMergedMeta = true;
              }

              if (pushMergedMeta && mode !== 'pull') {
                const mergedHash = annotationsHashOf(overrideAnn, remoteIdx.title);
                finalRemote = {
                  ...remoteIdx,
                  rev: Number(remoteIdx.rev || 0) + 1,
                  annotations: overrideAnn,
                  annotationsHash: mergedHash,
                  title: overrideAnn.title || remoteIdx.title,
                  annotationsUpdatedAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  updatedBy: cfg.deviceId,
                  updatedByName: cfg.deviceName,
                };
              }

              await localMutex(async () => {
                const trashPath = fs.existsSync(paths.conversationDb(cid))
                  ? moveConversationToTrash(agyDataDir, cid, getTrashDir(), 'pre-apply')
                  : null;
                const journalBundle = stageJournalBundle(syncDataDir, cid, bundlePath);
                writeJournal(syncDataDir, cid, {
                  op: 'apply',
                  remoteIdx: finalRemote,
                  stagedBundlePath: journalBundle,
                  bundleSha256: remoteIdx.bundleSha256,
                  overrideAnnotations: overrideAnn,
                  trashPath,
                });
                const applied = await applyExtractedBundleLocally(agyDataDir, cid, extractDir, finalRemote, cfg, pathCtx, {
                  overrideAnnotations: overrideAnn,
                  backupLocalTrash: false,
                  precomputedTrashPath: trashPath,
                });
                if (!applied.applied) {
                  await saveToStaging(cid, finalRemote, bundlePath, applied.reason);
                  clearJournal(syncDataDir, cid);
                  removeFileQuiet(journalBundle);
                  removeDirQuiet(trashPath);
                  report.staged++;
                  report.actions.push({ conversationId: cid, action: 'staged-locked', reason: applied.reason });
                  return;
                }
                applySucceeded = true;
                removeStagedEntry(cid);
                const newFp = await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
                recordBaseState(state, cid, newFp, finalRemote);
                saveSyncState(state);
                clearJournal(syncDataDir, cid);
                removeFileQuiet(journalBundle);
                removeDirQuiet(trashPath);
                report.pulled++;
                report.actions.push({ conversationId: cid, action: 'pulled-ff', title: remoteIdx.title, rev: finalRemote.rev });
              });
            } finally {
              removeDirQuiet(dlDir);
            }

            if (applySucceeded && pushMergedMeta && mode !== 'pull') {
              await transport.writeJsonAtomicAsync(`index/${cid}.json`, finalRemote);
            }
            return;
          }

          // Case G: True Divergence (Prefix fast-forward check -> policy: keep-winner | manual | fork)
          const winner = pickDivergenceWinner(localFp, cfg.deviceId, remoteIdx);
          if (dryRun) {
            const dryAction = conflictPolicy === 'manual'
              ? 'would-stage-conflict-manual'
              : conflictPolicy === 'keep-winner'
                ? 'would-resolve-keep-winner'
                : 'would-fork-conflict';
            await localMutex(async () => {
              report.conflicts++;
              report.actions.push({
                conversationId: cid,
                action: dryAction,
                policy: conflictPolicy,
                winner,
                localSteps: localFp.stepCount,
                remoteSteps: remoteIdx.stepCount,
              });
            });
            return;
          }
          if (shutdown.isStopping()) return;

          const busy = forceApply ? { busy: false } : await isConversationBusyLocally(cid, localConv.dbPath, cfg.walQuietSec);
          const dlDir = path.join(tempDir, `dl-${cid}`);
          let conflictForkInfo = null;
          let trashPath = null;
          let forkFp = null;

          try {
            const { bundlePath, extractDir } = await downloadAndVerifyBundle(transport, remoteIdx, dlDir);
            const prefixCmp = await compareConversationStepPrefixes(
              localConv.dbPath,
              path.join(extractDir, 'db', 'conversation.db'),
            );

            // Step-prefix fast-forward: one side is strictly a clean extension of the other (zero conflict!)
            if (prefixCmp.isBPrefixOfA && prefixCmp.stepsA >= prefixCmp.stepsB) {
              if (mode === 'pull') return;
              if (busy.busy) {
                await localMutex(async () => {
                  report.skippedBusy++;
                  report.actions.push({ conversationId: cid, action: 'skipped-busy-prefix-ff', reason: busy.reason });
                });
                return;
              }
              writeRemoteLease(transport, cid, cfg);
              try {
                const pushed = await pushLocalConversation(transport, agyDataDir, cid, localFp, remoteIdx, cfg, pathCtx, tempDir);
                await localMutex(async () => {
                  removeStagedEntry(cid);
                  recordBaseState(state, cid, localFp, pushed.indexDoc);
                  saveSyncState(state);
                  report.pushed++;
                  report.actions.push({
                    conversationId: cid,
                    action: 'pushed-prefix-ff',
                    title: localFp.title,
                    rev: pushed.indexDoc.rev,
                    commonPrefix: prefixCmp.commonPrefix,
                  });
                });
              } finally {
                clearRemoteLease(transport, cid, cfg.deviceId);
              }
              return;
            }

            if (prefixCmp.isAPrefixOfB && prefixCmp.stepsB > prefixCmp.stepsA) {
              if (mode === 'push') return;
              if (busy.busy) {
                await localMutex(async () => {
                  await saveToStaging(cid, remoteIdx, bundlePath, 'prefix-ff-busy');
                  report.staged++;
                  report.actions.push({ conversationId: cid, action: 'staged-prefix-ff-busy', reason: busy.reason, title: remoteIdx.title });
                });
                return;
              }
              await localMutex(async () => {
                const preTrash = fs.existsSync(paths.conversationDb(cid))
                  ? moveConversationToTrash(agyDataDir, cid, getTrashDir(), 'pre-apply')
                  : null;
                const journalBundle = stageJournalBundle(syncDataDir, cid, bundlePath);
                writeJournal(syncDataDir, cid, {
                  op: 'apply',
                  remoteIdx,
                  stagedBundlePath: journalBundle,
                  bundleSha256: remoteIdx.bundleSha256,
                  trashPath: preTrash,
                });
                const applied = await applyExtractedBundleLocally(agyDataDir, cid, extractDir, remoteIdx, cfg, pathCtx, {
                  backupLocalTrash: false,
                  precomputedTrashPath: preTrash,
                });
                if (!applied.applied) {
                  await saveToStaging(cid, remoteIdx, bundlePath, applied.reason);
                  clearJournal(syncDataDir, cid);
                  removeFileQuiet(journalBundle);
                  removeDirQuiet(preTrash);
                  report.staged++;
                  report.actions.push({ conversationId: cid, action: 'staged-locked', reason: applied.reason });
                  return;
                }
                removeStagedEntry(cid);
                const newFp = await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
                recordBaseState(state, cid, newFp, remoteIdx);
                saveSyncState(state);
                clearJournal(syncDataDir, cid);
                removeFileQuiet(journalBundle);
                removeDirQuiet(preTrash);
                report.pulled++;
                report.actions.push({
                  conversationId: cid,
                  action: 'pulled-prefix-ff',
                  title: remoteIdx.title,
                  rev: remoteIdx.rev,
                  commonPrefix: prefixCmp.commonPrefix,
                });
              });
              return;
            }

            // True step divergence -> handle according to conflictPolicy
            if (conflictPolicy === 'manual') {
              await localMutex(async () => {
                await saveToStaging(cid, remoteIdx, bundlePath, 'conflict-manual-review');
                report.staged++;
                report.conflicts++;
                report.actions.push({
                  conversationId: cid,
                  action: 'conflict-staged-manual',
                  policy: 'manual',
                  winner,
                  localSteps: localFp.stepCount,
                  remoteSteps: remoteIdx.stepCount,
                  commonPrefix: prefixCmp.commonPrefix,
                  title: localFp.title || remoteIdx.title || cid,
                });
              });
              return;
            }

            if (conflictPolicy === 'keep-winner') {
              if (winner === 'remote') {
                if (busy.busy) {
                  await localMutex(async () => {
                    await saveToStaging(cid, remoteIdx, bundlePath, `conflict-winner-busy:${busy.reason}`);
                    report.staged++;
                    report.conflicts++;
                    report.actions.push({ conversationId: cid, action: 'conflict-staged-busy', policy: 'keep-winner', winner, reason: busy.reason });
                  });
                  return;
                }
                let appliedOk = false;
                await localMutex(async () => {
                  trashPath = moveConversationToTrash(agyDataDir, cid, getTrashDir(), 'conflict-local');
                  const journalBundle = stageJournalBundle(syncDataDir, cid, bundlePath);
                  writeJournal(syncDataDir, cid, {
                    op: 'apply',
                    remoteIdx,
                    stagedBundlePath: journalBundle,
                    bundleSha256: remoteIdx.bundleSha256,
                    trashPath,
                  });
                  const applied = await applyExtractedBundleLocally(agyDataDir, cid, extractDir, remoteIdx, cfg, pathCtx, {
                    backupLocalTrash: false,
                    precomputedTrashPath: trashPath,
                  });
                  if (!applied.applied) {
                    await saveToStaging(cid, remoteIdx, bundlePath, `conflict-winner-busy:${applied.reason}`);
                    clearJournal(syncDataDir, cid);
                    removeFileQuiet(journalBundle);
                    removeDirQuiet(trashPath);
                    trashPath = null;
                    report.staged++;
                    report.conflicts++;
                    report.actions.push({ conversationId: cid, action: 'conflict-staged-busy', policy: 'keep-winner', winner, reason: applied.reason });
                    return;
                  }
                  appliedOk = true;
                  removeStagedEntry(cid);
                  const newFp = await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
                  recordBaseState(state, cid, newFp, remoteIdx);
                  saveSyncState(state);
                  clearJournal(syncDataDir, cid);
                  removeFileQuiet(journalBundle);
                  // Keep trashPath intentionally so the user can restore the losing local branch.
                });
                if (!appliedOk) return;
              } else {
                if (busy.busy) {
                  await localMutex(async () => {
                    report.skippedBusy++;
                    report.actions.push({ conversationId: cid, action: 'skipped-busy-keep-winner', reason: busy.reason });
                  });
                  return;
                }
                trashPath = archiveExtractedBundleToTrash(extractDir, cid, getTrashDir(), 'conflict-remote');
                writeRemoteLease(transport, cid, cfg);
                try {
                  const pushedWinner = await pushLocalConversation(transport, agyDataDir, cid, localFp, remoteIdx, cfg, pathCtx, tempDir);
                  await localMutex(async () => {
                    removeStagedEntry(cid);
                    recordBaseState(state, cid, localFp, pushedWinner.indexDoc);
                    saveSyncState(state);
                  });
                } finally {
                  clearRemoteLease(transport, cid, cfg.deviceId);
                }
              }

              const keepRecord = {
                originalConversationId: cid,
                title: localFp.title || remoteIdx.title || cid,
                policy: 'keep-winner',
                resolved: true,
                resolution: 'auto-keep-winner',
                winner,
                localSteps: localFp.stepCount,
                remoteSteps: remoteIdx.stepCount,
                commonPrefix: prefixCmp.commonPrefix,
                forkConversationId: null,
                forkTitle: null,
                remoteDeviceName: remoteIdx.updatedByName || remoteIdx.updatedBy,
                localDeviceName: cfg.deviceName,
                trashPath,
              };
              await localMutex(async () => {
                appendConflict(keepRecord);
                report.conflicts++;
                report.actions.push({ conversationId: cid, action: 'resolved-keep-winner', ...keepRecord });
              });
              return;
            }

            // Explicit 'fork' policy: preserve legacy zero-data-loss Fork-on-Conflict behavior
            if (winner === 'remote' && busy.busy) {
              await localMutex(async () => {
                await saveToStaging(cid, remoteIdx, bundlePath, `conflict-winner-busy:${busy.reason}`);
                report.staged++;
                report.conflicts++;
                report.actions.push({ conversationId: cid, action: 'conflict-staged-busy', policy: 'fork', winner, reason: busy.reason });
              });
              return;
            }

            if (winner === 'local') {
              const remSummaryPath = path.join(extractDir, 'meta', 'summary.json');
              const remSummaryRow = fs.existsSync(remSummaryPath) ? JSON.parse(fs.readFileSync(remSummaryPath, 'utf8')) : null;
              const canonUris = remoteIdx.canonicalWorkspaceUris || remSummaryRow?.canonical_workspace_uris || [];
              if (remSummaryRow && canonUris.length) {
                remSummaryRow.workspace_uris = materializeWorkspaceUris(canonUris, pathCtx);
              }
              const remRawPb = remSummaryRow?.raw_summary_canonical_b64
                ? Buffer.from(remSummaryRow.raw_summary_canonical_b64, 'base64')
                : (fs.existsSync(path.join(extractDir, 'meta', 'raw_summary.pb'))
                  ? fs.readFileSync(path.join(extractDir, 'meta', 'raw_summary.pb'))
                  : null);

              const uriRewriter = buildUriRewriterToLocal(canonUris, [], pathCtx);
              await localMutex(async () => {
                writeJournal(syncDataDir, cid, { op: 'conflict-fork', winner: 'local' });
                conflictForkInfo = await cloneAsConflictCopy(agyDataDir, {
                  sourceDbPath: path.join(extractDir, 'db', 'conversation.db'),
                  sourceBrainDir: path.join(extractDir, 'brain'),
                  sourceAnnPath: path.join(extractDir, 'meta', 'annotation.pbtxt'),
                  sourceChapterPath: path.join(extractDir, 'meta', 'chapter_title.pb'),
                  sourceSummaryRow: remSummaryRow,
                  sourceRawSummaryBytes: remRawPb,
                  conflictDeviceName: remoteIdx.updatedByName || remoteIdx.updatedBy || 'remote',
                  oldConversationId: cid,
                  uriRewriter,
                  projectId: mapProjectId(remoteIdx.projectId || remSummaryRow?.project_id || '', cfg) || undefined,
                });
                forkFp = await computeConversationFingerprint(agyDataDir, conflictForkInfo.conversationId, {
                  profile: cfg.profile,
                  maxBrainFileMb: cfg.maxBrainFileMb,
                  pathMapperCtx: pathCtx,
                });
                writeJournal(syncDataDir, cid, { op: 'conflict-fork', winner: 'local', forkCid: conflictForkInfo.conversationId });
              });

              const pushedWinner = await pushLocalConversation(transport, agyDataDir, cid, localFp, remoteIdx, cfg, pathCtx, tempDir);
              const pushedFork = await pushLocalConversation(transport, agyDataDir, conflictForkInfo.conversationId, forkFp, null, cfg, pathCtx, tempDir);
              await localMutex(async () => {
                recordBaseState(state, cid, localFp, pushedWinner.indexDoc);
                recordBaseState(state, conflictForkInfo.conversationId, forkFp, pushedFork.indexDoc);
                saveSyncState(state);
                clearJournal(syncDataDir, cid);
              });
            } else {
              let journalBundle = null;
              await localMutex(async () => {
                trashPath = moveConversationToTrash(agyDataDir, cid, getTrashDir(), 'conflict-local');
                journalBundle = stageJournalBundle(syncDataDir, cid, bundlePath);
                writeJournal(syncDataDir, cid, {
                  op: 'conflict-fork',
                  winner: 'remote',
                  trashPath,
                  stagedBundlePath: journalBundle,
                });
                conflictForkInfo = await cloneAsConflictCopy(agyDataDir, {
                  sourceDbPath: localConv.dbPath,
                  sourceBrainDir: localConv.brainDir,
                  sourceAnnPath: paths.annotationPbtxt(cid),
                  sourceChapterPath: paths.chapterTitlePb(cid),
                  sourceSummaryRow: localConv.summary,
                  sourceRawSummaryBytes: localConv.summary?.raw_summary || null,
                  conflictDeviceName: cfg.deviceName,
                  oldConversationId: cid,
                });
                writeJournal(syncDataDir, cid, {
                  op: 'conflict-fork',
                  winner: 'remote',
                  trashPath,
                  forkCid: conflictForkInfo.conversationId,
                  stagedBundlePath: journalBundle,
                });
                const applied = await applyExtractedBundleLocally(agyDataDir, cid, extractDir, remoteIdx, cfg, pathCtx, {
                  backupLocalTrash: false,
                  precomputedTrashPath: trashPath,
                });
                if (!applied.applied) {
                  throw new Error(`Failed applying conflict winner ${cid}: ${applied.reason}`);
                }
                const newFp = await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
                forkFp = await computeConversationFingerprint(agyDataDir, conflictForkInfo.conversationId, {
                  profile: cfg.profile,
                  maxBrainFileMb: cfg.maxBrainFileMb,
                  pathMapperCtx: pathCtx,
                });
                recordBaseState(state, cid, newFp, remoteIdx);
                saveSyncState(state);
                clearJournal(syncDataDir, cid);
                removeFileQuiet(journalBundle);
              });

              const pushedFork = await pushLocalConversation(transport, agyDataDir, conflictForkInfo.conversationId, forkFp, null, cfg, pathCtx, tempDir);
              await localMutex(async () => {
                recordBaseState(state, conflictForkInfo.conversationId, forkFp, pushedFork.indexDoc);
                saveSyncState(state);
              });
            }

            const conflictRecord = {
              originalConversationId: cid,
              title: localFp.title || remoteIdx.title || cid,
              policy: 'fork',
              resolved: false,
              winner,
              localSteps: localFp.stepCount,
              remoteSteps: remoteIdx.stepCount,
              commonPrefix: prefixCmp.commonPrefix,
              forkConversationId: conflictForkInfo.conversationId,
              forkTitle: conflictForkInfo.title,
              remoteDeviceName: remoteIdx.updatedByName || remoteIdx.updatedBy,
              localDeviceName: cfg.deviceName,
              trashPath,
            };
            await localMutex(async () => {
              appendConflict(conflictRecord);
              report.conflicts++;
              report.actions.push({ conversationId: cid, action: 'forked-conflict', ...conflictRecord });
            });
          } finally {
            removeDirQuiet(dlDir);
          }
        } catch (err) {
          await localMutex(async () => {
            report.errors.push({ conversationId: cid, error: err.message });
          });
        }
      };

      const poolRes = await runWithConcurrency(
        [...allIds].sort(),
        dryRun ? 1 : concurrency,
        worker,
        () => shutdown.isStopping(),
      );

      if (poolRes.stoppedEarly || shutdown.isStopping()) {
        report.interrupted = true;
        report.signal = shutdown.signalName();
      }

      if (!dryRun) {
        if (!report.interrupted) {
          state.lastSyncAt = new Date().toISOString();
          pruneExpiredTrash(cfg.trashRetentionDays, cfg.maxTrashMb);
        }
        saveSyncState(state);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    return report;
  } finally {
    shutdown.dispose();
    releaseLock();
  }
}

export async function applyStaged(opts = {}) {
  const cfg = { ...loadConfig(), ...(opts.configOverrides || {}) };
  const agyDataDir = opts.agyDataDir || getAgyDataDir();
  const forceApply = Boolean(opts.forceApply);
  const pathCtx = buildPathMapperContext(cfg);
  const state = loadSyncState();
  const syncDataDir = getSyncDataDir();

  const recovered = await recoverPendingJournals(agyDataDir, cfg, pathCtx, state);
  const staged = listStagedEntries();
  const results = [];

  for (const item of staged) {
    const cid = item.conversationId;
    if (item.reason === 'conflict-manual-review') {
      results.push({ conversationId: cid, action: 'needs-manual-review', reason: item.reason });
      continue;
    }
    const paths = getAgyPaths(agyDataDir);
    if (!forceApply && fs.existsSync(paths.conversationDb(cid))) {
      const busy = await isConversationBusyLocally(cid, paths.conversationDb(cid), cfg.walQuietSec);
      if (busy.busy) {
        results.push({ conversationId: cid, action: 'still-busy', reason: busy.reason });
        continue;
      }
    }

    const tempDir = createManagedTempDir(syncDataDir, 'stage-apply');
    let journalBundle = null;
    try {
      const bundlePath = path.join(item.stageDir, 'bundle.tar.gz');
      if (!fs.existsSync(bundlePath)) {
        results.push({ conversationId: cid, action: 'error', error: 'staged bundle missing' });
        continue;
      }
      const extractDir = path.join(tempDir, 'extracted');
      await extractTarGzStream(bundlePath, extractDir);

      const trashPath = fs.existsSync(paths.conversationDb(cid))
        ? moveConversationToTrash(agyDataDir, cid, getTrashDir(), 'pre-apply')
        : null;
      journalBundle = stageJournalBundle(syncDataDir, cid, bundlePath);

      let forkInfo = null;
      if (String(item.reason || '').startsWith('conflict-winner-busy:') && fs.existsSync(paths.conversationDb(cid))) {
        writeJournal(syncDataDir, cid, { op: 'conflict-fork', winner: 'remote', trashPath, stagedBundlePath: journalBundle });
        const localSummary = await readLocalSummaryRow(agyDataDir, cid);
        forkInfo = await cloneAsConflictCopy(agyDataDir, {
          sourceDbPath: paths.conversationDb(cid),
          sourceBrainDir: paths.conversationBrainDir(cid),
          sourceAnnPath: paths.annotationPbtxt(cid),
          sourceChapterPath: paths.chapterTitlePb(cid),
          sourceSummaryRow: localSummary,
          sourceRawSummaryBytes: localSummary?.raw_summary || null,
          conflictDeviceName: cfg.deviceName,
        });
        writeJournal(syncDataDir, cid, { op: 'conflict-fork', winner: 'remote', trashPath, forkCid: forkInfo.conversationId, stagedBundlePath: journalBundle });
      } else {
        writeJournal(syncDataDir, cid, {
          op: 'apply',
          remoteIdx: item.remoteIdx,
          stagedBundlePath: journalBundle,
          bundleSha256: item.remoteIdx?.bundleSha256,
          trashPath,
        });
      }

      const applied = await applyExtractedBundleLocally(agyDataDir, cid, extractDir, item.remoteIdx, cfg, pathCtx, {
        backupLocalTrash: false,
        precomputedTrashPath: trashPath,
      });
      if (!applied.applied) {
        clearJournal(syncDataDir, cid);
        removeFileQuiet(journalBundle);
        if (!forkInfo) removeDirQuiet(trashPath);
        results.push({ conversationId: cid, action: 'still-locked', reason: applied.reason });
        continue;
      }

      removeStagedEntry(cid);
      const newFp = await computeConversationFingerprint(agyDataDir, cid, {
        profile: cfg.profile,
        maxBrainFileMb: cfg.maxBrainFileMb,
        pathMapperCtx: pathCtx,
      });
      recordBaseState(state, cid, newFp, item.remoteIdx);
      saveSyncState(state);
      clearJournal(syncDataDir, cid);
      removeFileQuiet(journalBundle);
      if (!forkInfo) removeDirQuiet(trashPath);
      results.push({ conversationId: cid, action: 'applied', forkConversationId: forkInfo?.conversationId || null });
    } catch (err) {
      results.push({ conversationId: cid, action: 'error', error: err.message });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  saveSyncState(state);
  return { recovered, totalStaged: staged.length, results };
}

export async function peekConversation(cid, opts = {}) {
  const agyDataDir = opts.agyDataDir || getAgyDataDir();
  const tail = Math.max(1, Number(opts.tail || 20));
  const stagedMetaPath = path.join(getStagingDir(), cid, 'stage.json');
  let source = 'local';
  let meta = null;
  let transcriptPath = path.join(getAgyPaths(agyDataDir).conversationBrainDir(cid), '.system_generated', 'logs', 'transcript.jsonl');

  if (fs.existsSync(stagedMetaPath)) {
    source = 'staged';
    meta = JSON.parse(fs.readFileSync(stagedMetaPath, 'utf8'));
    const stagedTranscript = path.join(getStagingDir(), cid, 'preview', 'brain', '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(stagedTranscript)) transcriptPath = stagedTranscript;
  } else {
    const row = await readLocalSummaryRow(agyDataDir, cid);
    if (row) {
      meta = {
        conversationId: cid,
        title: row.title,
        stepCount: row.step_count,
        lastModifiedTime: row.last_modified_time,
        workspaceUris: row.workspace_uris,
      };
    }
  }

  const messages = [];
  if (fs.existsSync(transcriptPath)) {
    for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed);
        const type = String(rec.type || rec.role || '').toUpperCase();
        const content = typeof rec.content === 'string'
          ? rec.content
          : typeof rec.text === 'string'
            ? rec.text
            : '';
        if (!content.trim()) continue;
        if (type.includes('USER') || type.includes('PLANNER') || type.includes('ASSISTANT') || type.includes('MODEL')) {
          messages.push({
            role: type.includes('USER') ? 'user' : 'assistant',
            createdAt: rec.created_at || null,
            content: content.trim().slice(0, 1200),
          });
        }
      } catch {
        // ignore malformed JSONL line
      }
    }
  }

  return {
    conversationId: cid,
    source,
    meta,
    totalMessages: messages.length,
    messages: messages.slice(-tail),
  };
}
