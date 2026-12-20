/**
 * Antigravity Local Language Server RPC Client & Quota Parser (zero dependencies).
 *
 * Talks strictly to the local Antigravity Language Server over loopback HTTP
 * using `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`.
 *
 * Supports:
 *   - `RetrieveUserQuotaSummary` + `GetCascadeModelConfigData` (5h / weekly quota & models)
 *   - `GetCascadeTrajectoryGeneratorMetadata` / `LoadTrajectory` (workspace & project binding)
 *   - `StartCascade`, `SendUserCascadeMessage`, `CancelCascadeInvocation` (Smart Handoff)
 */
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath, pathToFileURL } from 'node:url';

const QUOTA_FAMILY_RULES = [
  { key: 'gemini', label: 'Google Gemini', re: /gemini|google|neon|helium|hydrogen|argon|carbon/i },
  { key: 'claude', label: 'Anthropic Claude', re: /claude|anthropic|opus|sonnet|haiku/i },
  { key: 'openai', label: 'OpenAI', re: /openai|\bgpt|codex|o[134]\b/i },
];

const QUOTA_WINDOW_ORDER = { '5h': 0, daily: 1, weekly: 2, monthly: 3, other: 4 };
const QUOTA_WINDOW_LABELS = { '5h': '5-hour', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };
const QUOTA_DURATION_UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

export const DEFAULT_QUOTA_TTL_MS = 60_000;
export const DEFAULT_MODELS_TTL_MS = 60_000;
export const DEFAULT_META_TTL_MS = 30_000;

export function isLanguageServerConfigured(env = process.env) {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  return Boolean(addr && csrf);
}

export function callLanguageServerRpc(method, payload = {}, timeoutMs = 5000, options = {}) {
  const env = options.env || process.env;
  const rawAddr = String(options.address ?? env?.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const csrf = String(options.csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (!rawAddr || !csrf) {
    return Promise.resolve({ error: 'Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN' });
  }

  const baseUrl = /^https?:\/\//i.test(rawAddr) ? rawAddr : `http://${rawAddr}`;
  let urlObj;
  try {
    urlObj = new URL(`/exa.language_server_pb.LanguageServerService/${method}`, baseUrl);
  } catch (err) {
    return Promise.resolve({ error: err?.message || 'Invalid Language Server URL' });
  }

  const bodyBuf = Buffer.from(JSON.stringify(payload || {}), 'utf-8');
  const transport = urlObj.protocol === 'https:' ? https : http;
  const requestFn = options.requestFn || transport.request.bind(transport);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    try {
      const req = requestFn(
        {
          hostname: urlObj.hostname === 'localhost' ? '127.0.0.1' : urlObj.hostname,
          port: urlObj.port,
          path: urlObj.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-codeium-csrf-token': csrf,
            'Content-Length': bodyBuf.length,
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf-8').trim();
            if (res.statusCode < 200 || res.statusCode >= 300) {
              finish({
                error: `HTTP ${res.statusCode}: ${raw.slice(0, 240)}`,
                statusCode: res.statusCode,
              });
              return;
            }
            if (!raw) {
              finish({});
              return;
            }
            try {
              finish(JSON.parse(raw));
            } catch {
              finish({ error: 'Invalid JSON response from Language Server' });
            }
          });
        }
      );

      req.on('timeout', () => {
        req.destroy();
        finish({ error: `Language Server RPC ${method} timed out` });
      });
      req.on('error', (err) => {
        finish({ error: err?.message || 'Language Server request failed' });
      });
      req.write(bodyBuf);
      req.end();
    } catch (err) {
      finish({ error: err?.message || 'Language Server request error' });
    }
  });
}

function parseModelFamilyAndTier(label) {
  const clean = String(label || '').trim();
  const m = /^(.*?)\s*\(([^()]+)\)$/.exec(clean);
  if (m && m[1].trim()) {
    return { family: m[1].trim(), tier: m[2].trim() };
  }
  return { family: clean, tier: '' };
}

