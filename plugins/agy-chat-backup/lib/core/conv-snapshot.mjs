import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAgyPaths, toPosixPath } from './agy-paths.mjs';
import { createTarGzStream, sha256Buffer, sha256FileSync } from './archive-bundle.mjs';
import {
  normalizeAnnotationsForHash,
  readAnnotationFile,
  readLocalSummaryRow,
} from './local-index.mjs';
import {
  buildPathMapperContext,
  canonicalizeUri,
  canonicalizeWorkspaceUris,
} from './path-mapper.mjs';
import { rewriteRawSummary, rewriteTrajectoryMetadata } from './protobuf-wire.mjs';
import {
  backupSqliteToFile,
  readConversationLogicalStats,
} from './sqlite-backup.mjs';

export const PROFILES = ['core', 'standard', 'full'];

export function shouldIncludeBrainRelPath(relPosix, profile = 'core') {
  const norm = toPosixPath(relPosix).replace(/^\/+/, '');
  if (!norm) return false;
  const parts = norm.split('/');
  const top = parts[0];

  if (profile === 'full') {
    return true;
  }

  // Always exclude heavy ephemeral directories in core & standard
  if (top === 'scratch' || top === 'browser_sandbox' || top === 'browser_evidence') {
    return false;
  }

  if (profile === 'standard') {
    return true;
  }

  // core profile: keep artifacts, .user_uploaded/, and .system_generated/logs/transcript.jsonl only
  if (top === '.system_generated') {
    if (norm === '.system_generated/logs/transcript.jsonl') return true;
    return false;
  }

  return true;
}

