import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function normalizeRelPath(relPath) {
  const norm = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (norm.split('/').some((seg) => seg === '..')) {
    throw new Error(`Invalid remote relative path: ${relPath}`);
  }
  return norm;
}

export function isLocalRemoteSpec(remote) {
  if (!remote || typeof remote !== 'string') return false;
  if (remote.startsWith('local:')) return true;
  if (remote.startsWith('/') || remote.startsWith('./') || remote.startsWith('../') || remote.startsWith('~')) return true;
  // Windows absolute path like C:\... or C:/...
  if (/^[a-zA-Z]:[\\/]/.test(remote)) return true;
  return false;
}

export function resolveLocalRemoteRoot(remote) {
  let raw = remote.startsWith('local:') ? remote.slice('local:'.length) : remote;
  if (raw.startsWith('~')) {
    raw = path.join(os.homedir(), raw.slice(1));
  }
  return path.resolve(raw);
}

export function findRcloneBinary(configuredPath) {
  const candidates = [
    configuredPath,
    'rclone',
    path.join(os.homedir(), '.local', 'bin', 'rclone'),
    '/opt/homebrew/bin/rclone',
    '/usr/local/bin/rclone',
    '/usr/bin/rclone',
  ].filter(Boolean);

  for (const bin of candidates) {
    const res = spawnSync(bin, ['version'], { encoding: 'utf8', windowsHide: true });
    if (res.status === 0) {
      const firstLine = (res.stdout || '').split('\n')[0].trim();
      return { found: true, bin, version: firstLine };
    }
  }
  return { found: false, bin: null, version: null };
}

class LocalFsTransport {
  constructor(rootDir) {
    this.kind = 'local';
    this.rootDir = rootDir;
    this.remote = `local:${rootDir}`;
  }

  _full(relPath) {
    const norm = normalizeRelPath(relPath);
    if (!norm) return this.rootDir;
    return path.join(this.rootDir, ...norm.split('/'));
  }

  check() {
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.accessSync(this.rootDir, fs.constants.R_OK | fs.constants.W_OK);
    return { ok: true, kind: 'local', remote: this.remote, rootDir: this.rootDir };
  }

  mkdir(relDir) {
    fs.mkdirSync(this._full(relDir), { recursive: true });
  }

  exists(relPath) {
    return fs.existsSync(this._full(relPath));
  }

