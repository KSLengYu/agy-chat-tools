import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const BLOCK_SIZE = 512;

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('error', reject);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

export function sha256FileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read === 0) break;
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function normalizeArchiveName(rawName) {
  const name = String(rawName).replace(/\\/g, '/').replace(/^\/+/, '');
  if (!name || name === '.' || name === '..') {
    throw new Error(`Invalid archive entry name: ${rawName}`);
  }
  const parts = name.split('/');
  if (parts.some((p) => p === '..' || p === '' || p.includes('\0'))) {
    throw new Error(`Unsafe archive entry name: ${rawName}`);
  }
  if (/^[a-zA-Z]:/.test(name)) {
    throw new Error(`Drive-letter path not allowed in archive: ${rawName}`);
  }
  return name;
}

function writeOctal(buf, offset, length, value) {
  const str = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0');
  if (str.length > length - 1) {
    throw new Error(`Value ${value} overflows tar octal field of length ${length}`);
  }
  buf.write(str, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function finalizeHeaderChecksum(header) {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) sum += header[i];
  const chk = sum.toString(8).padStart(6, '0');
  header.write(chk, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
}

function buildPaxRecord(key, value) {
  const content = `${key}=${value}\n`;
  const contentBytes = Buffer.byteLength(content, 'utf8');
  let len = contentBytes + 2; // digits + space
  while (true) {
    const next = Buffer.byteLength(`${len} ${content}`, 'utf8');
    if (next === len) break;
    len = next;
  }
  return Buffer.from(`${len} ${content}`, 'utf8');
}

function buildUstarHeader(name, size, mode = 0o644, mtime = 0, typeflag = '0') {
  const header = Buffer.alloc(BLOCK_SIZE, 0);
  const nameBuf = Buffer.from(name, 'ascii');
  if (nameBuf.length <= 100) {
    nameBuf.copy(header, 0);
  } else {
    nameBuf.subarray(0, 100).copy(header, 0);
  }
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtime);
  header[156] = typeflag.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  finalizeHeaderChecksum(header);
  return header;
}

function padToBlock(size) {
  const rem = size % BLOCK_SIZE;
  return rem === 0 ? 0 : BLOCK_SIZE - rem;
}

function isPureAscii(str) {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/**
 * Creates a deterministic POSIX USTAR + PAX .tar.gz archive.
 * Each entry: { name: string, data?: Buffer|string, filePath?: string, mode?: number, mtime?: number }
 * Uses fixed mtime=0 by default for reproducible bundles.
 */
export function createTarGz(entries, destPath, opts = {}) {
  const fixedMtime = opts.mtime ?? 0;
  const gzipLevel = opts.level ?? 6;
  const normalized = entries
    .map((e) => ({ ...e, name: normalizeArchiveName(e.name) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const chunks = [];
  for (let i = 0; i < normalized.length; i++) {
    const entry = normalized[i];
    let payload;
    if (entry.data !== undefined) {
      payload = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    } else if (entry.filePath) {
      payload = fs.readFileSync(entry.filePath);
    } else {
      throw new Error(`Archive entry ${entry.name} needs data or filePath`);
    }

    const nameByteLen = Buffer.byteLength(entry.name, 'utf8');
    const needsPax = !isPureAscii(entry.name) || nameByteLen > 100 || payload.length >= 0o77777777777;
    if (needsPax) {
      const records = [buildPaxRecord('path', entry.name)];
      if (payload.length >= 0o77777777777) {
        records.push(buildPaxRecord('size', String(payload.length)));
      }
      const paxData = Buffer.concat(records);
      const paxHeader = buildUstarHeader(`PaxHeaders.0/entry_${i}`, paxData.length, 0o644, fixedMtime, 'x');
      chunks.push(paxHeader, paxData);
      const paxPad = padToBlock(paxData.length);
      if (paxPad > 0) chunks.push(Buffer.alloc(paxPad, 0));
    }

    const fallbackName = needsPax ? `pax_entry_${i}` : entry.name;
    const header = buildUstarHeader(
      fallbackName,
      payload.length >= 0o77777777777 ? 0 : payload.length,
      entry.mode ?? 0o644,
      entry.mtime ?? fixedMtime,
      '0',
    );
    chunks.push(header, payload);
    const pad = padToBlock(payload.length);
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }

  // Two zero 512-byte EOF blocks
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2, 0));

  const tarBuf = Buffer.concat(chunks);
  const gzBuf = zlib.gzipSync(tarBuf, { level: gzipLevel });
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, gzBuf);
  fs.renameSync(tmpPath, destPath);
  return { sizeBytes: gzBuf.length, sha256: sha256Buffer(gzBuf), entryCount: normalized.length };
}

function readTarString(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop++;
  return buf.subarray(start, stop).toString('utf8');
}

function parseTarOctal(buf, start, end) {
  const s = readTarString(buf, start, end).trim();
  if (!s) return 0;
  return parseInt(s, 8);
}

function parsePaxHeaders(paxBuf) {
  const out = {};
  let offset = 0;
  while (offset < paxBuf.length) {
    const spaceIdx = paxBuf.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const len = parseInt(paxBuf.subarray(offset, spaceIdx).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || offset + len > paxBuf.length) {
      throw new Error('Malformed PAX extended header record');
    }
    const line = paxBuf.subarray(spaceIdx + 1, offset + len - 1).toString('utf8');
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0) {
      out[line.slice(0, eqIdx)] = line.slice(eqIdx + 1);
    }
    offset += len;
  }
  return out;
}

/**
 * Extracts a .tar.gz archive into destDir with strict Zip-Slip validation.
 * Returns array of extracted relative entry names.
 */
export function extractTarGz(archivePath, destDir) {
  const gzBuf = fs.readFileSync(archivePath);
  const tarBuf = zlib.gunzipSync(gzBuf);
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  const extracted = [];
  let offset = 0;
  let pendingPax = {};

  while (offset + BLOCK_SIZE <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;

    // EOF check (all zero block)
    let allZero = true;
    for (let i = 0; i < BLOCK_SIZE; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 500);
    const typeflag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const octalSize = parseTarOctal(header, 124, 136);
    const size = pendingPax.size !== undefined ? Number(pendingPax.size) : octalSize;
    const mode = parseTarOctal(header, 100, 108) || 0o644;

    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tarBuf.length) {
      throw new Error(`Invalid tar entry size ${size} for ${rawName}`);
    }

    const content = tarBuf.subarray(offset, offset + size);
    offset += size + padToBlock(size);

    if (typeflag === 'x') {
      pendingPax = { ...pendingPax, ...parsePaxHeaders(content) };
      continue;
    }

    const entryRawName = pendingPax.path || (prefix ? `${prefix}/${rawName}` : rawName);
    pendingPax = {};

    if (typeflag === '5') {
      const safeRel = normalizeArchiveName(entryRawName.replace(/\/+$/, ''));
      const outPath = path.resolve(resolvedDest, safeRel);
      if (outPath !== resolvedDest && !outPath.startsWith(resolvedDest + path.sep)) {
        throw new Error(`Zip-Slip blocked for directory: ${entryRawName}`);
      }
      fs.mkdirSync(outPath, { recursive: true });
      continue;
    }

    if (typeflag !== '0') {
      continue; // Skip symlinks/special entries for safety
    }

    const safeRel = normalizeArchiveName(entryRawName);
    const outPath = path.resolve(resolvedDest, safeRel);
    if (outPath !== resolvedDest && !outPath.startsWith(resolvedDest + path.sep)) {
      throw new Error(`Zip-Slip blocked for file: ${entryRawName}`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, content);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(outPath, mode & 0o755 || 0o644);
      } catch {
        // Ignore chmod errors on restricted filesystems
      }
    }
    extracted.push(safeRel);
  }

  return extracted;
}

