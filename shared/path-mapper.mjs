import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Converts a file:// URI (macOS, Linux, or Windows) into a normalized POSIX-style absolute path string:
 *  - file:///Users/alice/Desktop -> "/Users/alice/Desktop"
 *  - file:///C:/Users/alice/Desktop -> "C:/Users/alice/Desktop"
 *  - file:///c%3A/Users/alice/Desktop -> "C:/Users/alice/Desktop"
 */
export function fileUriToPosixPath(uri) {
  if (typeof uri !== 'string') return '';
  if (!uri.startsWith('file://')) return uri.replace(/\\/g, '/');
  let raw = uri.slice('file://'.length);
  // Strip localhost authority if present
  if (raw.toLowerCase().startsWith('localhost/')) {
    raw = raw.slice('localhost'.length);
  }
  const decoded = decodeURIComponent(raw);
  // Windows drive URI: /C:/foo or /c:/foo
  const winMatch = decoded.match(/^\/([a-zA-Z]):(\/.*|$)/);
  if (winMatch) {
    const drive = winMatch[1].toUpperCase();
    const rest = winMatch[2] || '/';
    return `${drive}:${rest}`.replace(/\\/g, '/').replace(/\/+$/, '') || `${drive}:/`;
  }
  const cleaned = decoded.replace(/\\/g, '/');
  return cleaned.length > 1 ? cleaned.replace(/\/+$/, '') : cleaned;
}

/**
 * Converts a local filesystem path (macOS, Linux, or Windows) into an Antigravity-compatible file:// URI.
 */
export function posixPathToFileUri(fsPath) {
  const norm = String(fsPath).replace(/\\/g, '/');
  const winMatch = norm.match(/^([a-zA-Z]):(\/.*|$)/);
  if (winMatch) {
    const drive = winMatch[1].toUpperCase();
    const rest = (winMatch[2] || '/').replace(/\/+$/, '') || '/';
    const encodedRest = rest
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file:///${drive}:${encodedRest}`;
  }
  const abs = norm.startsWith('/') ? norm : `/${norm}`;
  const trimmed = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
  const encoded = trimmed
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file://${encoded}`;
}

export function normalizeFsPath(p) {
  return String(p).replace(/\\/g, '/').replace(/\/+$/, '');
}

export function normalizeGitRemoteUrl(url) {
  if (!url || typeof url !== 'string') return '';
  let u = url.trim().toLowerCase();
  // Convert git@github.com:org/repo.git -> github.com/org/repo
  const scp = u.match(/^git@([^:]+):(.+)$/);
  if (scp) {
    u = `${scp[1]}/${scp[2]}`;
  } else {
    u = u.replace(/^(?:https?|ssh|git):\/\//, '');
    u = u.replace(/^[^@/]+@/, '');
  }
  u = u.replace(/\.git$/, '').replace(/\/+$/, '');
  return u;
}

function readGitOriginUrl(repoDir) {
  const gitMarker = path.join(repoDir, '.git');
  let gitConfigPath = path.join(gitMarker, 'config');
  try {
    const st = fs.statSync(gitMarker);
    if (st.isFile()) {
      const content = fs.readFileSync(gitMarker, 'utf8');
      const m = content.match(/^gitdir:\s*(.+)$/m);
      if (m) {
        const gd = path.resolve(repoDir, m[1].trim());
        gitConfigPath = path.join(gd, 'config');
      }
    }
    if (!fs.existsSync(gitConfigPath)) return null;
    const cfg = fs.readFileSync(gitConfigPath, 'utf8');
    const originMatch = cfg.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/i);
    if (!originMatch) return null;
    const urlMatch = originMatch[1].match(/^\s*url\s*=\s*(.+)$/m);
    if (!urlMatch) return null;
    return normalizeGitRemoteUrl(urlMatch[1]);
  } catch {
    return null;
  }
}

