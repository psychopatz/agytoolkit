/**
 * Strictly read-only SQLite + JSONL telemetry reader for Context Monitor Usage Statistics.
 *
 * Uses Node.js built-in `node:sqlite` when available (Node >= 22.5) with `{ readOnly: true }`
 * and `PRAGMA query_only = ON`, and degrades gracefully to `transcript.jsonl` on older Node
 * runtimes (such as Node 18/20 CI) without throwing import errors.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  asByteView,
  readProtoDurationSec,
  readProtoTimestampMs,
  readSafeCount,
  readSliceLimit,
  readStringMapEntry,
  readUtf8,
  readVarintBig,
  readVarintU32,
  skipWireField,
} from './stats-proto.mjs';

export const USER_INPUT_STEP_CODE = 14;
export const MIN_VALID_SPEED_SEC = 0.25;

const MAX_COMPACT_TRANSCRIPT_BYTES = 24 * 1024 * 1024;
const MAX_FULL_TRANSCRIPT_BYTES = 12 * 1024 * 1024;

const KNOWN_MODEL_ENUMS = Object.freeze({
  235: 'MODEL_CHAT_20706',
  246: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
  269: 'MODEL_CHAT_23310',
  281: 'MODEL_CLAUDE_4_SONNET',
  282: 'MODEL_CLAUDE_4_SONNET_THINKING',
  290: 'MODEL_CLAUDE_4_OPUS',
  291: 'MODEL_CLAUDE_4_OPUS_THINKING',
  312: 'MODEL_GOOGLE_GEMINI_2_5_FLASH',
  313: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING',
  329: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING_TOOLS',
  330: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE',
  332: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_IMAGE_PREVIEW',
  333: 'MODEL_CLAUDE_4_5_SONNET',
  334: 'MODEL_CLAUDE_4_5_SONNET_THINKING',
  340: 'MODEL_CLAUDE_4_5_HAIKU',
  341: 'MODEL_CLAUDE_4_5_HAIKU_THINKING',
  342: 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM',
});

const STEP_STATUS_NAMES = Object.freeze({
  1: 'PENDING',
  2: 'RUNNING',
  3: 'DONE',
  4: 'INVALID',
  5: 'CLEARED',
  6: 'CANCELED',
  7: 'ERROR',
  8: 'GENERATING',
  9: 'WAITING',
  11: 'QUEUED',
  12: 'INTERRUPTED',
});

let cachedDatabaseSync = undefined;

/**
 * Lazy-load Node's built-in `DatabaseSync` without failing on Node 18/20.
 * @returns {typeof import('node:sqlite').DatabaseSync | null}
 */
export function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite');
    cachedDatabaseSync = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

export function isSqliteSupported() {
  return getDatabaseSync() !== null;
}

/**
 * Map a protobuf model enum integer to its canonical identifier string.
 * @param {number | bigint} raw
 * @returns {string}
 */
export function mapModelEnumCode(raw) {
  const n = typeof raw === 'bigint' ? Number(raw) : Math.trunc(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1000 && n < 100_000) {
    return `MODEL_PLACEHOLDER_M${n - 1000}`;
  }
  return KNOWN_MODEL_ENUMS[n] || '';
}

function openReadOnlySqlite(dbPath, fn) {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync || !dbPath || !existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 250;');
    } catch {
      // Some strict read-only handles ignore PRAGMA statements.
    }
    return fn(db);
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Decode a `ModelUsage` protobuf slice.
 * Antigravity local usage messages omit cache-write tokens (kept at 0 unless present).
 */
