import fs from 'node:fs';
import path from 'node:path';
import { getAgyPaths, isValidUuid } from './core/agy-paths.mjs';
import { extractTarGzStream } from './core/archive-bundle.mjs';
import { computeConversationFingerprint } from './core/conv-snapshot.mjs';
import {
  clearJournal,
  createManagedTempDir,
  writeJournal,
} from './core/crash-journal.mjs';
import {
  deleteLocalConversationFromIndex,
  listAllLocalConversations,
  parsePbtxtAnnotations,
  readAnnotationFile,
  readLocalSummaryRow,
  upsertLocalSummaryAndHub,
  writeAnnotationFile,
} from './core/local-index.mjs';
import {
  buildPathMapperContext,
  buildUriRewriterToLocal,
  materializeWorkspaceUris,
} from './core/path-mapper.mjs';
import { extractMetadataInfo, rewriteRawSummary, rewriteTrajectoryMetadata } from './core/protobuf-wire.mjs';
import { createTransport } from './core/rclone-transport.mjs';
import {
  compareConversationStepPrefixes,
  openSqliteReadWrite,
  readConversationLogicalStats,
  replaceIdleSqliteAtomically,
  verifySqliteIntegrity,
} from './core/sqlite-backup.mjs';
import { acquireLock, getStagingDir, getSyncDataDir, getTrashDir, loadConfig } from './config.mjs';
import {
  archiveExtractedBundleToTrash,
  cloneAsConflictCopy,
  moveConversationToTrash,
} from './conflict-fork.mjs';
import { isConversationBusyLocally } from './lease.mjs';
import {
  appendConflict,
  listStagedEntries,
  loadConflicts,
  loadSyncState,
  markConflictResolved,
  removeStagedEntry,
  saveSyncState,
} from './state-store.mjs';
import {
  applyExtractedBundleLocally,
  copyDirRecursive,
  pushLocalConversation,
  recordBaseState,
  removeDirQuiet,
  removeFileQuiet,
  removeLocalConversationFiles,
  stageJournalBundle,
  SYNC_PROTOCOL_VERSION,
} from './sync-engine.mjs';

const FORK_TITLE_RE = /^\[冲突副本\s*-\s*([^\]]+)\]\s*(.*)$/;
const INDEPENDENT_PREFIX = '[独立分支] ';
const RESTORED_PREFIX = '[已恢复分支] ';

export function parseConflictForkTitle(title) {
  if (!title || typeof title !== 'string') return null;
  const match = title.trim().match(FORK_TITLE_RE);
  if (!match) return null;
  return {
    deviceName: match[1].trim(),
    baseTitle: match[2].trim(),
  };
}

function getEffectiveTitle(agyDataDir, conv) {
  if (conv?.summary?.title) return conv.summary.title;
  try {
    const ann = readAnnotationFile(agyDataDir, conv.conversationId);
    if (ann?.parsed?.title) return ann.parsed.title;
  } catch {
    // ignore
  }
  return conv?.conversationId || '';
}

function extractTranscriptMessages(transcriptPath, tail = 12) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { totalMessages: 0, messages: [] };
  }
  const messages = [];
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
  const limit = Math.max(1, Number(tail) || 12);
  return {
    totalMessages: messages.length,
    messages: messages.slice(-limit),
  };
}

/**
 * Aggregates pending manual-review conflicts, busy-staged updates, currently existing
 * "[冲突副本 - ...]" conversations (including forks synced from another machine),
 * and conflict resolution history with live trash/fork existence flags.
 */