function getTierSortWeight(tier) {
  const t = String(tier || '').trim().toLowerCase();
  if (!t) return 0;
  if (t === 'max' || t === 'extra high' || t === 'ultra' || t === 'elite' || t === 'pro') return 10;
  if (t === 'high') return 20;
  if (t === 'thinking') return 25;
  if (t === 'medium') return 30;
  if (t === 'low thinking') return 40;
  if (t === 'low') return 50;
  if (t === 'extra low' || t === 'minimal' || t === 'lite') return 60;
  return 35;
}

export function parseCascadeModelConfigs(data) {
  if (!data || typeof data !== 'object' || data.error) {
    return { models: [], defaultModelEnum: '', modelQuotas: [] };
  }
  const defaultModelEnum =
    data.defaultOverrideModelConfig?.modelOrAlias?.model ||
    data.defaultOverrideModelConfig?.modelOrAlias?.alias ||
    '';

  const recommendedLabelOrder = new Map();
  const recommendedFamilyOrder = new Map();
  const sorts = Array.isArray(data.clientModelSorts) ? data.clientModelSorts : [];
  for (const s of sorts) {
    for (const g of Array.isArray(s?.groups) ? s.groups : []) {
      for (const lbl of Array.isArray(g?.modelLabels) ? g.modelLabels : []) {
        if (typeof lbl === 'string' && lbl.trim()) {
          const cleanLbl = lbl.trim();
          if (!recommendedLabelOrder.has(cleanLbl)) {
            recommendedLabelOrder.set(cleanLbl, recommendedLabelOrder.size);
          }
          const { family } = parseModelFamilyAndTier(cleanLbl);
          if (family && !recommendedFamilyOrder.has(family)) {
            recommendedFamilyOrder.set(family, recommendedFamilyOrder.size);
          }
        }
      }
    }
  }

  const rawConfigs = Array.isArray(data.clientModelConfigs) ? data.clientModelConfigs : [];
  const seenEnums = new Set();
  const models = [];
  const modelQuotas = [];

  for (const cfg of rawConfigs) {
    if (!cfg || cfg.disabled) continue;
    const label = typeof cfg.label === 'string' ? cfg.label.trim() : '';
    const isAlias = Boolean(cfg.modelOrAlias && !cfg.modelOrAlias.model && cfg.modelOrAlias.alias);
    const modelEnum = cfg.modelOrAlias?.model || cfg.modelOrAlias?.alias || '';
    if (!label || !modelEnum || modelEnum === 'MODEL_UNSPECIFIED') continue;
    if (seenEnums.has(modelEnum)) continue;
    seenEnums.add(modelEnum);

    const qi = cfg.quotaInfo;
    if (qi && typeof qi === 'object' && (qi.remainingFraction !== undefined || qi.resetTime)) {
      modelQuotas.push({
        label,
        modelId: typeof cfg.modelId === 'string' ? cfg.modelId : '',
        provider: typeof cfg.provider === 'string' ? cfg.provider : '',
        remainingFraction: qi.remainingFraction !== undefined ? Number(qi.remainingFraction) : 0,
        resetTime: typeof qi.resetTime === 'string' ? qi.resetTime : '',
      });
    }

    const { family, tier } = parseModelFamilyAndTier(label);
    const recommended =
      recommendedFamilyOrder.has(family) ||
      recommendedLabelOrder.has(label) ||
      Boolean(cfg.isRecommended);

    models.push({
      label,
      modelEnum,
      isAlias,
      modelId: typeof cfg.modelId === 'string' ? cfg.modelId.trim() : '',
      family,
      tier,
      recommended,
      tagTitle: typeof cfg.tagTitle === 'string' ? cfg.tagTitle.trim() : '',
    });
  }

  models.sort((a, b) => {
    const aFamRec = recommendedFamilyOrder.has(a.family) ? recommendedFamilyOrder.get(a.family) : 9999;
    const bFamRec = recommendedFamilyOrder.has(b.family) ? recommendedFamilyOrder.get(b.family) : 9999;
    if (aFamRec !== bFamRec) return aFamRec - bFamRec;
    if (a.family !== b.family) {
      if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
      return a.family.localeCompare(b.family, undefined, { numeric: true, sensitivity: 'base' });
    }
    const aWeight = getTierSortWeight(a.tier);
    const bWeight = getTierSortWeight(b.tier);
    if (aWeight !== bWeight) return aWeight - bWeight;
    return a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' });
  });

  return { models, defaultModelEnum, modelQuotas };
}