export function parseModelUsageMessage(bytes, cursor, limit) {
  const out = {
    model: '',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
    responseOutputTokens: 0,
  };
  while (cursor.pos < limit) {
    const tag = readVarintU32(bytes, cursor, limit);
    if (!tag) break;
    const field = tag >>> 3;
    const wt = tag & 7;
    if (field === 1 && wt === 0) {
      const m = mapModelEnumCode(readVarintBig(bytes, cursor, limit));
      if (m) out.model = m;
    } else if (field === 1 && wt === 2) {
      const m = readUtf8(bytes, cursor, limit).trim();
      if (m) out.model = m;
    } else if (field === 2 && wt === 0) {
      out.inputTokens = readSafeCount(bytes, cursor, limit);
    } else if (field === 3 && wt === 0) {
      out.outputTokens = readSafeCount(bytes, cursor, limit);
    } else if (field === 5 && wt === 0) {
      out.cacheReadTokens = readSafeCount(bytes, cursor, limit);
    } else if (field === 9 && wt === 0) {
      out.thinkingTokens = readSafeCount(bytes, cursor, limit);
    } else if (field === 10 && wt === 0) {
      out.responseOutputTokens = readSafeCount(bytes, cursor, limit);
    } else {
      skipWireField(bytes, cursor, wt, limit);
    }
  }
  cursor.pos = limit;
  return out;
}

function parseChatGeneratorDetails(bytes, cursor, limit) {
  let enumModel = '';
  let responseModel = '';
  let modelDisplayName = '';
  let usage = null;
  let ttftSec = null;
  let streamingSec = null;
  const extra = {};

  while (cursor.pos < limit) {
    const tag = readVarintU32(bytes, cursor, limit);
    if (!tag) break;
    const field = tag >>> 3;
    const wt = tag & 7;
    if (field === 3 && wt === 0) {
      const m = mapModelEnumCode(readVarintBig(bytes, cursor, limit));
      if (m && !enumModel) enumModel = m;
    } else if (field === 4 && wt === 2) {
      usage = parseModelUsageMessage(bytes, cursor, readSliceLimit(bytes, cursor, limit));
    } else if (field === 11 && wt === 2) {
      ttftSec = readProtoDurationSec(bytes, cursor, readSliceLimit(bytes, cursor, limit));
    } else if (field === 12 && wt === 2) {
      streamingSec = readProtoDurationSec(bytes, cursor, readSliceLimit(bytes, cursor, limit));
    } else if (field === 19 && wt === 2) {
      responseModel = readUtf8(bytes, cursor, limit).trim();
    } else if (field === 20 && wt === 2) {
      const [k, v] = readStringMapEntry(bytes, cursor, readSliceLimit(bytes, cursor, limit));
      if (k && v) extra[k] = v;
    } else if (field === 21 && wt === 2) {
      modelDisplayName = readUtf8(bytes, cursor, limit).trim();
    } else {
      skipWireField(bytes, cursor, wt, limit);
    }
  }
  cursor.pos = limit;

  if (extra.model_enum) {
    const cleanEnum = extra.model_enum.trim();
    if (cleanEnum && cleanEnum !== '0' && !/^MODEL_(?:UNSPECIFIED|UNKNOWN)$/i.test(cleanEnum)) {
      enumModel = cleanEnum;
    }
  }

  return {
    model: responseModel || enumModel || usage?.model || '',
    enumModel: enumModel || usage?.model || '',
    responseModel,
    modelDisplayName,
    usage,
    ttftSec,
    streamingSec,
    extra,
  };
}

/**
 * Decode a `gen_metadata.data` BLOB.
 * @param {unknown} blob
 */
export function parseGeneratorMetadataBlob(blob) {
  const bytes = asByteView(blob);
  if (!bytes || bytes.length === 0) return null;
  const cursor = { pos: 0 };
  const limit = bytes.length;
  const stepIndices = [];
  let chat = null;
  let executionId = '';

  while (cursor.pos < limit) {
    const tag = readVarintU32(bytes, cursor, limit);
    if (!tag) break;
    const field = tag >>> 3;
    const wt = tag & 7;
    if (field === 1 && wt === 2) {
      chat = parseChatGeneratorDetails(bytes, cursor, readSliceLimit(bytes, cursor, limit));
    } else if (field === 2 && wt === 0) {
      stepIndices.push(readVarintU32(bytes, cursor, limit));
    } else if (field === 2 && wt === 2) {
      const packedEnd = readSliceLimit(bytes, cursor, limit);
      while (cursor.pos < packedEnd) {
        stepIndices.push(readVarintU32(bytes, cursor, packedEnd));
      }
      cursor.pos = packedEnd;
    } else if (field === 4 && wt === 2) {
      executionId = readUtf8(bytes, cursor, limit).trim();
    } else {
      skipWireField(bytes, cursor, wt, limit);
    }
  }

  if (!chat) return null;
  const rawLastStep = chat.extra?.last_step_index;
  const lastStepIndex =
    rawLastStep !== undefined && /^\d+$/.test(String(rawLastStep).trim())
      ? Number(String(rawLastStep).trim())
      : -1;

  return {
    stepIndices,
    lastStepIndex,
    executionId,
    chat,
  };
}

