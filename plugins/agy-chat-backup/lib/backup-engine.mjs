import fs from 'node:fs';
import path from 'node:path';
import { getAgyDataDir } from './core/agy-paths.mjs';
import {
  computeConversationFingerprint,
  exportConversationMarkdown,
  packConversationBundle,
  PROFILES,
} from './core/conv-snapshot.mjs';
import {
  cleanupStaleTempDirs,
  createAsyncMutex,
  createManagedTempDir,
  createShutdownController,
  runWithConcurrency,
} from './core/crash-journal.mjs';
import { listAllLocalConversations } from './core/local-index.mjs';
import { buildPathMapperContext } from './core/path-mapper.mjs';
import { createTransport } from './core/rclone-transport.mjs';
import { acquireLock, getBackupDataDir, loadConfig, loadState, saveState } from './config.mjs';

function makeSnapshotId(deviceName) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const safeDev = String(deviceName || 'host').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'host';
  return `${ts}-${safeDev}`;
}

export async function runBackup(opts = {}) {
  const cfg = { ...loadConfig(), ...(opts.configOverrides || {}) };
  const remote = opts.remote || cfg.remote;
  const profile = opts.profile || cfg.profile || 'core';
  if (!PROFILES.includes(profile)) {
    throw new Error(`Invalid profile "${profile}". Expected one of: ${PROFILES.join(', ')}`);
  }
  const dryRun = Boolean(opts.dryRun);
  const onlyIds = opts.onlyIds && opts.onlyIds.length ? new Set(opts.onlyIds) : null;
  const exportMd = opts.exportMarkdown ?? cfg.exportMarkdown;
  const maxBrainFileMb = opts.maxBrainFileMb ?? cfg.maxBrainFileMb;
  const keepSnapshots = opts.keepSnapshots ?? cfg.keepSnapshots;
  const concurrency = Math.max(1, Math.min(8, Math.floor(Number(opts.concurrency ?? cfg.concurrency) || 4)));
  const agyDataDir = opts.agyDataDir || getAgyDataDir();

  const backupDataDir = getBackupDataDir();
  const releaseLock = dryRun ? () => {} : acquireLock({ source: opts.source || 'cli', mode: 'backup' });
  const shutdown = createShutdownController(opts.abortSignal || null);
  const mutex = createAsyncMutex();

  try {
    if (!dryRun) {
      cleanupStaleTempDirs(backupDataDir);
    }

    const transport = dryRun && !remote ? null : createTransport(remote, { rclonePath: cfg.rclonePath });
    if (transport && !dryRun) {
      transport.mkdir('snapshots');
      transport.mkdir('conversations');
    }

    const state = loadState();
    const pathCtx = buildPathMapperContext(cfg);
    const localConvs = await listAllLocalConversations(agyDataDir);
    const targets = onlyIds
      ? localConvs.filter((c) => onlyIds.has(c.conversationId))
      : localConvs;

    const remoteCatalog = transport
      ? ((await transport.readJsonAsync('catalog.json')) || { formatVersion: 1, conversations: {}, snapshots: [] })
      : { formatVersion: 1, conversations: {}, snapshots: [] };
    if (!remoteCatalog.conversations || typeof remoteCatalog.conversations !== 'object') {
      remoteCatalog.conversations = {};
    }

    const report = {
      dryRun,
      interrupted: false,
      signal: null,
      profile,
      concurrency,
      remote: remote || '(dry-run)',
      scanned: targets.length,
      uploaded: 0,
      skippedUnchanged: 0,
      errors: [],
      approxUploadBytes: 0,
      actualUploadBytes: 0,
      prunedSnapshots: 0,
      prunedVersions: 0,
      snapshotId: null,
      details: [],
    };

    const snapshotEntries = {};
    const tempDir = dryRun ? null : createManagedTempDir(backupDataDir, 'bkp');
    let catalogDirty = false;

    try {
      const worker = async (conv) => {
        const cid = conv.conversationId;
        try {
          const fp = await computeConversationFingerprint(agyDataDir, cid, {
            profile,
            maxBrainFileMb,
            pathMapperCtx: pathCtx,
            summaryRow: conv.summary,
          });

          const prev = state.conversations[cid];
          const remoteLatest = remoteCatalog.conversations?.[cid];
          const alreadyCommitted = prev
            && prev.profile === profile
            && prev.contentHash === fp.contentHash
            && prev.annotationsHash === fp.annotationsHash
            && prev.versionId
            && (remoteLatest?.versionId || state.remote === remote);

          if (alreadyCommitted) {
            await mutex(async () => {
              // Backfill catalog.json if an earlier run crashed after checkpointing state
              if (!remoteCatalog.conversations[cid]) {
                remoteCatalog.conversations[cid] = prev;
                catalogDirty = true;
              }
              report.skippedUnchanged++;
              snapshotEntries[cid] = {
                versionId: prev.versionId,
                contentHash: fp.contentHash,
                annotationsHash: fp.annotationsHash,
                stepCount: fp.stepCount,
                title: fp.title,
                lastModifiedTime: fp.lastModifiedTime,
              };
            });
            return;
          }

          if (dryRun) {
            await mutex(async () => {
              report.uploaded++;
              report.approxUploadBytes += fp.approxBytes;
              report.details.push({
                conversationId: cid,
                action: prev ? 'would-update' : 'would-upload',
                title: fp.title,
                stepCount: fp.stepCount,
                approxBytes: fp.approxBytes,
                brainFiles: fp.brainFiles.length,
                skippedBrainFiles: fp.skippedBrain.length,
              });
            });
            return;
          }

          if (shutdown.isStopping()) return;

          const tarPath = path.join(tempDir, `${cid}.tar.gz`);
          const mdPath = path.join(tempDir, `${cid}.md`);
          let packed;
          let versionId;
          try {
            packed = await packConversationBundle(agyDataDir, cid, tarPath, {
              profile,
              maxBrainFileMb,
              pathMapperCtx: pathCtx,
              fingerprint: fp,
              tempRoot: tempDir,
            });

            versionId = `${packed.bundleSha256.slice(0, 16)}-${fp.stepCount}`;
            const versionDir = `conversations/${cid}/versions/${versionId}`;
            const bundleRel = `${versionDir}/bundle.tar.gz`;
            const manifestRel = `${versionDir}/manifest.json`;

            // 2-phase commit: upload bundle FIRST, then version manifest, then latest.json
            await transport.uploadFileAsync(tarPath, bundleRel);

            const versionManifest = {
              ...packed.manifest,
              versionId,
              bundleRel,
              bundleSha256: packed.bundleSha256,
              sizeBytes: packed.sizeBytes,
              entryCount: packed.entryCount,
              uploadedAt: new Date().toISOString(),
              deviceName: cfg.deviceName,
            };
            await transport.writeJsonAtomicAsync(manifestRel, versionManifest);
            await transport.writeJsonAtomicAsync(`conversations/${cid}/latest.json`, versionManifest);

            if (exportMd) {
              await exportConversationMarkdown(agyDataDir, cid, mdPath, { summaryRow: conv.summary });
              await transport.uploadFileAsync(mdPath, `markdown/${cid}.md`);
            }
          } finally {
            try { if (fs.existsSync(tarPath)) fs.unlinkSync(tarPath); } catch { /* ignore */ }
            try { if (fs.existsSync(mdPath)) fs.unlinkSync(mdPath); } catch { /* ignore */ }
          }

          const entry = {
            versionId,
            contentHash: fp.contentHash,
            annotationsHash: fp.annotationsHash,
            stepCount: fp.stepCount,
            title: fp.title,
            lastModifiedTime: fp.lastModifiedTime,
            bundleSha256: packed.bundleSha256,
            sizeBytes: packed.sizeBytes,
            profile,
            updatedAt: new Date().toISOString(),
          };

          // Per-conversation durable checkpoint so power loss never forces re-uploading completed chats
          await mutex(async () => {
            state.conversations[cid] = entry;
            state.remote = remote;
            saveState(state);
            remoteCatalog.conversations[cid] = entry;
            catalogDirty = true;
            snapshotEntries[cid] = {
              versionId,
              contentHash: fp.contentHash,
              annotationsHash: fp.annotationsHash,
              stepCount: fp.stepCount,
              title: fp.title,
              lastModifiedTime: fp.lastModifiedTime,
            };
            report.uploaded++;
            report.actualUploadBytes += packed.sizeBytes;
            report.details.push({
              conversationId: cid,
              action: prev ? 'updated' : 'uploaded',
              versionId,
              title: fp.title,
              stepCount: fp.stepCount,
              sizeBytes: packed.sizeBytes,
            });
          });
        } catch (err) {
          await mutex(async () => {
            report.errors.push({ conversationId: cid, error: err.message });
          });
        }
      };

      const poolRes = await runWithConcurrency(
        targets,
        dryRun ? 1 : concurrency,
        worker,
        () => shutdown.isStopping(),
      );

      if (poolRes.stoppedEarly || shutdown.isStopping()) {
        report.interrupted = true;
        report.signal = shutdown.signalName();
      }

      if (!dryRun && transport) {
        if (report.interrupted) {
          // Graceful partial flush: keep remote catalog aligned with per-conversation checkpoints
          if (catalogDirty) {
            remoteCatalog.formatVersion = 1;
            remoteCatalog.updatedAt = new Date().toISOString();
            await transport.writeJsonAtomicAsync('catalog.json', remoteCatalog);
          }
          state.remote = remote;
          saveState(state);
        } else {
          // Carry forward untouched conversations from catalog when running --only
          const fullSnapshotMap = onlyIds
            ? { ...(remoteCatalog.snapshots?.at(-1)?.conversations || {}), ...snapshotEntries }
            : snapshotEntries;

          const snapshotId = makeSnapshotId(cfg.deviceName);
          const snapshotDoc = {
            formatVersion: 1,
            snapshotId,
            createdAt: new Date().toISOString(),
            deviceName: cfg.deviceName,
            profile,
            conversationCount: Object.keys(fullSnapshotMap).length,
            conversations: fullSnapshotMap,
          };
          await transport.writeJsonAtomicAsync(`snapshots/${snapshotId}.json`, snapshotDoc);

          const keptMeta = Array.isArray(remoteCatalog.snapshots) ? [...remoteCatalog.snapshots] : [];
          keptMeta.push({
            snapshotId,
            createdAt: snapshotDoc.createdAt,
            deviceName: cfg.deviceName,
            profile,
            conversationCount: snapshotDoc.conversationCount,
          });

          // Retention pruning: drop oldest snapshots beyond keepSnapshots and delete unreferenced versions
          if (keepSnapshots > 0 && keptMeta.length > keepSnapshots) {
            const toDrop = keptMeta.splice(0, keptMeta.length - keepSnapshots);
            const referencedVersions = new Set();

            for (const sm of keptMeta) {
              const sDoc = sm.snapshotId === snapshotId
                ? snapshotDoc
                : await transport.readJsonAsync(`snapshots/${sm.snapshotId}.json`);
              if (!sDoc || !sDoc.conversations) continue;
              for (const [cid, info] of Object.entries(sDoc.conversations)) {
                if (info?.versionId) referencedVersions.add(`${cid}:${info.versionId}`);
              }
            }
            for (const [cid, info] of Object.entries(remoteCatalog.conversations || {})) {
              if (info?.versionId) referencedVersions.add(`${cid}:${info.versionId}`);
            }

            for (const dropped of toDrop) {
              const sDoc = await transport.readJsonAsync(`snapshots/${dropped.snapshotId}.json`);
              if (sDoc?.conversations) {
                for (const [cid, info] of Object.entries(sDoc.conversations)) {
                  if (info?.versionId && !referencedVersions.has(`${cid}:${info.versionId}`)) {
                    transport.deleteDir(`conversations/${cid}/versions/${info.versionId}`);
                    report.prunedVersions++;
                  }
                }
              }
              await transport.deleteFileAsync(`snapshots/${dropped.snapshotId}.json`);
              report.prunedSnapshots++;
            }
          }

          remoteCatalog.formatVersion = 1;
          remoteCatalog.updatedAt = snapshotDoc.createdAt;
          remoteCatalog.snapshots = keptMeta;
          await transport.writeJsonAtomicAsync('catalog.json', remoteCatalog);

          state.lastBackupAt = snapshotDoc.createdAt;
          state.lastSnapshotId = snapshotId;
          state.remote = remote;
          saveState(state);
          report.snapshotId = snapshotId;
        }
      }
    } finally {
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    }

    return report;
  } finally {
    shutdown.dispose();
    releaseLock();
  }
}