export async function listConflictOverview(agyDataDir) {
  const localConvs = await listAllLocalConversations(agyDataDir);
  const localMap = new Map();
  const titleMap = new Map();
  const byTitle = new Map();

  for (const conv of localConvs) {
    const title = getEffectiveTitle(agyDataDir, conv);
    localMap.set(conv.conversationId, conv);
    titleMap.set(conv.conversationId, title);
    if (!parseConflictForkTitle(title)) {
      const key = title.trim();
      if (!byTitle.has(key)) byTitle.set(key, []);
      byTitle.get(key).push(conv);
    }
  }
  for (const list of byTitle.values()) {
    list.sort((a, b) => Number(b.summary?.step_count ?? 0) - Number(a.summary?.step_count ?? 0));
  }

  const staged = listStagedEntries();
  const pendingConflicts = [];
  const busyStaged = [];
  for (const s of staged) {
    const entry = {
      conversationId: s.conversationId,
      title: s.title || titleMap.get(s.conversationId) || s.conversationId,
      stepCount: s.stepCount ?? s.remoteIdx?.stepCount ?? 0,
      localStepCount: localMap.get(s.conversationId)?.summary?.step_count ?? null,
      updatedByName: s.updatedByName || s.remoteIdx?.updatedByName || s.remoteIdx?.updatedBy || 'remote',
      updatedAt: s.updatedAt || s.stagedAt || '',
      stagedAt: s.stagedAt || '',
      rev: s.rev ?? s.remoteIdx?.rev ?? null,
      reason: s.reason || 'busy',
    };
    if (s.reason === 'conflict-manual-review') pendingConflicts.push(entry);
    else busyStaged.push(entry);
  }

  const conflicts = loadConflicts();
  const forkRecordById = new Map();
  for (const c of conflicts) {
    if (c.forkConversationId) forkRecordById.set(c.forkConversationId, c);
  }

  const activeForks = [];
  for (const conv of localConvs) {
    const title = titleMap.get(conv.conversationId) || '';
    const parsed = parseConflictForkTitle(title);
    if (!parsed) continue;

    let origConv = null;
    let matchedBy = 'unmatched';
    const rec = forkRecordById.get(conv.conversationId);
    if (rec?.originalConversationId && localMap.has(rec.originalConversationId)) {
      origConv = localMap.get(rec.originalConversationId);
      matchedBy = 'conflicts-json';
    } else if (parsed.baseTitle) {
      const candidates = (byTitle.get(parsed.baseTitle) || []).filter((c) => c.conversationId !== conv.conversationId);
      if (candidates.length > 0) {
        origConv = candidates[0];
        matchedBy = 'title-match';
      }
    }

    activeForks.push({
      forkConversationId: conv.conversationId,
      forkTitle: title,
      forkDeviceName: parsed.deviceName,
      baseTitle: parsed.baseTitle,
      forkSteps: Number(conv.summary?.step_count ?? 0),
      forkLastModifiedTime: conv.summary?.last_modified_time || '',
      originalConversationId: origConv?.conversationId || null,
      originalTitle: origConv ? (titleMap.get(origConv.conversationId) || parsed.baseTitle) : parsed.baseTitle,
      originalSteps: origConv ? Number(origConv.summary?.step_count ?? 0) : null,
      originalLastModifiedTime: origConv?.summary?.last_modified_time || '',
      matchedBy,
      recordedAt: rec?.recordedAt || null,
    });
  }
  activeForks.sort((a, b) => String(a.baseTitle || '').localeCompare(String(b.baseTitle || '')) || b.forkSteps - a.forkSteps);

  const history = conflicts.slice().reverse().map((c) => ({
    ...c,
    trashExists: Boolean(c.trashPath && fs.existsSync(c.trashPath)),
    forkStillExists: Boolean(c.forkConversationId && localMap.has(c.forkConversationId)),
  }));

  return { pendingConflicts, busyStaged, activeForks, history };
}

/**
 * Compares either a staged remote bundle against local state (stagedCid) or
 * a conflict fork conversation against its matched original (forkCid / originalCid).
 */