/**
 * Decode a `steps.metadata` BLOB.
 * @param {unknown} blob
 * @param {number} [fallbackIdx]
 */
export function parseStepMetadataBlob(blob, fallbackIdx = 0) {
  const bytes = asByteView(blob);
  if (!bytes || bytes.length === 0) {
    return { stepIndex: fallbackIdx, originCascadeId: '' };
  }
  const cursor = { pos: 0 };
  const limit = bytes.length;

  let createdAtMs = 0;
  let startedAtMs = 0;
  let viewableAtMs = 0;
  let finishedGeneratingAtMs = 0;
  let completedAtMs = 0;
  let modelUsage = null;
  let generatorModel = '';
  let executionId = '';
  let stepIndex = fallbackIdx;
  let originCascadeId = '';

  while (cursor.pos < limit) {
    const tag = readVarintU32(bytes, cursor, limit);
    if (!tag) break;
    const field = tag >>> 3;
    const wt = tag & 7;
    if (field === 1 && wt === 2) {
      createdAtMs = readProtoTimestampMs(bytes, cursor, readSliceLimit(bytes, cursor, limit));
    } else if (field === 6 && wt === 2) {
      viewableAtMs = readProtoTimestampMs(bytes, cursor, readSliceLimit(bytes, cursor, limit));
    } else if (field === 7 && wt === 2) {
      finishedGeneratingAtMs = readProtoTimestampMs(bytes, cursor, readSliceLimit(bytes, cursor, limit));
    } else if (field === 8 && wt === 2) {
      completedAtMs = readProtoTimestampMs(bytes, cursor, readSliceLimit(bytes, cursor, limit));
    } else if (field === 9 && wt === 2) {
      modelUsage = parseModelUsageMessage(bytes, cursor, readSliceLimit(bytes, cursor, limit));
    } else if (field === 11 && wt === 0) {
      generatorModel = mapModelEnumCode(readVarintBig(bytes, cursor, limit));
    } else if (field === 12 && wt === 2) {
      executionId = readUtf8(bytes, cursor, limit).trim();
    } else if (field === 20 && wt === 2) {
      const subEnd = readSliceLimit(bytes, cursor, limit);
      while (cursor.pos < subEnd) {
        const subTag = readVarintU32(bytes, cursor, subEnd);
        if (!subTag) break;
        const sf = subTag >>> 3;
        const sw = subTag & 7;
        if (sf === 2 && sw === 0) {
          stepIndex = readVarintU32(bytes, cursor, subEnd);
        } else if (sf === 4 && sw === 2) {
          originCascadeId = readUtf8(bytes, cursor, subEnd).trim().toLowerCase();
        } else {
          skipWireField(bytes, cursor, sw, subEnd);
        }
      }
      cursor.pos = subEnd;
    } else if (field === 32 && wt === 2) {
      startedAtMs = readProtoTimestampMs(bytes, cursor, readSliceLimit(bytes, cursor, limit));
    } else {
      skipWireField(bytes, cursor, wt, limit);
    }
  }

  return {
    stepIndex,
    originCascadeId,
    createdAtMs,
    startedAtMs,
    viewableAtMs,
    finishedGeneratingAtMs,
    completedAtMs,
    generatorModel,
    executionId,
    modelUsage,
  };
}

/**
 * Read `conversation_summaries.db` strictly read-only.
 * @param {string} dbPath
 * @returns {Map<string, object>}
 */
