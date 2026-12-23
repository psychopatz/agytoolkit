/**
 * Offline usage statistics aggregator, model normalizer, and cost/savings calculator.
 *
 * Features:
 * - Rolling 5h window (15-min buckets) aligned with Antigravity's 5h quota ring
 * - Today / 7d / 30d / 90d / All / Custom calendar-day ranges (DST-safe)
 * - Offline API-equivalent cost + "Saved by Cache" dollar estimate (USD / PHP / EUR)
 * - Live LS model display-name fallback before falling back to prettified IDs
 * - Models, Projects (including deleted folders), and Top Sessions breakdowns
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_STATS_PREFERENCES, UNASSIGNED_PROJECT_KEY } from './stats-scanner.mjs';

export const DEFAULT_PRICING_PATH = fileURLToPath(new URL('./stats-pricing.json', import.meta.url));
export const DEFAULT_FX_RATES = Object.freeze({ USD: 1, PHP: 58.5, EUR: 0.92 });

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const VALID_RANGES = new Set(['5h', 'today', '7d', '30d', '90d', 'all', 'custom']);
const MAX_TOP_SESSIONS = 50;

const BUILTIN_ENUM_LABELS = Object.freeze({
  MODEL_GOOGLE_GEMINI_2_5_PRO: { modelId: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  MODEL_GOOGLE_GEMINI_2_5_FLASH: { modelId: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING: {
    modelId: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash (Thinking)',
  },
  MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING_TOOLS: {
    modelId: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash',
  },
  MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE: {
    modelId: 'gemini-2.5-flash-lite',
    label: 'Gemini 2.5 Flash Lite',
  },
  MODEL_CLAUDE_4_SONNET: { modelId: 'claude-sonnet-4', label: 'Claude 4 Sonnet' },
  MODEL_CLAUDE_4_SONNET_THINKING: {
    modelId: 'claude-sonnet-4',
    label: 'Claude 4 Sonnet (Thinking)',
  },
  MODEL_CLAUDE_4_OPUS: { modelId: 'claude-opus-4', label: 'Claude 4 Opus' },
  MODEL_CLAUDE_4_OPUS_THINKING: { modelId: 'claude-opus-4', label: 'Claude 4 Opus (Thinking)' },
  MODEL_CLAUDE_4_5_SONNET: { modelId: 'claude-sonnet-4-5', label: 'Claude 4.5 Sonnet' },
  MODEL_CLAUDE_4_5_SONNET_THINKING: {
    modelId: 'claude-sonnet-4-5',
    label: 'Claude 4.5 Sonnet (Thinking)',
  },
  MODEL_CLAUDE_4_5_HAIKU: { modelId: 'claude-haiku-4-5', label: 'Claude 4.5 Haiku' },
  MODEL_CLAUDE_4_5_HAIKU_THINKING: {
    modelId: 'claude-haiku-4-5',
    label: 'Claude 4.5 Haiku (Thinking)',
  },
  MODEL_OPENAI_GPT_OSS_120B_MEDIUM: {
    modelId: 'gpt-oss-120b-medium',
    label: 'GPT-OSS 120B (Medium)',
  },
});

let defaultCatalogCache = null;

/**
 * Load the offline reference pricing catalog from JSON.
 * @param {string} [catalogPath]
 */
export function loadPricingCatalog(catalogPath = DEFAULT_PRICING_PATH) {
  if (defaultCatalogCache && catalogPath === DEFAULT_PRICING_PATH) {
    return defaultCatalogCache;
  }
  let catalog = {
    catalogVersion: '2026.12.21.1',
    updatedAt: '2026-12-21',
    fxRates: { ...DEFAULT_FX_RATES },
    pricing: {},
    placeholders: {},
  };
  if (catalogPath && existsSync(catalogPath)) {
    try {
      const parsed = JSON.parse(readFileSync(catalogPath, 'utf8'));
      if (parsed && typeof parsed.pricing === 'object') {
        catalog = {
          catalogVersion: String(parsed.catalogVersion || catalog.catalogVersion),
          updatedAt: String(parsed.updatedAt || catalog.updatedAt),
          fxRates: { ...DEFAULT_FX_RATES, ...(parsed.fxRates || {}) },
          pricing: parsed.pricing || {},
          placeholders: parsed.placeholders || {},
        };
      }
    } catch {
      // Fallback to empty catalog cleanly.
    }
  }
  if (catalogPath === DEFAULT_PRICING_PATH) {
    defaultCatalogCache = catalog;
  }
  return catalog;
}

/**
 * Build a lookup map from Antigravity's live `/api/models` cache (LS RPC) so brand-new
 * placeholder model enums resolve to human labels automatically before catalog updates.
 * @param {Array<{ label?: string, modelEnum?: string, modelId?: string }>} liveModels
 * @returns {Map<string, { label: string, modelId: string }>}
 */
export function buildLiveModelMap(liveModels = []) {
  const map = new Map();
  if (!Array.isArray(liveModels)) return map;
  for (const m of liveModels) {
    if (!m || !m.label) continue;
    const entry = {
      label: String(m.label).trim(),
      modelId: String(m.modelId || '').trim(),
    };
    if (m.modelEnum) map.set(String(m.modelEnum).trim(), entry);
    if (m.modelId) map.set(String(m.modelId).trim().toLowerCase(), entry);
  }
  return map;
}