export async function compareConflictPair(agyDataDir, { originalCid, forkCid, stagedCid, tail = 12 } = {}) {
  const paths = getAgyPaths(agyDataDir);
  const cfg = loadConfig();

  if (stagedCid) {
    if (!isValidUuid(stagedCid)) throw new Error(`Invalid stagedCid: ${stagedCid}`);
    const stageDir = path.join(getStagingDir(), stagedCid);
    const metaPath = path.join(stageDir, 'stage.json');
    const bundlePath = path.join(stageDir, 'bundle.tar.gz');
    if (!fs.existsSync(metaPath) || !fs.existsSync(bundlePath)) {
      throw new Error(`Staged conflict not found for ${stagedCid}`);
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const localRow = await readLocalSummaryRow(agyDataDir, stagedCid);
    const localDb = paths.conversationDb(stagedCid);
    const localTranscript = path.join(paths.conversationBrainDir(stagedCid), '.system_generated', 'logs', 'transcript.jsonl');
    const localMsgs = extractTranscriptMessages(localTranscript, tail);

    const tempDir = createManagedTempDir(getSyncDataDir(), 'compare');
    try {
      const extractDir = path.join(tempDir, 'extracted');
      await extractTarGzStream(bundlePath, extractDir, {
        filter: (relName) => relName === 'db/conversation.db' || relName === 'brain/.system_generated/logs/transcript.jsonl',
      });
      const stagedDb = path.join(extractDir, 'db', 'conversation.db');
      const stagedTranscript = path.join(extractDir, 'brain', '.system_generated', 'logs', 'transcript.jsonl');
      const remoteMsgs = extractTranscriptMessages(stagedTranscript, tail);
      const diff = (fs.existsSync(localDb) && fs.existsSync(stagedDb))
        ? await compareConversationStepPrefixes(localDb, stagedDb)
        : { stepsA: Number(localRow?.step_count ?? 0), stepsB: Number(meta.stepCount ?? 0), commonPrefix: 0, minLen: 0, matchingSteps: 0, diffTail: 0, isAPrefixOfB: false, isBPrefixOfA: false };

      return {
        kind: 'staged',
        left: {
          conversationId: stagedCid,
          label: '本机当前版本',
          title: localRow?.title || meta.title || stagedCid,
          stepCount: diff.stepsA || Number(localRow?.step_count ?? 0),
          lastModifiedTime: localRow?.last_modified_time || '',
          deviceName: cfg.deviceName,
          totalMessages: localMsgs.totalMessages,
          messages: localMsgs.messages,
        },
        right: {
          conversationId: stagedCid,
          label: '远端待合入版本',
          title: meta.title || localRow?.title || stagedCid,
          stepCount: diff.stepsB || Number(meta.stepCount ?? 0),
          lastModifiedTime: meta.updatedAt || meta.remoteIdx?.lastModifiedTime || '',
          deviceName: meta.updatedByName || meta.remoteIdx?.updatedByName || 'remote',
          rev: meta.rev ?? meta.remoteIdx?.rev ?? null,
          reason: meta.reason || 'conflict-manual-review',
          totalMessages: remoteMsgs.totalMessages,
          messages: remoteMsgs.messages,
        },
        diff,
      };
    } finally {
      removeDirQuiet(tempDir);
    }
  }

  if (!forkCid || !isValidUuid(forkCid)) throw new Error(`Invalid forkCid: ${forkCid}`);
  let resolvedOrig = originalCid && isValidUuid(originalCid) ? originalCid : null;
  if (!resolvedOrig) {
    const overview = await listConflictOverview(agyDataDir);
    const found = overview.activeForks.find((f) => f.forkConversationId === forkCid);
    resolvedOrig = found?.originalConversationId || null;
  }

  const forkRow = await readLocalSummaryRow(agyDataDir, forkCid);
  const forkAnn = readAnnotationFile(agyDataDir, forkCid).parsed;
  const forkTitle = forkAnn.title || forkRow?.title || forkCid;
  const forkParsed = parseConflictForkTitle(forkTitle);
  const forkDb = paths.conversationDb(forkCid);
  const forkMsgs = extractTranscriptMessages(
    path.join(paths.conversationBrainDir(forkCid), '.system_generated', 'logs', 'transcript.jsonl'),
    tail,
  );

  const origRow = resolvedOrig ? await readLocalSummaryRow(agyDataDir, resolvedOrig) : null;
  const origAnn = resolvedOrig ? readAnnotationFile(agyDataDir, resolvedOrig).parsed : {};
  const origDb = resolvedOrig ? paths.conversationDb(resolvedOrig) : null;
  const origMsgs = resolvedOrig
    ? extractTranscriptMessages(
      path.join(paths.conversationBrainDir(resolvedOrig), '.system_generated', 'logs', 'transcript.jsonl'),
      tail,
    )
    : { totalMessages: 0, messages: [] };

  const diff = (origDb && fs.existsSync(origDb) && fs.existsSync(forkDb))
    ? await compareConversationStepPrefixes(origDb, forkDb)
    : { stepsA: Number(origRow?.step_count ?? 0), stepsB: Number(forkRow?.step_count ?? 0), commonPrefix: 0, minLen: 0, matchingSteps: 0, diffTail: 0, isAPrefixOfB: false, isBPrefixOfA: false };

  return {
    kind: 'fork',
    left: {
      conversationId: resolvedOrig,
      label: resolvedOrig ? '主会话' : '未找到主会话',
      title: origAnn.title || origRow?.title || forkParsed?.baseTitle || '（无匹配主会话）',
      stepCount: diff.stepsA || Number(origRow?.step_count ?? 0),
      lastModifiedTime: origRow?.last_modified_time || '',
      deviceName: cfg.deviceName,
      totalMessages: origMsgs.totalMessages,
      messages: origMsgs.messages,
    },
    right: {
      conversationId: forkCid,
      label: '冲突副本',
      title: forkTitle,
      stepCount: diff.stepsB || Number(forkRow?.step_count ?? 0),
      lastModifiedTime: forkRow?.last_modified_time || '',
      deviceName: forkParsed?.deviceName || 'device',
      totalMessages: forkMsgs.totalMessages,
      messages: forkMsgs.messages,
    },
    diff,
  };
}

async function rewriteConversationTitleAndIndex(agyDataDir, cid, newTitle, opts = {}) {
  const paths = getAgyPaths(agyDataDir);
  const ann = readAnnotationFile(agyDataDir, cid).parsed || {};
  writeAnnotationFile(agyDataDir, cid, { ...ann, title: newTitle });

  const row = await readLocalSummaryRow(agyDataDir, cid);
  const stats = fs.existsSync(paths.conversationDb(cid))
    ? await readConversationLogicalStats(paths.conversationDb(cid))
    : null;
  let rawBytes = opts.rawSummaryBytes !== undefined
    ? opts.rawSummaryBytes
    : (row?.raw_summary ? Buffer.from(row.raw_summary) : null);
  if (rawBytes && rawBytes.length > 0) {
    try {
      rawBytes = rewriteRawSummary(rawBytes, {
        title: newTitle,
        ...(opts.stepCount !== undefined ? { stepCount: opts.stepCount } : {}),
        ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
      });
    } catch {
      // keep existing bytes
    }
  }
  const transcriptPath = path.join(paths.conversationBrainDir(cid), '.system_generated', 'logs', 'transcript.jsonl');
  const transcriptText = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, 'utf8') : undefined;
  const nowIso = new Date().toISOString();
  await upsertLocalSummaryAndHub(agyDataDir, {
    summaryRow: {
      ...(row || {}),
      conversation_id: cid,
      title: newTitle,
      step_count: opts.stepCount ?? stats?.stepCount ?? row?.step_count ?? 0,
      last_modified_time: opts.lastModifiedTime || row?.last_modified_time || nowIso,
      last_user_input_time: row?.last_user_input_time || row?.last_modified_time || nowIso,
      app_data_dir: 'antigravity',
      raw_summary: rawBytes,
    },
    rawSummaryBytes: rawBytes,
    transcriptText,
    archived: Boolean(ann.archived),
  });
}