export function readSummariesDatabase(dbPath) {
  const rowsMap = openReadOnlySqlite(dbPath, (db) => {
    const rows = db
      .prepare(
        `SELECT conversation_id, title, step_count, last_modified_time,
                workspace_uris, status, source, project_id, agent_name,
                parent_conversation_id, nesting_depth, last_user_input_time
         FROM conversation_summaries`
      )
      .all();

    const map = new Map();
    for (const r of rows) {
      const id = String(r.conversation_id || '').trim().toLowerCase();
      if (!id) continue;
      const lastModifiedMs = Date.parse(String(r.last_modified_time || '')) || 0;
      const lastUserInputMs = Date.parse(String(r.last_user_input_time || '')) || 0;
      let workspaces = [];
      const rawWs = String(r.workspace_uris || '').trim();
      if (rawWs.startsWith('[')) {
        try {
          const parsed = JSON.parse(rawWs);
          if (Array.isArray(parsed)) workspaces = parsed.map((w) => String(w)).filter(Boolean);
        } catch {
          // Ignore malformed JSON workspace_uris.
        }
      } else if (rawWs) {
        workspaces = rawWs.split(/[\s,]+/).filter(Boolean);
      }

      map.set(id, {
        conversationId: id,
        title: String(r.title || '').trim(),
        stepCount: Number(r.step_count) || 0,
        lastModifiedMs,
        lastUserInputMs,
        workspaces,
        projectId: String(r.project_id || '').trim(),
        status: String(r.status || ''),
        source: String(r.source || ''),
        agentName: String(r.agent_name || ''),
        parentConversationId: String(r.parent_conversation_id || '').trim().toLowerCase(),
        nestingDepth: Number(r.nesting_depth) || 0,
      });
    }
    return map;
  });

  return rowsMap || new Map();
}

/**
 * Read a single conversation SQLite database (`conversations/<uuid>.db`) strictly read-only.
 * @param {string} dbPath
 * @param {string} conversationId
 */