export function prettifyModelId(id) {
  if (!id || id === 'unknown') return 'Unknown Model';
  let cleaned = String(id).trim().replace(/^models\//i, '');
  cleaned = cleaned
    .replace(/-tiered(?=-|$)/gi, '')
    .replace(/-exp-[a-z0-9]+$/gi, '')
    .replace(/-(?:control|trial|preview)$/gi, '')
    .replace(/-(?:n|r|b)$/gi, '');

  let prev = '';
  while (prev !== cleaned) {
    prev = cleaned;
    cleaned = cleaned.replace(/(\d)-(\d)/g, '$1.$2');
  }

  return cleaned
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\bGpt\b/g, 'GPT')
    .replace(/\bOss\b/g, 'OSS')
    .replace(/\bXhigh\b/gi, 'XHigh');
}

export function splitModelBaseAndEffort(label, modelId = '') {
  const raw = String(label || '').trim();
  let baseName = raw;
  let effort = '';

  const paren = /^(.*?)\s*\((Low|Medium|High|XHigh|Max|Extra|Thinking|Orchestrator|Default)\)\s*$/i.exec(
    baseName
  );
  if (paren) {
    baseName = paren[1].trim();
    effort = paren[2].toLowerCase();
  } else {
    const tail = /^(.*?)\s+(Low|Medium|High|XHigh|Max|Thinking)\s*$/i.exec(baseName);
    if (tail && tail[1].trim().length >= 3) {
      baseName = tail[1].trim();
      effort = tail[2].toLowerCase();
    }
  }

  if (!effort && modelId) {
    const idEffort = /(?:^|[-_])(xhigh|max|high|medium|low|thinking)$/i.exec(String(modelId));
    if (idEffort) effort = idEffort[1].toLowerCase();
  }

  return { baseName: baseName || raw || 'Unknown Model', effort };
}

function matchPricingEntry(pricing, canonicalId) {
  if (!canonicalId || !pricing) return null;
  const lower = canonicalId.toLowerCase();
  if (pricing[lower]) return pricing[lower];

  const stripped = lower
    .replace(/-tiered(?=-|$)/g, '')
    .replace(/-exp-[a-z0-9]+$/g, '')
    .replace(/-(?:trial|control|preview|exp|n|r|b)$/g, '')
    .replace(/-\d{8}$/g, '');
  if (pricing[stripped]) return pricing[stripped];

  let bestKey = '';
  for (const key of Object.keys(pricing)) {
    if (lower.startsWith(key) || stripped.startsWith(key)) {
      if (key.length > bestKey.length) bestKey = key;
    }
  }
  if (bestKey) return pricing[bestKey];

  for (const suffix of ['-medium', '-high', '-low']) {
    if (pricing[`${stripped}${suffix}`]) return pricing[`${stripped}${suffix}`];
    if (pricing[`${lower}${suffix}`]) return pricing[`${lower}${suffix}`];
  }
  return null;
}

function activeRateAt(entry, timestampMs) {
  if (!entry) return null;
  if (Array.isArray(entry.phases) && entry.phases.length > 0 && timestampMs > 0) {
    for (const phase of entry.phases) {
      const fromMs = phase.from ? Date.parse(phase.from) : 0;
      const untilMs = phase.until ? Date.parse(phase.until) : Infinity;
      if (timestampMs >= fromMs && timestampMs < untilMs) {
        return {
          input: Number(phase.input) || 0,
          cache: Number(phase.cache) || 0,
          output: Number(phase.output) || 0,
        };
      }
    }
  }
  return {
    input: Number(entry.input) || 0,
    cache: Number(entry.cache) || 0,
    output: Number(entry.output) || 0,
  };
}

function providerForFamily(family) {
  if (family === 'Gemini') return 'Google';
  if (family === 'Claude') return 'Anthropic';
  if (family === 'OpenAI' || family === 'GPT') return 'OpenAI';
  return 'Other';
}