async function pushRemoteTombstoneBestEffort(transport, cid, state, cfg) {
  const remoteIdx = await transport.readJsonAsync(`index/${cid}.json`);
  const prevRev = Number(remoteIdx?.rev ?? state.conversations[cid]?.lastRev ?? 0);
  const tomb = {
    formatVersion: SYNC_PROTOCOL_VERSION,
    conversationId: cid,
    rev: prevRev + 1,
    deleted: true,
    deletedAt: new Date().toISOString(),
    deletedBy: cfg.deviceId,
    deletedByName: cfg.deviceName,
    contentHash: remoteIdx?.contentHash || state.conversations[cid]?.remoteContentHash || '',
  };
  await transport.writeJsonAtomicAsync(`index/${cid}.json`, tomb);
  return tomb;
}

/**
 * Resolves an existing "[冲突副本 - ...]" conversation:
 *  - 'keep-both': renames the fork to "[独立分支] <baseTitle>" and marks resolved.
 *  - 'keep-original': archives fork to sync-trash/, removes local fork, pushes tombstone best-effort.
 *  - 'use-fork': archives both original & fork to sync-trash/, replaces original DB/brain with fork's,
 *                removes local fork, pushes updated original + fork tombstone best-effort.
 */
export async function resolveForkConversation(agyDataDir, { originalCid, forkCid, action, cfg: cfgOverride, skipLock = false } = {}) {
  if (!['keep-original', 'use-fork', 'keep-both'].includes(action)) {
    throw new Error(`Invalid fork resolution action: ${action}`);
  }
  if (!forkCid || !isValidUuid(forkCid)) throw new Error(`Invalid forkCid: ${forkCid}`);

  const cfg = cfgOverride ? { ...loadConfig(), ...cfgOverride } : loadConfig();
  const paths = getAgyPaths(agyDataDir);
  const forkDb = paths.conversationDb(forkCid);
  if (!fs.existsSync(forkDb)) throw new Error(`Conflict fork DB not found: ${forkCid}`);

  const releaseLock = skipLock ? () => {} : acquireLock({ source: 'conflict-resolve', mode: action });
  try {
    const forkRow = await readLocalSummaryRow(agyDataDir, forkCid);
    const forkAnn = readAnnotationFile(agyDataDir, forkCid).parsed || {};
    const forkTitle = forkAnn.title || forkRow?.title || forkCid;
    const parsed = parseConflictForkTitle(forkTitle);
    const baseTitle = parsed?.baseTitle || forkTitle;

    if (action === 'keep-both') {
      const newTitle = baseTitle.startsWith(INDEPENDENT_PREFIX) ? baseTitle : `${INDEPENDENT_PREFIX}${baseTitle}`;
      await rewriteConversationTitleAndIndex(agyDataDir, forkCid, newTitle);
      markConflictResolved((c) => c.forkConversationId === forkCid, { resolution: 'keep-both' });
      return { ok: true, action, originalCid: originalCid || null, forkCid, newTitle, tombstonePushed: false };
    }

    const forkBusy = await isConversationBusyLocally(forkCid, forkDb, cfg.walQuietSec);
    if (forkBusy.busy) throw new Error(`冲突副本当前活跃（${forkBusy.reason}），请稍后重试。`);

    const state = loadSyncState();
    const syncDataDir = getSyncDataDir();
    const pathCtx = buildPathMapperContext(cfg);
    let trashPath = null;
    let forkTrashPath = null;
    let tombstonePushed = false;
    let warning = null;

    if (action === 'use-fork') {
      if (!originalCid || !isValidUuid(originalCid)) throw new Error('use-fork requires a valid originalCid');
      const origDb = paths.conversationDb(originalCid);
      if (fs.existsSync(origDb)) {
        const origBusy = await isConversationBusyLocally(originalCid, origDb, cfg.walQuietSec);
        if (origBusy.busy) throw new Error(`主会话当前活跃（${origBusy.reason}），请稍后重试。`);
      }

      const origRow = await readLocalSummaryRow(agyDataDir, originalCid);
      const origAnn = readAnnotationFile(agyDataDir, originalCid).parsed || {};
      const origTitle = origAnn.title || origRow?.title || baseTitle;

      trashPath = fs.existsSync(origDb) ? moveConversationToTrash(agyDataDir, originalCid, getTrashDir(), 'fork-replace-orig') : null;
      forkTrashPath = moveConversationToTrash(agyDataDir, forkCid, getTrashDir(), 'fork-promoted');

      const tempDir = createManagedTempDir(syncDataDir, 'promote-fork');
      let preserveParentField6 = false;
      try {
        const stagedDb = path.join(tempDir, `${originalCid}.db`);
        fs.copyFileSync(forkDb, stagedDb);

        let db;
        try {
          db = await openSqliteReadWrite(stagedDb);
          try {
            db.prepare('UPDATE trajectory_meta SET cascade_id = ?;').run(originalCid);
          } catch {
            // tolerate minimal schema
          }
          try {
            const tmbRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1;").get();
            if (tmbRow && tmbRow.data) {
              const origBuf = Buffer.from(tmbRow.data);
              const info = extractMetadataInfo(origBuf);
              if (info.conversationId && info.conversationId !== forkCid) {
                preserveParentField6 = true;
              }
              const rewritten = rewriteTrajectoryMetadata(origBuf, {
                ...(preserveParentField6 ? {} : { conversationId: originalCid }),
              });
              db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main';").run(rewritten);
            }
          } catch {
            // tolerate missing trajectory_metadata_blob
          }
          db.exec('PRAGMA journal_mode = DELETE;');
        } finally {
          try { db?.close(); } catch { /* ignore */ }
        }

        const replaceRes = await replaceIdleSqliteAtomically(stagedDb, origDb, null);
        if (!replaceRes.applied) {
          throw new Error(`替换主会话数据库失败：${replaceRes.reason}${replaceRes.detail ? ` (${replaceRes.detail})` : ''}`);
        }
      } finally {
        removeDirQuiet(tempDir);
      }

      const forkBrain = paths.conversationBrainDir(forkCid);
      const origBrain = paths.conversationBrainDir(originalCid);
      if (fs.existsSync(forkBrain)) {
        copyDirRecursive(forkBrain, origBrain);
      }
      const forkChapter = paths.chapterTitlePb(forkCid);
      if (fs.existsSync(forkChapter)) {
        fs.mkdirSync(paths.chapterTitlesDir, { recursive: true });
        fs.copyFileSync(forkChapter, paths.chapterTitlePb(originalCid));
      }

      const forkStats = await readConversationLogicalStats(origDb);
      await rewriteConversationTitleAndIndex(agyDataDir, originalCid, origTitle, {
        stepCount: forkStats.stepCount,
        lastModifiedTime: forkRow?.last_modified_time || new Date().toISOString(),
        rawSummaryBytes: forkRow?.raw_summary ? Buffer.from(forkRow.raw_summary) : undefined,
        ...(preserveParentField6 ? {} : { conversationId: originalCid }),
      });

      removeLocalConversationFiles(agyDataDir, forkCid);
      await deleteLocalConversationFromIndex(agyDataDir, forkCid);
      state.conversations[forkCid] = {
        ...(state.conversations[forkCid] || {}),
        deleted: true,
        lastSyncedAt: new Date().toISOString(),
      };
      saveSyncState(state);

      if (cfg.remote) {
        try {
          const transport = createTransport(cfg.remote, { rclonePath: cfg.rclonePath });
          const pushTemp = createManagedTempDir(syncDataDir, 'fork-push');
          try {
            const origFp = await computeConversationFingerprint(agyDataDir, originalCid, {
              profile: cfg.profile,
              maxBrainFileMb: cfg.maxBrainFileMb,
              pathMapperCtx: pathCtx,
            });
            const prevRemoteOrig = await transport.readJsonAsync(`index/${originalCid}.json`);
            const pushed = await pushLocalConversation(transport, agyDataDir, originalCid, origFp, prevRemoteOrig, cfg, pathCtx, pushTemp);
            recordBaseState(state, originalCid, origFp, pushed.indexDoc);

            const tomb = await pushRemoteTombstoneBestEffort(transport, forkCid, state, cfg);
            state.conversations[forkCid] = { ...(state.conversations[forkCid] || {}), deleted: true, lastRev: tomb.rev, lastSyncedAt: tomb.deletedAt };
            saveSyncState(state);
            tombstonePushed = true;
          } finally {
            removeDirQuiet(pushTemp);
          }
        } catch (err) {
          warning = `远端同步未完成，将在下次同步时补传：${err.message}`;
        }
      }

      markConflictResolved(
        (c) => c.forkConversationId === forkCid || (c.originalConversationId === originalCid && !c.resolved),
        { resolution: 'use-fork', trashPath },
      );

      return { ok: true, action, originalCid, forkCid, trashPath, forkTrashPath, tombstonePushed, warning };
    }

    // action === 'keep-original'
    trashPath = moveConversationToTrash(agyDataDir, forkCid, getTrashDir(), 'fork-archived');
    removeLocalConversationFiles(agyDataDir, forkCid);
    await deleteLocalConversationFromIndex(agyDataDir, forkCid);
    state.conversations[forkCid] = {
      ...(state.conversations[forkCid] || {}),
      deleted: true,
      lastSyncedAt: new Date().toISOString(),
    };
    saveSyncState(state);

    if (cfg.remote) {
      try {
        const transport = createTransport(cfg.remote, { rclonePath: cfg.rclonePath });
        const tomb = await pushRemoteTombstoneBestEffort(transport, forkCid, state, cfg);
        state.conversations[forkCid] = { ...(state.conversations[forkCid] || {}), deleted: true, lastRev: tomb.rev, lastSyncedAt: tomb.deletedAt };
        saveSyncState(state);
        tombstonePushed = true;
      } catch (err) {
        warning = `远端删除墓碑未推送，将在下次同步时补传：${err.message}`;
      }
    }

    markConflictResolved((c) => c.forkConversationId === forkCid, { resolution: 'keep-original', trashPath });
    return { ok: true, action, originalCid: originalCid || null, forkCid, trashPath, tombstonePushed, warning };
  } finally {
    releaseLock();
  }
}