export function readConversationDatabase(dbPath, conversationId) {
  const normId = String(conversationId || '').trim().toLowerCase();
  return openReadOnlySqlite(dbPath, (db) => {
    let trajectoryType = 0;
    try {
      const row = db.prepare('SELECT trajectory_type FROM trajectory_meta LIMIT 1').get();
      trajectoryType = Number(row?.trajectory_type || 0);
    } catch {
      // Optional table.
    }

    const stepRows = db
      .prepare('SELECT idx, step_type, status, metadata FROM steps ORDER BY idx ASC')
      .all();

    const stepByIdx = new Map();
    const stepsByExec = new Map();
    const ownSteps = [];
    const rawPromptTs = [];

    for (const row of stepRows) {
      const idx = Number(row.idx);
      const stepType = Number(row.step_type) || 0;
      const meta = parseStepMetadataBlob(row.metadata, idx);

      // Deduplicate cloned steps inherited from a parent conversation in forks/side-questions.
      if (meta.originCascadeId && normId && meta.originCascadeId !== normId) {
        continue;
      }

      const item = {
        idx,
        stepType,
        status: STEP_STATUS_NAMES[Number(row.status)] || 'DONE',
        ...meta,
      };
      stepByIdx.set(idx, item);
      ownSteps.push(item);

      if (stepType === USER_INPUT_STEP_CODE) {
        rawPromptTs.push(meta.createdAtMs || meta.startedAtMs || meta.completedAtMs || 0);
      }
      if (meta.executionId) {
        let bucket = stepsByExec.get(meta.executionId);
        if (!bucket) {
          bucket = [];
          stepsByExec.set(meta.executionId, bucket);
        }
        bucket.push(item);
      }
    }

    const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
    const calls = [];
    const matchedStepIndices = new Set();

    for (const gRow of genRows) {
      const parsed = parseGeneratorMetadataBlob(gRow.data);
      if (!parsed || !parsed.chat) continue;
      const { chat } = parsed;
      const usage = chat.usage;

      let step = null;
      for (const sIdx of parsed.stepIndices) {
        if (stepByIdx.has(sIdx)) {
          step = stepByIdx.get(sIdx);
          matchedStepIndices.add(sIdx);
          break;
        }
      }
      if (!step && parsed.executionId && stepsByExec.has(parsed.executionId)) {
        const list = stepsByExec.get(parsed.executionId);
        step = list[0];
        for (const s of list) matchedStepIndices.add(s.idx);
      }
      if (!step && parsed.lastStepIndex >= 0 && stepByIdx.has(parsed.lastStepIndex)) {
        step = stepByIdx.get(parsed.lastStepIndex);
        matchedStepIndices.add(parsed.lastStepIndex);
      }

      const inputTokens = usage?.inputTokens || step?.modelUsage?.inputTokens || 0;
      const cacheReadTokens = usage?.cacheReadTokens || step?.modelUsage?.cacheReadTokens || 0;
      const outputTokens = usage?.outputTokens || step?.modelUsage?.outputTokens || 0;
      const thinkingTokens = usage?.thinkingTokens || step?.modelUsage?.thinkingTokens || 0;
      const responseOutputTokens =
        usage?.responseOutputTokens ||
        step?.modelUsage?.responseOutputTokens ||
        Math.max(0, outputTokens - thinkingTokens);

      if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0) {
        continue;
      }

      const startMs = step?.startedAtMs || step?.createdAtMs || 0;
      const endMs = step?.finishedGeneratingAtMs || step?.completedAtMs || 0;
      const wallSec = startMs > 0 && endMs > startMs ? (endMs - startMs) / 1000 : null;
      const ttftSec = chat.ttftSec;
      const streamingSec = chat.streamingSec;

      let totalDurationSec = null;
      if (ttftSec !== null && streamingSec !== null && ttftSec + streamingSec > 0) {
        totalDurationSec = ttftSec + streamingSec;
      } else if (streamingSec !== null && streamingSec > 0) {
        totalDurationSec = streamingSec;
      } else if (wallSec !== null && wallSec > 0 && wallSec < 600) {
        totalDurationSec = wallSec;
      }

      const effectiveStreamSec =
        streamingSec !== null && streamingSec >= MIN_VALID_SPEED_SEC
          ? streamingSec
          : totalDurationSec !== null && totalDurationSec >= MIN_VALID_SPEED_SEC
            ? Math.max(MIN_VALID_SPEED_SEC, totalDurationSec - (ttftSec || 0))
            : null;

      const tps =
        totalDurationSec !== null && totalDurationSec >= MIN_VALID_SPEED_SEC && outputTokens > 0
          ? outputTokens / totalDurationSec
          : null;
      const streamingTps =
        effectiveStreamSec !== null && outputTokens > 0 ? outputTokens / effectiveStreamSec : null;

      const rawModel =
        chat.responseModel ||
        chat.model ||
        chat.enumModel ||
        step?.modelUsage?.model ||
        step?.generatorModel ||
        'unknown';

      calls.push({
        callIndex: Number(gRow.idx),
        stepIndex: step?.idx ?? parsed.stepIndices[0] ?? Number(gRow.idx),
        timestampMs: startMs || endMs || 0,
        model: rawModel,
        modelDisplayName: chat.modelDisplayName || '',
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        outputTokens,
        thinkingTokens,
        responseOutputTokens,
        ttftSec: ttftSec !== null && ttftSec >= 0 && ttftSec < 300 ? ttftSec : null,
        streamingSec: streamingSec !== null && streamingSec >= 0 && streamingSec < 600 ? streamingSec : null,
        totalDurationSec: totalDurationSec !== null && totalDurationSec < 600 ? totalDurationSec : null,
        tps: tps !== null && tps < 2000 ? Number(tps.toFixed(2)) : null,
        streamingTps: streamingTps !== null && streamingTps < 2000 ? Number(streamingTps.toFixed(2)) : null,
        status: step?.status || 'DONE',
        source: 'sqlite',
      });
    }

    // Backfill any steps that carried usage directly without a matching gen_metadata row.
    for (const s of ownSteps) {
      if (matchedStepIndices.has(s.idx) || !s.modelUsage) continue;
      const u = s.modelUsage;
      if ((u.inputTokens || 0) === 0 && (u.outputTokens || 0) === 0 && (u.cacheReadTokens || 0) === 0) {
        continue;
      }
      const startMs = s.startedAtMs || s.createdAtMs || 0;
      const endMs = s.finishedGeneratingAtMs || s.completedAtMs || 0;
      const wallSec = startMs > 0 && endMs > startMs ? (endMs - startMs) / 1000 : null;
      const validWall =
        wallSec !== null && wallSec >= MIN_VALID_SPEED_SEC && wallSec < 600 ? wallSec : null;
      const tps =
        validWall && u.outputTokens > 0 ? Number((u.outputTokens / validWall).toFixed(2)) : null;

      calls.push({
        callIndex: calls.length,
        stepIndex: s.idx,
        timestampMs: startMs || endMs || 0,
        model: u.model || s.generatorModel || 'unknown',
        modelDisplayName: '',
        inputTokens: u.inputTokens || 0,
        cacheReadTokens: u.cacheReadTokens || 0,
        cacheWriteTokens: 0,
        outputTokens: u.outputTokens || 0,
        thinkingTokens: u.thinkingTokens || 0,
        responseOutputTokens:
          u.responseOutputTokens || Math.max(0, (u.outputTokens || 0) - (u.thinkingTokens || 0)),
        ttftSec: null,
        streamingSec: validWall,
        totalDurationSec: validWall,
        tps,
        streamingTps: tps,
        status: s.status || 'DONE',
        source: 'sqlite-step',
      });
    }

    const firstStepMs = ownSteps.find((s) => s.createdAtMs > 0)?.createdAtMs || 0;
    const lastStepMs =
      [...ownSteps].reverse().find((s) => s.createdAtMs > 0)?.createdAtMs || firstStepMs;

    for (const c of calls) {
      if (!c.timestampMs) {
        c.timestampMs = lastStepMs || firstStepMs || 0;
      }
    }

    const promptTimestamps = rawPromptTs.map((ts) => ts || lastStepMs || firstStepMs || 0);
    calls.sort((a, b) => a.timestampMs - b.timestampMs || a.stepIndex - b.stepIndex);

    return {
      conversationId: normId,
      trajectoryType,
      stepCount: ownSteps.length,
      promptTimestamps,
      firstTimestampMs: firstStepMs,
      lastTimestampMs: lastStepMs,
      calls,
      source: 'sqlite',
    };
  });
}