async function writeChunkWithDrain(writable, chunk) {
  if (!chunk || chunk.length === 0) return;
  if (!writable.write(chunk)) {
    await once(writable, 'drain');
  }
}

async function closeWriteStream(stream) {
  await new Promise((resolve, reject) => {
    stream.once('error', reject);
    stream.end(() => resolve());
  });
}

/**
 * Streams a deterministic POSIX USTAR + PAX .tar.gz archive to destPath
 * with bounded memory usage (suitable for 300MB+ conversation databases).
 */
export async function createTarGzStream(entries, destPath, opts = {}) {
  const fixedMtime = opts.mtime ?? 0;
  const gzipLevel = opts.level ?? 6;
  const normalized = entries
    .map((e) => ({ ...e, name: normalizeArchiveName(e.name) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  const hash = crypto.createHash('sha256');
  let sizeBytes = 0;

  const pass = new PassThrough({ highWaterMark: 256 * 1024 });
  const gzip = zlib.createGzip({ level: gzipLevel, chunkSize: 64 * 1024 });
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      sizeBytes += chunk.length;
      cb(null, chunk);
    },
  });
  const out = fs.createWriteStream(tmpPath, { highWaterMark: 256 * 1024 });
  const pipePromise = pipeline(pass, gzip, meter, out);

  try {
    for (let i = 0; i < normalized.length; i++) {
      const entry = normalized[i];
      let inlinePayload = null;
      let expectedSize = 0;

      if (entry.data !== undefined) {
        inlinePayload = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
        expectedSize = inlinePayload.length;
      } else if (entry.filePath) {
        expectedSize = fs.statSync(entry.filePath).size;
      } else {
        throw new Error(`Archive entry ${entry.name} needs data or filePath`);
      }

      const nameByteLen = Buffer.byteLength(entry.name, 'utf8');
      const needsPax = !isPureAscii(entry.name) || nameByteLen > 100 || expectedSize >= 0o77777777777;
      if (needsPax) {
        const records = [buildPaxRecord('path', entry.name)];
        if (expectedSize >= 0o77777777777) {
          records.push(buildPaxRecord('size', String(expectedSize)));
        }
        const paxData = Buffer.concat(records);
        const paxHeader = buildUstarHeader(`PaxHeaders.0/entry_${i}`, paxData.length, 0o644, fixedMtime, 'x');
        await writeChunkWithDrain(pass, paxHeader);
        await writeChunkWithDrain(pass, paxData);
        const paxPad = padToBlock(paxData.length);
        if (paxPad > 0) await writeChunkWithDrain(pass, Buffer.alloc(paxPad, 0));
      }

      const fallbackName = needsPax ? `pax_entry_${i}` : entry.name;
      const header = buildUstarHeader(
        fallbackName,
        expectedSize >= 0o77777777777 ? 0 : expectedSize,
        entry.mode ?? 0o644,
        entry.mtime ?? fixedMtime,
        '0',
      );
      await writeChunkWithDrain(pass, header);

      if (inlinePayload !== null) {
        await writeChunkWithDrain(pass, inlinePayload);
      } else {
        let writtenBytes = 0;
        const rs = fs.createReadStream(entry.filePath, { highWaterMark: 256 * 1024 });
        try {
          for await (const chunk of rs) {
            writtenBytes += chunk.length;
            if (writtenBytes > expectedSize) {
              throw new Error(`Archive entry ${entry.name} grew while packing (${writtenBytes} > ${expectedSize})`);
            }
            await writeChunkWithDrain(pass, chunk);
          }
        } finally {
          rs.destroy();
        }
        if (writtenBytes !== expectedSize) {
          throw new Error(`Archive entry ${entry.name} size changed while packing (${writtenBytes} !== ${expectedSize})`);
        }
      }

      const pad = padToBlock(expectedSize);
      if (pad > 0) await writeChunkWithDrain(pass, Buffer.alloc(pad, 0));
    }

    // Two zero 512-byte EOF blocks
    await writeChunkWithDrain(pass, Buffer.alloc(BLOCK_SIZE * 2, 0));
    pass.end();
    await pipePromise;
    fs.renameSync(tmpPath, destPath);
    return { sizeBytes, sha256: hash.digest('hex'), entryCount: normalized.length };
  } catch (err) {
    pass.destroy(err);
    await pipePromise.catch(() => {});
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Streams a .tar.gz archive into destDir with bounded memory usage and strict Zip-Slip validation.
 * Optional opts.filter(normalizedRelPath) skips non-matching entries without buffering or writing them.
 */
export async function extractTarGzStream(archivePath, destDir, opts = {}) {
  const filter = typeof opts.filter === 'function' ? opts.filter : null;
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  const rs = fs.createReadStream(archivePath, { highWaterMark: 256 * 1024 });
  const gunzip = zlib.createGunzip({ chunkSize: 64 * 1024 });
  rs.on('error', (err) => gunzip.destroy(err));
  rs.pipe(gunzip);

  const extracted = [];
  let pendingPax = {};
  let mode = 'HEADER';
  const headerBuf = Buffer.allocUnsafe(BLOCK_SIZE);
  let headerFill = 0;
  let remaining = 0;
  let padRemaining = 0;
  let paxChunks = [];
  let paxBytes = 0;
  let currentFileStream = null;
  let currentFilePath = null;
  let currentFileMode = 0o644;
  let currentSafeRel = null;
  let hitEof = false;

  const MAX_PAX_BYTES = 1024 * 1024;

  const finishEntryData = async () => {
    if (mode === 'PAX_DATA') {
      pendingPax = { ...pendingPax, ...parsePaxHeaders(Buffer.concat(paxChunks, paxBytes)) };
      paxChunks = [];
      paxBytes = 0;
    } else if (mode === 'FILE_DATA' && currentFileStream) {
      const ws = currentFileStream;
      const outPath = currentFilePath;
      const fileMode = currentFileMode;
      const rel = currentSafeRel;
      currentFileStream = null;
      currentFilePath = null;
      currentSafeRel = null;
      await closeWriteStream(ws);
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(outPath, fileMode & 0o755 || 0o644);
        } catch {
          // Ignore chmod errors on restricted filesystems
        }
      }
      extracted.push(rel);
    }

    if (padRemaining > 0) {
      mode = 'PAD';
    } else {
      mode = 'HEADER';
      headerFill = 0;
    }
  };

  try {
    for await (const chunk of gunzip) {
      let pos = 0;
      while (pos < chunk.length && !hitEof) {
        if (mode === 'HEADER') {
          const need = BLOCK_SIZE - headerFill;
          const take = Math.min(need, chunk.length - pos);
          chunk.copy(headerBuf, headerFill, pos, pos + take);
          headerFill += take;
          pos += take;
          if (headerFill < BLOCK_SIZE) continue;
          headerFill = 0;

          let allZero = true;
          for (let i = 0; i < BLOCK_SIZE; i++) {
            if (headerBuf[i] !== 0) {
              allZero = false;
              break;
            }
          }
          if (allZero) {
            hitEof = true;
            break;
          }

          const rawName = readTarString(headerBuf, 0, 100);
          const prefix = readTarString(headerBuf, 345, 500);
          const typeflag = headerBuf[156] === 0 ? '0' : String.fromCharCode(headerBuf[156]);
          const octalSize = parseTarOctal(headerBuf, 124, 136);
          const size = pendingPax.size !== undefined ? Number(pendingPax.size) : octalSize;
          const entryMode = parseTarOctal(headerBuf, 100, 108) || 0o644;

          if (!Number.isSafeInteger(size) || size < 0) {
            throw new Error(`Invalid tar entry size ${size} for ${rawName}`);
          }

          remaining = size;
          padRemaining = padToBlock(size);

          if (typeflag === 'x') {
            if (size > MAX_PAX_BYTES) {
              throw new Error(`PAX header too large (${size} bytes)`);
            }
            paxChunks = [];
            paxBytes = 0;
            mode = size > 0 ? 'PAX_DATA' : (padRemaining > 0 ? 'PAD' : 'HEADER');
            continue;
          }

          const entryRawName = pendingPax.path || (prefix ? `${prefix}/${rawName}` : rawName);
          pendingPax = {};

          if (typeflag === '5') {
            const safeRel = normalizeArchiveName(entryRawName.replace(/\/+$/, ''));
            const outPath = path.resolve(resolvedDest, safeRel);
            if (outPath !== resolvedDest && !outPath.startsWith(resolvedDest + path.sep)) {
              throw new Error(`Zip-Slip blocked for directory: ${entryRawName}`);
            }
            if (!filter || filter(safeRel)) {
              fs.mkdirSync(outPath, { recursive: true });
            }
            mode = remaining > 0 ? 'SKIP_DATA' : (padRemaining > 0 ? 'PAD' : 'HEADER');
            continue;
          }

          if (typeflag !== '0') {
            mode = remaining > 0 ? 'SKIP_DATA' : (padRemaining > 0 ? 'PAD' : 'HEADER');
            continue;
          }

          const safeRel = normalizeArchiveName(entryRawName);
          if (filter && !filter(safeRel)) {
            mode = remaining > 0 ? 'SKIP_DATA' : (padRemaining > 0 ? 'PAD' : 'HEADER');
            continue;
          }

          const outPath = path.resolve(resolvedDest, safeRel);
          if (outPath !== resolvedDest && !outPath.startsWith(resolvedDest + path.sep)) {
            throw new Error(`Zip-Slip blocked for file: ${entryRawName}`);
          }
          fs.mkdirSync(path.dirname(outPath), { recursive: true });

          if (size === 0) {
            fs.writeFileSync(outPath, Buffer.alloc(0));
            if (process.platform !== 'win32') {
              try { fs.chmodSync(outPath, entryMode & 0o755 || 0o644); } catch { /* ignore */ }
            }
            extracted.push(safeRel);
            mode = padRemaining > 0 ? 'PAD' : 'HEADER';
          } else {
            currentFileStream = fs.createWriteStream(outPath, { highWaterMark: 256 * 1024 });
            currentFilePath = outPath;
            currentFileMode = entryMode;
            currentSafeRel = safeRel;
            mode = 'FILE_DATA';
          }
        } else if (mode === 'PAX_DATA') {
          const take = Math.min(remaining, chunk.length - pos);
          const slice = chunk.subarray(pos, pos + take);
          paxChunks.push(Buffer.from(slice));
          paxBytes += take;
          pos += take;
          remaining -= take;
          if (remaining === 0) await finishEntryData();
        } else if (mode === 'FILE_DATA') {
          const take = Math.min(remaining, chunk.length - pos);
          await writeChunkWithDrain(currentFileStream, chunk.subarray(pos, pos + take));
          pos += take;
          remaining -= take;
          if (remaining === 0) await finishEntryData();
        } else if (mode === 'SKIP_DATA') {
          const take = Math.min(remaining, chunk.length - pos);
          pos += take;
          remaining -= take;
          if (remaining === 0) await finishEntryData();
        } else if (mode === 'PAD') {
          const take = Math.min(padRemaining, chunk.length - pos);
          pos += take;
          padRemaining -= take;
          if (padRemaining === 0) {
            mode = 'HEADER';
            headerFill = 0;
          }
        }
      }
      if (hitEof) break;
    }

    if (!hitEof && (mode !== 'HEADER' || headerFill !== 0)) {
      throw new Error(`Truncated tar archive: ${archivePath}`);
    }
    return extracted;
  } finally {
    if (currentFileStream) {
      currentFileStream.destroy();
      currentFileStream = null;
    }
    rs.destroy();
    gunzip.destroy();
  }
}