export function resolveModelMeta(
  rawModel,
  displayNameHint = '',
  catalog = loadPricingCatalog(),
  liveModelMap = null
) {
  const raw = String(rawModel || '').trim();
  const cleanRaw = raw.replace(/^models\//i, '');
  let modelId = cleanRaw || 'unknown';
  let label = String(displayNameHint || '').trim();

  // 1. Live LS RPC model registry fallback (handles newest Antigravity models immediately)
  const liveMatch =
    liveModelMap?.get(cleanRaw) || liveModelMap?.get(cleanRaw.toLowerCase()) || null;
  if (liveMatch) {
    if (liveMatch.modelId) modelId = liveMatch.modelId;
    if (!label && liveMatch.label) label = liveMatch.label;
  }

  // 2. Offline placeholder / static enum catalog
  if (catalog.placeholders?.[cleanRaw]) {
    const ph = catalog.placeholders[cleanRaw];
    if (modelId === cleanRaw && ph.modelId) modelId = ph.modelId;
    if (!label && ph.label) label = ph.label;
  } else if (BUILTIN_ENUM_LABELS[cleanRaw]) {
    if (modelId === cleanRaw) modelId = BUILTIN_ENUM_LABELS[cleanRaw].modelId;
    if (!label) label = BUILTIN_ENUM_LABELS[cleanRaw].label;
  }

  const normalizedId = modelId.toLowerCase();
  const pricingEntry = matchPricingEntry(catalog.pricing, normalizedId);
  const rawFamily =
    pricingEntry?.family ||
    (/claude|opus|sonnet|haiku|fable/i.test(normalizedId)
      ? 'Claude'
      : /gpt|openai|^o[134]\b/i.test(normalizedId)
        ? 'OpenAI'
        : /gemini|neon|carbon|argon|hydrogen|helium|helix|orchestrator/i.test(normalizedId)
          ? 'Gemini'
          : 'Other');
  const family = rawFamily === 'GPT' ? 'OpenAI' : rawFamily;

  if (!label) {
    label = prettifyModelId(normalizedId);
  }

  const { baseName, effort } = splitModelBaseAndEffort(label, normalizedId);
  const providerLabel = providerForFamily(family);
  const groupKey = `${family.toLowerCase()}::${baseName.toLowerCase()}::${effort.toLowerCase()}`;

  return {
    rawModel: raw || 'unknown',
    modelId: normalizedId,
    groupKey,
    label: effort ? `${baseName} (${effort})` : baseName,
    baseName,
    effort,
    family,
    providerLabel,
    pricingEntry,
  };
}

/**
 * Compute API-equivalent USD cost, USD saved by prompt cache hits, and weighted
 * input-equivalent quota burn tokens (accounting for cache discount AND output
 * token multiplier).
 */
export function computeStepBurn(call, modelMeta) {
  const input = Math.max(0, Number(call?.inputTokens) || 0);
  const cacheRead = Math.max(0, Number(call?.cacheReadTokens) || 0);
  const output = Math.max(0, Number(call?.outputTokens) || 0);
  const rate = activeRateAt(modelMeta?.pricingEntry, call?.timestampMs || 0);

  const modelLower = String(modelMeta?.modelId || call?.model || '').toLowerCase();
  const isGemini4 = /gemini-?4|neon|helium|hydrogen|carbon|argon|helix/i.test(modelLower);
  const cacheWeight =
    rate && rate.input > 0 ? Math.max(0, rate.cache / rate.input) : isGemini4 ? 0.05 : 0.1;
  const outputWeight =
    rate && rate.input > 0 ? Math.max(1, rate.output / rate.input) : 5;

  const billedEqTokens = Math.round(input + cacheRead * cacheWeight + output * outputWeight);
  const uncachedEqTokens = Math.round(input + cacheRead + output * outputWeight);
  const savedEqTokens = Math.max(0, uncachedEqTokens - billedEqTokens);
  const effectiveSavePct =
    uncachedEqTokens > 0
      ? Math.round((savedEqTokens / uncachedEqTokens) * 1000) / 10
      : 0;

  let costUsd = null;
  let savingsUsd = 0;
  if (rate) {
    const c = (input * rate.input + cacheRead * rate.cache + output * rate.output) / 1_000_000;
    const s =
      cacheRead > 0 && rate.input > rate.cache
        ? (cacheRead * (rate.input - rate.cache)) / 1_000_000
        : 0;
    costUsd = Number.isFinite(c) && c >= 0 ? c : null;
    savingsUsd = Number.isFinite(s) && s >= 0 ? s : 0;
  }

  return {
    billedEqTokens,
    uncachedEqTokens,
    savedEqTokens,
    effectiveSavePct,
    cacheWeight: Math.round(cacheWeight * 1000) / 1000,
    outputWeight: Math.round(outputWeight * 100) / 100,
    costUsd,
    savingsUsd,
  };
}

export function computeCallEconomicsUsd(call, modelMeta) {
  const { costUsd, savingsUsd } = computeStepBurn(call, modelMeta);
  return { costUsd, savingsUsd };
}

export function toLocalDateKey(tsMs) {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
}

export function parseLocalDateKey(key) {
  const m = DATE_KEY_RE.exec(String(key || '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(y, mo - 1, day, 0, 0, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== day) return null;
  return dt;
}

function startOfLocalDay(tsMs) {
  const d = new Date(tsMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function endOfLocalDayMs(tsMs) {
  const d = new Date(tsMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
}

function addLocalDays(dateObj, delta) {
  return new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate() + delta, 0, 0, 0, 0);
}

function enumerateDateKeys(startObj, endObj) {
  const out = [];
  let cursor = new Date(startObj.getFullYear(), startObj.getMonth(), startObj.getDate(), 0, 0, 0, 0);
  const endKey = toLocalDateKey(endObj.getTime());
  for (let i = 0; i < 3660; i++) {
    const key = toLocalDateKey(cursor.getTime());
    out.push(key);
    if (key >= endKey) break;
    cursor = addLocalDays(cursor, 1);
  }
  return out;
}

export function computeStreaks(activeDayKeys, todayKey) {
  if (!activeDayKeys || activeDayKeys.size === 0) {
    return { longestStreakDays: 0, currentStreakDays: 0 };
  }
  const sorted = [...activeDayKeys].sort();
  let longest = 1;
  let run = 1;

  for (let i = 1; i < sorted.length; i++) {
    const prev = parseLocalDateKey(sorted[i - 1]);
    if (!prev) {
      run = 1;
      continue;
    }
    const nextExpected = toLocalDateKey(addLocalDays(prev, 1).getTime());
    if (sorted[i] === nextExpected) {
      run++;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  let current = 0;
  const todayObj = parseLocalDateKey(todayKey);
  if (todayObj) {
    let cursor = todayObj;
    const yesterdayKey = toLocalDateKey(addLocalDays(todayObj, -1).getTime());
    if (!activeDayKeys.has(todayKey) && activeDayKeys.has(yesterdayKey)) {
      cursor = addLocalDays(todayObj, -1);
    }
    while (activeDayKeys.has(toLocalDateKey(cursor.getTime()))) {
      current++;
      cursor = addLocalDays(cursor, -1);
    }
  }

  return { longestStreakDays: longest, currentStreakDays: current };
}

function mean(nums) {
  if (!nums.length) return null;
  let sum = 0;
  for (const n of nums) sum += n;
  return Number((sum / nums.length).toFixed(1));
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return null;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.floor((sortedNums.length - 1) * p)));
  return Number(sortedNums[idx].toFixed(2));
}

function resolveRangeSpec(rawRange, startDateStr, endDateStr, nowMs) {
  const range = VALID_RANGES.has(rawRange) ? rawRange : 'all';
  const todayStart = startOfLocalDay(nowMs);
  const todayEndMs = endOfLocalDayMs(nowMs);
  const todayKey = toLocalDateKey(nowMs);

  if (range === '5h') {
    const fiveHoursMs = 5 * 60 * 60 * 1000;
    const startMs = nowMs - fiveHoursMs;
    return {
      range: '5h',
      granularity: '15m',
      startMs,
      endMs: nowMs,
      startDateKey: toLocalDateKey(startMs),
      endDateKey: todayKey,
      bounded: true,
    };
  }

  if (range === 'today') {
    return {
      range: 'today',
      granularity: 'hourly',
      startMs: todayStart.getTime(),
      endMs: todayEndMs,
      startDateKey: todayKey,
      endDateKey: todayKey,
      bounded: true,
    };
  }

  if (range === '7d' || range === '30d' || range === '90d') {
    const days = range === '7d' ? 7 : range === '30d' ? 30 : 90;
    const startObj = addLocalDays(todayStart, -(days - 1));
    return {
      range,
      granularity: 'daily',
      startMs: startObj.getTime(),
      endMs: todayEndMs,
      startDateKey: toLocalDateKey(startObj.getTime()),
      endDateKey: todayKey,
      bounded: true,
    };
  }

  if (range === 'custom') {
    let sObj = parseLocalDateKey(startDateStr) || addLocalDays(todayStart, -6);
    let eObj = parseLocalDateKey(endDateStr) || todayStart;
    if (sObj.getTime() > eObj.getTime()) {
      const tmp = sObj;
      sObj = eObj;
      eObj = tmp;
    }
    const sKey = toLocalDateKey(sObj.getTime());
    const eKey = toLocalDateKey(eObj.getTime());
    return {
      range: 'custom',
      granularity: sKey === eKey ? 'hourly' : 'daily',
      startMs: sObj.getTime(),
      endMs: endOfLocalDayMs(eObj.getTime()),
      startDateKey: sKey,
      endDateKey: eKey,
      bounded: true,
    };
  }

  return {
    range: 'all',
    granularity: 'daily',
    startMs: 0,
    endMs: todayEndMs,
    startDateKey: '',
    endDateKey: todayKey,
    bounded: false,
  };
}

function buildProjectsDropdown(conversations) {
  const map = new Map();
  for (const c of conversations) {
    const key = c.projectKey || UNASSIGNED_PROJECT_KEY;
    let item = map.get(key);
    if (!item) {
      item = {
        key,
        name: c.projectName || 'Unassigned',
        existsOnDisk: c.projectExistsOnDisk ?? null,
        sessionCount: 0,
        callCount: 0,
      };
      map.set(key, item);
    }
    if (!c.parentConversationId) item.sessionCount++;
    item.callCount += c.calls.length;
  }

  return [...map.values()]
    .sort((a, b) => {
      if (a.key === UNASSIGNED_PROJECT_KEY) return 1;
      if (b.key === UNASSIGNED_PROJECT_KEY) return -1;
      return b.callCount - a.callCount || b.sessionCount - a.sessionCount || a.name.localeCompare(b.name);
    })
    .map(({ key, name, existsOnDisk, sessionCount }) => ({
      key,
      name,
      existsOnDisk,
      sessionCount,
    }));
}

function makeEmptyBucket(key, label, dateKey) {
  return {
    key,
    label,
    dateKey,
    steps: 0,
    prompts: 0,
    sessionIds: new Set(),
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
  };
}

function formatClockHHMM(tsMs) {
  const d = new Date(tsMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Aggregate a scan result into the complete Usage Statistics dashboard payload.
 * @param {object} scanResult
 * @param {object} [options]
 */
export function aggregateUsageStats(scanResult, options = {}) {
  const nowMs = Number(options.nowMs) || Date.now();
  const catalog = options.catalog || loadPricingCatalog();
  const liveModelMap = options.liveModelMap || buildLiveModelMap(options.liveModels || []);
  const preferences = { ...DEFAULT_STATS_PREFERENCES, ...(options.preferences || {}) };
  const allConversations = scanResult?.conversations || [];
  const projects = buildProjectsDropdown(allConversations);

  const selectedProject =
    options.project && options.project !== 'all' && projects.some((p) => p.key === options.project)
      ? options.project
      : 'all';

  const rangeSpec = resolveRangeSpec(options.range || 'all', options.startDate, options.endDate, nowMs);
  const todayKey = toLocalDateKey(nowMs);

  const scopedConversations =
    selectedProject === 'all'
      ? allConversations
      : allConversations.filter((c) => c.projectKey === selectedProject);

  let topLevelSessions = 0;
  let subagentSessions = 0;
  let topLevelPrompts = 0;
  let subagentPrompts = 0;
  let totalSteps = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalResponseOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalCostUsd = 0;
  let totalCacheSavingsUsd = 0;

  const activeDayKeys = new Set();
  const matchedEvents = [];
  const modelGroups = new Map();
  const projectGroups = new Map();
  const sessionRows = [];
  const globalStreamTps = [];
  const globalTtft = [];
  let earliestActiveMs = Infinity;

  for (const conv of scopedConversations) {
    const isSubagent = Boolean(conv.parentConversationId);
    const filteredCalls = [];

    for (const call of conv.calls) {
      const ts = call.timestampMs || (rangeSpec.bounded ? 0 : conv.lastTimestampMs || 0);
      if (rangeSpec.bounded && (!ts || ts < rangeSpec.startMs || ts > rangeSpec.endMs)) continue;
      filteredCalls.push({ call, ts });
    }

    const filteredPrompts = [];
    for (const pts of conv.promptTimestamps || []) {
      const ts = pts || (rangeSpec.bounded ? 0 : conv.lastTimestampMs || 0);
      if (rangeSpec.bounded && (!ts || ts < rangeSpec.startMs || ts > rangeSpec.endMs)) continue;
      filteredPrompts.push(ts);
    }

    if (filteredCalls.length === 0 && filteredPrompts.length === 0) continue;

    const pKey = conv.projectKey || UNASSIGNED_PROJECT_KEY;
    let pGroup = projectGroups.get(pKey);
    if (!pGroup) {
      pGroup = {
        key: pKey,
        name: conv.projectName || 'Unassigned',
        path: conv.projectPath || '',
        existsOnDisk: conv.projectExistsOnDisk ?? null,
        sessions: 0,
        subagents: 0,
        prompts: 0,
        steps: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        cacheSavingsUsd: 0,
        models: new Map(),
      };
      projectGroups.set(pKey, pGroup);
    }

    if (isSubagent) {
      subagentSessions++;
      subagentPrompts += filteredPrompts.length;
      pGroup.subagents++;
    } else {
      topLevelSessions++;
      topLevelPrompts += filteredPrompts.length;
      pGroup.sessions++;
      pGroup.prompts += filteredPrompts.length;
    }

    for (const ts of filteredPrompts) {
      if (ts > 0) {
        const dk = toLocalDateKey(ts);
        activeDayKeys.add(dk);
        if (ts < earliestActiveMs) earliestActiveMs = ts;
        if (!isSubagent) {
          matchedEvents.push({
            kind: 'prompt',
            ts,
            dateKey: dk,
            conversationId: conv.conversationId,
            isSubagent,
          });
        }
      }
    }

    let sessInput = 0;
    let sessOutput = 0;
    let sessReasoning = 0;
    let sessCacheRead = 0;
    let sessTotalTokens = 0;
    let sessCostUsd = 0;
    let sessSavingsUsd = 0;
    let sessLastTs = conv.lastTimestampMs || 0;
    const sessModelTokens = new Map();

    for (const { call, ts } of filteredCalls) {
      const meta = resolveModelMeta(call.model, call.modelDisplayName, catalog, liveModelMap);
      const { costUsd, savingsUsd } = computeCallEconomicsUsd(call, meta);
      const costVal = costUsd !== null && Number.isFinite(costUsd) ? costUsd : 0;

      const inputTokens = call.inputTokens || 0;
      const outputTokens = call.outputTokens || 0;
      const reasoningTokens = call.thinkingTokens || 0;
      const responseOutputTokens =
        call.responseOutputTokens || Math.max(0, outputTokens - reasoningTokens);
      const cacheReadTokens = call.cacheReadTokens || 0;
      const cacheWriteTokens = call.cacheWriteTokens || 0;
      const callTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

      totalSteps++;
      totalInput += inputTokens;
      totalOutput += outputTokens;
      totalReasoning += reasoningTokens;
      totalResponseOutput += responseOutputTokens;
      totalCacheRead += cacheReadTokens;
      totalCacheWrite += cacheWriteTokens;
      totalCostUsd += costVal;
      totalCacheSavingsUsd += savingsUsd;

      sessInput += inputTokens;
      sessOutput += outputTokens;
      sessReasoning += reasoningTokens;
      sessCacheRead += cacheReadTokens;
      sessTotalTokens += callTokens;
      sessCostUsd += costVal;
      sessSavingsUsd += savingsUsd;
      if (ts > sessLastTs) sessLastTs = ts;
      sessModelTokens.set(meta.label, (sessModelTokens.get(meta.label) || 0) + callTokens);

      pGroup.steps++;
      pGroup.inputTokens += inputTokens;
      pGroup.outputTokens += outputTokens;
      pGroup.reasoningTokens += reasoningTokens;
      pGroup.cacheReadTokens += cacheReadTokens;
      pGroup.cacheWriteTokens += cacheWriteTokens;
      pGroup.totalTokens += callTokens;
      pGroup.costUsd += costVal;
      pGroup.cacheSavingsUsd += savingsUsd;

      let pm = pGroup.models.get(meta.groupKey);
      if (!pm) {
        pm = {
          baseName: meta.baseName,
          effort: meta.effort,
          label: meta.label,
          totalTokens: 0,
          costUsd: 0,
        };
        pGroup.models.set(meta.groupKey, pm);
      }
      pm.totalTokens += callTokens;
      pm.costUsd += costVal;

      if (ts > 0) {
        const dk = toLocalDateKey(ts);
        activeDayKeys.add(dk);
        if (ts < earliestActiveMs) earliestActiveMs = ts;
        matchedEvents.push({
          kind: 'call',
          ts,
          dateKey: dk,
          conversationId: conv.conversationId,
          isSubagent,
          inputTokens,
          outputTokens,
          reasoningTokens,
          cacheReadTokens,
          cacheWriteTokens,
          totalTokens: callTokens,
          costUsd: costVal,
          cacheSavingsUsd: savingsUsd,
        });
      }

      let mGroup = modelGroups.get(meta.groupKey);
      if (!mGroup) {
        mGroup = {
          key: meta.groupKey,
          baseName: meta.baseName,
          effort: meta.effort,
          label: meta.label,
          family: meta.family,
          providerLabel: meta.providerLabel,
          steps: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          responseOutputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          cacheSavingsUsd: 0,
          pricedCalls: 0,
          tpsList: [],
          streamTpsList: [],
          ttftList: [],
        };
        modelGroups.set(meta.groupKey, mGroup);
      }

      mGroup.steps++;
      mGroup.inputTokens += inputTokens;
      mGroup.outputTokens += outputTokens;
      mGroup.reasoningTokens += reasoningTokens;
      mGroup.responseOutputTokens += responseOutputTokens;
      mGroup.cacheReadTokens += cacheReadTokens;
      mGroup.cacheWriteTokens += cacheWriteTokens;
      mGroup.totalTokens += callTokens;
      if (costUsd !== null && Number.isFinite(costUsd)) {
        mGroup.costUsd += costUsd;
        mGroup.cacheSavingsUsd += savingsUsd;
        mGroup.pricedCalls++;
      }
      if (call.tps !== null && outputTokens >= 20) mGroup.tpsList.push(call.tps);
      if (call.streamingTps !== null && outputTokens >= 20) {
        mGroup.streamTpsList.push(call.streamingTps);
        globalStreamTps.push(call.streamingTps);
      }
      if (call.ttftSec !== null) {
        mGroup.ttftList.push(call.ttftSec);
        globalTtft.push(call.ttftSec);
      }
    }

    if (filteredCalls.length > 0) {
      let topModel = 'Unknown';
      let topModelToks = -1;
      for (const [mLabel, toks] of sessModelTokens.entries()) {
        if (toks > topModelToks) {
          topModelToks = toks;
          topModel = mLabel;
        }
      }
      const sessInAll = sessInput + sessCacheRead;
      sessionRows.push({
        conversationId: conv.conversationId,
        title: conv.title || `Session ${conv.conversationId.slice(0, 8)}`,
        projectKey: pKey,
        projectName: conv.projectName || 'Unassigned',
        topModel,
        isSubagent,
        archivedDeleted: Boolean(conv.archivedDeleted),
        prompts: filteredPrompts.length,
        steps: filteredCalls.length,
        inputTokens: sessInput,
        outputTokens: sessOutput,
        reasoningTokens: sessReasoning,
        cacheReadTokens: sessCacheRead,
        totalTokens: sessTotalTokens,
        cacheHitRatePct:
          sessInAll > 0 ? Number(((sessCacheRead / sessInAll) * 100).toFixed(1)) : 0,
        costUsd: Number(sessCostUsd.toFixed(4)),
        cacheSavingsUsd: Number(sessSavingsUsd.toFixed(4)),
        lastTimestampMs: sessLastTs,
      });
    }
  }

  // Build activity buckets (15m for 5h, hourly for today/single-day, daily otherwise)
  const buckets = [];
  let effectiveStartDateKey = rangeSpec.startDateKey;
  const effectiveEndDateKey = rangeSpec.endDateKey || todayKey;

  if (rangeSpec.granularity === '15m') {
    const slotMs = 15 * 60 * 1000;
    const alignedEnd = Math.ceil(nowMs / slotMs) * slotMs;
    const slotCount = 20; // 20 * 15m = 5 hours
    const alignedStart = alignedEnd - slotCount * slotMs;

    for (let i = 0; i < slotCount; i++) {
      const slotStart = alignedStart + i * slotMs;
      const lbl = formatClockHHMM(slotStart);
      buckets.push(makeEmptyBucket(`slot-${i}`, lbl, toLocalDateKey(slotStart)));
    }
    for (const ev of matchedEvents) {
      const idx = Math.floor((ev.ts - alignedStart) / slotMs);
      if (idx < 0 || idx >= slotCount) continue;
      const b = buckets[idx];
      if (!ev.isSubagent) b.sessionIds.add(ev.conversationId);
      if (ev.kind === 'prompt') {
        b.prompts++;
      } else {
        b.steps++;
        b.inputTokens += ev.inputTokens;
        b.outputTokens += ev.outputTokens;
        b.reasoningTokens += ev.reasoningTokens;
        b.cacheReadTokens += ev.cacheReadTokens;
        b.cacheWriteTokens += ev.cacheWriteTokens;
        b.totalTokens += ev.totalTokens;
        b.costUsd += ev.costUsd;
        b.cacheSavingsUsd += ev.cacheSavingsUsd;
      }
    }
  } else if (rangeSpec.granularity === 'hourly') {
    const dk = effectiveStartDateKey || todayKey;
    const byHour = new Map();
    for (let h = 0; h < 24; h++) {
      const hh = `${String(h).padStart(2, '0')}:00`;
      const b = makeEmptyBucket(`${dk}T${hh}`, hh, dk);
      buckets.push(b);
      byHour.set(h, b);
    }
    for (const ev of matchedEvents) {
      const b = byHour.get(new Date(ev.ts).getHours());
      if (!b) continue;
      if (!ev.isSubagent) b.sessionIds.add(ev.conversationId);
      if (ev.kind === 'prompt') {
        b.prompts++;
      } else {
        b.steps++;
        b.inputTokens += ev.inputTokens;
        b.outputTokens += ev.outputTokens;
        b.reasoningTokens += ev.reasoningTokens;
        b.cacheReadTokens += ev.cacheReadTokens;
        b.cacheWriteTokens += ev.cacheWriteTokens;
        b.totalTokens += ev.totalTokens;
        b.costUsd += ev.costUsd;
        b.cacheSavingsUsd += ev.cacheSavingsUsd;
      }
    }
  } else {
    const endObj = parseLocalDateKey(effectiveEndDateKey) || startOfLocalDay(nowMs);
    let startObj;
    if (rangeSpec.bounded && effectiveStartDateKey) {
      startObj = parseLocalDateKey(effectiveStartDateKey) || addLocalDays(endObj, -13);
    } else if (Number.isFinite(earliestActiveMs)) {
      startObj = startOfLocalDay(earliestActiveMs);
      effectiveStartDateKey = toLocalDateKey(startObj.getTime());
    } else {
      startObj = addLocalDays(endObj, -13);
      effectiveStartDateKey = toLocalDateKey(startObj.getTime());
    }

    const byDay = new Map();
    for (const dk of enumerateDateKeys(startObj, endObj)) {
      const b = makeEmptyBucket(dk, dk, dk);
      buckets.push(b);
      byDay.set(dk, b);
    }
    for (const ev of matchedEvents) {
      const b = byDay.get(ev.dateKey);
      if (!b) continue;
      if (!ev.isSubagent) b.sessionIds.add(ev.conversationId);
      if (ev.kind === 'prompt') {
        b.prompts++;
      } else {
        b.steps++;
        b.inputTokens += ev.inputTokens;
        b.outputTokens += ev.outputTokens;
        b.reasoningTokens += ev.reasoningTokens;
        b.cacheReadTokens += ev.cacheReadTokens;
        b.cacheWriteTokens += ev.cacheWriteTokens;
        b.totalTokens += ev.totalTokens;
        b.costUsd += ev.costUsd;
        b.cacheSavingsUsd += ev.cacheSavingsUsd;
      }
    }
  }

  let maxSteps = 0;
  let maxTokens = 0;
  let maxCostUsd = 0;
  const serializedBuckets = buckets.map((b) => {
    const costRounded = Number(b.costUsd.toFixed(4));
    if (b.steps > maxSteps) maxSteps = b.steps;
    if (b.totalTokens > maxTokens) maxTokens = b.totalTokens;
    if (costRounded > maxCostUsd) maxCostUsd = costRounded;
    return {
      key: b.key,
      label: b.label,
      dateKey: b.dateKey,
      steps: b.steps,
      prompts: b.prompts,
      sessions: b.sessionIds.size,
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      reasoningTokens: b.reasoningTokens,
      cacheReadTokens: b.cacheReadTokens,
      cacheWriteTokens: b.cacheWriteTokens,
      totalTokens: b.totalTokens,
      costUsd: costRounded,
      cacheSavingsUsd: Number(b.cacheSavingsUsd.toFixed(4)),
    };
  });

  const totalTokens = totalInput + totalOutput + totalCacheRead + totalCacheWrite;
  const totalInputAll = totalInput + totalCacheRead;
  const cacheHitRatePct =
    totalInputAll > 0 ? Number(((totalCacheRead / totalInputAll) * 100).toFixed(1)) : 0;
  const reasoningSharePct =
    totalOutput > 0 ? Number(((totalReasoning / totalOutput) * 100).toFixed(1)) : 0;
  const uncachedEquivalentUsd = totalCostUsd + totalCacheSavingsUsd;
  const cacheSavingsPct =
    uncachedEquivalentUsd > 0
      ? Number(((totalCacheSavingsUsd / uncachedEquivalentUsd) * 100).toFixed(1))
      : 0;

  const sessionDenom = topLevelSessions > 0 ? topLevelSessions : subagentSessions;
  const costPerSessionUsd = sessionDenom > 0 ? Number((totalCostUsd / sessionDenom).toFixed(4)) : 0;
  const costPerMillionTokensUsd =
    totalTokens > 0 ? Number(((totalCostUsd / totalTokens) * 1_000_000).toFixed(4)) : 0;
  const tokensPerSession = sessionDenom > 0 ? Math.round(totalTokens / sessionDenom) : 0;
  const stepsPerSession = sessionDenom > 0 ? Number((totalSteps / sessionDenom).toFixed(1)) : 0;

  globalTtft.sort((a, b) => a - b);
  const avgStreamingTps = mean(globalStreamTps);
  const medianTtftSec = percentile(globalTtft, 0.5);

  const { longestStreakDays, currentStreakDays } = computeStreaks(activeDayKeys, todayKey);
  const pctOfTotal = (val) => (totalTokens > 0 ? Number(((val / totalTokens) * 100).toFixed(1)) : 0);

  const tokenComposition = [
    { key: 'input', tokens: totalInput, pct: pctOfTotal(totalInput) },
    { key: 'output', tokens: totalOutput, pct: pctOfTotal(totalOutput) },
    { key: 'cacheRead', tokens: totalCacheRead, pct: pctOfTotal(totalCacheRead) },
    ...(totalCacheWrite > 0
      ? [{ key: 'cacheWrite', tokens: totalCacheWrite, pct: pctOfTotal(totalCacheWrite) }]
      : []),
  ];

  const models = [...modelGroups.values()]
    .map((g) => {
      g.tpsList.sort((a, b) => a - b);
      g.streamTpsList.sort((a, b) => a - b);
      g.ttftList.sort((a, b) => a - b);
      const inAll = g.inputTokens + g.cacheReadTokens;
      return {
        key: g.key,
        baseName: g.baseName,
        effort: g.effort,
        label: g.label,
        family: g.family,
        providerLabel: g.providerLabel,
        steps: g.steps,
        inputTokens: g.inputTokens,
        outputTokens: g.outputTokens,
        reasoningTokens: g.reasoningTokens,
        responseOutputTokens: g.responseOutputTokens,
        cacheReadTokens: g.cacheReadTokens,
        cacheWriteTokens: g.cacheWriteTokens,
        totalTokens: g.totalTokens,
        cacheHitRatePct: inAll > 0 ? Number(((g.cacheReadTokens / inAll) * 100).toFixed(1)) : 0,
        costUsd: Number(g.costUsd.toFixed(4)),
        cacheSavingsUsd: Number(g.cacheSavingsUsd.toFixed(4)),
        pricedCalls: g.pricedCalls,
        avgTps: mean(g.tpsList),
        avgStreamingTps: mean(g.streamTpsList),
        medianTtftSec: percentile(g.ttftList, 0.5),
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.steps - a.steps);

  const projectBreakdown = [...projectGroups.values()]
    .map((p) => {
      const inAll = p.inputTokens + p.cacheReadTokens;
      const topModels = [...p.models.values()]
        .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd)
        .slice(0, 3)
        .map((m) => ({
          baseName: m.baseName,
          effort: m.effort,
          label: m.label,
          totalTokens: m.totalTokens,
          costUsd: Number(m.costUsd.toFixed(4)),
        }));
      return {
        key: p.key,
        name: p.name,
        path: p.path,
        existsOnDisk: p.existsOnDisk,
        sessions: p.sessions,
        subagents: p.subagents,
        prompts: p.prompts,
        steps: p.steps,
        inputTokens: p.inputTokens,
        outputTokens: p.outputTokens,
        reasoningTokens: p.reasoningTokens,
        cacheReadTokens: p.cacheReadTokens,
        cacheWriteTokens: p.cacheWriteTokens,
        totalTokens: p.totalTokens,
        cacheHitRatePct: inAll > 0 ? Number(((p.cacheReadTokens / inAll) * 100).toFixed(1)) : 0,
        costUsd: Number(p.costUsd.toFixed(4)),
        cacheSavingsUsd: Number(p.cacheSavingsUsd.toFixed(4)),
        topModels,
      };
    })
    .sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.costUsd - a.costUsd ||
        b.steps - a.steps ||
        a.name.localeCompare(b.name)
    );

  const sessions = sessionRows
    .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd || b.lastTimestampMs - a.lastTimestampMs)
    .slice(0, MAX_TOP_SESSIONS);

  return {
    summary: {
      sessions: topLevelSessions,
      subagents: subagentSessions,
      prompts: topLevelPrompts,
      subagentPrompts,
      steps: totalSteps,
      tokens: {
        total: totalTokens,
        input: totalInput,
        output: totalOutput,
        reasoning: totalReasoning,
        responseOutput: totalResponseOutput,
        cacheRead: totalCacheRead,
        cacheWrite: totalCacheWrite,
      },
      apiCostUsd: Number(totalCostUsd.toFixed(4)),
      cacheSavingsUsd: Number(totalCacheSavingsUsd.toFixed(4)),
      cacheSavingsPct,
      activeDays: activeDayKeys.size,
      longestStreakDays,
      currentStreakDays,
    },
    activity: {
      granularity: rangeSpec.granularity,
      startDateKey: effectiveStartDateKey || todayKey,
      endDateKey: effectiveEndDateKey,
      maxSteps,
      maxTokens,
      maxCostUsd,
      buckets: serializedBuckets,
    },
    tokenComposition,
    efficiency: {
      cacheHitRatePct,
      costPerSessionUsd,
      costPerMillionTokensUsd,
      tokensPerSession,
      stepsPerSession,
      reasoningSharePct,
      avgStreamingTps,
      medianTtftSec,
    },
    models,
    projectBreakdown,
    sessions,
    projects,
    meta: {
      generatedAtMs: nowMs,
      range: rangeSpec.range,
      startDate: effectiveStartDateKey || todayKey,
      endDate: effectiveEndDateKey,
      project: selectedProject,
      granularity: rangeSpec.granularity,
      fxRates: { ...DEFAULT_FX_RATES, ...(catalog.fxRates || {}) },
      pricingCatalogVersion: catalog.catalogVersion || '2026.12.21.1',
      pricingUpdatedAt: catalog.updatedAt || '2026-12-21',
      totalConversationsScanned: scanResult?.audit?.totalConversations || allConversations.length,
      sqliteConversations: scanResult?.audit?.sqliteConversations || 0,
      archivedDeletedConversations: scanResult?.audit?.archivedDeletedConversations || 0,
      scanDurationMs: scanResult?.audit?.scanDurationMs || 0,
      sqliteSupported: Boolean(scanResult?.audit?.sqliteSupported),
      preferences,
    },
  };
}