/**
 * Lightweight, strictly read-only speed reader querying ONLY `gen_metadata` in
 * `conversations/<uuid>.db` (skips heavy `steps` blobs).
 *
 * @param {string} dbPath
 * @returns {object|null}
 */
export function readConversationSpeedStats(dbPath) {
  return openReadOnlySqlite(dbPath, (db) => {
    let genRows;
    try {
      genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
    } catch {
      return null;
    }
    if (!Array.isArray(genRows) || genRows.length === 0) return null;

    let totalCalls = 0;
    let validSpeedSteps = 0;
    let tpsSum = 0;
    let ttftCount = 0;
    let ttftSum = 0;
    let latestTps = null;
    let latestTtftSec = null;
    let latestThinkingTokens = 0;
    let latestResponseOutputTokens = 0;
    let latestOutputTokens = 0;
    const byStepIndex = {};

    for (const gRow of genRows) {
      const parsed = parseGeneratorMetadataBlob(gRow.data);
      if (!parsed || !parsed.chat) continue;
      const { chat } = parsed;
      const usage = chat.usage;
      const inputTokens = usage?.inputTokens || 0;
      const cacheReadTokens = usage?.cacheReadTokens || 0;
      const outputTokens = usage?.outputTokens || 0;
      const thinkingTokens = usage?.thinkingTokens || 0;
      const responseOutputTokens =
        usage?.responseOutputTokens || Math.max(0, outputTokens - thinkingTokens);

      if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0) {
        continue;
      }
      totalCalls += 1;

      const rawTtft = chat.ttftSec;
      const rawStream = chat.streamingSec;
      const ttftSec =
        rawTtft !== null && Number.isFinite(rawTtft) && rawTtft >= 0 && rawTtft < 300
          ? Number(rawTtft.toFixed(2))
          : null;
      const streamingSec =
        rawStream !== null && Number.isFinite(rawStream) && rawStream >= MIN_VALID_SPEED_SEC && rawStream < 600
          ? rawStream
          : null;

      let tps = null;
      if (streamingSec !== null && outputTokens > 0) {
        const computed = outputTokens / streamingSec;
        if (Number.isFinite(computed) && computed > 0 && computed < 2000) {
          tps = Number(computed.toFixed(1));
        }
      }

      if (tps !== null) {
        validSpeedSteps += 1;
        tpsSum += tps;
        latestTps = tps;
      }
      if (ttftSec !== null) {
        ttftCount += 1;
        ttftSum += ttftSec;
        latestTtftSec = ttftSec;
      }
      latestOutputTokens = outputTokens;
      latestThinkingTokens = thinkingTokens;
      latestResponseOutputTokens = responseOutputTokens;

      const stepInfo = {
        tps,
        ttftSec,
        thinkingTokens,
        responseOutputTokens,
      };
      if (Array.isArray(parsed.stepIndices)) {
        for (const sIdx of parsed.stepIndices) {
          if (Number.isInteger(sIdx) && sIdx >= 0) byStepIndex[sIdx] = stepInfo;
        }
      }
      if (Number.isInteger(parsed.lastStepIndex) && parsed.lastStepIndex >= 0) {
        byStepIndex[parsed.lastStepIndex] = stepInfo;
      }
    }

    if (totalCalls === 0) return null;
    return {
      latestTps,
      avgTps: validSpeedSteps > 0 ? Number((tpsSum / validSpeedSteps).toFixed(1)) : null,
      latestTtftSec,
      avgTtftSec: ttftCount > 0 ? Number((ttftSum / ttftCount).toFixed(2)) : null,
      validSpeedSteps,
      totalCalls,
      latestOutputTokens,
      latestThinkingTokens,
      latestResponseOutputTokens,
      byStepIndex,
    };
  });
}

