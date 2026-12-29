/**
 * Live & Self-Calibrating 5-Hour / Weekly Quota Tracer (zero dependencies).
 *
 * Maps per-reply token economics to actual Antigravity 5-hour and Weekly quota
 * percentages by:
 *   1. Recording live `remainingPct` stamps per (conversationId, stepIndex) as
 *      new replies arrive while Antigravity is running.
 *   2. Self-calibrating each model family's 5h and Weekly USD-equivalent
 *      capacity directly from your live `RetrieveUserQuotaSummary` remaining %
 *      divided by your actual local transcript spend inside each active window.
 *   3. Projecting a coherent step-by-step 5h / Weekly % trace across Recent
 *      Replies (remaining % countdown for in-window/live replies, and running
 *      cumulative % burned for older chats from past windows).
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { computeStepBurn, loadPricingCatalog, resolveModelMeta } from './stats-aggregator.mjs';

const FIVE_HOURS_MS = 5 * 3600 * 1000;
const SEVEN_DAYS_MS = 7 * 86400 * 1000;
const CALIBRATION_SCAN_TTL_MS = 5 * 60 * 1000;
const MAX_STORED_STAMPS = 300;
const MAX_SCAN_FILES = 60;
const MAX_SCAN_FILE_BYTES = 16 * 1024 * 1024;

export const DEFAULT_QUOTA_BUDGETS_USD = Object.freeze({
  gemini: Object.freeze({ fiveHUsd: 40, weeklyUsd: 240 }),
  claude: Object.freeze({ fiveHUsd: 35, weeklyUsd: 200 }),
  openai: Object.freeze({ fiveHUsd: 35, weeklyUsd: 200 }),
  general: Object.freeze({ fiveHUsd: 40, weeklyUsd: 220 }),
});

export function familyKeyForModel(modelName = '', modelFamily = '') {
  const s = `${modelFamily || ''} ${modelName || ''}`.toLowerCase();
  if (/claude|anthropic|opus|sonnet|haiku/.test(s)) return 'claude';
  if (/openai|\bgpt|codex|\bo[134]\b/.test(s)) return 'openai';
  if (/gemini|google|neon|helium|hydrogen|argon|carbon|helix/.test(s)) return 'gemini';
  return 'general';
}

export function extractFamilyQuotaBuckets(quota, familyKey) {
  if (!quota || !Array.isArray(quota.groups)) return null;
  let group = quota.groups.find(
    (g) =>
      g.key === familyKey ||
      g.family === familyKey ||
      (Array.isArray(g.families) && g.families.includes(familyKey))
  );
  if (!group && familyKey === 'general') {
    group = quota.groups[0] || null;
  }
  if (!group || !Array.isArray(group.buckets)) return null;

  const fiveH = group.buckets.find((b) => b.windowKind === '5h') || null;
  const weekly = group.buckets.find((b) => b.windowKind === 'weekly') || null;
  if (!fiveH && !weekly) return null;

  return {
    familyKey: group.key || familyKey,
    label: group.label || familyKey,
    fiveH:
      fiveH && typeof fiveH.remainingPct === 'number'
        ? {
            remainingPct: Math.min(100, Math.max(0, fiveH.remainingPct)),
            usedPct: Math.min(100, Math.max(0, 100 - fiveH.remainingPct)),
            resetMs: Number(fiveH.resetMs) || 0,
            windowStartMs: Number(fiveH.resetMs) > 0 ? Number(fiveH.resetMs) - FIVE_HOURS_MS : 0,
          }
        : null,
    weekly:
      weekly && typeof weekly.remainingPct === 'number'
        ? {
            remainingPct: Math.min(100, Math.max(0, weekly.remainingPct)),
            usedPct: Math.min(100, Math.max(0, 100 - weekly.remainingPct)),
            resetMs: Number(weekly.resetMs) || 0,
            windowStartMs: Number(weekly.resetMs) > 0 ? Number(weekly.resetMs) - SEVEN_DAYS_MS : 0,
          }
        : null,
  };
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, obj) {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    renameSync(tmp, filePath);
  } catch {
    // Non-fatal on read-only storage.
  }
}

function scanWindowSpendByFamily(appDataDirs, windowsByFamily, nowMs, pricingCatalog) {
  const result = {};
  for (const fk of Object.keys(windowsByFamily)) {
    result[fk] = { fiveHUsd: 0, weeklyUsd: 0, fiveHCalls: 0, weeklyCalls: 0 };
  }
  const earliestStart = Math.min(
    ...Object.values(windowsByFamily)
      .flatMap((w) => [w.fiveHStartMs, w.weeklyStartMs])
      .filter((t) => Number.isFinite(t) && t > 0),
    nowMs - SEVEN_DAYS_MS
  );
  if (!Array.isArray(appDataDirs) || appDataDirs.length === 0) return result;

  const candidates = [];
  for (const dir of appDataDirs) {
    const brainDir = join(dir, 'brain');
    let entries = [];
    try {
      entries = readdirSync(brainDir);
    } catch {
      continue;
    }
    for (const id of entries) {
      const trPath = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = statSync(trPath);
        if (st.isFile() && st.size > 0 && st.size <= MAX_SCAN_FILE_BYTES && st.mtimeMs >= earliestStart - 3600_000) {
          candidates.push({ path: trPath, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore missing/unreadable transcripts.
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const metaCache = new Map();
  const getMeta = (model) => {
    const key = String(model || '').toLowerCase();
    if (!metaCache.has(key)) {
      metaCache.set(key, resolveModelMeta(model, '', pricingCatalog));
    }
    return metaCache.get(key);
  };

  for (const item of candidates.slice(0, MAX_SCAN_FILES)) {
    let raw;
    try {
      raw = readFileSync(item.path, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line || line[0] !== '{' || !line.includes('PLANNER_RESPONSE')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type !== 'PLANNER_RESPONSE') continue;
      const ts = obj.created_at ? Date.parse(obj.created_at) || 0 : 0;
      if (ts <= 0 || ts < earliestStart || ts > nowMs + 60_000) continue;

      const meta = getMeta(obj.model);
      const fk = familyKeyForModel(obj.model, meta.family);
      const win = windowsByFamily[fk];
      if (!win) continue;

      const burn = computeStepBurn(
        {
          inputTokens: Number(obj.input_tokens) || 0,
          cacheReadTokens: Number(obj.cache_read_tokens) || 0,
          outputTokens: Number(obj.output_tokens) || 0,
          model: obj.model,
          timestampMs: ts,
        },
        meta
      );
      const usd = typeof burn.costUsd === 'number' ? burn.costUsd : 0;
      if (usd <= 0) continue;

      if (win.fiveHStartMs > 0 && ts >= win.fiveHStartMs) {
        result[fk].fiveHUsd += usd;
        result[fk].fiveHCalls += 1;
      }
      if (win.weeklyStartMs > 0 && ts >= win.weeklyStartMs) {
        result[fk].weeklyUsd += usd;
        result[fk].weeklyCalls += 1;
      }
    }
  }
  return result;
}

function roundPct(val) {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 100) / 100;
}

function clampPct(val) {
  return Math.min(100, Math.max(0, roundPct(val)));
}

function estimateStepCostUsdFallback(step) {
  if (typeof step?.costUsd === 'number' && Number.isFinite(step.costUsd) && step.costUsd >= 0) {
    return step.costUsd;
  }
  const eq = Number(step?.billedEqTokens) || 0;
  if (eq <= 0) return 0;
  // Conservative fallback ($2 / 1M input-eq) when model isn't in pricing catalog.
  return (eq * 2) / 1_000_000;
}

/**
 * Create a lightweight stateful quota tracer with optional disk persistence.
 */
