/**
 * Incremental local usage scanner & privacy-minimal history archive for Context Monitor.
 *
 * Strictly read-only against Antigravity data (`conversation_summaries.db`,
 * `conversations/<uuid>.db`, and `brain/<uuid>/.system_generated/logs/transcript.jsonl`).
 * Writes ONLY inside Context Monitor's own sidecar data directory:
 *   - `stats-scan-cache.json` (mtime/size/wal index cache)
 *   - `stats-history-archive.json` (permanent numeric telemetry for deleted chats/projects)
 *   - `stats-preferences.json` (currency preference)
 *
 * Zero chat prompts, messages, titles, or source code are ever persisted to the archive.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  findFallbackTranscriptPath,
  isSqliteSupported,
  readConversationDatabase,
  readFallbackTranscript,
  readSummariesDatabase,
} from './stats-sqlite.mjs';

export const UNASSIGNED_PROJECT_KEY = '__unassigned__';
export const DEFAULT_STATS_PREFERENCES = Object.freeze({ currency: 'USD' });

const SUPPORTED_CURRENCIES = new Set(['USD', 'PHP', 'EUR']);
const UUID_DIR_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const UUID_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i;
const CACHE_VERSION = 1;
const ARCHIVE_VERSION = 1;

/**
 * Resolve read-only Antigravity roots and isolated writable sidecar data directory.
 * @param {{ antigravityDir?: string, dataDir?: string, homeDir?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function resolveStatsPaths(options = {}) {
  const env = options.env || process.env;
  const home = options.homeDir || homedir();

  let antigravityDir = options.antigravityDir || env.CONTEXT_MONITOR_ANTIGRAVITY_DIR || '';
  if (!antigravityDir && env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    for (let d = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        antigravityDir = dirname(d);
        break;
      }
    }
  }
  if (!antigravityDir) {
    antigravityDir = join(home, '.gemini', 'antigravity');
  }

  const dataDir =
    options.dataDir ||
    env.CONTEXT_MONITOR_STATS_DATA_DIR ||
    env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    join(antigravityDir, 'sidecar_data', 'context-monitor');

  return {
    antigravityDir,
    summariesDbPath: join(antigravityDir, 'conversation_summaries.db'),
    conversationsDir: join(antigravityDir, 'conversations'),
    brainDir: join(antigravityDir, 'brain'),
    dataDir,
    cachePath: join(dataDir, 'stats-scan-cache.json.gz'),
    legacyCachePath: join(dataDir, 'stats-scan-cache.json'),
    archivePath: join(dataDir, 'stats-history-archive.json.gz'),
    legacyArchivePath: join(dataDir, 'stats-history-archive.json'),
    preferencesPath: join(dataDir, 'stats-preferences.json'),
  };
}

function isGzipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function readJsonMaybeGz(primaryPath, fallbackPath = '') {
  for (const candidate of [primaryPath, fallbackPath]) {
    if (!candidate || !existsSync(candidate)) continue;
    try {
      const buf = readFileSync(candidate);
      const text = isGzipBuffer(buf) ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
      return { parsed: JSON.parse(text), fromLegacy: candidate === fallbackPath && candidate !== primaryPath };
    } catch {
      // Try fallback or rebuild cleanly.
    }
  }
  return { parsed: null, fromLegacy: false };
}

function writeJsonAtomic(filePath, dataDir, obj, options = {}) {
  if (!filePath) return;
  const compress = Boolean(options.compress) || String(filePath).endsWith('.gz');
  try {
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify(obj);
    if (compress) {
      writeFileSync(tmp, gzipSync(Buffer.from(payload, 'utf8'), { level: 6 }));
    } else {
      writeFileSync(tmp, payload, 'utf8');
    }
    renameSync(tmp, filePath);
    if (options.removeLegacyPath && options.removeLegacyPath !== filePath && existsSync(options.removeLegacyPath)) {
      try {
        unlinkSync(options.removeLegacyPath);
      } catch {
        // Non-fatal cleanup.
      }
    }
  } catch {
    // Non-fatal if sidecar data dir is read-only.
  }
}

export function loadStatsPreferences(preferencesPath) {
  if (!preferencesPath || !existsSync(preferencesPath)) {
    return { ...DEFAULT_STATS_PREFERENCES };
  }
  try {
    const raw = JSON.parse(readFileSync(preferencesPath, 'utf8'));
    const currency = SUPPORTED_CURRENCIES.has(String(raw?.currency || '').toUpperCase())
      ? String(raw.currency).toUpperCase()
      : DEFAULT_STATS_PREFERENCES.currency;
    return { currency };
  } catch {
    return { ...DEFAULT_STATS_PREFERENCES };
  }
}

export function saveStatsPreferences(preferencesPath, dataDir, patch = {}) {
  const current = loadStatsPreferences(preferencesPath);
  const nextCurrency = String(patch?.currency || '').toUpperCase();
  const updated = {
    currency: SUPPORTED_CURRENCIES.has(nextCurrency) ? nextCurrency : current.currency,
  };
  writeJsonAtomic(preferencesPath, dataDir, updated);
  return updated;
}

function fileSignature(filePath) {
  if (!filePath) return '';
  const st = statSync(filePath, { throwIfNoEntry: false });
  if (!st) return '';
  let sig = `${st.size}:${Math.trunc(st.mtimeMs)}`;
  const wal = statSync(`${filePath}-wal`, { throwIfNoEntry: false });
  if (wal && wal.size > 0) {
    sig += `|wal:${wal.size}:${Math.trunc(wal.mtimeMs)}`;
  }
  return sig;
}

function loadScanCache(cachePath, legacyPath = '') {
  const { parsed } = readJsonMaybeGz(cachePath, legacyPath);
  if (parsed?.version === CACHE_VERSION && parsed.entries && typeof parsed.entries === 'object') {
    return parsed;
  }
  return { version: CACHE_VERSION, entries: {} };
}

export function loadHistoryArchive(archivePath, legacyPath = '') {
  const { parsed } = readJsonMaybeGz(archivePath, legacyPath);
  if (parsed?.version === ARCHIVE_VERSION && parsed.entries && typeof parsed.entries === 'object') {
    return parsed;
  }
  return { version: ARCHIVE_VERSION, entries: {} };
}

function sanitizeArchivedCall(call) {
  return {
    callIndex: Number(call.callIndex) || 0,
    stepIndex: Number(call.stepIndex) || 0,
    timestampMs: Number(call.timestampMs) || 0,
    model: String(call.model || 'unknown'),
    modelDisplayName: String(call.modelDisplayName || ''),
    inputTokens: Number(call.inputTokens) || 0,
    cacheReadTokens: Number(call.cacheReadTokens) || 0,
    cacheWriteTokens: Number(call.cacheWriteTokens) || 0,
    outputTokens: Number(call.outputTokens) || 0,
    thinkingTokens: Number(call.thinkingTokens) || 0,
    responseOutputTokens: Number(call.responseOutputTokens) || 0,
    ttftSec: call.ttftSec ?? null,
    streamingSec: call.streamingSec ?? null,
    totalDurationSec: call.totalDurationSec ?? null,
    tps: call.tps ?? null,
    streamingTps: call.streamingTps ?? null,
    status: String(call.status || 'DONE'),
    source: String(call.source || 'sqlite'),
  };
}

export function buildPrivacySafeArchiveEntry(conv, sig, nowMs = Date.now()) {
  return {
    sig: String(sig || ''),
    workspaces: Array.isArray(conv.workspaces) ? [...conv.workspaces] : [],
    parentConversationId: String(conv.parentConversationId || ''),
    nestingDepth: Number(conv.nestingDepth) || 0,
    stepCount: Number(conv.stepCount) || 0,
    promptTimestamps: Array.isArray(conv.promptTimestamps) ? [...conv.promptTimestamps] : [],
    firstTimestampMs: Number(conv.firstTimestampMs) || 0,
    lastTimestampMs: Number(conv.lastTimestampMs) || 0,
    calls: Array.isArray(conv.calls) ? conv.calls.map(sanitizeArchivedCall) : [],
    source: String(conv.source || 'sqlite'),
    archivedAtMs: Number(nowMs) || Date.now(),
  };
}

function sameStringList(a, b) {
  const aa = Array.isArray(a) ? a : [];
  const bb = Array.isArray(b) ? b : [];
  if (aa.length !== bb.length) return false;
  for (let i = 0; i < aa.length; i++) {
    if (aa[i] !== bb[i]) return false;
  }
  return true;
}

function isArchiveCurrent(existing, conv, sig) {
  if (!existing || typeof existing !== 'object') return false;
  if (existing.sig !== String(sig || '')) return false;
  if (existing.parentConversationId !== String(conv.parentConversationId || '')) return false;
  if ((Number(existing.stepCount) || 0) !== (Number(conv.stepCount) || 0)) return false;
  if ((existing.calls?.length || 0) !== (conv.calls?.length || 0)) return false;
  if ((existing.promptTimestamps?.length || 0) !== (conv.promptTimestamps?.length || 0)) return false;
  if (!sameStringList(existing.workspaces, conv.workspaces)) return false;
  return true;
}

export function normalizeProjectUri(rawUri) {
  let str = String(rawUri || '').trim();
  if (!str) return '';
  if (/^file:\/\//i.test(str)) {
    try {
      str = decodeURIComponent(new URL(str).pathname);
    } catch {
      str = str.replace(/^file:\/\//i, '');
    }
  }
  return str.replace(/\/+$/, '');
}

function assignProjectLabels(conversations) {
  const baseFreq = new Map();
  const existsCache = new Map();

  for (const conv of conversations) {
    const primary = conv.workspaces.length > 0 ? normalizeProjectUri(conv.workspaces[0]) : '';
    if (!primary || existsCache.has(primary)) continue;
    existsCache.set(primary, existsSync(primary));
    const base = basename(primary) || primary;
    baseFreq.set(base, (baseFreq.get(base) || 0) + 1);
  }

  for (const conv of conversations) {
    const primary = conv.workspaces.length > 0 ? normalizeProjectUri(conv.workspaces[0]) : '';
    if (!primary) {
      conv.projectKey = UNASSIGNED_PROJECT_KEY;
      conv.projectName = 'Unassigned';
      conv.projectPath = '';
      conv.projectExistsOnDisk = null;
      continue;
    }
    const base = basename(primary) || primary;
    let display = base;
    if ((baseFreq.get(base) || 0) > 1) {
      const parent = basename(dirname(primary));
      if (parent && parent !== '/' && parent !== '.') {
        display = `${parent}/${base}`;
      }
    }
    conv.projectKey = primary;
    conv.projectName = display;
    conv.projectPath = primary;
    conv.projectExistsOnDisk = Boolean(existsCache.get(primary));
  }
}

export class UsageScanner {
  constructor(options = {}) {
    this.paths = options.paths || resolveStatsPaths(options);
    this.cache = loadScanCache(this.paths.cachePath, this.paths.legacyCachePath);
    this.archive = loadHistoryArchive(this.paths.archivePath, this.paths.legacyArchivePath);
    this.lastScan = null;
    // Migrate legacy uncompressed JSON files on first load to cut SSD footprint (~10x smaller).
    if (
      this.paths.legacyCachePath &&
      existsSync(this.paths.legacyCachePath) &&
      !existsSync(this.paths.cachePath) &&
      Object.keys(this.cache.entries).length > 0
    ) {
      writeJsonAtomic(this.paths.cachePath, this.paths.dataDir, this.cache, {
        compress: true,
        removeLegacyPath: this.paths.legacyCachePath,
      });
    }
    if (
      this.paths.legacyArchivePath &&
      existsSync(this.paths.legacyArchivePath) &&
      !existsSync(this.paths.archivePath) &&
      Object.keys(this.archive.entries).length > 0
    ) {
      writeJsonAtomic(this.paths.archivePath, this.paths.dataDir, this.archive, {
        compress: true,
        removeLegacyPath: this.paths.legacyArchivePath,
      });
    }
  }

  /**
   * Perform an incremental read-only scan across local DBs, transcripts, and permanent archive.
   * @param {{ force?: boolean, onProgress?: (p: { scanned: number, total: number }) => void }} [options]
   */
  scan(options = {}) {
    const startedMs = Date.now();
    const force = Boolean(options.force);
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

    const summaries = readSummariesDatabase(this.paths.summariesDbPath);

    const dbFiles = new Map();
    if (existsSync(this.paths.conversationsDir)) {
      try {
        for (const name of readdirSync(this.paths.conversationsDir)) {
          const m = UUID_DB_RE.exec(name);
          if (!m) continue;
          dbFiles.set(m[1].toLowerCase(), join(this.paths.conversationsDir, name));
        }
      } catch {
        // Ignore unreadable conversations directory.
      }
    }

    const transcriptFiles = new Map();
    if (existsSync(this.paths.brainDir)) {
      try {
        for (const name of readdirSync(this.paths.brainDir)) {
          if (!UUID_DIR_RE.test(name)) continue;
          const id = name.toLowerCase();
          const tPath = findFallbackTranscriptPath(join(this.paths.brainDir, name));
          if (tPath) transcriptFiles.set(id, tPath);
        }
      } catch {
        // Ignore unreadable brain directory.
      }
    }

    const allIds = [...new Set([...summaries.keys(), ...dbFiles.keys(), ...transcriptFiles.keys()])];
    const totalToScan = allIds.length;
    const liveConversations = [];
    const liveById = new Map();
    const liveSigs = new Map();

    let cacheHits = 0;
    let cacheMisses = 0;
    let sqliteCount = 0;
    let transcriptCount = 0;
    let cacheDirty = false;
    let archiveDirty = false;
    let processed = 0;

    if (onProgress) onProgress({ scanned: 0, total: totalToScan });

    for (const id of allIds) {
      processed++;
      const dbPath = dbFiles.get(id) || '';
      const tPath = transcriptFiles.get(id) || '';
      if (!dbPath && !tPath) continue;

      const sig = `${dbPath ? `db:${fileSignature(dbPath)}` : ''};${tPath ? `tr:${fileSignature(tPath)}` : ''}`;
      let parsed = !force && this.cache.entries[id]?.sig === sig ? this.cache.entries[id].data : null;

      if (parsed) {
        cacheHits++;
      } else {
        cacheMisses++;
        if (dbPath && isSqliteSupported()) {
          parsed = readConversationDatabase(dbPath, id);
        }
        if ((!parsed || parsed.calls.length === 0) && tPath) {
          const fallback = readFallbackTranscript(tPath, id);
          if (fallback && (fallback.calls.length > 0 || fallback.promptTimestamps.length > 0)) {
            parsed = fallback;
          }
        }
        if (parsed) {
          this.cache.entries[id] = { sig, data: parsed };
          cacheDirty = true;
        }
      }

      if (onProgress && (processed % 10 === 0 || processed === totalToScan)) {
        onProgress({ scanned: processed, total: totalToScan });
      }

      if (!parsed) continue;
      if (parsed.source === 'sqlite') sqliteCount++;
      else transcriptCount++;

      const summary = summaries.get(id);
      const lastActivityMs = Math.max(
        summary?.lastModifiedMs || 0,
        parsed.lastTimestampMs || 0,
        parsed.calls[parsed.calls.length - 1]?.timestampMs || 0
      );

      const conv = {
        conversationId: id,
        title: summary?.title || `Session ${id.slice(0, 8)}`,
        workspaces: Array.isArray(summary?.workspaces) ? [...summary.workspaces] : [],
        status: summary?.status || '',
        agentName: summary?.agentName || '',
        parentConversationId: summary?.parentConversationId || '',
        nestingDepth: summary?.nestingDepth || 0,
        stepCount: Math.max(summary?.stepCount || 0, parsed.stepCount || 0),
        promptTimestamps: Array.isArray(parsed.promptTimestamps) ? parsed.promptTimestamps : [],
        firstTimestampMs: parsed.firstTimestampMs || lastActivityMs,
        lastTimestampMs: lastActivityMs,
        calls: parsed.calls,
        source: parsed.source,
        archivedDeleted: false,
        projectKey: UNASSIGNED_PROJECT_KEY,
        projectName: 'Unassigned',
        projectPath: '',
        projectExistsOnDisk: null,
      };
      liveConversations.push(conv);
      liveById.set(id, conv);
      liveSigs.set(id, sig);
    }

    // Inherit parent workspaces for subagents (checking live parents, then archive).
    for (const conv of liveConversations) {
      if (conv.workspaces.length > 0 || !conv.parentConversationId) continue;
      let cursor = conv.parentConversationId;
      for (let hops = 0; cursor && hops < 6; hops++) {
        const parent = liveById.get(cursor) || this.archive.entries[cursor];
        if (!parent) break;
        if (Array.isArray(parent.workspaces) && parent.workspaces.length > 0) {
          conv.workspaces = [...parent.workspaces];
          break;
        }
        cursor = parent.parentConversationId || '';
      }
    }

    // Upsert live conversations into permanent local archive (never pruned on deletion).
    const nowMs = Date.now();
    for (const conv of liveConversations) {
      if (conv.calls.length === 0 && conv.promptTimestamps.length === 0) continue;
      const sig = liveSigs.get(conv.conversationId) || '';
      const existing = this.archive.entries[conv.conversationId];
      if (!isArchiveCurrent(existing, conv, sig)) {
        this.archive.entries[conv.conversationId] = buildPrivacySafeArchiveEntry(conv, sig, nowMs);
        archiveDirty = true;
      }
    }

    // Restore deleted sessions from the permanent archive.
    const conversations = [...liveConversations];
    const allById = new Map(liveById);
    let archivedDeletedConversations = 0;

    for (const [id, entry] of Object.entries(this.archive.entries)) {
      if (liveById.has(id) || !entry || typeof entry !== 'object') continue;
      const calls = Array.isArray(entry.calls) ? entry.calls : [];
      const promptTimestamps = Array.isArray(entry.promptTimestamps) ? entry.promptTimestamps : [];
      if (calls.length === 0 && promptTimestamps.length === 0) continue;

      const restored = {
        conversationId: id,
        title: `Archived ${id.slice(0, 8)}`,
        workspaces: Array.isArray(entry.workspaces) ? [...entry.workspaces] : [],
        status: 'ARCHIVED',
        agentName: '',
        parentConversationId: String(entry.parentConversationId || ''),
        nestingDepth: Number(entry.nestingDepth) || 0,
        stepCount: Number(entry.stepCount) || 0,
        promptTimestamps,
        firstTimestampMs: Number(entry.firstTimestampMs) || 0,
        lastTimestampMs: Number(entry.lastTimestampMs) || 0,
        calls,
        source: String(entry.source || 'archive'),
        archivedDeleted: true,
        projectKey: UNASSIGNED_PROJECT_KEY,
        projectName: 'Unassigned',
        projectPath: '',
        projectExistsOnDisk: null,
      };
      conversations.push(restored);
      allById.set(id, restored);
      archivedDeletedConversations++;
    }

    // Inherit parent workspaces for archived subagents.
    for (const conv of conversations) {
      if (!conv.archivedDeleted || conv.workspaces.length > 0 || !conv.parentConversationId) continue;
      let cursor = conv.parentConversationId;
      for (let hops = 0; cursor && hops < 6; hops++) {
        const parent = allById.get(cursor);
        if (!parent) break;
        if (parent.workspaces.length > 0) {
          conv.workspaces = [...parent.workspaces];
          break;
        }
        cursor = parent.parentConversationId || '';
      }
    }

    assignProjectLabels(conversations);

    // Prune deleted IDs from the fast mtime cache only (never from history archive).
    const liveIdSet = new Set(allIds);
    for (const cachedId of Object.keys(this.cache.entries)) {
      if (!liveIdSet.has(cachedId)) {
        delete this.cache.entries[cachedId];
        cacheDirty = true;
      }
    }

    if (cacheDirty) {
      writeJsonAtomic(this.paths.cachePath, this.paths.dataDir, this.cache, {
        compress: true,
        removeLegacyPath: this.paths.legacyCachePath,
      });
    }
    if (archiveDirty) {
      writeJsonAtomic(this.paths.archivePath, this.paths.dataDir, this.archive, {
        compress: true,
        removeLegacyPath: this.paths.legacyArchivePath,
      });
    }

    conversations.sort((a, b) => b.lastTimestampMs - a.lastTimestampMs);

    const scanDurationMs = Date.now() - startedMs;
    const result = {
      conversations,
      audit: {
        readOnlyVerified: true,
        sqliteSupported: isSqliteSupported(),
        summariesDbPresent: existsSync(this.paths.summariesDbPath),
        totalConversations: conversations.length,
        sqliteConversations: sqliteCount,
        transcriptFallbackConversations: transcriptCount,
        archivedDeletedConversations,
        archiveTotalEntries: Object.keys(this.archive.entries).length,
        cacheHits,
        cacheMisses,
        scanDurationMs,
        scannedAtMs: Date.now(),
      },
    };
    this.lastScan = result;
    return result;
  }
}