function classifyQuotaFamilies(...texts) {
  const joined = texts.filter((t) => typeof t === 'string' && t).join(' ');
  if (!joined) return [];
  return QUOTA_FAMILY_RULES.filter((r) => r.re.test(joined));
}

function parseQuotaWindowSeconds(windowText) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhdw])\s*$/i.exec(windowText || '');
  return m ? Number(m[1]) * QUOTA_DURATION_UNIT_SECONDS[m[2].toLowerCase()] : 0;
}

function classifyQuotaWindow(windowText, ...hints) {
  const seconds = parseQuotaWindowSeconds(windowText);
  if (seconds > 0) {
    if (Math.abs(seconds - 18000) < 60) return { kind: '5h', label: QUOTA_WINDOW_LABELS['5h'] };
    if (Math.abs(seconds - 86400) < 60) return { kind: 'daily', label: QUOTA_WINDOW_LABELS.daily };
    if (Math.abs(seconds - 604800) < 60) return { kind: 'weekly', label: QUOTA_WINDOW_LABELS.weekly };
    const hours = seconds / 3600;
    const label =
      hours >= 48 && hours % 24 === 0 ? `${hours / 24}-day` : `${Number(hours.toFixed(1))}-hour`;
    return { kind: 'other', label };
  }
  const text = [windowText, ...hints].filter((t) => typeof t === 'string' && t).join(' ').toLowerCase();
  if (/week|7\s*-?\s*d(ay)?\b|168\s*h/.test(text)) return { kind: 'weekly', label: QUOTA_WINDOW_LABELS.weekly };
  if (/(^|[^\d.])5\s*-?\s*h(our|r)?s?\b|five[\s_-]*hour/.test(text)) {
    return { kind: '5h', label: QUOTA_WINDOW_LABELS['5h'] };
  }
  if (/\bdaily\b|\bday\b|24\s*-?\s*h/.test(text)) return { kind: 'daily', label: QUOTA_WINDOW_LABELS.daily };
  if (/month|30\s*-?\s*d/.test(text)) return { kind: 'monthly', label: QUOTA_WINDOW_LABELS.monthly };
  return { kind: 'other', label: '' };
}

function normalizeQuotaBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fraction = Number(raw.remainingFraction);
  const hasFraction =
    raw.remainingFraction !== undefined && raw.remainingFraction !== null && Number.isFinite(fraction);
  const amount = Number(raw.remainingAmount);
  const hasAmount =
    raw.remainingAmount !== undefined && raw.remainingAmount !== null && Number.isFinite(amount);
  if (!hasFraction && !hasAmount && !raw.disabled) return null;

  const displayName = typeof raw.displayName === 'string' ? raw.displayName.trim() : '';
  const bucketId = typeof raw.bucketId === 'string' ? raw.bucketId.trim() : '';
  const windowText = typeof raw.window === 'string' ? raw.window.trim() : '';
  const win = classifyQuotaWindow(windowText, bucketId, displayName);
  const remainingPct = hasFraction ? Math.min(100, Math.max(0, fraction * 100)) : null;
  const resetMs = typeof raw.resetTime === 'string' ? Date.parse(raw.resetTime) || 0 : 0;

  return {
    id: bucketId || displayName || windowText,
    label: displayName,
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    windowKind: win.kind,
    windowLabel: win.label || displayName || windowText || 'Quota',
    usedPct: remainingPct === null ? null : Number((100 - remainingPct).toFixed(1)),
    remainingPct: remainingPct === null ? null : Number(remainingPct.toFixed(1)),
    remainingAmount: hasAmount ? amount : null,
    resetMs,
    disabled: Boolean(raw.disabled),
  };
}

