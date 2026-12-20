import fs from 'node:fs';
import path from 'node:path';
import { getAgyPaths, isValidUuid } from './agy-paths.mjs';
import { encodeAgyhubSummaries, parseAgyhubSummaries } from './protobuf-wire.mjs';
import { openSqliteReadOnly, openSqliteReadWrite } from './sqlite-backup.mjs';

/**
 * Parses Antigravity annotation .pbtxt text format preserving unknown fields.
 * Example:
 *   title:"My Chat" last_user_view_time:{seconds:1797695262 nanos:307000000} plan_execute:true
 */
export function parsePbtxtAnnotations(text) {
  const result = {
    title: undefined,
    archived: undefined,
    pinned: undefined,
    starred: undefined,
    plan_execute: undefined,
    conversation_group_id: undefined,
    tags: [],
    last_user_view_time: undefined,
    extras: [],
  };
  if (!text || typeof text !== 'string') return result;

  let i = 0;
  const n = text.length;

  const skipWs = () => {
    while (i < n && /[\s,]/.test(text[i])) i++;
  };

  const readIdent = () => {
    const start = i;
    while (i < n && /[a-zA-Z0-9_]/.test(text[i])) i++;
    return text.slice(start, i);
  };

  const readQuoted = () => {
    const quote = text[i++];
    let out = '';
    while (i < n && text[i] !== quote) {
      if (text[i] === '\\' && i + 1 < n) {
        const next = text[++i];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === '\\' || next === '"' || next === "'") out += next;
        else if (/[0-7]/.test(next)) {
          let oct = next;
          while (oct.length < 3 && i + 1 < n && /[0-7]/.test(text[i + 1])) {
            oct += text[++i];
          }
          out += String.fromCharCode(parseInt(oct, 8));
        } else {
          out += next;
        }
        i++;
      } else {
        out += text[i++];
      }
    }
    if (i < n && text[i] === quote) i++;
    return out;
  };

  const readBalancedBlock = () => {
    const start = i;
    let depth = 0;
    while (i < n) {
      const ch = text[i];
      if (ch === '"' || ch === "'") {
        readQuoted();
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        i++;
        if (depth === 0) break;
        continue;
      }
      i++;
    }
    return text.slice(start, i);
  };

  const readScalar = () => {
    const start = i;
    while (i < n && !/[\s,}]/.test(text[i])) i++;
    return text.slice(start, i);
  };

  while (i < n) {
    skipWs();
    if (i >= n) break;
    const key = readIdent();
    if (!key) {
      i++;
      continue;
    }
    skipWs();
    let rawVal = '';
    let isBlock = false;
    let isQuoted = false;
    if (text[i] === ':') {
      i++;
      skipWs();
      if (text[i] === '{') {
        isBlock = true;
        rawVal = readBalancedBlock();
      } else if (text[i] === '"' || text[i] === "'") {
        isQuoted = true;
        rawVal = readQuoted();
      } else {
        rawVal = readScalar();
      }
    } else if (text[i] === '{') {
      isBlock = true;
      rawVal = readBalancedBlock();
    }

    if (key === 'title') {
      result.title = rawVal;
    } else if (key === 'archived') {
      result.archived = rawVal === 'true';
    } else if (key === 'pinned') {
      result.pinned = rawVal === 'true';
    } else if (key === 'starred') {
      result.starred = rawVal === 'true';
    } else if (key === 'plan_execute') {
      result.plan_execute = rawVal === 'true';
    } else if (key === 'conversation_group_id') {
      result.conversation_group_id = rawVal;
    } else if (key === 'tags') {
      result.tags.push(rawVal);
    } else if (key === 'last_user_view_time' && isBlock) {
      const secMatch = rawVal.match(/seconds\s*:\s*(\d+)/);
      const nanoMatch = rawVal.match(/nanos\s*:\s*(\d+)/);
      result.last_user_view_time = {
        seconds: secMatch ? Number(secMatch[1]) : 0,
        nanos: nanoMatch ? Number(nanoMatch[1]) : 0,
      };
    } else {
      result.extras.push({ key, rawVal, isBlock, isQuoted });
    }
  }

  return result;
}

