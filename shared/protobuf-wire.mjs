/**
 * Lossless protobuf wire-format decoder/encoder with BigInt varint support.
 * Preserves unknown fields and field ordering byte-for-byte.
 */

export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_LEN = 2;
export const WIRE_FIXED32 = 5;

export function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
    if (shift > 70n) {
      throw new Error(`Invalid protobuf varint at offset ${offset}: too long`);
    }
  }
  throw new Error(`Truncated protobuf varint at offset ${offset}`);
}

export function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n) {
    v = BigInt.asUintN(64, v);
  }
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

/**
 * Decodes a protobuf message buffer into an ordered list of wire fields.
 * Each field:
 *  - { fieldNumber, wireType: 0, value: bigint }
 *  - { fieldNumber, wireType: 1, value: Buffer (8 bytes) }
 *  - { fieldNumber, wireType: 2, value: Buffer }
 *  - { fieldNumber, wireType: 5, value: Buffer (4 bytes) }
 */
export function decodeFields(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const fields = [];
  let offset = 0;
  while (offset < data.length) {
    const tagRes = readVarint(data, offset);
    offset = tagRes.nextOffset;
    const tag = tagRes.value;
    const wireType = Number(tag & 0x7n);
    const fieldNumber = Number(tag >> 3n);
    if (fieldNumber <= 0) {
      throw new Error(`Invalid protobuf field number ${fieldNumber} at offset ${offset}`);
    }
    if (wireType === WIRE_VARINT) {
      const valRes = readVarint(data, offset);
      offset = valRes.nextOffset;
      fields.push({ fieldNumber, wireType, value: valRes.value });
    } else if (wireType === WIRE_FIXED64) {
      if (offset + 8 > data.length) {
        throw new Error(`Truncated fixed64 field ${fieldNumber} at offset ${offset}`);
      }
      fields.push({ fieldNumber, wireType, value: Buffer.from(data.subarray(offset, offset + 8)) });
      offset += 8;
    } else if (wireType === WIRE_LEN) {
      const lenRes = readVarint(data, offset);
      offset = lenRes.nextOffset;
      const len = Number(lenRes.value);
      if (!Number.isSafeInteger(len) || len < 0 || offset + len > data.length) {
        throw new Error(`Invalid length-delimited field ${fieldNumber} length ${lenRes.value} at offset ${offset}`);
      }
      fields.push({ fieldNumber, wireType, value: Buffer.from(data.subarray(offset, offset + len)) });
      offset += len;
    } else if (wireType === WIRE_FIXED32) {
      if (offset + 4 > data.length) {
        throw new Error(`Truncated fixed32 field ${fieldNumber} at offset ${offset}`);
      }
      fields.push({ fieldNumber, wireType, value: Buffer.from(data.subarray(offset, offset + 4)) });
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType} for field ${fieldNumber} at offset ${offset}`);
    }
  }
  return fields;
}

export function encodeFields(fields) {
  const chunks = [];
  for (const field of fields) {
    const tag = (BigInt(field.fieldNumber) << 3n) | BigInt(field.wireType);
    chunks.push(encodeVarint(tag));
    if (field.wireType === WIRE_VARINT) {
      chunks.push(encodeVarint(field.value));
    } else if (field.wireType === WIRE_FIXED64) {
      if (field.value.length !== 8) {
        throw new Error(`fixed64 field ${field.fieldNumber} must be 8 bytes`);
      }
      chunks.push(field.value);
    } else if (field.wireType === WIRE_LEN) {
      const payload = Buffer.isBuffer(field.value) ? field.value : Buffer.from(field.value);
      chunks.push(encodeVarint(payload.length));
      chunks.push(payload);
    } else if (field.wireType === WIRE_FIXED32) {
      if (field.value.length !== 4) {
        throw new Error(`fixed32 field ${field.fieldNumber} must be 4 bytes`);
      }
      chunks.push(field.value);
    } else {
      throw new Error(`Unsupported protobuf wire type ${field.wireType}`);
    }
  }
  return Buffer.concat(chunks);
}

function utf8Field(fieldNumber, str) {
  return { fieldNumber, wireType: WIRE_LEN, value: Buffer.from(String(str), 'utf8') };
}

function upsertFirstLenField(fields, fieldNumber, str) {
  let replaced = false;
  const out = fields.map((f) => {
    if (!replaced && f.fieldNumber === fieldNumber && f.wireType === WIRE_LEN) {
      replaced = true;
      return utf8Field(fieldNumber, str);
    }
    return f;
  });
  if (!replaced) {
    out.push(utf8Field(fieldNumber, str));
  }
  return out;
}

function rewriteNestedUriField(buf, uriRewriter) {
  if (!uriRewriter) return buf;
  const sub = decodeFields(buf);
  let changed = false;
  const updated = sub.map((sf) => {
    if (sf.fieldNumber === 1 && sf.wireType === WIRE_LEN) {
      const orig = sf.value.toString('utf8');
      const next = uriRewriter(orig);
      if (typeof next === 'string' && next !== orig) {
        changed = true;
        return utf8Field(1, next);
      }
    }
    return sf;
  });
  return changed ? encodeFields(updated) : buf;
}

/**
 * Rewrites trajectory_metadata_blob protobuf:
 *  - field 1 (repeated msg): { field 1: workspace_uri_str, ... }
 *  - field 6 (str): cascade_id / conversation_id
 *  - field 7 (repeated str): workspace URI strings
 *  - field 18 (str): project_id
 */
export function rewriteTrajectoryMetadata(buf, opts = {}) {
  if (!buf || buf.length === 0) return buf;
  const { conversationId, uriRewriter, projectId, projectIdRewriter } = opts;
  const fields = decodeFields(buf);
  let changed = false;
  let sawField6 = false;
  let sawField18 = false;

  const out = fields.map((f) => {
    if (f.fieldNumber === 1 && f.wireType === WIRE_LEN && uriRewriter) {
      const next = rewriteNestedUriField(f.value, uriRewriter);
      if (next !== f.value) {
        changed = true;
        return { ...f, value: next };
      }
    } else if (f.fieldNumber === 6 && f.wireType === WIRE_LEN && conversationId !== undefined) {
      sawField6 = true;
      const orig = f.value.toString('utf8');
      if (orig !== conversationId) {
        changed = true;
        return utf8Field(6, conversationId);
      }
    } else if (f.fieldNumber === 7 && f.wireType === WIRE_LEN && uriRewriter) {
      const orig = f.value.toString('utf8');
      const next = uriRewriter(orig);
      if (typeof next === 'string' && next !== orig) {
        changed = true;
        return utf8Field(7, next);
      }
    } else if (f.fieldNumber === 18 && f.wireType === WIRE_LEN && (projectId !== undefined || projectIdRewriter)) {
      sawField18 = true;
      const orig = f.value.toString('utf8');
      const next = projectId !== undefined ? projectId : projectIdRewriter(orig);
      if (typeof next === 'string' && next !== orig) {
        changed = true;
        return utf8Field(18, next);
      }
    }
    return f;
  });

  if (conversationId !== undefined && !sawField6) {
    out.push(utf8Field(6, conversationId));
    changed = true;
  }
  if (projectId !== undefined && projectId !== '' && !sawField18) {
    out.push(utf8Field(18, projectId));
    changed = true;
  }

  return changed ? encodeFields(out) : Buffer.from(buf);
}

/**
 * Rewrites raw_summary protobuf (used in conversation_summaries.raw_summary and agyhub_summaries_proto.pb):
 *  - field 1 (str): title
 *  - field 2 (varint): step_count
 *  - field 4 (str): trajectory_id
 *  - field 9 (repeated msg): { field 1: workspace_uri_str, ... }
 *  - field 15 (msg): annotations { field 1: title, field 7: last_user_view_time, ... }
 *  - field 17 (msg): embedded trajectory_metadata
 */
export function rewriteRawSummary(buf, opts = {}) {
  if (!buf || buf.length === 0) return buf;
  const { title, stepCount, trajectoryId, conversationId, uriRewriter, projectId, projectIdRewriter } = opts;
  const fields = decodeFields(buf);
  let changed = false;
  let sawTitle = false;
  let sawStepCount = false;
  let sawTrajectoryId = false;
  let sawAnnotations = false;

  const out = fields.map((f) => {
    if (f.fieldNumber === 1 && f.wireType === WIRE_LEN && title !== undefined) {
      sawTitle = true;
      const orig = f.value.toString('utf8');
      if (orig !== title) {
        changed = true;
        return utf8Field(1, title);
      }
    } else if (f.fieldNumber === 2 && f.wireType === WIRE_VARINT && stepCount !== undefined) {
      sawStepCount = true;
      const next = BigInt(stepCount);
      if (f.value !== next) {
        changed = true;
        return { ...f, value: next };
      }
    } else if (f.fieldNumber === 4 && f.wireType === WIRE_LEN && trajectoryId !== undefined) {
      sawTrajectoryId = true;
      const orig = f.value.toString('utf8');
      if (orig !== trajectoryId) {
        changed = true;
        return utf8Field(4, trajectoryId);
      }
    } else if (f.fieldNumber === 9 && f.wireType === WIRE_LEN && uriRewriter) {
      const next = rewriteNestedUriField(f.value, uriRewriter);
      if (next !== f.value) {
        changed = true;
        return { ...f, value: next };
      }
    } else if (f.fieldNumber === 15 && f.wireType === WIRE_LEN && title !== undefined) {
      sawAnnotations = true;
      const sub = decodeFields(f.value);
      const updated = upsertFirstLenField(sub, 1, title);
      const nextBuf = encodeFields(updated);
      if (!nextBuf.equals(f.value)) {
        changed = true;
        return { ...f, value: nextBuf };
      }
    } else if (
      f.fieldNumber === 17 &&
      f.wireType === WIRE_LEN &&
      (conversationId !== undefined || uriRewriter || projectId !== undefined || projectIdRewriter)
    ) {
      const nextBuf = rewriteTrajectoryMetadata(f.value, {
        conversationId,
        uriRewriter,
        projectId,
        projectIdRewriter,
      });
      if (!nextBuf.equals(f.value)) {
        changed = true;
        return { ...f, value: nextBuf };
      }
    }
    return f;
  });

  if (title !== undefined && !sawTitle) {
    out.push(utf8Field(1, title));
    changed = true;
  }
  if (stepCount !== undefined && !sawStepCount) {
    out.push({ fieldNumber: 2, wireType: WIRE_VARINT, value: BigInt(stepCount) });
    changed = true;
  }
  if (trajectoryId !== undefined && !sawTrajectoryId) {
    out.push(utf8Field(4, trajectoryId));
    changed = true;
  }
  if (title !== undefined && !sawAnnotations) {
    out.push({ fieldNumber: 15, wireType: WIRE_LEN, value: encodeFields([utf8Field(1, title)]) });
    changed = true;
  }

  return changed ? encodeFields(out) : Buffer.from(buf);
}

/**
 * Decodes agyhub_summaries_proto.pb (map<string, bytes> encoded as repeated field 1 entries).
 * Returns { entries: Map<string, Buffer>, extraFields: Array } so unknown top-level fields survive round-trip.
 */
export function parseAgyhubSummaries(buf) {
  const entries = new Map();
  const order = [];
  const extraFields = [];
  if (!buf || buf.length === 0) {
    return { entries, order, extraFields };
  }
  const fields = decodeFields(buf);
  for (const f of fields) {
    if (f.fieldNumber === 1 && f.wireType === WIRE_LEN) {
      const sub = decodeFields(f.value);
      let key = null;
      let val = Buffer.alloc(0);
      for (const sf of sub) {
        if (sf.fieldNumber === 1 && sf.wireType === WIRE_LEN) {
          key = sf.value.toString('utf8');
        } else if (sf.fieldNumber === 2 && sf.wireType === WIRE_LEN) {
          val = sf.value;
        }
      }
      if (key !== null) {
        if (!entries.has(key)) order.push(key);
        entries.set(key, val);
        continue;
      }
    }
    extraFields.push(f);
  }
  return { entries, order, extraFields };
}

/**
 * Encodes agyhub_summaries_proto.pb back to bytes.
 * Accepts either a Map<string, Buffer> or the { entries, order, extraFields } object from parseAgyhubSummaries.
 */
export function encodeAgyhubSummaries(input) {
  const isParsed = input && input.entries instanceof Map;
  const entries = isParsed ? input.entries : input;
  const order = isParsed ? input.order : [...entries.keys()];
  const extraFields = isParsed ? input.extraFields : [];

  const fields = [];
  const emitted = new Set();

  const pushEntry = (cid, rawBytes) => {
    const valBuf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
    const entryBuf = encodeFields([
      utf8Field(1, cid),
      { fieldNumber: 2, wireType: WIRE_LEN, value: valBuf },
    ]);
    fields.push({ fieldNumber: 1, wireType: WIRE_LEN, value: entryBuf });
  };

  for (const cid of order) {
    if (entries.has(cid) && !emitted.has(cid)) {
      pushEntry(cid, entries.get(cid));
      emitted.add(cid);
    }
  }
  for (const [cid, rawBytes] of entries.entries()) {
    if (!emitted.has(cid)) {
      pushEntry(cid, rawBytes);
    }
  }
  for (const extra of extraFields) {
    fields.push(extra);
  }
  return encodeFields(fields);
}

/**
 * Helper to extract workspace URI strings from a raw_summary or trajectory_metadata_blob.
 */
export function extractMetadataInfo(trajectoryMetaBuf) {
  const uris = [];
  let conversationId = '';
  let projectId = '';
  if (!trajectoryMetaBuf || trajectoryMetaBuf.length === 0) {
    return { uris, conversationId, projectId };
  }
  const fields = decodeFields(trajectoryMetaBuf);
  for (const f of fields) {
    if (f.fieldNumber === 6 && f.wireType === WIRE_LEN) {
      conversationId = f.value.toString('utf8');
    } else if (f.fieldNumber === 7 && f.wireType === WIRE_LEN) {
      uris.push(f.value.toString('utf8'));
    } else if (f.fieldNumber === 18 && f.wireType === WIRE_LEN) {
      projectId = f.value.toString('utf8');
    }
  }
  return { uris, conversationId, projectId };
}