/**
 * Build a read-only `{ byParent, statusById }` index from `conversation_summaries.db`.
 * Fast (~0.6ms) and exposes live `agent_name`, `status` (running/idle), and `lastModifiedMs`
 * for both swarm discovery and the stall/zombie-worker watchdog.
 *
 * @param {string} summariesDbPath
 * @returns {{ byParent: Map<string, Array<object>>, statusById: Map<string, { id: string, role: string, status: 'running'|'idle', isRunning: boolean, stepCount: number, nestingDepth: number, lastModifiedMs: number, parentConversationId: string }> }}
 */
export function readConversationLiveIndex(summariesDbPath) {
  const result = openReadOnlySqlite(summariesDbPath, (db) => {
    const rows = db
      .prepare(
        `SELECT conversation_id, parent_conversation_id, agent_name, status,
                step_count, nesting_depth, last_modified_time
         FROM conversation_summaries`
      )
      .all();

    const byParent = new Map();
    const statusById = new Map();
    for (const r of rows) {
      const id = String(r.conversation_id || '').trim().toLowerCase();
      if (!id) continue;
      const parentId = String(r.parent_conversation_id || '').trim().toLowerCase();
      const rawStatus = String(r.status || '');
      const isRunning = /RUNNING|GENERATING|PENDING|QUEUED/i.test(rawStatus);
      const item = {
        id,
        role: String(r.agent_name || '').trim(),
        status: isRunning ? 'running' : 'idle',
        isRunning,
        stepCount: Number(r.step_count) || 0,
        nestingDepth: Number(r.nesting_depth) || 0,
        lastModifiedMs: Date.parse(String(r.last_modified_time || '')) || 0,
        parentConversationId: parentId,
      };
      statusById.set(id, item);
      if (parentId && parentId !== id) {
        let list = byParent.get(parentId);
        if (!list) {
          list = [];
          byParent.set(parentId, list);
        }
        list.push(item);
      }
    }

    for (const list of byParent.values()) {
      list.sort(
        (a, b) =>
          (b.isRunning ? 1 : 0) - (a.isRunning ? 1 : 0) ||
          (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0)
      );
    }
    return { byParent, statusById };
  });

  return result || { byParent: new Map(), statusById: new Map() };
}