/**
 * Scans given root directories (depth <= 2) by reading .git/config directly without spawning git.
 * Returns { byRemote: Map<normUrl, posixRepoPath>, byPath: Array<{ repoPath, remoteUrl }> }
 */
export function discoverGitRemotes(scanRoots = [], maxDepth = 2) {
  const byRemote = new Map();
  const byPath = [];
  const seen = new Set();

  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === '.git')) {
      const norm = normalizeFsPath(dir);
      if (!seen.has(norm)) {
        seen.add(norm);
        const remoteUrl = readGitOriginUrl(dir);
        if (remoteUrl) {
          if (!byRemote.has(remoteUrl)) byRemote.set(remoteUrl, norm);
          byPath.push({ repoPath: norm, remoteUrl });
        }
      }
      return; // Don't recurse inside git repo by default
    }
    if (depth === maxDepth) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };

  for (const root of scanRoots) {
    if (!root || typeof root !== 'string') continue;
    const expanded = root.startsWith('~') ? path.join(os.homedir(), root.slice(1)) : root;
    if (fs.existsSync(expanded)) {
      walk(path.resolve(expanded), 0);
    }
  }

  byPath.sort((a, b) => b.repoPath.length - a.repoPath.length);
  return { byRemote, byPath };
}

function isSameOrChildPath(targetPosix, prefixPosix) {
  const isWin = /^[a-zA-Z]:/.test(targetPosix) || /^[a-zA-Z]:/.test(prefixPosix);
  const t = isWin ? targetPosix.toLowerCase() : targetPosix;
  const p = isWin ? prefixPosix.toLowerCase() : prefixPosix;
  if (t === p) return { matched: true, rel: '' };
  if (t.startsWith(`${p}/`)) {
    return { matched: true, rel: targetPosix.slice(prefixPosix.length + 1) };
  }
  return { matched: false, rel: '' };
}

export function buildPathMapperContext(config = {}) {
  const homePosix = normalizeFsPath(config.homeDir || os.homedir());
  const rawMap = config.pathMap && typeof config.pathMap === 'object' ? config.pathMap : {};
  const mapEntries = Object.entries(rawMap)
    .map(([key, localPath]) => ({ key, localPosix: normalizeFsPath(localPath) }))
    .filter((e) => e.key && e.localPosix)
    .sort((a, b) => b.localPosix.length - a.localPosix.length);

  const scanRoots = Array.isArray(config.gitScanRoots) ? config.gitScanRoots : [];
  const gitIndex = config.gitIndex || discoverGitRemotes(scanRoots);
  const fallbackWorkspace = config.fallbackWorkspace
    ? normalizeFsPath(config.fallbackWorkspace)
    : homePosix;

  return {
    homePosix,
    mapEntries,
    mapByKey: new Map(mapEntries.map((e) => [e.key, e.localPosix])),
    gitIndex,
    fallbackWorkspace,
  };
}

/**
 * Clean filter: converts a local file:// URI into a machine-independent canonical URI string.
 * Formats:
 *  - map:<key> or map:<key>/<subpath>
 *  - git:<normalized-remote> or git:<normalized-remote>#<subpath>
 *  - home:<relative-posix-path>
 *  - raw:<original-uri>
 */
export function canonicalizeUri(uri, ctx) {
  if (!uri || typeof uri !== 'string') return '';
  if (uri.startsWith('map:') || uri.startsWith('git:') || uri.startsWith('home:') || uri.startsWith('raw:')) {
    return uri;
  }
  const target = fileUriToPosixPath(uri);
  if (!target) return `raw:${uri}`;

  // 1. Explicit pathMap (longest prefix match)
  for (const entry of ctx.mapEntries) {
    const m = isSameOrChildPath(target, entry.localPosix);
    if (m.matched) {
      return m.rel ? `map:${entry.key}/${m.rel}` : `map:${entry.key}`;
    }
  }

  // 2. Discovered Git origin remote
  for (const item of ctx.gitIndex.byPath) {
    const m = isSameOrChildPath(target, item.repoPath);
    if (m.matched) {
      return m.rel ? `git:${item.remoteUrl}#${m.rel}` : `git:${item.remoteUrl}`;
    }
  }

  // 3. Relative to home directory
  const homeMatch = isSameOrChildPath(target, ctx.homePosix);
  if (homeMatch.matched) {
    return `home:${homeMatch.rel}`;
  }

  return `raw:${uri}`;
}