function addQuotaBucketToGroup(groupMap, familyRules, fallbackLabel, bucket) {
  const rules = Array.isArray(familyRules) ? familyRules : familyRules ? [familyRules] : [];
  const primaryRule = rules[0] || null;
  const families = rules.map((r) => r.key);
  const key = primaryRule ? primaryRule.key : (fallbackLabel || 'general').toLowerCase();
  let group = groupMap.get(key);
  if (!group) {
    group = {
      key,
      family: primaryRule ? primaryRule.key : '',
      families,
      label: fallbackLabel || (primaryRule ? primaryRule.label : 'General'),
      description: '',
      buckets: [],
      maxUsedPct: null,
      minRemainingPct: null,
    };
    groupMap.set(key, group);
  } else {
    for (const f of families) {
      if (!group.families.includes(f)) group.families.push(f);
    }
  }
  group.buckets.push(bucket);
  return group;
}

function finalizeQuotaGroups(groupMap) {
  const groups = [];
  for (const g of groupMap.values()) {
    if (g.buckets.length === 0) continue;
    g.buckets.sort(
      (a, b) =>
        (QUOTA_WINDOW_ORDER[a.windowKind] ?? 9) - (QUOTA_WINDOW_ORDER[b.windowKind] ?? 9) ||
        (a.resetMs || 0) - (b.resetMs || 0)
    );
    const active = g.buckets.filter((b) => !b.disabled && b.usedPct !== null);
    g.maxUsedPct = active.length > 0 ? Math.max(...active.map((b) => b.usedPct)) : null;
    g.minRemainingPct =
      active.length > 0 ? Math.min(...active.map((b) => b.remainingPct)) : null;
    groups.push(g);
  }
  const familyRank = (key) => {
    const idx = QUOTA_FAMILY_RULES.findIndex((r) => r.key === key);
    return idx === -1 ? QUOTA_FAMILY_RULES.length : idx;
  };
  groups.sort((a, b) => familyRank(a.family) - familyRank(b.family) || a.label.localeCompare(b.label));
  return groups;
}

export function parseUserQuotaSummary(res) {
  if (!res || typeof res !== 'object' || res.error) return null;
  const root = res.response && typeof res.response === 'object' ? res.response : res;
  const groupMap = new Map();

  for (const g of Array.isArray(root.groups) ? root.groups : []) {
    if (!g || typeof g !== 'object') continue;
    const groupLabel = typeof g.displayName === 'string' ? g.displayName.trim() : '';
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const bucketHints = rawBuckets.flatMap((b) => [b?.displayName, b?.bucketId]);
    let familyRules = classifyQuotaFamilies(groupLabel);
    if (familyRules.length === 0) familyRules = classifyQuotaFamilies(g.description);
    if (familyRules.length === 0) familyRules = classifyQuotaFamilies(...bucketHints);

    for (const rb of rawBuckets) {
      const bucket = normalizeQuotaBucket(rb);
      if (!bucket) continue;
      const group = addQuotaBucketToGroup(groupMap, familyRules, groupLabel, bucket);
      if (!group.description && typeof g.description === 'string') {
        group.description = g.description.trim();
      }
    }
  }

  for (const rb of Array.isArray(root.buckets) ? root.buckets : []) {
    const bucket = normalizeQuotaBucket(rb);
    if (!bucket) continue;
    const familyRules = classifyQuotaFamilies(rb.displayName, rb.bucketId, rb.description);
    const primaryRule = familyRules[0] || null;
    const existing = primaryRule ? groupMap.get(primaryRule.key) : null;
    addQuotaBucketToGroup(groupMap, familyRules, existing ? existing.label : '', bucket);
  }

  return {
    source: 'quota_summary',
    description: typeof root.description === 'string' ? root.description.trim() : '',
    groups: finalizeQuotaGroups(groupMap),
  };
}