/**
 * Backwards-compatible parent -> children map wrapper.
 * @param {string} summariesDbPath
 */
export function readConversationChildrenIndex(summariesDbPath) {
  return readConversationLiveIndex(summariesDbPath).byParent;
}

/**
 * Find a readable transcript JSONL file inside `brain/<uuid>` as a fallback telemetry source.
 * @param {string} brainConvDir
 * @returns {string}
 */
export function findFallbackTranscriptPath(brainConvDir) {
  const logsDir = join(brainConvDir, '.system_generated', 'logs');
  const compact = join(logsDir, 'transcript.jsonl');
  if (existsSync(compact)) {
    const st = statSync(compact, { throwIfNoEntry: false });
    if (st && st.isFile() && st.size <= MAX_COMPACT_TRANSCRIPT_BYTES) return compact;
  }
  const full = join(logsDir, 'transcript_full.jsonl');
  if (existsSync(full)) {
    const st = statSync(full, { throwIfNoEntry: false });
    if (st && st.isFile() && st.size <= MAX_FULL_TRANSCRIPT_BYTES) return full;
  }
  return '';
}

/**
 * Parse a `transcript.jsonl` fallback file into the same conversation telemetry shape.
 * @param {string} filePath
 * @param {string} conversationId
 */
export function readFallbackTranscript(filePath, conversationId) {
  if (!filePath || !existsSync(filePath)) return null;
  let raw = '';
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const records = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial trailing line while actively written.
    }
  }
  if (records.length === 0) return null;

  const calls = [];
  const promptTimestamps = [];
  let firstTimestampMs = 0;
  let lastTimestampMs = 0;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const tsMs = Date.parse(String(rec.created_at || '')) || 0;
    if (tsMs > 0) {
      if (!firstTimestampMs || tsMs < firstTimestampMs) firstTimestampMs = tsMs;
      if (tsMs > lastTimestampMs) lastTimestampMs = tsMs;
    }

    if (rec.type === 'USER_INPUT') {
      promptTimestamps.push(tsMs || lastTimestampMs || firstTimestampMs || 0);
    }

    const inputTokens = Math.max(0, Math.floor(Number(rec.input_tokens) || 0));
    const cacheReadTokens = Math.max(0, Math.floor(Number(rec.cache_read_tokens) || 0));
    const outputTokens = Math.max(0, Math.floor(Number(rec.output_tokens) || 0));
    const thinkingTokens = Math.max(0, Math.floor(Number(rec.thinking_output_tokens) || 0));
    if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0) {
      continue;
    }

    let approxDurationSec = null;
    if (tsMs > 0 && i + 1 < records.length) {
      const nextMs = Date.parse(String(records[i + 1]?.created_at || '')) || 0;
      const diffSec = nextMs > tsMs ? (nextMs - tsMs) / 1000 : null;
      if (diffSec !== null && diffSec >= MIN_VALID_SPEED_SEC && diffSec < 180) {
        approxDurationSec = Number(diffSec.toFixed(2));
      }
    }

    const tps =
      approxDurationSec !== null && outputTokens > 0
        ? Number((outputTokens / approxDurationSec).toFixed(2))
        : null;

    calls.push({
      callIndex: calls.length,
      stepIndex: Number.isInteger(rec.step_index) ? rec.step_index : i,
      timestampMs: tsMs || lastTimestampMs || 0,
      model: String(rec.model || 'unknown').trim() || 'unknown',
      modelDisplayName: '',
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      outputTokens,
      thinkingTokens,
      responseOutputTokens: Math.max(0, outputTokens - thinkingTokens),
      ttftSec: null,
      streamingSec: approxDurationSec,
      totalDurationSec: approxDurationSec,
      tps: tps !== null && tps < 2000 ? tps : null,
      streamingTps: tps !== null && tps < 2000 ? tps : null,
      status: String(rec.status || 'DONE'),
      source: 'transcript',
    });
  }

  return {
    conversationId: String(conversationId || '').trim().toLowerCase(),
    trajectoryType: 0,
    stepCount: records.length,
    promptTimestamps,
    firstTimestampMs,
    lastTimestampMs,
    calls,
    source: 'transcript',
  };
}