function escapePbtxtString(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

export function serializePbtxtAnnotations(obj = {}) {
  const parts = [];
  if (obj.title !== undefined && obj.title !== null) {
    parts.push(`title:"${escapePbtxtString(obj.title)}"`);
  }
  if (obj.last_user_view_time && typeof obj.last_user_view_time.seconds === 'number') {
    const secs = Math.floor(obj.last_user_view_time.seconds);
    const nanos = Math.floor(obj.last_user_view_time.nanos || 0);
    parts.push(`last_user_view_time:{seconds:${secs} nanos:${nanos}}`);
  }
  if (typeof obj.archived === 'boolean') parts.push(`archived:${obj.archived}`);
  if (typeof obj.pinned === 'boolean') parts.push(`pinned:${obj.pinned}`);
  if (typeof obj.starred === 'boolean') parts.push(`starred:${obj.starred}`);
  if (typeof obj.plan_execute === 'boolean') parts.push(`plan_execute:${obj.plan_execute}`);
  if (obj.conversation_group_id !== undefined && obj.conversation_group_id !== null && obj.conversation_group_id !== '') {
    parts.push(`conversation_group_id:"${escapePbtxtString(obj.conversation_group_id)}"`);
  }
  if (Array.isArray(obj.tags)) {
    for (const tag of obj.tags) {
      parts.push(`tags:"${escapePbtxtString(tag)}"`);
    }
  }
  if (Array.isArray(obj.extras)) {
    for (const ex of obj.extras) {
      if (ex.isBlock) parts.push(`${ex.key}:${ex.rawVal}`);
      else if (ex.isQuoted) parts.push(`${ex.key}:"${escapePbtxtString(ex.rawVal)}"`);
      else parts.push(`${ex.key}:${ex.rawVal}`);
    }
  }
  return parts.join(' ');
}

function viewTimeMs(t) {
  if (!t || typeof t.seconds !== 'number') return 0;
  return t.seconds * 1000 + Math.floor((t.nanos || 0) / 1e6);
}

export function normalizeAnnotationsForHash(ann = {}) {
  return {
    title: ann.title ?? '',
    archived: Boolean(ann.archived),
    pinned: Boolean(ann.pinned),
    starred: Boolean(ann.starred),
    plan_execute: ann.plan_execute === undefined ? null : Boolean(ann.plan_execute),
    conversation_group_id: ann.conversation_group_id ?? '',
    tags: Array.isArray(ann.tags) ? [...ann.tags].sort() : [],
  };
}

function fieldEqual(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Field-level 3-way LWW merge for annotations.
 * If only one side changed a field relative to base, take that side.
 * If both sides changed the same field differently, pick newer updatedAtMs (tie-break: remote).
 */
export function mergeAnnotationsLww(baseAnn, localAnn, remoteAnn, localUpdatedAtMs = 0, remoteUpdatedAtMs = 0) {
  const b = baseAnn || {};
  const l = localAnn || {};
  const r = remoteAnn || {};
  const merged = {
    title: undefined,
    archived: undefined,
    pinned: undefined,
    starred: undefined,
    plan_execute: undefined,
    conversation_group_id: undefined,
    tags: [],
    last_user_view_time: undefined,
    extras: Array.isArray(l.extras) && l.extras.length ? [...l.extras] : (Array.isArray(r.extras) ? [...r.extras] : []),
  };

  const fields = ['title', 'archived', 'pinned', 'starred', 'plan_execute', 'conversation_group_id', 'tags'];
  for (const field of fields) {
    const bv = field === 'tags' ? (b.tags || []) : b[field];
    const lv = field === 'tags' ? (l.tags || []) : l[field];
    const rv = field === 'tags' ? (r.tags || []) : r[field];
    const lChanged = !fieldEqual(lv, bv);
    const rChanged = !fieldEqual(rv, bv);
    if (lChanged && !rChanged) merged[field] = lv;
    else if (!lChanged && rChanged) merged[field] = rv;
    else if (!lChanged && !rChanged) merged[field] = bv !== undefined ? bv : lv;
    else if (fieldEqual(lv, rv)) merged[field] = lv;
    else merged[field] = remoteUpdatedAtMs >= localUpdatedAtMs ? rv : lv;
  }

  // Always keep latest view time
  const lvt = viewTimeMs(l.last_user_view_time);
  const rvt = viewTimeMs(r.last_user_view_time);
  if (lvt || rvt) {
    merged.last_user_view_time = rvt >= lvt ? r.last_user_view_time : l.last_user_view_time;
  }

  return merged;
}

export function readAnnotationFile(agyDataDir, cid) {
  const paths = getAgyPaths(agyDataDir);
  const p = paths.annotationPbtxt(cid);
  if (!fs.existsSync(p)) return { exists: false, raw: '', parsed: parsePbtxtAnnotations('') };
  const raw = fs.readFileSync(p, 'utf8');
  return { exists: true, raw, parsed: parsePbtxtAnnotations(raw) };
}

export function writeAnnotationFile(agyDataDir, cid, annObj) {
  const paths = getAgyPaths(agyDataDir);
  const p = paths.annotationPbtxt(cid);
  fs.mkdirSync(paths.annotationsDir, { recursive: true });
  const text = serializePbtxtAnnotations(annObj);
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, p);
  return p;
}

const SUMMARY_COLUMNS = [
  'conversation_id',
  'title',
  'preview',
  'step_count',
  'last_modified_time',
  'workspace_uris',
  'status',
  'source',
  'project_id',
  'agent_name',
  'parent_conversation_id',
  'nesting_depth',
  'battle_id',
  'winning_conversation_id',
  'not_fully_idle',
  'killed',
  'last_user_input_time',
  'last_user_input_step_index',
  'app_data_dir',
  'raw_summary',
  'group_id',
];

function rowToPlainObject(row) {
  if (!row) return null;
  const obj = {};
  for (const col of SUMMARY_COLUMNS) {
    if (col === 'raw_summary') {
      obj[col] = row[col] ? Buffer.from(row[col]) : null;
    } else {
      obj[col] = row[col];
    }
  }
  return obj;
}

export async function readLocalSummaryRow(agyDataDir, cid) {
  const paths = getAgyPaths(agyDataDir);
  if (!fs.existsSync(paths.summariesDb)) return null;
  const db = await openSqliteReadOnly(paths.summariesDb);
  try {
    const row = db
      .prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ? LIMIT 1;')
      .get(cid);
    return rowToPlainObject(row);
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export async function listAllLocalConversations(agyDataDir) {
  const paths = getAgyPaths(agyDataDir);
  const ids = new Set();

  if (fs.existsSync(paths.conversationsDir)) {
    for (const file of fs.readdirSync(paths.conversationsDir)) {
      if (!file.endsWith('.db')) continue;
      const cid = file.slice(0, -3);
      if (isValidUuid(cid)) ids.add(cid);
    }
  }

  const summariesMap = new Map();
  if (fs.existsSync(paths.summariesDb)) {
    let db;
    try {
      db = await openSqliteReadOnly(paths.summariesDb);
      for (const row of db.prepare('SELECT * FROM conversation_summaries;').iterate()) {
        const plain = rowToPlainObject(row);
        if (plain && isValidUuid(plain.conversation_id)) {
          summariesMap.set(plain.conversation_id, plain);
        }
      }
    } catch {
      // Tolerate missing table/db during initial bootstrap
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  return [...ids].sort().map((cid) => ({
    conversationId: cid,
    dbPath: paths.conversationDb(cid),
    brainDir: paths.conversationBrainDir(cid),
    summary: summariesMap.get(cid) || null,
  }));
}

export function ensureSummariesDbSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      battle_id text NOT NULL DEFAULT "",
      winning_conversation_id text NOT NULL DEFAULT "",
      not_fully_idle numeric NOT NULL DEFAULT false,
      killed numeric NOT NULL DEFAULT false,
      last_user_input_time datetime NOT NULL,
      last_user_input_step_index integer NOT NULL DEFAULT -1,
      app_data_dir text NOT NULL DEFAULT "",
      raw_summary blob,
      group_id text NOT NULL DEFAULT ""
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_summaries_last_user_input_time ON conversation_summaries(last_user_input_time);
    CREATE INDEX IF NOT EXISTS idx_conversation_summaries_last_modified_time ON conversation_summaries(last_modified_time);
    CREATE TABLE IF NOT EXISTS conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS search_schema_version (version INTEGER PRIMARY KEY);
    CREATE VIRTUAL TABLE IF NOT EXISTS conversations_fts USING fts5(
      conversation_id UNINDEXED,
      chunk_index UNINDEXED,
      chunk_first_step UNINDEXED,
      chunk_last_step UNINDEXED,
      last_modified_time UNINDEXED,
      step_count UNINDEXED,
      last_step_created_at UNINDEXED,
      archived UNINDEXED,
      user_step_byte_offsets UNINDEXED,
      agent_step_byte_offsets UNINDEXED,
      title,
      workspace,
      project,
      user_body,
      agent_body,
      tokenize = 'unicode61 remove_diacritics 2',
      prefix = '1 2 3'
    );
  `);
}

function extractSearchableBodies(transcriptText) {
  if (!transcriptText || typeof transcriptText !== 'string') {
    return { userBody: '', agentBody: '' };
  }
  const userParts = [];
  const agentParts = [];
  for (const line of transcriptText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      const role = String(rec.type || rec.role || '').toUpperCase();
      const content = typeof rec.content === 'string'
        ? rec.content
        : typeof rec.text === 'string'
          ? rec.text
          : '';
      if (!content) continue;
      if (role.includes('USER')) userParts.push(content);
      else if (role.includes('PLANNER') || role.includes('ASSISTANT') || role.includes('MODEL') || role.includes('AGENT')) {
        agentParts.push(content);
      }
    } catch {
      // ignore malformed lines
    }
  }
  return {
    userBody: userParts.join('\n').slice(0, 200000),
    agentBody: agentParts.join('\n').slice(0, 200000),
  };
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?;").get(name));
}

export function upsertHubSummaryAtomic(agyDataDir, cid, rawSummaryBytes) {
  if (!rawSummaryBytes || rawSummaryBytes.length === 0) return;
  const paths = getAgyPaths(agyDataDir);
  let parsed = { entries: new Map(), order: [], extraFields: [] };
  if (fs.existsSync(paths.hubSummariesPb)) {
    const existingBuf = fs.readFileSync(paths.hubSummariesPb);
    if (existingBuf.length > 0) {
      parsed = parseAgyhubSummaries(existingBuf);
    }
  }
  if (!parsed.entries.has(cid)) parsed.order.push(cid);
  parsed.entries.set(cid, Buffer.from(rawSummaryBytes));
  const encoded = encodeAgyhubSummaries(parsed);
  const tmp = `${paths.hubSummariesPb}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, encoded);
  fs.renameSync(tmp, paths.hubSummariesPb);
}

export function deleteHubSummaryAtomic(agyDataDir, cid) {
  const paths = getAgyPaths(agyDataDir);
  if (!fs.existsSync(paths.hubSummariesPb)) return;
  const existingBuf = fs.readFileSync(paths.hubSummariesPb);
  if (existingBuf.length === 0) return;
  const parsed = parseAgyhubSummaries(existingBuf);
  if (!parsed.entries.has(cid)) return;
  parsed.entries.delete(cid);
  parsed.order = parsed.order.filter((id) => id !== cid);
  const encoded = encodeAgyhubSummaries(parsed);
  const tmp = `${paths.hubSummariesPb}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, encoded);
  fs.renameSync(tmp, paths.hubSummariesPb);
}

export async function upsertLocalSummaryAndHub(agyDataDir, { summaryRow, rawSummaryBytes, transcriptText, archived = false }) {
  const paths = getAgyPaths(agyDataDir);
  const cid = summaryRow.conversation_id;
  const nowIso = new Date().toISOString();
  const normalizedRow = {
    conversation_id: cid,
    title: summaryRow.title ?? '',
    preview: summaryRow.preview ?? '',
    step_count: Number(summaryRow.step_count ?? 0),
    last_modified_time: summaryRow.last_modified_time || nowIso,
    workspace_uris: typeof summaryRow.workspace_uris === 'string'
      ? summaryRow.workspace_uris
      : JSON.stringify(summaryRow.workspace_uris || []),
    status: summaryRow.status || 'CASCADE_RUN_STATUS_IDLE',
    source: summaryRow.source ?? '',
    project_id: summaryRow.project_id ?? '',
    agent_name: summaryRow.agent_name ?? '',
    parent_conversation_id: summaryRow.parent_conversation_id ?? '',
    nesting_depth: Number(summaryRow.nesting_depth ?? 0),
    battle_id: summaryRow.battle_id ?? '',
    winning_conversation_id: summaryRow.winning_conversation_id ?? '',
    not_fully_idle: summaryRow.not_fully_idle ? 1 : 0,
    killed: summaryRow.killed ? 1 : 0,
    last_user_input_time: summaryRow.last_user_input_time || summaryRow.last_modified_time || nowIso,
    last_user_input_step_index: Number(summaryRow.last_user_input_step_index ?? -1),
    app_data_dir: summaryRow.app_data_dir || 'antigravity',
    raw_summary: rawSummaryBytes ? Buffer.from(rawSummaryBytes) : (summaryRow.raw_summary ? Buffer.from(summaryRow.raw_summary) : null),
    group_id: summaryRow.group_id ?? '',
  };

  let db;
  try {
    db = await openSqliteReadWrite(paths.summariesDb);
    ensureSummariesDbSchema(db);

    const placeholders = SUMMARY_COLUMNS.map(() => '?').join(', ');
    const updates = SUMMARY_COLUMNS
      .filter((c) => c !== 'conversation_id')
      .map((c) => `${c} = excluded.${c}`)
      .join(', ');
    const values = SUMMARY_COLUMNS.map((c) => normalizedRow[c]);
    db.prepare(
      `INSERT INTO conversation_summaries (${SUMMARY_COLUMNS.join(', ')}) VALUES (${placeholders}) ON CONFLICT(conversation_id) DO UPDATE SET ${updates};`,
    ).run(...values);

    if (hasTable(db, 'conversation_parents')) {
      if (normalizedRow.parent_conversation_id) {
        db.prepare(
          'INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?) ON CONFLICT(conversation_id) DO UPDATE SET parent_id = excluded.parent_id;',
        ).run(cid, normalizedRow.parent_conversation_id);
      } else {
        db.prepare('DELETE FROM conversation_parents WHERE conversation_id = ?;').run(cid);
      }
    }

    if (hasTable(db, 'conversations_fts') && transcriptText !== undefined) {
      db.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?;').run(cid);
      const { userBody, agentBody } = extractSearchableBodies(transcriptText);
      db.prepare(
        `INSERT INTO conversations_fts (
          conversation_id, chunk_index, chunk_first_step, chunk_last_step,
          last_modified_time, step_count, last_step_created_at, archived,
          user_step_byte_offsets, agent_step_byte_offsets,
          title, workspace, project, user_body, agent_body
        ) VALUES (?, 0, 0, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?);`,
      ).run(
        cid,
        normalizedRow.step_count,
        normalizedRow.last_modified_time,
        normalizedRow.step_count,
        normalizedRow.last_modified_time,
        archived ? 1 : 0,
        normalizedRow.title,
        normalizedRow.workspace_uris,
        normalizedRow.project_id,
        userBody,
        agentBody,
      );
    }
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  if (normalizedRow.raw_summary && normalizedRow.raw_summary.length > 0) {
    upsertHubSummaryAtomic(agyDataDir, cid, normalizedRow.raw_summary);
  }
}

export async function deleteLocalConversationFromIndex(agyDataDir, cid) {
  const paths = getAgyPaths(agyDataDir);
  if (fs.existsSync(paths.summariesDb)) {
    let db;
    try {
      db = await openSqliteReadWrite(paths.summariesDb);
      if (hasTable(db, 'conversation_summaries')) {
        db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?;').run(cid);
      }
      if (hasTable(db, 'conversation_parents')) {
        db.prepare('DELETE FROM conversation_parents WHERE conversation_id = ?;').run(cid);
      }
      if (hasTable(db, 'conversations_fts')) {
        db.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?;').run(cid);
      }
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  deleteHubSummaryAtomic(agyDataDir, cid);
}