export function buildQuotaFromModelConfigs(modelQuotas) {
  const groupMap = new Map();
  for (const mq of Array.isArray(modelQuotas) ? modelQuotas : []) {
    const familyRule = classifyQuotaFamilies(mq.label, mq.modelId, mq.provider)[0] || null;
    const key = familyRule ? familyRule.key : 'general';
    const existing = groupMap.get(key);
    const prevBucket = existing?.buckets?.[0];
    if (
      prevBucket &&
      prevBucket.remainingPct !== null &&
      prevBucket.remainingPct <= mq.remainingFraction * 100
    ) {
      continue;
    }
    const bucket = normalizeQuotaBucket({
      displayName: mq.label,
      remainingFraction: mq.remainingFraction,
      resetTime: mq.resetTime,
    });
    if (!bucket) continue;
    bucket.windowKind = 'other';
    bucket.windowLabel = 'Current window';
    if (existing) {
      existing.buckets = [bucket];
    } else {
      addQuotaBucketToGroup(groupMap, familyRule, '', bucket);
    }
  }
  return { source: 'model_config', description: '', groups: finalizeQuotaGroups(groupMap) };
}

export function getQuotaSignature(quota) {
  if (!quota || !Array.isArray(quota.groups) || quota.groups.length === 0) return 'none';
  return quota.groups
    .map(
      (g) =>
        `${g.key}:${g.buckets.map((b) => `${b.windowKind}=${b.remainingPct ?? 'x'}`).join(',')}`
    )
    .join('|');
}

export function uriToLocalPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return '';
    }
  }
  return trimmed;
}

/**
 * Create a stateful, TTL-cached Language Server RPC client for Context Monitor.
 */