/**
 * Smudge filter: resolves a canonical URI back to a local OS file:// URI.
 */
export function materializeUri(canonicalUri, ctx) {
  if (!canonicalUri || typeof canonicalUri !== 'string') return '';
  if (canonicalUri.startsWith('file://')) return canonicalUri;

  if (canonicalUri.startsWith('map:')) {
    const body = canonicalUri.slice(4);
    // Match longest configured key prefix
    const keys = [...ctx.mapByKey.keys()].sort((a, b) => b.length - a.length);
    for (const key of keys) {
      if (body === key) return posixPathToFileUri(ctx.mapByKey.get(key));
      if (body.startsWith(`${key}/`)) {
        const rel = body.slice(key.length + 1);
        return posixPathToFileUri(`${ctx.mapByKey.get(key)}/${rel}`);
      }
    }
    return posixPathToFileUri(ctx.fallbackWorkspace);
  }

  if (canonicalUri.startsWith('git:')) {
    const body = canonicalUri.slice(4);
    const hashIdx = body.indexOf('#');
    const remote = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
    const rel = hashIdx >= 0 ? body.slice(hashIdx + 1) : '';
    const repoPath = ctx.gitIndex.byRemote.get(normalizeGitRemoteUrl(remote));
    if (repoPath) {
      return posixPathToFileUri(rel ? `${repoPath}/${rel}` : repoPath);
    }
    return posixPathToFileUri(ctx.fallbackWorkspace);
  }

  if (canonicalUri.startsWith('home:')) {
    const rel = canonicalUri.slice(5);
    return posixPathToFileUri(rel ? `${ctx.homePosix}/${rel}` : ctx.homePosix);
  }

  if (canonicalUri.startsWith('raw:')) {
    const orig = canonicalUri.slice(4);
    return orig.startsWith('file://') ? orig : posixPathToFileUri(orig);
  }

  return posixPathToFileUri(ctx.fallbackWorkspace);
}

export function canonicalizeWorkspaceUris(workspaceUrisJson, ctx) {
  let list = [];
  if (Array.isArray(workspaceUrisJson)) {
    list = workspaceUrisJson;
  } else if (typeof workspaceUrisJson === 'string' && workspaceUrisJson.trim()) {
    try {
      const parsed = JSON.parse(workspaceUrisJson);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  return list.map((u) => canonicalizeUri(u, ctx));
}

export function materializeWorkspaceUris(canonicalList, ctx) {
  const list = Array.isArray(canonicalList) ? canonicalList : [];
  const materialized = list.map((u) => materializeUri(u, ctx)).filter(Boolean);
  return JSON.stringify(materialized);
}

export function buildUriRewriterToLocal(canonicalUris, originalUris, ctx) {
  const map = new Map();
  if (Array.isArray(originalUris) && Array.isArray(canonicalUris)) {
    for (let i = 0; i < Math.min(originalUris.length, canonicalUris.length); i++) {
      const orig = originalUris[i];
      const canon = canonicalUris[i];
      if (orig && canon) {
        map.set(orig, materializeUri(canon, ctx));
      }
    }
  }
  return (uri) => {
    if (map.has(uri)) return map.get(uri);
    const canon = canonicalizeUri(uri, ctx);
    if (canon.startsWith('raw:')) {
      // Try rewriting foreign-OS home prefix only when unmapped
      return uri;
    }
    return materializeUri(canon, ctx);
  };
}