/**
 * Resolves a staged manual-review conflict ('keep-local' | 'use-remote' | 'fork').
 */
export async function resolveStagedConflict(agyDataDir, { cid, choice, cfg: cfgOverride, skipLock = false } = {}) {
  if (!['keep-local', 'use-remote', 'fork'].includes(choice)) {
    throw new Error(`Invalid staged conflict choice: ${choice}`);
  }
  if (!cid || !isValidUuid(cid)) throw new Error(`Invalid conversationId: ${cid}`);

  const cfg = cfgOverride ? { ...loadConfig(), ...cfgOverride } : loadConfig();
  const paths = getAgyPaths(agyDataDir);
  const stageDir = path.join(getStagingDir(), cid);
  const metaPath = path.join(stageDir, 'stage.json');
  const bundlePath = path.join(stageDir, 'bundle.tar.gz');
  if (!fs.existsSync(metaPath) || !fs.existsSync(bundlePath)) {
    throw new Error(`Staged conflict not found for ${cid}`);
  }

  const releaseLock = skipLock ? () => {} : acquireLock({ source: 'conflict-resolve', mode: choice });
  const syncDataDir = getSyncDataDir();
  const pathCtx = buildPathMapperContext(cfg);
  const state = loadSyncState();
  const tempDir = createManagedTempDir(syncDataDir, 'resolve-staged');

  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const remoteIdx = meta.remoteIdx;
    const extractDir = path.join(tempDir, 'extracted');
    await extractTarGzStream(bundlePath, extractDir);

    const localDb = paths.conversationDb(cid);
    const localExists = fs.existsSync(localDb);
    if (localExists) {
      const busy = await isConversationBusyLocally(cid, localDb, cfg.walQuietSec);
      if (busy.busy) throw new Error(`会话当前活跃（${busy.reason}），请稍后重试。`);
    }

    const localFp = localExists
      ? await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx })
      : null;

    let trashPath = null;
    let forkInfo = null;
    let warning = null;

    if (choice === 'keep-local') {
      if (!localFp) throw new Error(`Local conversation missing for keep-local: ${cid}`);
      trashPath = archiveExtractedBundleToTrash(extractDir, cid, getTrashDir(), 'conflict-remote');
      if (cfg.remote) {
        try {
          const transport = createTransport(cfg.remote, { rclonePath: cfg.rclonePath });
          const pushed = await pushLocalConversation(transport, agyDataDir, cid, localFp, remoteIdx, cfg, pathCtx, tempDir);
          recordBaseState(state, cid, localFp, pushed.indexDoc);
        } catch (err) {
          warning = `远端推送未完成，将在下次同步时补传：${err.message}`;
        }
      }
      removeStagedEntry(cid);
      saveSyncState(state);
      appendConflict({
        originalConversationId: cid,
        title: localFp.title || remoteIdx?.title || cid,
        policy: 'manual',
        resolved: true,
        resolution: 'manual-keep-local',
        winner: 'local',
        localSteps: localFp.stepCount,
        remoteSteps: Number(remoteIdx?.stepCount ?? 0),
        forkConversationId: null,
        forkTitle: null,
        remoteDeviceName: remoteIdx?.updatedByName || remoteIdx?.updatedBy,
        localDeviceName: cfg.deviceName,
        trashPath,
      });
      return { ok: true, cid, choice, trashPath, warning };
    }

    if (choice === 'use-remote') {
      trashPath = localExists ? moveConversationToTrash(agyDataDir, cid, getTrashDir(), 'conflict-local') : null;
      const journalBundle = stageJournalBundle(syncDataDir, cid, bundlePath);
      writeJournal(syncDataDir, cid, {
        op: 'apply',
        remoteIdx,
        stagedBundlePath: journalBundle,
        bundleSha256: remoteIdx?.bundleSha256,
        trashPath,
      });
      const applied = await applyExtractedBundleLocally(agyDataDir, cid, extractDir, remoteIdx, cfg, pathCtx, {
        backupLocalTrash: false,
        precomputedTrashPath: trashPath,
      });
      if (!applied.applied) {
        clearJournal(syncDataDir, cid);
        removeFileQuiet(journalBundle);
        throw new Error(`应用远端版本失败：${applied.reason}`);
      }
      removeStagedEntry(cid);
      const newFp = await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
      recordBaseState(state, cid, newFp, remoteIdx);
      saveSyncState(state);
      clearJournal(syncDataDir, cid);
      removeFileQuiet(journalBundle);
      appendConflict({
        originalConversationId: cid,
        title: newFp.title || remoteIdx?.title || cid,
        policy: 'manual',
        resolved: true,
        resolution: 'manual-use-remote',
        winner: 'remote',
        localSteps: localFp?.stepCount ?? 0,
        remoteSteps: Number(remoteIdx?.stepCount ?? 0),
        forkConversationId: null,
        forkTitle: null,
        remoteDeviceName: remoteIdx?.updatedByName || remoteIdx?.updatedBy,
        localDeviceName: cfg.deviceName,
        trashPath,
      });
      return { ok: true, cid, choice, trashPath, warning: null };
    }

    // choice === 'fork'
    trashPath = localExists ? moveConversationToTrash(agyDataDir, cid, getTrashDir(), 'conflict-local') : null;
    const journalBundle = stageJournalBundle(syncDataDir, cid, bundlePath);
    if (localExists) {
      const localSummary = await readLocalSummaryRow(agyDataDir, cid);
      forkInfo = await cloneAsConflictCopy(agyDataDir, {
        sourceDbPath: localDb,
        sourceBrainDir: paths.conversationBrainDir(cid),
        sourceAnnPath: paths.annotationPbtxt(cid),
        sourceChapterPath: paths.chapterTitlePb(cid),
        sourceSummaryRow: localSummary,
        sourceRawSummaryBytes: localSummary?.raw_summary || null,
        conflictDeviceName: cfg.deviceName,
        oldConversationId: cid,
      });
    }
    writeJournal(syncDataDir, cid, {
      op: 'conflict-fork',
      winner: 'remote',
      trashPath,
      forkCid: forkInfo?.conversationId || null,
      stagedBundlePath: journalBundle,
    });
    const applied = await applyExtractedBundleLocally(agyDataDir, cid, extractDir, remoteIdx, cfg, pathCtx, {
      backupLocalTrash: false,
      precomputedTrashPath: trashPath,
    });
    if (!applied.applied) {
      clearJournal(syncDataDir, cid);
      removeFileQuiet(journalBundle);
      throw new Error(`应用远端版本失败：${applied.reason}`);
    }
    removeStagedEntry(cid);
    const newFp = await computeConversationFingerprint(agyDataDir, cid, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
    recordBaseState(state, cid, newFp, remoteIdx);
    if (forkInfo) {
      const forkFp = await computeConversationFingerprint(agyDataDir, forkInfo.conversationId, { profile: cfg.profile, maxBrainFileMb: cfg.maxBrainFileMb, pathMapperCtx: pathCtx });
      if (cfg.remote) {
        try {
          const transport = createTransport(cfg.remote, { rclonePath: cfg.rclonePath });
          const pushedFork = await pushLocalConversation(transport, agyDataDir, forkInfo.conversationId, forkFp, null, cfg, pathCtx, tempDir);
          recordBaseState(state, forkInfo.conversationId, forkFp, pushedFork.indexDoc);
        } catch (err) {
          warning = `冲突副本已本地创建，远端推送将在下次同步补传：${err.message}`;
        }
      }
    }
    saveSyncState(state);
    clearJournal(syncDataDir, cid);
    removeFileQuiet(journalBundle);
    appendConflict({
      originalConversationId: cid,
      title: newFp.title || remoteIdx?.title || cid,
      policy: 'manual',
      resolved: false,
      resolution: 'manual-fork',
      winner: 'remote',
      localSteps: localFp?.stepCount ?? 0,
      remoteSteps: Number(remoteIdx?.stepCount ?? 0),
      forkConversationId: forkInfo?.conversationId || null,
      forkTitle: forkInfo?.title || null,
      remoteDeviceName: remoteIdx?.updatedByName || remoteIdx?.updatedBy,
      localDeviceName: cfg.deviceName,
      trashPath,
    });
    return { ok: true, cid, choice, forkConversationId: forkInfo?.conversationId || null, forkTitle: forkInfo?.title || null, trashPath, warning };
  } finally {
    removeDirQuiet(tempDir);
    releaseLock();
  }
}