  listFiles(relDir) {
    const full = this._full(relDir);
    if (!fs.existsSync(full)) return [];
    const results = [];
    const entries = fs.readdirSync(full, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) results.push(entry.name);
    }
    return results.sort();
  }

  listDirs(relDir) {
    const full = this._full(relDir);
    if (!fs.existsSync(full)) return [];
    const results = [];
    const entries = fs.readdirSync(full, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) results.push(entry.name);
    }
    return results.sort();
  }

  listJson(relDir) {
    return this.listFiles(relDir).filter((name) => name.endsWith('.json'));
  }

  readText(relPath) {
    const full = this._full(relPath);
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full, 'utf8');
  }

  readJson(relPath) {
    const text = this.readText(relPath);
    if (text === null) return null;
    return JSON.parse(text);
  }

  async readJsonAsync(relPath) {
    return this.readJson(relPath);
  }

  async readAllJsonInDirAsync(relDir) {
    const out = new Map();
    const full = this._full(relDir);
    if (!fs.existsSync(full)) return out;
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const text = fs.readFileSync(path.join(full, entry.name), 'utf8');
        if (text.trim()) out.set(entry.name, JSON.parse(text));
      } catch {
        // skip unreadable/partial json
      }
    }
    return out;
  }

  writeJsonAtomic(relPath, obj) {
    const full = this._full(relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const tmp = `${full}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, full);
  }

  async writeJsonAtomicAsync(relPath, obj) {
    this.writeJsonAtomic(relPath, obj);
  }

  uploadFile(localPath, relPath) {
    const full = this._full(relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const tmp = `${full}.tmp.${process.pid}.${Date.now()}`;
    fs.copyFileSync(localPath, tmp);
    fs.renameSync(tmp, full);
  }

  async uploadFileAsync(localPath, relPath) {
    this.uploadFile(localPath, relPath);
  }

  downloadFile(relPath, localPath) {
    const full = this._full(relPath);
    if (!fs.existsSync(full)) {
      throw new Error(`Remote file not found: ${relPath}`);
    }
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    const tmp = `${localPath}.tmp.${process.pid}.${Date.now()}`;
    fs.copyFileSync(full, tmp);
    fs.renameSync(tmp, localPath);
  }

  async downloadFileAsync(relPath, localPath) {
    this.downloadFile(relPath, localPath);
  }

  deleteFile(relPath) {
    const full = this._full(relPath);
    if (fs.existsSync(full)) fs.unlinkSync(full);
  }

  async deleteFileAsync(relPath) {
    this.deleteFile(relPath);
  }

  deleteDir(relDir) {
    const full = this._full(relDir);
    if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true });
  }
}

class RcloneTransport {
  constructor(remote, opts = {}) {
    this.kind = 'rclone';
    this.remote = remote.replace(/\/+$/, '');
    this.rclonePath = opts.rclonePath || null;
    this.binInfo = null;
    this.retries = opts.retries ?? 3;
  }

  _bin() {
    if (!this.binInfo) {
      this.binInfo = findRcloneBinary(this.rclonePath);
    }
    if (!this.binInfo.found) {
      throw new Error('rclone binary not found. Install via `brew install rclone` (macOS) or `winget install Rclone.Rclone` (Windows), then run `rclone config`.');
    }
    return this.binInfo.bin;
  }

  _join(relPath) {
    const norm = normalizeRelPath(relPath);
    if (!norm) return this.remote;
    return this.remote.endsWith(':') ? `${this.remote}${norm}` : `${this.remote}/${norm}`;
  }

  _exec(args, opts = {}) {
    const bin = this._bin();
    const res = spawnSync(bin, args, {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      timeout: opts.timeoutMs ?? 180000,
    });
    if (res.status !== 0 && !opts.allowFailure) {
      throw new Error(`rclone ${args[0]} failed (${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
    }
    return res;
  }

  _execAsync(args, opts = {}) {
    const bin = this._bin();
    const timeoutMs = opts.timeoutMs ?? 180000;
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (stdout.length < 32 * 1024 * 1024) stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 4 * 1024 * 1024) stderr += chunk;
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        if (opts.allowFailure) resolve({ status: -1, stdout, stderr: err.message });
        else reject(err);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        const status = timedOut ? -1 : (code ?? -1);
        if (status !== 0 && !opts.allowFailure) {
          const detail = timedOut ? `timeout after ${timeoutMs}ms` : (stderr || stdout || '').trim();
          reject(new Error(`rclone ${args[0]} failed (${status}): ${detail}`));
          return;
        }
        resolve({ status, stdout, stderr });
      });
    });
  }

  check() {
    const bin = this._bin();
    this._exec(['lsd', this.remote, '--max-depth', '1'], { allowFailure: true, timeoutMs: 30000 });
    const remotePrefix = this.remote.split(':')[0] + ':';
    const remotesRes = this._exec(['listremotes'], { timeoutMs: 15000 });
    const remotes = (remotesRes.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
    const exists = remotes.includes(remotePrefix);
    return {
      ok: exists,
      kind: 'rclone',
      bin,
      version: this.binInfo.version,
      remote: this.remote,
      configuredRemote: exists,
      reason: exists ? null : `rclone remote "${remotePrefix}" is not configured. Run "rclone config".`,
    };
  }

  mkdir(relDir) {
    this._exec(['mkdir', this._join(relDir)]);
  }

  exists(relPath) {
    const res = this._exec(['lsjson', this._join(relPath), '--no-mimetype', '--no-modtime'], { allowFailure: true, timeoutMs: 30000 });
    if (res.status !== 0) return false;
    try {
      const arr = JSON.parse(res.stdout || '[]');
      return Array.isArray(arr) && arr.length > 0;
    } catch {
      return false;
    }
  }

  _listEntries(relDir) {
    const res = this._exec(
      ['lsjson', this._join(relDir), '--no-mimetype', '--no-modtime'],
      { allowFailure: true, timeoutMs: 60000 },
    );
    if (res.status !== 0) return [];
    try {
      const arr = JSON.parse(res.stdout || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  listFiles(relDir) {
    return this._listEntries(relDir).filter((e) => !e.IsDir).map((e) => e.Name).sort();
  }

  listDirs(relDir) {
    return this._listEntries(relDir).filter((e) => e.IsDir).map((e) => e.Name).sort();
  }

  listJson(relDir) {
    return this.listFiles(relDir).filter((name) => name.endsWith('.json'));
  }

  readText(relPath) {
    const res = this._exec(['cat', this._join(relPath)], { allowFailure: true, timeoutMs: 60000 });
    if (res.status !== 0) {
      const err = (res.stderr || '').toLowerCase();
      if (err.includes('not found') || err.includes("doesn't exist") || err.includes('directory not found') || err.includes('object not found')) {
        return null;
      }
      throw new Error(`rclone cat failed for ${relPath}: ${(res.stderr || '').trim()}`);
    }
    return res.stdout;
  }

  readJson(relPath) {
    const text = this.readText(relPath);
    if (text === null || !text.trim()) return null;
    return JSON.parse(text);
  }

  async readJsonAsync(relPath) {
    const res = await this._execAsync(['cat', this._join(relPath)], { allowFailure: true, timeoutMs: 60000 });
    if (res.status !== 0) {
      const err = (res.stderr || '').toLowerCase();
      if (err.includes('not found') || err.includes("doesn't exist") || err.includes('directory not found') || err.includes('object not found')) {
        return null;
      }
      throw new Error(`rclone cat failed for ${relPath}: ${(res.stderr || '').trim()}`);
    }
    if (!res.stdout.trim()) return null;
    return JSON.parse(res.stdout);
  }

  /**
   * Batch-downloads all *.json files in a remote directory with a single parallel `rclone copy`.
   * Cuts N cold-start API round-trips (e.g. 154x `rclone cat`) down to 1 call (~2-3s).
   */
  async readAllJsonInDirAsync(relDir) {
    const out = new Map();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rc-batch-'));
    try {
      const res = await this._execAsync([
        'copy',
        this._join(relDir),
        tmpDir,
        '--include', '*.json',
        '--max-depth', '1',
        '--transfers', '16',
        '--checkers', '16',
        '--fast-list',
        '--retries', String(this.retries),
        '--low-level-retries', '5',
      ], { allowFailure: true, timeoutMs: 180000 });
      if (res.status !== 0) {
        const err = (res.stderr || '').toLowerCase();
        if (err.includes('not found') || err.includes("doesn't exist") || err.includes('directory not found')) {
          return out;
        }
        throw new Error(`rclone copy batch failed for ${relDir}: ${(res.stderr || res.stdout || '').trim()}`);
      }
      for (const entry of fs.readdirSync(tmpDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        try {
          const text = fs.readFileSync(path.join(tmpDir, entry.name), 'utf8');
          if (text.trim()) out.set(entry.name, JSON.parse(text));
        } catch {
          // skip unreadable/partial json
        }
      }
      return out;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  writeJsonAtomic(relPath, obj) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rc-json-'));
    const tmpFile = path.join(tmpDir, path.basename(relPath));
    try {
      fs.writeFileSync(tmpFile, JSON.stringify(obj, null, 2), 'utf8');
      this.uploadFile(tmpFile, relPath);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  async writeJsonAtomicAsync(relPath, obj) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rc-json-'));
    const tmpFile = path.join(tmpDir, path.basename(relPath));
    try {
      fs.writeFileSync(tmpFile, JSON.stringify(obj, null, 2), 'utf8');
      await this.uploadFileAsync(tmpFile, relPath);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  uploadFile(localPath, relPath) {
    this._exec([
      'copyto',
      localPath,
      this._join(relPath),
      '--retries', String(this.retries),
      '--low-level-retries', '5',
      '--no-check-dest',
    ], { timeoutMs: 600000 });
  }

  async uploadFileAsync(localPath, relPath) {
    await this._execAsync([
      'copyto',
      localPath,
      this._join(relPath),
      '--retries', String(this.retries),
      '--low-level-retries', '5',
      '--no-check-dest',
    ], { timeoutMs: 600000 });
  }

  downloadFile(relPath, localPath) {
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    const tmp = `${localPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      this._exec([
        'copyto',
        this._join(relPath),
        tmp,
        '--retries', String(this.retries),
        '--low-level-retries', '5',
      ], { timeoutMs: 600000 });
      fs.renameSync(tmp, localPath);
    } catch (err) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }

  async downloadFileAsync(relPath, localPath) {
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    const tmp = `${localPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      await this._execAsync([
        'copyto',
        this._join(relPath),
        tmp,
        '--retries', String(this.retries),
        '--low-level-retries', '5',
      ], { timeoutMs: 600000 });
      fs.renameSync(tmp, localPath);
    } catch (err) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }

  deleteFile(relPath) {
    this._exec(['deletefile', this._join(relPath)], { allowFailure: true, timeoutMs: 60000 });
  }

  async deleteFileAsync(relPath) {
    await this._execAsync(['deletefile', this._join(relPath)], { allowFailure: true, timeoutMs: 60000 });
  }

  deleteDir(relDir) {
    this._exec(['purge', this._join(relDir)], { allowFailure: true, timeoutMs: 120000 });
  }
}

export function createTransport(remote, opts = {}) {
  if (!remote || typeof remote !== 'string') {
    throw new Error('Remote path is not configured. Run `init --remote <gdrive:AGY-Chat-... or local:/path>` first.');
  }
  if (isLocalRemoteSpec(remote)) {
    return new LocalFsTransport(resolveLocalRemoteRoot(remote));
  }
  return new RcloneTransport(remote, opts);
}