export function collectBrainFiles(brainDir, profile = 'core', maxBrainFileMb = 50) {
  const files = [];
  const skipped = [];
  if (!fs.existsSync(brainDir)) return { files, skipped };

  const maxBytes = maxBrainFileMb > 0 ? maxBrainFileMb * 1024 * 1024 : Infinity;
  const resolvedMaxBytes = profile === 'full' && maxBrainFileMb === 50 ? Infinity : maxBytes;

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPosix = toPosixPath(path.relative(brainDir, fullPath));
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (profile !== 'full') {
          if (relPosix === 'scratch' || relPosix === 'browser_sandbox' || relPosix === 'browser_evidence') {
            continue;
          }
          if (profile === 'core' && (relPosix === '.system_generated/tasks' || relPosix === '.system_generated/steps' || relPosix === '.system_generated/messages')) {
            continue;
          }
        }
        walk(fullPath);
      } else if (entry.isFile()) {
        if (!shouldIncludeBrainRelPath(relPosix, profile)) continue;
        let st;
        try {
          st = fs.statSync(fullPath);
        } catch {
          continue;
        }
        if (st.size > resolvedMaxBytes) {
          skipped.push({ relPath: relPosix, sizeBytes: st.size, reason: 'exceeds-maxBrainFileMb' });
          continue;
        }
        files.push({ relPath: relPosix, fullPath, sizeBytes: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };

  walk(brainDir);
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { files, skipped };
}

function serializeSummaryForBundle(summaryRow, canonicalWorkspaceUris, rawSummaryCanonicalB64) {
  if (!summaryRow) return null;
  const copy = { ...summaryRow };
  delete copy.raw_summary;
  copy.canonical_workspace_uris = canonicalWorkspaceUris;
  copy.raw_summary_canonical_b64 = rawSummaryCanonicalB64 || '';
  return copy;
}

/**
 * Computes a deterministic fingerprint for a conversation.
 * contentHash covers: logical SQLite steps/metadata + trajectory_metadata_blob (canonicalized)
 * + filtered brain files (relPath + sha256) + chapter_titles sha256.
 * annotationsHash covers user-editable annotations separately so metadata edits never cause content forks.
 */
export async function computeConversationFingerprint(agyDataDir, cid, opts = {}) {
  const profile = opts.profile || 'core';
  const maxBrainFileMb = opts.maxBrainFileMb ?? (profile === 'full' ? 0 : 50);
  const pathCtx = opts.pathMapperCtx || buildPathMapperContext({});
  const paths = getAgyPaths(agyDataDir);
  const dbPath = paths.conversationDb(cid);
  const brainDir = paths.conversationBrainDir(cid);
  const chapterPath = paths.chapterTitlePb(cid);

  const stats = await readConversationLogicalStats(dbPath);
  const ann = readAnnotationFile(agyDataDir, cid);
  const summaryRow = opts.summaryRow !== undefined ? opts.summaryRow : await readLocalSummaryRow(agyDataDir, cid);
  const { files: brainFiles, skipped: skippedBrain } = collectBrainFiles(brainDir, profile, maxBrainFileMb);

  const contentHasher = crypto.createHash('sha256');
  contentHasher.update(`profile:${profile}\n`);
  contentHasher.update(`traj:${stats.trajectoryId}|${stats.cascadeId}|${stats.trajectoryType}|${stats.source}\n`);
  contentHasher.update(`steps:${stats.stepsHash}\n`);

  if (stats.trajectoryMetadataBlob && stats.trajectoryMetadataBlob.length > 0) {
    let metaBuf = stats.trajectoryMetadataBlob;
    try {
      metaBuf = rewriteTrajectoryMetadata(metaBuf, {
        uriRewriter: (uri) => canonicalizeUri(uri, pathCtx),
      });
    } catch {
      // Keep original blob if unexpected wire format
    }
    contentHasher.update('tmb:');
    contentHasher.update(metaBuf);
    contentHasher.update('\n');
  }

  for (const bf of brainFiles) {
    const fileSha = sha256FileSync(bf.fullPath);
    bf.sha256 = fileSha;
    contentHasher.update(`brain:${bf.relPath}:${fileSha}\n`);
  }

  let chapterSha = '';
  if (fs.existsSync(chapterPath)) {
    chapterSha = sha256FileSync(chapterPath);
    contentHasher.update(`chapter:${chapterSha}\n`);
  }

  const contentHash = contentHasher.digest('hex');

  const normAnn = normalizeAnnotationsForHash(ann.parsed);
  if (!normAnn.title && summaryRow?.title) {
    normAnn.title = summaryRow.title;
  }
  const annotationsHash = sha256Buffer(Buffer.from(JSON.stringify(normAnn), 'utf8'));

  const lastModifiedTime = summaryRow?.last_modified_time
    || new Date(fs.statSync(dbPath).mtimeMs).toISOString();

  const dbStat = fs.statSync(dbPath);
  let walSize = 0;
  try { walSize = fs.statSync(`${dbPath}-wal`).size; } catch { /* ignore */ }

  return {
    conversationId: cid,
    trajectoryId: stats.trajectoryId,
    stepCount: stats.stepCount,
    maxStepIdx: stats.maxStepIdx,
    stepsHash: stats.stepsHash,
    contentHash,
    annotationsHash,
    annotations: ann.parsed,
    annotationsRaw: ann.raw,
    annotationsExists: ann.exists,
    summaryRow,
    brainFiles,
    skippedBrain,
    chapterSha,
    lastModifiedTime,
    approxBytes: dbStat.size + walSize + brainFiles.reduce((s, f) => s + f.sizeBytes, 0),
    title: ann.parsed.title || summaryRow?.title || cid,
    workspaceUrisJson: summaryRow?.workspace_uris || '[]',
    canonicalWorkspaceUris: canonicalizeWorkspaceUris(summaryRow?.workspace_uris || '[]', pathCtx),
  };
}

/**
 * Packs a conversation into a self-contained deterministic .tar.gz bundle using SQLite Online Backup.
 */
export async function packConversationBundle(agyDataDir, cid, outTarGzPath, opts = {}) {
  const profile = opts.profile || 'core';
  const maxBrainFileMb = opts.maxBrainFileMb ?? (profile === 'full' ? 0 : 50);
  const pathCtx = opts.pathMapperCtx || buildPathMapperContext({});
  const paths = getAgyPaths(agyDataDir);
  const dbPath = paths.conversationDb(cid);
  const chapterPath = paths.chapterTitlePb(cid);

  const fp = opts.fingerprint || await computeConversationFingerprint(agyDataDir, cid, {
    profile,
    maxBrainFileMb,
    pathMapperCtx: pathCtx,
  });

  const tempRoot = opts.tempRoot || os.tmpdir();
  fs.mkdirSync(tempRoot, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(tempRoot, 'agy-pack-'));
  try {
    const snapDbPath = path.join(tempDir, `${cid}.db`);
    const backupRes = await backupSqliteToFile(dbPath, snapDbPath);

    let rawSummaryCanonicalB64 = '';
    if (fp.summaryRow?.raw_summary && fp.summaryRow.raw_summary.length > 0) {
      let rawBuf = Buffer.from(fp.summaryRow.raw_summary);
      try {
        rawBuf = rewriteRawSummary(rawBuf, {
          uriRewriter: (uri) => canonicalizeUri(uri, pathCtx),
        });
      } catch {
        // Keep original bytes if rewriting fails
      }
      rawSummaryCanonicalB64 = rawBuf.toString('base64');
    }

    const summaryPayload = serializeSummaryForBundle(
      fp.summaryRow,
      fp.canonicalWorkspaceUris,
      rawSummaryCanonicalB64,
    );

    const manifest = {
      formatVersion: 1,
      conversationId: cid,
      trajectoryId: fp.trajectoryId,
      profile,
      contentHash: fp.contentHash,
      stepsHash: fp.stepsHash,
      annotationsHash: fp.annotationsHash,
      stepCount: fp.stepCount,
      maxStepIdx: fp.maxStepIdx,
      lastModifiedTime: fp.lastModifiedTime,
      title: fp.title,
      canonicalWorkspaceUris: fp.canonicalWorkspaceUris,
      originalWorkspaceUris: (() => {
        try { return JSON.parse(fp.workspaceUrisJson || '[]'); } catch { return []; }
      })(),
      projectId: fp.summaryRow?.project_id || '',
      backupMethod: backupRes.method,
      brainFileCount: fp.brainFiles.length,
      skippedBrainCount: fp.skippedBrain.length,
      createdAt: new Date().toISOString(),
    };

    const entries = [
      { name: 'db/conversation.db', filePath: snapDbPath },
      { name: 'meta/manifest.json', data: JSON.stringify(manifest, null, 2) },
    ];

    if (summaryPayload) {
      entries.push({ name: 'meta/summary.json', data: JSON.stringify(summaryPayload, null, 2) });
    }
    if (fp.summaryRow?.raw_summary && fp.summaryRow.raw_summary.length > 0) {
      entries.push({ name: 'meta/raw_summary.pb', data: Buffer.from(fp.summaryRow.raw_summary) });
    }
    if (fp.annotationsExists) {
      entries.push({ name: 'meta/annotation.pbtxt', data: fp.annotationsRaw });
    }
    if (fs.existsSync(chapterPath)) {
      entries.push({ name: 'meta/chapter_title.pb', filePath: chapterPath });
    }
    for (const bf of fp.brainFiles) {
      if (fs.existsSync(bf.fullPath)) {
        entries.push({ name: `brain/${bf.relPath}`, filePath: bf.fullPath });
      }
    }

    const tarInfo = await createTarGzStream(entries, outTarGzPath, { mtime: 0 });
    return {
      bundleSha256: tarInfo.sha256,
      sizeBytes: tarInfo.sizeBytes,
      entryCount: tarInfo.entryCount,
      manifest,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Generates a readable Markdown transcript for archival durability.
 */
export async function exportConversationMarkdown(agyDataDir, cid, outMdPath, opts = {}) {
  const paths = getAgyPaths(agyDataDir);
  const summary = opts.summaryRow !== undefined ? opts.summaryRow : await readLocalSummaryRow(agyDataDir, cid);
  const ann = readAnnotationFile(agyDataDir, cid);
  const title = ann.parsed.title || summary?.title || cid;
  const transcriptPath = path.join(paths.conversationBrainDir(cid), '.system_generated', 'logs', 'transcript.jsonl');

  const lines = [
    `# ${title}`,
    '',
    `- Conversation ID: \`${cid}\``,
    summary?.last_modified_time ? `- Last Modified: ${summary.last_modified_time}` : null,
    summary?.step_count !== undefined ? `- Steps: ${summary.step_count}` : null,
    summary?.workspace_uris ? `- Workspace: \`${summary.workspace_uris}\`` : null,
    '',
    '---',
    '',
  ].filter((l) => l !== null);

  if (fs.existsSync(transcriptPath)) {
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    let msgCount = 0;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed);
        const type = String(rec.type || rec.role || 'NOTE').toUpperCase();
        const content = typeof rec.content === 'string'
          ? rec.content
          : typeof rec.text === 'string'
            ? rec.text
            : '';
        if (!content.trim()) continue;
        if (type.includes('USER')) {
          msgCount++;
          lines.push(`## User${rec.created_at ? ` (${rec.created_at})` : ''}`, '', content.trim(), '');
        } else if (type.includes('PLANNER') || type.includes('ASSISTANT') || type.includes('MODEL')) {
          msgCount++;
          lines.push(`## Assistant${rec.created_at ? ` (${rec.created_at})` : ''}`, '', content.trim(), '');
        } else if (type.includes('TOOL')) {
          const toolName = rec.tool_name || rec.name || type;
          lines.push(`> Tool \`${toolName}\``, '');
        }
      } catch {
        // skip malformed lines
      }
    }
    if (msgCount === 0) {
      lines.push('_No text turns found in transcript.jsonl._', '');
    }
  } else {
    lines.push('_transcript.jsonl not found; full conversation data is preserved in the SQLite bundle._', '');
  }

  fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
  fs.writeFileSync(outMdPath, lines.join('\n'), 'utf8');
  return outMdPath;
}
