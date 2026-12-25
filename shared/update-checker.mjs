import fs from 'node:fs';
import path from 'node:path';
import { getPluginDataDir } from './agy-paths.mjs';

export const DEFAULT_REPO = 'KSLengYu/agy-chat-tools';
export const DEFAULT_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 6000;

function parseSemver(raw) {
  const cleaned = String(raw || '').trim().replace(/^[vV]/, '').split('+')[0];
  const dashIdx = cleaned.indexOf('-');
  const corePart = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const prePart = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
  const nums = corePart.split('.').map((seg) => {
    const n = parseInt(seg, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
  while (nums.length < 3) nums.push(0);
  const pre = prePart ? prePart.split('.').filter(Boolean) : [];
  return { core: nums.slice(0, 3), pre };
}

/**
 * Compares two SemVer strings. Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) {
      return pa.core[i] > pb.core[i] ? 1 : -1;
    }
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

export function readInstalledVersion(pluginRootDir) {
  try {
    const pkgPath = path.join(pluginRootDir, 'plugin.json');
    if (!fs.existsSync(pkgPath)) return '0.0.0';
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return String(parsed.version || '0.0.0').replace(/^[vV]/, '');
  } catch {
    return '0.0.0';
  }
}

export function getUpdateCachePath(pluginName) {
  return path.join(getPluginDataDir(pluginName), 'update-check.json');
}

function writeCacheAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function readCachedUpdateInfo(pluginName, currentVersion, cacheTtlMs = DEFAULT_CACHE_TTL_MS) {
  const curr = String(currentVersion || '0.0.0').replace(/^[vV]/, '');
  try {
    const p = getUpdateCachePath(pluginName);
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const checkedMs = Date.parse(parsed.checkedAt || '');
    const stale = !Number.isFinite(checkedMs) || (Date.now() - checkedMs) > cacheTtlMs;
    const latestVersion = parsed.latestVersion ? String(parsed.latestVersion).replace(/^[vV]/, '') : null;
    const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, curr) > 0);
    return {
      ...parsed,
      currentVersion: curr,
      latestVersion,
      hasUpdate,
      stale,
      fromCache: true,
    };
  } catch {
    return null;
  }
}

function defaultUpdateCommand(repo) {
  return `git clone https://github.com/${repo}.git && cd agy-chat-tools && node scripts/install.mjs`;
}

/**
 * Checks GitHub Releases API for the latest version, falling back to `plugin.json`
 * on the `main` branch if no release exists or the API is rate-limited.
 * Never throws on network errors.
 */
export async function checkForUpdates(opts = {}) {
  const {
    pluginName,
    pluginRootDir,
    currentVersion,
    repo = DEFAULT_REPO,
    force = false,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    apiBaseUrl = 'https://api.github.com',
    rawBaseUrl = 'https://raw.githubusercontent.com',
  } = opts;

  const curr = String(currentVersion || readInstalledVersion(pluginRootDir) || '0.0.0').replace(/^[vV]/, '');
  const repoUrl = `https://github.com/${repo}`;
  const updateCommand = defaultUpdateCommand(repo);

  if (!force && pluginName) {
    const cached = readCachedUpdateInfo(pluginName, curr, cacheTtlMs);
    if (cached && cached.ok === true && !cached.stale && cached.repo === repo) {
      return cached;
    }
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      pluginName,
      repo,
      currentVersion: curr,
      latestVersion: null,
      hasUpdate: false,
      source: null,
      releaseName: null,
      releaseNotes: '',
      publishedAt: null,
      releaseUrl: repoUrl,
      updateCommand,
      checkedAt: new Date().toISOString(),
      fromCache: false,
      stale: true,
      error: 'fetch API unavailable in this Node.js runtime',
    };
  }

  const ua = `agy-chat-tools/${curr}`;
  const errors = [];
  let found = null;

  // 1. Primary: GitHub Releases latest endpoint
  try {
    const res = await fetchImpl(`${apiBaseUrl}/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': ua,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res && res.ok) {
      const data = await res.json();
      const rawTag = data?.tag_name || data?.name;
      if (rawTag && typeof rawTag === 'string') {
        const latestVersion = rawTag.replace(/^[vV]/, '').trim();
        found = {
          latestVersion,
          source: 'github-release',
          releaseUrl: data.html_url || repoUrl,
          releaseName: data.name || rawTag,
          releaseNotes: String(data.body || '').trim().slice(0, 1200),
          publishedAt: data.published_at || null,
        };
      } else {
        errors.push('release response missing tag_name');
      }
    } else {
      errors.push(`releases HTTP ${res?.status ?? 'error'}`);
    }
  } catch (err) {
    errors.push(`releases: ${err?.message || String(err)}`);
  }

  // 2. Fallback: raw plugin.json on main branch
  if (!found && pluginName) {
    try {
      const res = await fetchImpl(`${rawBaseUrl}/${repo}/main/plugins/${pluginName}/plugin.json`, {
        headers: { 'User-Agent': ua },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res && res.ok) {
        const data = await res.json();
        if (data?.version && typeof data.version === 'string') {
          const latestVersion = data.version.replace(/^[vV]/, '').trim();
          found = {
            latestVersion,
            source: 'github-main',
            releaseUrl: repoUrl,
            releaseName: `main (v${latestVersion})`,
            releaseNotes: '',
            publishedAt: null,
          };
        } else {
          errors.push('plugin.json missing version');
        }
      } else {
        errors.push(`main HTTP ${res?.status ?? 'error'}`);
      }
    } catch (err) {
      errors.push(`main: ${err?.message || String(err)}`);
    }
  }

  const checkedAt = new Date().toISOString();
  if (!found) {
    return {
      ok: false,
      pluginName,
      repo,
      currentVersion: curr,
      latestVersion: null,
      hasUpdate: false,
      source: null,
      releaseName: null,
      releaseNotes: '',
      publishedAt: null,
      releaseUrl: repoUrl,
      updateCommand,
      checkedAt,
      fromCache: false,
      stale: true,
      error: errors.join('; ') || 'update check failed',
    };
  }

  const result = {
    ok: true,
    pluginName,
    repo,
    currentVersion: curr,
    latestVersion: found.latestVersion,
    hasUpdate: compareSemver(found.latestVersion, curr) > 0,
    source: found.source,
    releaseName: found.releaseName,
    releaseNotes: found.releaseNotes,
    publishedAt: found.publishedAt,
    releaseUrl: found.releaseUrl,
    updateCommand,
    checkedAt,
    fromCache: false,
    stale: false,
    error: null,
  };

  if (pluginName) {
    try {
      writeCacheAtomic(getUpdateCachePath(pluginName), result);
    } catch {
      // Cache persistence is best-effort
    }
  }

  return result;
}