/**
 * Restores an archived conflict branch from sync-trash/ as a brand-new conversation
 * titled "[已恢复分支] <original title>". Strictly verifies trashPath stays inside sync-trash/.
 */
export async function restoreArchivedConflict(agyDataDir, { trashPath } = {}) {
  const trashRoot = path.resolve(getTrashDir());
  const resolved = path.resolve(String(trashPath || ''));
  if (!trashPath || !resolved.startsWith(`${trashRoot}${path.sep}`)) {
    throw new Error('拒绝访问 sync-trash 目录之外的路径。');
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`回收站备份不存在：${resolved}`);
  }

  const dbFile = fs.readdirSync(resolved).find((f) => f.endsWith('.db') && !f.endsWith('.db-wal') && !f.endsWith('.db-shm'));
  if (!dbFile) throw new Error(`备份目录中未找到 SQLite 数据库：${resolved}`);
  const dbPath = path.join(resolved, dbFile);
  const origCid = dbFile.slice(0, -3);

  const check = await verifySqliteIntegrity(dbPath);
  if (!check.ok) throw new Error(`备份数据库完整性校验失败：${check.reason}`);

  const cfg = loadConfig();
  const pathCtx = buildPathMapperContext(cfg);
  const summaryPath = path.join(resolved, 'summary.json');
  const rawPbPath = path.join(resolved, 'raw_summary.pb');
  const annPath = path.join(resolved, 'annotation.pbtxt');
  const chapterPath = path.join(resolved, 'chapter_title.pb');
  const brainDir = path.join(resolved, 'brain');

  let summaryRow = null;
  let rawSummaryBytes = null;
  let uriRewriter = undefined;
  if (fs.existsSync(summaryPath)) {
    summaryRow = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    const canonUris = summaryRow.canonical_workspace_uris || [];
    if (canonUris.length) {
      summaryRow.workspace_uris = materializeWorkspaceUris(canonUris, pathCtx);
      uriRewriter = buildUriRewriterToLocal(canonUris, [], pathCtx);
    }
    if (summaryRow.raw_summary_canonical_b64) {
      rawSummaryBytes = Buffer.from(summaryRow.raw_summary_canonical_b64, 'base64');
    }
  } else {
    summaryRow = await readLocalSummaryRow(agyDataDir, origCid);
  }
  if (!rawSummaryBytes && fs.existsSync(rawPbPath)) {
    rawSummaryBytes = fs.readFileSync(rawPbPath);
  } else if (!rawSummaryBytes && summaryRow?.raw_summary) {
    rawSummaryBytes = Buffer.from(summaryRow.raw_summary);
  }

  if (!summaryRow) {
    const stats = await readConversationLogicalStats(dbPath);
    const ann = fs.existsSync(annPath) ? parsePbtxtAnnotations(fs.readFileSync(annPath, 'utf8')) : {};
    summaryRow = {
      conversation_id: origCid,
      title: ann.title || origCid,
      step_count: stats.stepCount,
      last_modified_time: new Date().toISOString(),
      workspace_uris: '[]',
    };
  }

  const cloned = await cloneAsConflictCopy(agyDataDir, {
    sourceDbPath: dbPath,
    sourceBrainDir: fs.existsSync(brainDir) ? brainDir : null,
    sourceAnnPath: fs.existsSync(annPath) ? annPath : null,
    sourceChapterPath: fs.existsSync(chapterPath) ? chapterPath : null,
    sourceSummaryRow: summaryRow,
    sourceRawSummaryBytes: rawSummaryBytes,
    titlePrefix: RESTORED_PREFIX,
    oldConversationId: origCid,
    uriRewriter,
  });

  return {
    ok: true,
    restoredConversationId: cloned.conversationId,
    title: cloned.title,
    originalConversationId: origCid,
    trashPath: resolved,
  };
}
