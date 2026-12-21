/**
 * Clean-room zero-dependency Protobuf binary wire-format reader for Context Monitor.
 *
 * Used exclusively for strictly read-only inspection of Antigravity's local SQLite
 * telemetry blobs (`steps.metadata` and `gen_metadata.data`). Bounds-checks every
 * read so truncated or unexpected blobs never throw uncaught exceptions.
 */

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Coerce a SQLite BLOB (Buffer, Uint8Array, ArrayBuffer, or TypedArray view) into Uint8Array.
 * @param {unknown} raw
 * @returns {Uint8Array | null}
 */
export function asByteView(raw) {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  return null;
}

/**
 * Read a base-128 varint as a BigInt, advancing `cursor.pos`.
 * Caps at 10 bytes (64-bit protobuf varint maximum).
 * @param {Uint8Array} bytes
 * @param {{ pos: number }} cursor
 * @param {number} limit
 * @returns {bigint}
 */
export function readVarintBig(bytes, cursor, limit) {
  let acc = 0n;
  let shift = 0n;
  let count = 0;
  while (cursor.pos < limit && count < 10) {
    const b = bytes[cursor.pos++];
    acc |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return acc;
    shift += 7n;
    count++;
  }
  cursor.pos = limit;
  return acc;
}

/**
 * Read an unsigned 32-bit varint.
 * @param {Uint8Array} bytes
 * @param {{ pos: number }} cursor
 * @param {number} limit
 * @returns {number}
 */
export function readVarintU32(bytes, cursor, limit) {
  return Number(readVarintBig(bytes, cursor, limit) & 0xffffffffn) >>> 0;
}

/**
 * Read a signed 64-bit integer varint (two's complement) as a safe JS number.
 * @param {Uint8Array} bytes
 * @param {{ pos: number }} cursor
 * @param {number} limit
 * @returns {number}
 */
export function readVarintI64(bytes, cursor, limit) {
  const raw = readVarintBig(bytes, cursor, limit);
  const signed = raw >= 0x8000000000000000n ? raw - 0x10000000000000000n : raw;
  const num = Number(signed);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Read a non-negative 64-bit token/count varint clamped to JS safe integer range.
 * @param {Uint8Array} bytes
 * @param {{ pos: number }} cursor
 * @param {number} limit
 * @returns {number}
 */
export function readSafeCount(bytes, cursor, limit) {
  const raw = readVarintBig(bytes, cursor, limit);
  if (raw <= 0n) return 0;
  if (raw > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
  return Number(raw);
}

/**
 * Read a length-delimited submessage end offset, clamped to `limit`.
 * @param {Uint8Array} bytes
 * @param {{ pos: number }} cursor
 * @param {number} limit
 * @returns {number}
 */
export function readSliceLimit(bytes, cursor, limit) {
  const len = readVarintU32(bytes, cursor, limit);
  const next = cursor.pos + len;
  return next > limit ? limit : next;
}

/**
 * Read a length-delimited UTF-8 string.
 * @param {Uint8Array} bytes
 * @param {{ pos: number }} cursor
 * @param {number} limit
 * @returns {string}
 */
export function readUtf8(bytes, cursor, limit) {
  const sliceEnd = readSliceLimit(bytes, cursor, limit);
  const out = utf8Decoder.decode(bytes.subarray(cursor.pos, sliceEnd));
  cursor.pos = sliceEnd;
  return out;
}

/**
 * Skip an unhandled wire field cleanly.
 * @param {Uint8Array} bytes
 * @param {{ pos: number }} cursor
 * @param {number} wireType
 * @param {number} limit
 */
export function skipWireField(bytes, cursor, wireType, limit) {
  if (wireType === 0) {
    readVarintBig(bytes, cursor, limit);
  } else if (wireType === 1) {
    cursor.pos = Math.min(limit, cursor.pos + 8);
  } else if (wireType === 2) {
    cursor.pos = readSliceLimit(bytes, cursor, limit);
  } else if (wireType === 5) {
    cursor.pos = Math.min(limit, cursor.pos + 4);
  } else {
    // Unknown or deprecated group wire type: abort current message safely.
    cursor.pos = limit;
  }
}

/**
 * Decode a `google.protobuf.Timestamp` message (seconds: field 1, nanos: field 2) into epoch ms.
 * @param {Uint8Array} bytes
 * @param {{ pos: number }} cursor
 * @param {number} limit
 * @returns {number}
 */
export function readProtoTimestampMs(bytes, cursor, limit) {
  let secs = 0;
  let nanos = 0;
  while (cursor.pos < limit) {
    const tag = readVarintU32(bytes, cursor, limit);
    if (!tag) break;
    const field = tag >>> 3;
    const wt = tag & 7;
    if (field === 1 && wt === 0) {
      secs = readVarintI64(bytes, cursor, limit);
    } else if (field === 2 && wt === 0) {
      nanos = readVarintI64(bytes, cursor, limit);
    } else {
      skipWireField(bytes, cursor, wt, limit);
    }
  }
  cursor.pos = limit;
  if (secs <= 0) return 0;
  return secs * 1000 + Math.floor(nanos / 1_000_000);
}

/**
 * Decode a `google.protobuf.Duration` message (seconds: field 1, nanos: field 2) into seconds.
 * @param {Uint8Array} bytes
 * @param {{ pos: number }} cursor
 * @param {number} limit
 * @returns {number | null}
 */
export function readProtoDurationSec(bytes, cursor, limit) {
  let secs = 0;
  let nanos = 0;
  let seen = false;
  while (cursor.pos < limit) {
    const tag = readVarintU32(bytes, cursor, limit);
    if (!tag) break;
    const field = tag >>> 3;
    const wt = tag & 7;
    if (field === 1 && wt === 0) {
      secs = readVarintI64(bytes, cursor, limit);
      seen = true;
    } else if (field === 2 && wt === 0) {
      nanos = readVarintI64(bytes, cursor, limit);
      seen = true;
    } else {
      skipWireField(bytes, cursor, wt, limit);
    }
  }
  cursor.pos = limit;
  if (!seen) return null;
  const total = secs + nanos / 1_000_000_000;
  return Number.isFinite(total) && total >= 0 ? total : null;
}

/**
 * Decode a `map<string, string>` protobuf entry (key: field 1, value: field 2).
 * @param {Uint8Array} bytes
 * @param {{ pos: number }} cursor
 * @param {number} limit
 * @returns {[string, string]}
 */
export function readStringMapEntry(bytes, cursor, limit) {
  let key = '';
  let val = '';
  while (cursor.pos < limit) {
    const tag = readVarintU32(bytes, cursor, limit);
    if (!tag) break;
    const field = tag >>> 3;
    const wt = tag & 7;
    if (field === 1 && wt === 2) {
      key = readUtf8(bytes, cursor, limit);
    } else if (field === 2 && wt === 2) {
      val = readUtf8(bytes, cursor, limit);
    } else {
      skipWireField(bytes, cursor, wt, limit);
    }
  }
  cursor.pos = limit;
  return [key, val];
}