export function createQuotaTracer(options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const statePath = typeof options.statePath === 'string' ? options.statePath : '';
  const resolveAppDataDirs =
    typeof options.appDataDirs === 'function'
      ? options.appDataDirs
      : () => (Array.isArray(options.appDataDirs) ? options.appDataDirs : []);
  const pricingCatalogPath = options.pricingCatalogPath;

  const saved = statePath ? readJsonSafe(statePath) : null;
  const calibration = {};
  if (saved?.calibration && typeof saved.calibration === 'object') {
    for (const [k, v] of Object.entries(saved.calibration)) {
      if (v && typeof v === 'object') {
        calibration[k] = {
          fiveHUsd: Number(v.fiveHUsd) || 0,
          weeklyUsd: Number(v.weeklyUsd) || 0,
          fiveHCalibrated: Boolean(v.fiveHCalibrated),
          weeklyCalibrated: Boolean(v.weeklyCalibrated),
          updatedAtMs: Number(v.updatedAtMs) || 0,
        };
      }
    }
  }

  // convId:stepIndex -> { fiveHRem, weeklyRem, fiveHResetMs, weeklyResetMs, recordedAtMs }
  const stamps = new Map();
  if (saved?.stamps && typeof saved.stamps === 'object') {
    for (const [k, v] of Object.entries(saved.stamps)) {
      if (v && typeof v === 'object') stamps.set(k, v);
    }
  }

  let lastCalibrationScanMs = 0;
  let dirty = false;

  function persistIfDirty() {
    if (!dirty || !statePath) return;
    while (stamps.size > MAX_STORED_STAMPS) {
      stamps.delete(stamps.keys().next().value);
    }
    writeJsonAtomic(statePath, {
      version: 1,
      calibration,
      stamps: Object.fromEntries(stamps.entries()),
    });
    dirty = false;
  }

  function getFamilyBudget(familyKey) {
    const def = DEFAULT_QUOTA_BUDGETS_USD[familyKey] || DEFAULT_QUOTA_BUDGETS_USD.general;
    const cal = calibration[familyKey];
    const weeklyUsd = cal?.weeklyCalibrated && cal.weeklyUsd > 1 ? cal.weeklyUsd : def.weeklyUsd;
    const rawFiveH = cal?.fiveHCalibrated && cal.fiveHUsd > 0.5 ? cal.fiveHUsd : def.fiveHUsd;
    const fiveHUsd = Math.min(rawFiveH, weeklyUsd);
    return {
      fiveHUsd,
      weeklyUsd,
      fiveHCalibrated: Boolean(cal?.fiveHCalibrated && cal.fiveHUsd > 0.5),
      weeklyCalibrated: Boolean(cal?.weeklyCalibrated && cal.weeklyUsd > 1),
    };
  }

  function maybeCalibrate(quota) {
    if (!quota || !Array.isArray(quota.groups) || quota.groups.length === 0) return;
    const nowMs = nowFn();
    if (lastCalibrationScanMs > 0 && nowMs - lastCalibrationScanMs < CALIBRATION_SCAN_TTL_MS) {
      return;
    }

    const windowsByFamily = {};
    const bucketsByFamily = {};
    for (const fk of ['gemini', 'claude', 'openai']) {
      const b = extractFamilyQuotaBuckets(quota, fk);
      if (!b) continue;
      const need5h = Boolean(b.fiveH && b.fiveH.usedPct >= 2 && b.fiveH.windowStartMs > 0);
      const needWk = Boolean(b.weekly && b.weekly.usedPct >= 2 && b.weekly.windowStartMs > 0);
      if (!need5h && !needWk) continue;
      bucketsByFamily[fk] = b;
      windowsByFamily[fk] = {
        fiveHStartMs: need5h ? b.fiveH.windowStartMs : 0,
        weeklyStartMs: needWk ? b.weekly.windowStartMs : 0,
      };
    }

    lastCalibrationScanMs = nowMs;
    if (Object.keys(windowsByFamily).length === 0) return;

    const dirs = resolveAppDataDirs();
    if (!Array.isArray(dirs) || dirs.length === 0) return;
    const catalog = loadPricingCatalog(pricingCatalogPath);
    const spend = scanWindowSpendByFamily(dirs, windowsByFamily, nowMs, catalog);

    for (const [fk, sp] of Object.entries(spend)) {
      const b = bucketsByFamily[fk];
      if (!b) continue;
      const prev = calibration[fk] || {
        fiveHUsd: 0,
        weeklyUsd: 0,
        fiveHCalibrated: false,
        weeklyCalibrated: false,
        updatedAtMs: 0,
      };

      if (b.weekly && b.weekly.usedPct >= 3 && sp.weeklyUsd >= 0.5) {
        const impliedWk = sp.weeklyUsd / (b.weekly.usedPct / 100);
        if (Number.isFinite(impliedWk) && impliedWk >= 5 && impliedWk <= 5000) {
          prev.weeklyUsd = Math.round(impliedWk * 100) / 100;
          prev.weeklyCalibrated = true;
          prev.updatedAtMs = nowMs;
          dirty = true;
        }
      }

      if (b.fiveH && b.fiveH.usedPct >= 3 && sp.fiveHUsd >= 0.25) {
        const implied5h = sp.fiveHUsd / (b.fiveH.usedPct / 100);
        const cap = prev.weeklyCalibrated && prev.weeklyUsd > 0 ? prev.weeklyUsd : 1000;
        if (Number.isFinite(implied5h) && implied5h >= 1 && implied5h <= cap) {
          prev.fiveHUsd = Math.round(implied5h * 100) / 100;
          prev.fiveHCalibrated = true;
          prev.updatedAtMs = nowMs;
          dirty = true;
        }
      }

      calibration[fk] = prev;
    }
    persistIfDirty();
  }

  function recordLatestStep(convId, latestStep, quota) {
    if (!convId || !latestStep || latestStep.stepIndex === null || latestStep.stepIndex === undefined) {
      return;
    }
    if (!quota || !Array.isArray(quota.groups) || quota.groups.length === 0) return;
    const nowMs = nowFn();
    const stepTs = latestStep.createdAt ? Date.parse(latestStep.createdAt) || 0 : 0;
    // Only stamp live quota for replies that happened recently (within 3 minutes of now).
    if (!stepTs || Math.abs(nowMs - stepTs) > 180_000) return;

    const fk = familyKeyForModel(latestStep.model, '');
    const buckets = extractFamilyQuotaBuckets(quota, fk);
    if (!buckets) return;

    const key = `${convId}:${latestStep.stepIndex}`;
    if (stamps.has(key)) return;
    stamps.set(key, {
      fiveHRem: buckets.fiveH ? buckets.fiveH.remainingPct : null,
      weeklyRem: buckets.weekly ? buckets.weekly.remainingPct : null,
      fiveHResetMs: buckets.fiveH ? buckets.fiveH.resetMs : 0,
      weeklyResetMs: buckets.weekly ? buckets.weekly.resetMs : 0,
      recordedAtMs: nowMs,
    });
    dirty = true;
    persistIfDirty();
  }

  function enrichSnapshot(convId, snap, quota) {
    if (!snap || !snap.hasData || !Array.isArray(snap.steps)) return snap;
    maybeCalibrate(quota);

    const latest = snap.steps[snap.steps.length - 1] || null;
    if (latest) {
      recordLatestStep(convId, latest, quota);
    }

    const familyKey = familyKeyForModel(snap.model, snap.modelFamily);
    const budget = getFamilyBudget(familyKey);
    const liveBuckets = extractFamilyQuotaBuckets(quota, familyKey);
    const nowMs = nowFn();

    const fiveHStartMs = liveBuckets?.fiveH?.windowStartMs || 0;
    const weeklyStartMs = liveBuckets?.weekly?.windowStartMs || 0;
    const live5hRem = liveBuckets?.fiveH ? liveBuckets.fiveH.remainingPct : null;
    const liveWkRem = liveBuckets?.weekly ? liveBuckets.weekly.remainingPct : null;

    const enrichedSteps = snap.steps.map((s) => {
      const stepUsd = estimateStepCostUsdFallback(s);
      const cumUsd =
        typeof s.cumulativeCostUsd === 'number' && Number.isFinite(s.cumulativeCostUsd)
          ? s.cumulativeCostUsd
          : stepUsd;
      const step5hPct = roundPct((stepUsd / budget.fiveHUsd) * 100);
      const stepWeeklyPct = roundPct((stepUsd / budget.weeklyUsd) * 100);
      const cum5hPct = roundPct((cumUsd / budget.fiveHUsd) * 100);
      const cumWeeklyPct = roundPct((cumUsd / budget.weeklyUsd) * 100);

      const stampKey =
        s.stepIndex !== null && s.stepIndex !== undefined ? `${convId}:${s.stepIndex}` : '';
      const stamp = stampKey ? stamps.get(stampKey) || null : null;
      const stepTs = s.createdAt ? Date.parse(s.createdAt) || 0 : 0;

      return {
        ...s,
        quotaTrace: {
          familyKey,
          step5hPct,
          stepWeeklyPct,
          cum5hPct,
          cumWeeklyPct,
          rem5hPct: stamp?.fiveHRem ?? null,
          remWeeklyPct: stamp?.weeklyRem ?? null,
          stamped: Boolean(stamp),
          in5hWindow: Boolean(fiveHStartMs > 0 && stepTs >= fiveHStartMs && stepTs <= nowMs + 60_000),
          inWeeklyWindow: Boolean(
            weeklyStartMs > 0 && stepTs >= weeklyStartMs && stepTs <= nowMs + 60_000
          ),
          fiveHCalibrated: budget.fiveHCalibrated,
          weeklyCalibrated: budget.weeklyCalibrated,
        },
      };
    });

    // Backward coherent projection for in-window steps:
    // rem(i) = quota remaining AFTER step i finished.
    // Therefore rem(i - 1) = rem(i) + stepPct(i).
    let anchor5hRem = live5hRem;
    let anchorWkRem = liveWkRem;
    for (let i = enrichedSteps.length - 1; i >= 0; i -= 1) {
      const qt = enrichedSteps[i].quotaTrace;

      if (qt.rem5hPct !== null) {
        anchor5hRem = clampPct(qt.rem5hPct + qt.step5hPct);
      } else if (qt.in5hWindow && anchor5hRem !== null) {
        qt.rem5hPct = clampPct(anchor5hRem);
        anchor5hRem = clampPct(qt.rem5hPct + qt.step5hPct);
      }

      if (qt.remWeeklyPct !== null) {
        anchorWkRem = clampPct(qt.remWeeklyPct + qt.stepWeeklyPct);
      } else if (qt.inWeeklyWindow && anchorWkRem !== null) {
        // When weekly is already at 0% remaining, don't fabricate fake non-zero values if
        // the step wasn't stamped; leave null so UI falls back to cumulative Weekly burned %.
        if (anchorWkRem > 0) {
          qt.remWeeklyPct = clampPct(anchorWkRem);
          anchorWkRem = clampPct(qt.remWeeklyPct + qt.stepWeeklyPct);
        }
      }
    }

    const totalUsd =
      typeof snap.totals?.costUsd === 'number' && Number.isFinite(snap.totals.costUsd)
        ? snap.totals.costUsd
        : enrichedSteps.reduce((acc, s) => acc + estimateStepCostUsdFallback(s), 0);

    const session5hPct = roundPct((totalUsd / budget.fiveHUsd) * 100);
    const sessionWeeklyPct = roundPct((totalUsd / budget.weeklyUsd) * 100);

    // 5-hour rolling burn velocity & time-to-0% runway (last 15 minutes of activity)
    let quotaRunway = null;
    if (liveBuckets?.fiveH && live5hRem !== null) {
      const resetMs = Number(liveBuckets.fiveH.resetMs) || 0;
      const resetMin = resetMs > nowMs ? Math.max(1, Math.round((resetMs - nowMs) / 60_000)) : null;
      const windowMs = 15 * 60 * 1000;
      const cutoffMs = nowMs - windowMs;
      let recent5hPct = 0;
      let earliestTs = 0;
      let recentCount = 0;
      for (const s of enrichedSteps) {
        const ts = s.createdAt ? Date.parse(s.createdAt) || 0 : 0;
        if (ts >= cutoffMs && ts <= nowMs + 60_000) {
          recent5hPct += Number(s.quotaTrace?.step5hPct) || 0;
          recentCount += 1;
          if (!earliestTs || ts < earliestTs) earliestTs = ts;
        }
      }
      if (recentCount >= 2 && recent5hPct >= 0.3) {
        const spanMin = Math.max(3, Math.min(15, (nowMs - earliestTs) / 60_000));
        const pctPerMin = recent5hPct / spanMin;
        const pctPerHour = Math.round(pctPerMin * 60 * 10) / 10;
        const runwayMin = pctPerMin > 0 ? Math.max(1, Math.round(live5hRem / pctPerMin)) : null;
        const willExhaustBeforeReset = Boolean(
          runwayMin !== null && resetMin !== null && runwayMin < resetMin
        );
        quotaRunway = {
          familyKey,
          remainingPct: live5hRem,
          pctPerHour,
          recentBurnPct: roundPct(recent5hPct),
          runwayMin,
          resetMin,
          willExhaustBeforeReset,
        };
      }
    }

    return {
      ...snap,
      steps: enrichedSteps,
      quotaBurn: {
        familyKey,
        session5hPct,
        sessionWeeklyPct,
        fiveHBudgetUsd: budget.fiveHUsd,
        weeklyBudgetUsd: budget.weeklyUsd,
        fiveHCalibrated: budget.fiveHCalibrated,
        weeklyCalibrated: budget.weeklyCalibrated,
      },
      quotaRunway,
    };
  }

  return {
    enrichSnapshot,
    getFamilyBudget,
    getStampCount: () => stamps.size,
  };
}