export function createLsClient(options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const rpcFn =
    typeof options.callRpc === 'function'
      ? options.callRpc
      : (method, payload, timeoutMs) =>
          callLanguageServerRpc(method, payload, timeoutMs, {
            env: options.env,
            address: options.address,
            csrfToken: options.csrfToken,
            requestFn: options.requestFn,
          });
  const configuredFn =
    typeof options.isConfigured === 'function'
      ? options.isConfigured
      : () =>
          Boolean(options.callRpc) ||
          isLanguageServerConfigured(options.env || process.env);

  const quotaTtlMs = options.quotaTtlMs ?? DEFAULT_QUOTA_TTL_MS;
  const modelsTtlMs = options.modelsTtlMs ?? DEFAULT_MODELS_TTL_MS;
  const metaTtlMs = options.metaTtlMs ?? DEFAULT_META_TTL_MS;

  let cachedModels = { models: [], defaultModelEnum: '', modelQuotas: [], fetchedAtMs: 0 };
  let modelsInFlight = null;

  let cachedQuota = null;
  let quotaFetchedAtMs = 0;
  let quotaInFlight = null;

  const metaCache = new Map();
  const onQuotaUpdate = typeof options.onQuotaUpdate === 'function' ? options.onQuotaUpdate : null;

  async function fetchModels(force = false) {
    if (!configuredFn()) {
      return { models: [], defaultModelEnum: '', available: false };
    }
    const now = nowFn();
    if (!force && cachedModels.fetchedAtMs && now - cachedModels.fetchedAtMs < modelsTtlMs) {
      return {
        models: cachedModels.models,
        defaultModelEnum: cachedModels.defaultModelEnum,
        available: true,
      };
    }
    if (modelsInFlight) return modelsInFlight;

    modelsInFlight = (async () => {
      try {
        const res = await rpcFn('GetCascadeModelConfigData', {}, 4500);
        const parsed = parseCascadeModelConfigs(res);
        if (parsed.models.length > 0 || !res?.error) {
          cachedModels = { ...parsed, fetchedAtMs: nowFn() };
        }
        return {
          models: cachedModels.models,
          defaultModelEnum: cachedModels.defaultModelEnum,
          available: !res?.error || cachedModels.models.length > 0,
        };
      } finally {
        modelsInFlight = null;
      }
    })();
    return modelsInFlight;
  }

  async function fetchQuota(force = false) {
    if (!configuredFn()) return null;
    const now = nowFn();
    if (!force && quotaFetchedAtMs && now - quotaFetchedAtMs < quotaTtlMs) {
      return cachedQuota;
    }
    if (quotaInFlight) return quotaInFlight;

    quotaInFlight = (async () => {
      try {
        const res = await rpcFn('RetrieveUserQuotaSummary', {}, 6000);
        let parsed = parseUserQuotaSummary(res);
        if (!parsed || parsed.groups.length === 0) {
          if (cachedModels.modelQuotas.length === 0) {
            await fetchModels(false);
          }
          if (cachedModels.modelQuotas.length > 0) {
            parsed = buildQuotaFromModelConfigs(cachedModels.modelQuotas);
          }
        }
        quotaFetchedAtMs = nowFn();
        if (parsed && parsed.groups.length > 0) {
          cachedQuota = { ...parsed, fetchedAtMs: quotaFetchedAtMs };
          onQuotaUpdate?.(cachedQuota);
        }
        return cachedQuota;
      } finally {
        quotaInFlight = null;
      }
    })();
    return quotaInFlight;
  }

  function getCachedQuota(triggerRefresh = true) {
    if (!configuredFn()) return null;
    const now = nowFn();
    if (triggerRefresh && (!quotaFetchedAtMs || now - quotaFetchedAtMs >= quotaTtlMs)) {
      void fetchQuota(false);
    }
    return cachedQuota;
  }

  function getCachedModels(triggerRefresh = false) {
    if (!configuredFn()) {
      return { models: [], defaultModelEnum: '', available: false };
    }
    const now = nowFn();
    if (triggerRefresh && (!cachedModels.fetchedAtMs || now - cachedModels.fetchedAtMs >= modelsTtlMs)) {
      void fetchModels(false);
    }
    return {
      models: cachedModels.models,
      defaultModelEnum: cachedModels.defaultModelEnum,
      available: true,
    };
  }

  async function fetchTrajectoryMeta(convId, force = false) {
    const cleanId = String(convId || '').trim();
    if (!cleanId || !configuredFn()) return null;
    const now = nowFn();
    const existing = metaCache.get(cleanId);
    if (!force && existing && now - existing.fetchedAtMs < metaTtlMs) {
      return existing.meta;
    }
    let res = await rpcFn('GetCascadeTrajectoryGeneratorMetadata', { cascadeId: cleanId }, 3500);
    if (res?.error) {
      await rpcFn('LoadTrajectory', { cascadeId: cleanId }, 3000);
      res = await rpcFn('GetCascadeTrajectoryGeneratorMetadata', { cascadeId: cleanId }, 3500);
    }
    const root = res?.response || res || {};
    const wsUris = Array.isArray(root.workspaceUris)
      ? root.workspaceUris
      : Array.isArray(root.trajectoryMetadata?.workspaceUris)
        ? root.trajectoryMetadata.workspaceUris
        : [];
    const workspacePath = wsUris.length > 0 ? uriToLocalPath(wsUris[0]) : '';
    const projectId = String(
      root.projectId || root.trajectoryMetadata?.projectId || root.projectEnvConfig?.projectId || ''
    ).trim();

    const meta = workspacePath || projectId ? { workspacePath, projectId } : null;
    metaCache.set(cleanId, { meta, fetchedAtMs: nowFn() });
    if (metaCache.size > 64) {
      metaCache.delete(metaCache.keys().next().value);
    }
    return meta;
  }

  function getCachedTrajectoryMeta(convId, triggerRefresh = true) {
    const cleanId = String(convId || '').trim();
    if (!cleanId || !configuredFn()) return null;
    const now = nowFn();
    const existing = metaCache.get(cleanId);
    if (triggerRefresh && (!existing || now - existing.fetchedAtMs >= metaTtlMs)) {
      void fetchTrajectoryMeta(cleanId, false);
    }
    return existing?.meta || null;
  }

  async function sendUserMessage(cascadeId, text, modelOverride = null) {
    const cleanId = String(cascadeId || '').trim();
    if (!cleanId) return { ok: false, error: 'Missing conversation ID' };
    if (!configuredFn()) return { ok: false, error: 'Antigravity Language Server RPC unavailable' };

    const sendPayload = {
      cascadeId: cleanId,
      items: [{ text: String(text || '') }],
      metadata: {},
      clientType: 'CHAT_CLIENT_REQUEST_STREAM_CLIENT_TYPE_IDE',
    };
    if (modelOverride?.modelEnum) {
      sendPayload.cascadeConfig = {
        plannerConfig: {
          ...(modelOverride.isAlias ? {} : { planModel: modelOverride.modelEnum }),
          requestedModel: modelOverride.isAlias
            ? { alias: modelOverride.modelEnum }
            : { model: modelOverride.modelEnum },
        },
      };
    }

    const res = await rpcFn('SendUserCascadeMessage', sendPayload, 15_000);
    if (res?.error) return { ok: false, error: res.error };
    return { ok: true, response: res };
  }

  async function startFreshConversation({
    message,
    workspacePath = '',
    projectId = '',
    modelEnum = '',
    isAlias = false,
  } = {}) {
    if (!configuredFn()) return { ok: false, error: 'Antigravity Language Server RPC unavailable' };
    const cleanMsg = String(message || '').trim();
    if (!cleanMsg) return { ok: false, error: 'Handoff prompt cannot be empty' };

    const baseStartPayload = {
      source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
      trajectoryType: 'CORTEX_TRAJECTORY_TYPE_CASCADE',
      ...(modelEnum && !isAlias ? { requestedModel: modelEnum } : {}),
    };
    const startPayload = { ...baseStartPayload };
    if (workspacePath) {
      try {
        startPayload.workspaceUris = [pathToFileURL(workspacePath).href];
      } catch {
        // Ignore invalid path URL conversion.
      }
    }
    if (projectId) {
      startPayload.projectEnvConfig = {
        projectId,
        defaultProjectEnvironment: {},
      };
    }

    let startRpc = await rpcFn('StartCascade', startPayload, 8000);
    if (startRpc?.error && projectId && startPayload.workspaceUris) {
      startRpc = await rpcFn(
        'StartCascade',
        { ...baseStartPayload, projectEnvConfig: startPayload.projectEnvConfig },
        8000
      );
    }
    if (startRpc?.error && projectId) {
      const retryNoProj = { ...baseStartPayload };
      if (startPayload.workspaceUris) retryNoProj.workspaceUris = startPayload.workspaceUris;
      startRpc = await rpcFn('StartCascade', retryNoProj, 8000);
    }
    if (startRpc?.error && baseStartPayload.requestedModel) {
      const retryNoModel = { ...startPayload };
      delete retryNoModel.requestedModel;
      startRpc = await rpcFn('StartCascade', retryNoModel, 8000);
    }

    const rawId =
      (typeof startRpc?.cascadeId === 'string' && startRpc.cascadeId) ||
      (typeof startRpc?.data?.cascadeId === 'string' && startRpc.data.cascadeId) ||
      '';
    const cascadeId = rawId.trim().toLowerCase();
    if (!cascadeId) {
      return {
        ok: false,
        error: startRpc?.error || 'Language Server did not return a new conversation ID',
      };
    }

    const sendRes = await sendUserMessage(
      cascadeId,
      cleanMsg,
      modelEnum ? { modelEnum, isAlias } : null
    );
    if (!sendRes.ok) {
      return { ok: false, error: sendRes.error, conversationId: cascadeId };
    }
    return { ok: true, conversationId: cascadeId, modelEnum };
  }

  async function cancelInvocation(cascadeId) {
    const cleanId = String(cascadeId || '').trim();
    if (!cleanId || !configuredFn()) return { ok: false, error: 'Cannot cancel invocation' };
    const res = await rpcFn('CancelCascadeInvocation', { cascadeId: cleanId }, 4000);
    if (res?.error) return { ok: false, error: res.error };
    return { ok: true };
  }

  return {
    isConfigured: configuredFn,
    fetchModels,
    fetchQuota,
    fetchTrajectoryMeta,
    getCachedQuota,
    getCachedModels,
    getCachedTrajectoryMeta,
    sendUserMessage,
    startFreshConversation,
    cancelInvocation,
  };
}
