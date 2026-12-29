/**
 * Zero-dependency backend service layer for AgyToolkit.
 *
 * Extracted from main.mjs so route handlers, path discovery, ETag caching,
 * unreadable-log handling, and helper aggregation can be tested directly with
 * `node --test` without `sidecar_sdk`.
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, readFileSync, readdirSync, statSync } from 'node:fs';
import { readdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ID_RE,
  aggregateSubagents,
  discoverDiskHelpers,
  isMissingFsError,
  parseTranscriptIncremental,
} from './parser.mjs';
import { createCompactionLearner } from './compaction-learner.mjs';
import { createDisabledUpdateSnapshot, createUpdater } from './updater.mjs';
import {
  createCacheKeepAliveController,
  createQuotaAlertTracker,
  evaluateBudgetState,
  evaluateCacheMissStep,
  fmtCompactTokens,
  getBudgetSignature,
  loadBudgetConfig,
  readLatestTranscriptMeta,
  saveBudgetConfig,
  sendNativeAlert,
} from './budget-guard.mjs';
import { createLsClient, getQuotaSignature, uriToLocalPath } from './ls-rpc.mjs';
import {
  buildCompactionAnchor,
  buildInstantLocalHandoff,
  buildSmartHandoffRequest,
  copyTextToClipboard,
  extractLatestSmartHandoff,
  getPublicHandoffApiConfig,
  inferWorkspacePathFromTranscript,
  normalizeThinkingLevel,
  polishHandoffWithGeminiApi,
  saveHandoffApiConfig,
} from './handoff.mjs';
import { createGitDriftTracker, getGitDriftSignature } from './git-drift.mjs';
import { createStatsController } from './stats-service.mjs';
import { loadPricingCatalog } from './stats-aggregator.mjs';
import { loadStatsPreferences, resolveStatsPaths } from './stats-scanner.mjs';
import {
  readConversationLiveIndex,
  readConversationSpeedStats,
} from './stats-sqlite.mjs';
import {
  cleanOldScratchDirs,
  cleanOldTaskLogs,
  cleanOrphanStorage,
  openConversationFolder,
  scanStorageHealth,
} from './storage-health.mjs';
import { createQuotaTracer } from './quota-trace.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export { ID_RE };
export const NO_CACHE = { 'Cache-Control': 'no-store' };

const TITLE_RETRY_MS = 15_000;
const MAX_TITLE_CACHE = 128;
const HELPER_TRUNCATED_SYM = Symbol.for('contextMonitor.helperTruncated');
export const DEFAULT_EVENTS_MAX_FILES = 500;
const DEFAULT_EVENTS_PRUNE_INTERVAL_MS = 30 * 60 * 1000;

/**
 * Prune stale Antigravity sidecar event JSON files so `sidecar_data/.../events/`
 * stays bounded instead of accumulating tens of thousands of files on disk.
 * Keeps the newest `maxFiles` `.json` files (by timestamped filename order).
 *
 * @param {string} eventsDir
 * @param {{ maxFiles?: number, fsPromises?: { readdir: Function, unlink: Function } }} [options]
 * @returns {Promise<{ scanned: number, removed: number, kept: number, error?: string }>}
 */
export async function pruneSidecarEventsDir(eventsDir, options = {}) {
  const dir = String(eventsDir || '').trim();
  const maxFiles = Math.max(10, Math.floor(Number(options.maxFiles) || DEFAULT_EVENTS_MAX_FILES));
  if (!dir) return { scanned: 0, removed: 0, kept: 0 };
  const fsp = options.fsPromises || { readdir, unlink };

  let entries;
  try {
    entries = await fsp.readdir(dir);
  } catch (err) {
    if (isMissingFsError(err)) return { scanned: 0, removed: 0, kept: 0 };
    return { scanned: 0, removed: 0, kept: 0, error: err?.code || err?.message || 'readdir_failed' };
  }

  const jsonFiles = entries.filter((name) => typeof name === 'string' && name.endsWith('.json'));
  if (jsonFiles.length <= maxFiles) {
    return { scanned: jsonFiles.length, removed: 0, kept: jsonFiles.length };
  }

  // Event files are named YYYYMMDD_HHMMSS.mmm_<uuid>.json, so ascending lexicographic order is oldest-first.
  jsonFiles.sort();
  const toDelete = jsonFiles.slice(0, jsonFiles.length - maxFiles);
  let removed = 0;
  const BATCH = 64;
  for (let i = 0; i < toDelete.length; i += BATCH) {
    const slice = toDelete.slice(i, i + BATCH);
    const results = await Promise.allSettled(slice.map((name) => fsp.unlink(join(dir, name))));
    for (const r of results) {
      if (r.status === 'fulfilled') removed += 1;
    }
  }
  return {
    scanned: jsonFiles.length,
    removed,
    kept: jsonFiles.length - removed,
  };
}

export const STATIC_ROUTES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/stats.css': ['stats.css', 'text/css; charset=utf-8'],
  '/ui-utils.js': ['ui-utils.js', 'application/javascript; charset=utf-8'],
  '/updater-ui.js': ['updater-ui.js', 'application/javascript; charset=utf-8'],
  '/budget-ui.js': ['budget-ui.js', 'application/javascript; charset=utf-8'],
  '/cockpit-ui.js': ['cockpit-ui.js', 'application/javascript; charset=utf-8'],
  '/heads-up.js': ['heads-up.js', 'application/javascript; charset=utf-8'],
  '/change-note.js': ['change-note.js', 'application/javascript; charset=utf-8'],
  '/chart-guides.js': ['chart-guides.js', 'application/javascript; charset=utf-8'],
  '/calm-summary.js': ['calm-summary.js', 'application/javascript; charset=utf-8'],
  '/stats-ui.js': ['stats-ui.js', 'application/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

/**
 * Read the plugin version from plugin.json or package.json.
 * @param {string} [baseDir]
 * @returns {string}
 */
export function readPluginVersion(baseDir = __dirname) {
  for (const rel of ['../../plugin.json', './package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(join(baseDir, rel), 'utf-8'));
      if (parsed?.version) return String(parsed.version).trim();
    } catch {
      // Try next fallback.
    }
  }
  return '1.6.0';
}

function safeReaddir(p) {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}

function hasBrainDir(dir) {
  try {
    return statSync(join(dir, 'brain')).isDirectory();
  } catch (err) {
    // Keep directories whose brain/ cannot be statted (e.g. EACCES) so locateTranscript surfaces unreadable.
    return Boolean(err && !isMissingFsError(err));
  }
}

/**
 * Discover Antigravity appData directories containing a `brain/` folder.
 * Uses statSync instead of existsSync so permission errors are not masked.
 *
 * @param {{ executableDataDir?: string, geminiRoot?: string }} [options]
 * @returns {string[]}
 */
export function findAppDataDirs(options = {}) {
  const dataDir =
    options.executableDataDir !== undefined
      ? options.executableDataDir
      : process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (hasBrainDir(appData)) return [appData];
    }
  }

  const root = options.geminiRoot || join(homedir(), '.gemini');
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((dir) => hasBrainDir(dir));
}

/**
 * Locate a conversation's transcript.jsonl across appData directories.
 * Distinguishes missing files/dirs ('missing') from permission/IO errors ('unreadable').
 *
 * @param {string} convId
 * @param {string[]} [appDataDirs]
 * @returns {{ status: 'found'|'missing'|'unreadable', path: string|null, convDir: string|null, appData: string|null, errorCode?: string, errorMessage?: string }}
 */
export function locateTranscript(convId, appDataDirs = findAppDataDirs()) {
  const cleanId = String(convId || '').trim();
  if (!cleanId || !ID_RE.test(cleanId)) {
    return { status: 'missing', path: null, convDir: null, appData: null };
  }

  let firstUnreadable = null;

  for (const appData of appDataDirs || []) {
    const convDir = join(appData, 'brain', cleanId);
    const logsDir = join(convDir, '.system_generated', 'logs');
    const transcriptPath = join(logsDir, 'transcript.jsonl');

    try {
      statSync(transcriptPath);
      return { status: 'found', path: transcriptPath, convDir, appData };
    } catch (err) {
      if (isMissingFsError(err)) {
        try {
          const logsSt = statSync(logsDir);
          if (logsSt.isDirectory()) {
            accessSync(logsDir, constants.R_OK | constants.X_OK);
          }
        } catch (dirErr) {
          if (dirErr?.code && !isMissingFsError(dirErr) && !firstUnreadable) {
            firstUnreadable = {
              status: 'unreadable',
              path: transcriptPath,
              convDir,
              appData,
              errorCode: dirErr.code,
              errorMessage: dirErr.message || 'Logs directory is not readable',
            };
          }
        }
        continue;
      }

      if (!firstUnreadable) {
        firstUnreadable = {
          status: 'unreadable',
          path: transcriptPath,
          convDir,
          appData,
          errorCode: err?.code || 'EIO',
          errorMessage: err?.message || 'Unable to inspect transcript path',
        };
      }
    }
  }

  return firstUnreadable || { status: 'missing', path: null, convDir: null, appData: null };
}

function createTitleFetcher() {
  const titleCache = new Map();

  function setTitleEntry(convId, entry) {
    titleCache.delete(convId);
    titleCache.set(convId, entry);
    if (titleCache.size > MAX_TITLE_CACHE) {
      titleCache.delete(titleCache.keys().next().value);
    }
  }

  return function getTitleAsync(convId) {
    const existing = titleCache.get(convId);
    if (existing?.value) {
      setTitleEntry(convId, existing);
      return existing.value;
    }

    const now = Date.now();
    const shouldFetch =
      !existing || (!existing.inFlight && now - existing.fetchedAt >= TITLE_RETRY_MS);

    if (shouldFetch) {
      setTitleEntry(convId, { value: '', fetchedAt: existing?.fetchedAt || 0, inFlight: true });
      const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
      const file = exe || 'agentapi';
      const args = [...(exe ? ['agentapi'] : []), 'get-conversation-metadata', convId];
      execFile(file, args, { encoding: 'utf-8', timeout: 4000 }, (err, stdout) => {
        let title = '';
        if (!err) {
          try {
            const md = JSON.parse(stdout || '{}');
            const convMeta =
              md?.response?.conversationMetadata || md?.response?.conversation_metadata || md;
            title = String(
              convMeta?.annotations?.title ||
                convMeta?.state?.summary ||
                convMeta?.title ||
                convMeta?.summary ||
                convMeta?.metadata?.title ||
                ''
            ).trim();
          } catch {
            title = '';
          }
        }
        setTitleEntry(convId, { value: title, fetchedAt: Date.now(), inFlight: false });
      });
    }

    return existing?.value || '';
  };
}

/**
 * Create pure handler functions for the AgyToolkit HTTP/sidecar API.
 *
 * @param {object} [options]
 * @returns {{ pluginVersion: string, handlePage: () => object, handleStatic: (route: string) => object|null, handleContext: (data?: object) => object, whenScanReady: () => Promise<void> }}
 */
export function createMonitorService(options = {}) {
  const baseDir = options.baseDir || __dirname;
  const pluginVersion = options.pluginVersion || readPluginVersion(baseDir);
  const parseCache = options.parseCache || new Map();
  const diskHelperCache = options.diskHelperCache || new Map();
  const maxHelpers = options.maxHelpers;
  const getTitle =
    typeof options.getTitle === 'function' ? options.getTitle : createTitleFetcher();
  const getDefaultConversationId =
    typeof options.getDefaultConversationId === 'function'
      ? options.getDefaultConversationId
      : () => options.defaultConversationId || '';

  const resolveAppDataDirs = () => {
    if (typeof options.appDataDirs === 'function') return options.appDataDirs();
    if (Array.isArray(options.appDataDirs)) return options.appDataDirs;
    return findAppDataDirs({
      executableDataDir: options.executableDataDir,
      geminiRoot: options.geminiRoot,
    });
  };

  const compactionLearner =
    options.compactionLearner ||
    createCompactionLearner({
      appDataDirs: resolveAppDataDirs,
      maxFiles: options.scanMaxFiles,
      maxFileBytes: options.scanMaxFileBytes,
      maxTotalBytes: options.scanMaxTotalBytes,
      maxBrainDirs: options.scanMaxBrainDirs,
      fsPromises: options.scanFsPromises,
      fsOps: options.helperFsOps,
    });

  let updater = options.updater || null;
  let ownsUpdater = false;
  if (!updater && (options.enableUpdateCheck === true || typeof options.updateFetch === 'function')) {
    const pluginRoot = options.pluginRoot || resolve(baseDir, '..', '..');
    updater = createUpdater({
      currentVersion: pluginVersion,
      pluginRoot,
      stateDir: options.updaterStateDir ?? options.executableDataDir,
      fetch: options.updateFetch,
      execGit: options.updateExecGit,
      fsOps: options.updateFsOps,
      isWritable: options.updateIsWritable,
      platform: options.platform,
      homeDir: options.homeDir,
      exitFn: options.updateExitFn,
      setTimeout: options.setTimeout,
      clearTimeout: options.clearTimeout,
      setInterval: options.setInterval,
      clearInterval: options.clearInterval,
      now: options.now,
      checkIntervalMs: options.updateCheckIntervalMs,
      initialDelayMs: options.updateInitialDelayMs,
      exitDelayMs: options.updateExitDelayMs,
      zipLimits: options.updateZipLimits,
    });
    ownsUpdater = true;
    if (options.autoStartUpdater !== false) {
      updater.start();
    }
  }

  const getUpdateSnapshot = () => (updater ? updater.getSnapshot() : null);
  const getUpdateSig = () => (updater ? updater.getSignature() : 'none');

  const budgetOpts = {
    configPath: options.budgetConfigPath,
    homeDir: options.homeDir,
    platform: options.platform,
  };
  const getBudgetConfig = () => loadBudgetConfig(budgetOpts);
  const buildBudgetPayload = (tokens = 0) => {
    const config = getBudgetConfig();
    return {
      config,
      ...evaluateBudgetState(tokens, config),
    };
  };

  const quotaAlertTracker = createQuotaAlertTracker({
    platform: options.platform,
    alertFn: options.sendNativeAlertFn,
  });

  const quotaTracer =
    options.quotaTracer ||
    createQuotaTracer({
      now: options.now,
      appDataDirs: resolveAppDataDirs,
      pricingCatalogPath: options.statsPricingCatalogPath,
      statePath:
        options.quotaTraceStatePath !== undefined
          ? options.quotaTraceStatePath
          : (() => {
              try {
                const dirs = resolveAppDataDirs();
                const paths = resolveStatsPaths({
                  antigravityDir: options.statsAntigravityDir || dirs[0] || undefined,
                  dataDir: options.statsDataDir || options.executableDataDir || undefined,
                  homeDir: options.homeDir,
                });
                return paths.dataDir ? join(paths.dataDir, 'quota-trace.json') : '';
              } catch {
                return '';
              }
            })(),
    });

  const lsClient =
    options.lsClient ||
    createLsClient({
      env: options.lsEnv,
      callRpc: options.callRpc,
      now: options.now,
      quotaTtlMs: options.quotaTtlMs,
      modelsTtlMs: options.modelsTtlMs,
      onQuotaUpdate: (q) => {
        quotaAlertTracker.checkQuota(q, getBudgetConfig());
      },
    });

  const keepAliveController = createCacheKeepAliveController({
    now: options.now,
    sendMessageFn: (convId, text) => lsClient.sendUserMessage(convId, text),
    isAvailableFn: () => lsClient.isConfigured(),
  });
  let keepAliveTimer = null;
  if (options.enableKeepAliveTimer === true) {
    const intervalMs = Math.max(2000, Number(options.keepAlivePollMs) || 10_000);
    keepAliveTimer = setInterval(() => {
      const cfg = getBudgetConfig();
      if (cfg.enabled && (cfg.cacheKeepAlive || keepAliveController.hasActiveHold())) {
        void keepAliveController.tick(cfg);
      }
    }, intervalMs);
    keepAliveTimer.unref?.();
  }

  let eventPruneInitTimer = null;
  let eventPruneInterval = null;
  if (options.enableEventPruning === true) {
    const resolveEventsDir = () => {
      if (options.eventsDir) return options.eventsDir;
      const execDir =
        options.executableDataDir !== undefined
          ? options.executableDataDir
          : process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
      if (execDir) {
        const cleanExec = resolve(execDir);
        const base = basename(cleanExec);
        if (base === 'data') return join(dirname(cleanExec), 'events');
        if (base === 'monitor') return join(cleanExec, 'events');
        return join(cleanExec, 'monitor', 'events');
      }
      const dirs = resolveAppDataDirs();
      return dirs[0] ? join(dirs[0], 'sidecar_data', 'agytoolkit', 'monitor', 'events') : '';
    };
    const runPrune = () => {
      const targetDir = resolveEventsDir();
      if (!targetDir) return;
      void pruneSidecarEventsDir(targetDir, {
        maxFiles: options.eventsMaxFiles ?? DEFAULT_EVENTS_MAX_FILES,
        fsPromises: options.eventsFsPromises,
      }).catch(() => {});
    };
    const initDelay = Math.max(0, Number(options.eventPruneInitialDelayMs) || 2000);
    const intervalMs = Math.max(60_000, Number(options.eventPruneIntervalMs) || DEFAULT_EVENTS_PRUNE_INTERVAL_MS);
    eventPruneInitTimer = setTimeout(runPrune, initDelay);
    eventPruneInitTimer.unref?.();
    eventPruneInterval = setInterval(runPrune, intervalMs);
    eventPruneInterval.unref?.();
  }

  const tailMetaCache = new Map(); // path -> { sig, meta }
  const seenMissSteps = new Map(); // convId -> lastSeenStepKey
  const speedCache = new Map(); // dbPath -> { sig, stats }
  const childrenIndexCache = new Map(); // dbPath -> { sig, index }

  function dbFileSig(dbPath) {
    if (!dbPath) return '';
    try {
      const st = statSync(dbPath);
      let sig = `${st.size}:${Math.trunc(st.mtimeMs)}`;
      try {
        const wal = statSync(`${dbPath}-wal`);
        if (wal.size > 0) sig += `|w:${wal.size}:${Math.trunc(wal.mtimeMs)}`;
      } catch {
        // No WAL file.
      }
      return sig;
    } catch {
      return '';
    }
  }

  function getCachedSpeedStats(convId, appDataDirs) {
    const cleanId = String(convId || '').trim().toLowerCase();
    if (!cleanId) return null;
    for (const appData of appDataDirs || []) {
      const dbPath = join(appData, 'conversations', `${cleanId}.db`);
      const sig = dbFileSig(dbPath);
      if (!sig) continue;
      const prev = speedCache.get(dbPath);
      if (prev && prev.sig === sig) {
        return prev.stats;
      }
      const stats = readConversationSpeedStats(dbPath);
      speedCache.delete(dbPath);
      speedCache.set(dbPath, { sig, stats });
      if (speedCache.size > 32) {
        speedCache.delete(speedCache.keys().next().value);
      }
      return stats;
    }
    return null;
  }

  function getCachedLiveIndex(appDataDirs) {
    const indexes = [];
    for (const appData of appDataDirs || []) {
      const dbPath = join(appData, 'conversation_summaries.db');
      const sig = dbFileSig(dbPath);
      if (!sig) continue;
      let entry = childrenIndexCache.get(dbPath);
      if (!entry || entry.sig !== sig) {
        const live = readConversationLiveIndex(dbPath);
        entry = { sig, live };
        childrenIndexCache.delete(dbPath);
        childrenIndexCache.set(dbPath, entry);
        if (childrenIndexCache.size > 8) {
          childrenIndexCache.delete(childrenIndexCache.keys().next().value);
        }
      }
      indexes.push(entry.live);
    }
    return indexes;
  }

  function getCachedSqlChildren(parentId, appDataDirs) {
    const cleanId = String(parentId || '').trim().toLowerCase();
    if (!cleanId) return [];
    const out = [];
    const seen = new Set();
    for (const live of getCachedLiveIndex(appDataDirs)) {
      const kids = live.byParent.get(cleanId);
      if (Array.isArray(kids)) {
        for (const kid of kids) {
          if (kid?.id && !seen.has(kid.id)) {
            seen.add(kid.id);
            out.push(kid);
          }
        }
      }
    }
    return out;
  }

  function getCachedLiveStatus(convId, appDataDirs) {
    const cleanId = String(convId || '').trim().toLowerCase();
    if (!cleanId) return null;
    for (const live of getCachedLiveIndex(appDataDirs)) {
      const hit = live.statusById.get(cleanId);
      if (hit) return hit;
    }
    return null;
  }

  const guardAlertDebounce = new Map(); // alertKey -> lastFiredMs
  const FLAGSHIP_MODEL_RE = /(?:neon.*(?:high|xhigh|extra)|opus|gpt-5|o1|o3|claude-4.*pro|gemini-3-1-pro|gemini-2-5-pro)/i;

  function fireDebouncedGuardAlert(alertKey, level, title, body, cfg, cooldownMs = 180_000) {
    if (!cfg?.enabled || (!cfg.desktopToast && !cfg.soundEffects)) return;
    const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
    const prevMs = guardAlertDebounce.get(alertKey) || 0;
    if (prevMs && nowMs - prevMs < cooldownMs) return;
    guardAlertDebounce.set(alertKey, nowMs);
    if (guardAlertDebounce.size > 64) {
      guardAlertDebounce.delete(guardAlertDebounce.keys().next().value);
    }
    if (typeof options.sendNativeAlertFn === 'function') {
      options.sendNativeAlertFn({ level, title, body, config: cfg });
    } else {
      sendNativeAlert({ level, title, body, config: cfg, platform: options.platform });
    }
  }

  function evaluateSwarmGuard(convId, publicSnap, subSummary, cfg) {
    if (!subSummary || !(subSummary.count > 0)) return null;
    const mainCostUsd =
      typeof publicSnap?.totals?.costUsd === 'number' && Number.isFinite(publicSnap.totals.costUsd)
        ? publicSnap.totals.costUsd
        : 0;
    const swarmCostUsd =
      typeof subSummary.costUsd === 'number' && Number.isFinite(subSummary.costUsd)
        ? subSummary.costUsd
        : 0;
    const totalUsd = mainCostUsd + swarmCostUsd;
    const swarmSharePct = totalUsd > 0 ? Math.round((swarmCostUsd / totalUsd) * 1000) / 10 : null;

    const flagshipWorkers = [];
    const flagshipModelSet = new Set();
    for (const it of Array.isArray(subSummary.items) ? subSummary.items : []) {
      if (!it || it.unreadable) continue;
      const mStr = `${it.model || ''} ${it.modelLabel || ''}`;
      if (FLAGSHIP_MODEL_RE.test(mStr)) {
        flagshipWorkers.push(it.id);
        flagshipModelSet.add(it.shortModel || it.modelLabel || it.model);
      }
    }

    const enabled = cfg.swarmGuard !== false;
    const budgetUsd = Number(cfg.swarmBudgetUsd) || 15;
    const overBudget = Boolean(enabled && swarmCostUsd >= budgetUsd);
    const flagshipAlert = Boolean(enabled && cfg.swarmFlagshipAlert !== false && flagshipWorkers.length > 0);
    const flagshipModels = [...flagshipModelSet].slice(0, 4);

    if (overBudget) {
      fireDebouncedGuardAlert(
        `swarm-budget:${convId}:${Math.floor(swarmCostUsd / budgetUsd)}`,
        'warn',
        `Swarm spend hit $${swarmCostUsd.toFixed(2)}`,
        `${subSummary.count} workers crossed your $${budgetUsd} swarm guardrail.`,
        cfg,
        300_000
      );
    } else if (flagshipAlert) {
      fireDebouncedGuardAlert(
        `swarm-flagship:${convId}:${flagshipModels.join(',')}`,
        'warn',
        `Flagship model on ${flagshipWorkers.length} worker${flagshipWorkers.length === 1 ? '' : 's'}`,
        `Spawned ${flagshipModels.join(', ')} inside swarm — check orchestrator routing if you meant to use Helium/Flash.`,
        cfg,
        300_000
      );
    }

    return {
      enabled,
      overBudget,
      budgetUsd,
      flagshipAlert,
      flagshipCount: flagshipWorkers.length,
      flagshipModels,
      swarmSharePct,
      mainCostUsd: Math.round(mainCostUsd * 100) / 100,
      swarmCostUsd: Math.round(swarmCostUsd * 100) / 100,
    };
  }

  function evaluateWatchdog(convId, locatedPath, publicSnap, subSummary, speedSummary, dirs, cfg) {
    const enabled = cfg.stallWatchdog !== false;
    const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
    const baseThreshold = Number(cfg.stallThresholdSec) || 180;
    const ttftBound =
      typeof speedSummary?.avgTtftSec === 'number' && speedSummary.avgTtftSec > 0
        ? Math.round(speedSummary.avgTtftSec * 6)
        : 0;
    const thresholdSec = Math.max(45, Math.max(baseThreshold, ttftBound));

    const liveMeta = getCachedLiveStatus(convId, dirs);
    const isRunning = Boolean(liveMeta?.isRunning);
    let lastActivityMs = liveMeta?.lastModifiedMs || 0;
    if (locatedPath) {
      try {
        const mtime = statSync(locatedPath).mtimeMs;
        if (mtime > lastActivityMs) lastActivityMs = mtime;
      } catch {
        // Ignore stat error.
      }
    }
    const latestReplyMs = publicSnap?.latest?.createdAt ? Date.parse(publicSnap.latest.createdAt) || 0 : 0;
    if (latestReplyMs > lastActivityMs) lastActivityMs = latestReplyMs;

    const silentSec =
      isRunning && lastActivityMs > 0 ? Math.max(0, Math.round((nowMs - lastActivityMs) / 1000)) : 0;
    const stalled = Boolean(enabled && isRunning && silentSec >= thresholdSec);

    const stalledWorkers = [];
    for (const it of Array.isArray(subSummary?.items) ? subSummary.items : []) {
      if (!it || !it.isRunning || !it.id) continue;
      const wMod = Number(it.lastModifiedMs) || 0;
      const wSilent = wMod > 0 ? Math.max(0, Math.round((nowMs - wMod) / 1000)) : 0;
      if (enabled && wSilent >= thresholdSec) {
        stalledWorkers.push({
          id: it.id,
          role: it.role || `Worker ${it.id.slice(0, 6)}`,
          shortModel: it.shortModel || it.modelLabel || '',
          silentSec: wSilent,
        });
      }
    }

    if (stalled) {
      fireDebouncedGuardAlert(
        `stall-main:${convId}:${Math.floor(silentSec / thresholdSec)}`,
        'warn',
        `Chat stalled (${Math.round(silentSec / 60)}m silent)`,
        'Still marked RUNNING with no transcript updates. Open AgyToolkit to cancel cleanly.',
        cfg,
        180_000
      );
    } else if (stalledWorkers.length > 0) {
      const top = stalledWorkers[0];
      fireDebouncedGuardAlert(
        `stall-worker:${top.id}:${Math.floor(top.silentSec / thresholdSec)}`,
        'warn',
        `Zombie worker detected (${top.role})`,
        `${stalledWorkers.length} running worker${stalledWorkers.length === 1 ? '' : 's'} silent for ${Math.round(top.silentSec / 60)}m+. Cancel in AgyToolkit.`,
        cfg,
        180_000
      );
    }

    return {
      enabled,
      isRunning,
      silentSec,
      stalled,
      thresholdSec,
      stalledWorkers,
      canCancel: lsClient.isConfigured(),
    };
  }

  let storageHealthCache = { atMs: 0, data: null };
  const storageDirCache = new Map();

  function resolveStorageContext(data = {}) {
    const dirs = resolveAppDataDirs();
    const paths = resolveStatsPaths({
      antigravityDir: options.statsAntigravityDir || dirs[0] || undefined,
      dataDir: options.statsDataDir || options.executableDataDir || undefined,
      homeDir: options.homeDir,
    });
    const eventsDir =
      options.eventsDir ||
      join(paths.antigravityDir, 'sidecar_data', 'agytoolkit', 'monitor', 'events');
    const activeConvId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    return { paths, eventsDir, activeConvId };
  }

  async function handleStorageHealthGet(forceOrData = false) {
    const force =
      typeof forceOrData === 'boolean'
        ? forceOrData
        : forceOrData?.force === true || forceOrData?.force === '1' || forceOrData?.force === 'true';
    const dataArg = forceOrData && typeof forceOrData === 'object' ? forceOrData : {};
    const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
    if (!force && storageHealthCache.data && nowMs - storageHealthCache.atMs < 45_000) {
      return storageHealthCache.data;
    }
    const { paths, eventsDir, activeConvId } = resolveStorageContext(dataArg);
    const result = await scanStorageHealth({
      antigravityDir: paths.antigravityDir,
      brainDir: paths.brainDir,
      conversationsDir: paths.conversationsDir,
      summariesDbPath: paths.summariesDbPath,
      dataDir: paths.dataDir,
      eventsDir,
      activeConvId,
      dirCache: storageDirCache,
      now: options.now,
    });
    storageHealthCache = { atMs: nowMs, data: result };
    return result;
  }

  async function handleStoragePruneEvents(data = {}) {
    const { eventsDir } = resolveStorageContext(data);
    const pruned = await pruneSidecarEventsDir(eventsDir, {
      maxFiles: options.eventsMaxFiles ?? DEFAULT_EVENTS_MAX_FILES,
      fsPromises: options.eventsFsPromises,
    });
    const health = await handleStorageHealthGet({ ...data, force: true });
    return { ok: !pruned.error, pruned, health };
  }

  async function handleStorageCleanScratch(data = {}) {
    const { paths, activeConvId } = resolveStorageContext(data);
    const cleaned = await cleanOldScratchDirs({
      antigravityDir: paths.antigravityDir,
      brainDir: paths.brainDir,
      summariesDbPath: paths.summariesDbPath,
      activeConvId,
      minAgeDays: data?.minAgeDays,
      now: options.now,
    });
    storageDirCache.clear();
    const health = await handleStorageHealthGet({ ...data, force: true });
    return { ok: Boolean(cleaned.ok), cleaned, health };
  }

  async function handleStorageCleanTasks(data = {}) {
    const { paths, activeConvId } = resolveStorageContext(data);
    const cleaned = await cleanOldTaskLogs({
      antigravityDir: paths.antigravityDir,
      brainDir: paths.brainDir,
      summariesDbPath: paths.summariesDbPath,
      activeConvId,
      minAgeDays: data?.minAgeDays,
      now: options.now,
    });
    storageDirCache.clear();
    const health = await handleStorageHealthGet({ ...data, force: true });
    return { ok: Boolean(cleaned.ok), cleaned, health };
  }

  async function handleStorageCleanOrphans(data = {}) {
    const { paths, activeConvId } = resolveStorageContext(data);
    const cleaned = await cleanOrphanStorage({
      antigravityDir: paths.antigravityDir,
      brainDir: paths.brainDir,
      conversationsDir: paths.conversationsDir,
      summariesDbPath: paths.summariesDbPath,
      activeConvId,
      minAgeHours: data?.minAgeHours,
      now: options.now,
    });
    storageDirCache.clear();
    const health = await handleStorageHealthGet({ ...data, force: true });
    return { ok: Boolean(cleaned.ok), error: cleaned.error || '', cleaned, health };
  }

  function handleStorageOpenFolder(data = {}) {
    const { paths } = resolveStorageContext(data);
    return openConversationFolder({
      antigravityDir: paths.antigravityDir,
      brainDir: paths.brainDir,
      conversationId: String(data?.conversationId || '').trim(),
      platform: options.platform,
      spawnFn: options.openFolderSpawnFn,
    });
  }

  async function handleWatchdogCancel(data = {}) {
    const targetId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    if (!targetId || !ID_RE.test(targetId)) {
      return { ok: false, error: 'Missing valid conversation ID.' };
    }
    return lsClient.cancelInvocation(targetId);
  }

  async function handleCompactionRescueAnchor(data = {}) {
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    if (!convId || !ID_RE.test(convId)) {
      return { ok: false, error: 'No active conversation selected.' };
    }
    const dirs = resolveAppDataDirs();
    const located = locateTranscript(convId, dirs);
    const wsInfo = resolveConvWorkspace(convId, located.path || '', data?.workspaceUri || '');
    const gitDrift =
      options.enableGitDrift === false || !wsInfo.workspacePath
        ? null
        : gitDriftTracker.getDrift(wsInfo.workspacePath, 0);
    const built = buildCompactionAnchor({
      transcriptPath: located.path || '',
      workspacePath: wsInfo.workspacePath || '',
      gitDrift,
    });
    const action = String(data?.action || 'copy').toLowerCase();
    if (action === 'inject') {
      const sent = await lsClient.sendUserMessage(convId, built.prompt);
      if (!sent.ok) return { ok: false, error: sent.error, ...built };
      return { ok: true, action: 'inject', ...built };
    }
    const copied =
      typeof options.copyClipboardFn === 'function'
        ? options.copyClipboardFn(built.prompt)
        : copyTextToClipboard(built.prompt);
    return { ok: Boolean(copied?.ok), action: 'copy', error: copied?.error || '', ...built };
  }

  function getCachedTailMeta(transcriptPath, sig) {
    const prev = tailMetaCache.get(transcriptPath);
    if (prev && prev.sig === sig) return prev.meta;
    const meta = readLatestTranscriptMeta(transcriptPath);
    tailMetaCache.set(transcriptPath, { sig, meta });
    if (tailMetaCache.size > 16) {
      tailMetaCache.delete(tailMetaCache.keys().next().value);
    }
    return meta;
  }

  function hasHookAlreadyNotifiedMiss(transcriptPath, convId, stepKey) {
    try {
      const brainDir = dirname(dirname(dirname(transcriptPath)));
      const statePath = join(brainDir, 'scratch', '.context_monitor_budget_state.json');
      const raw = JSON.parse(readFileSync(statePath, 'utf-8'));
      return raw?.[convId]?.lastCacheMissStepKey === stepKey;
    } catch {
      return false;
    }
  }

  function maybeFireLiveCacheMissAlert(convId, transcriptPath, publicSnap, cfg) {
    if (!publicSnap?.hasData || !publicSnap.latest) return;
    const latest = publicSnap.latest;
    const stepKey = `${latest.stepIndex ?? ''}:${latest.createdAt || ''}:${latest.totalContext}:${latest.freshTokens}:${latest.cacheReadTokens}`;
    const prevKey = seenMissSteps.get(convId);
    seenMissSteps.set(convId, stepKey);
    if (seenMissSteps.size > 32) {
      seenMissSteps.delete(seenMissSteps.keys().next().value);
    }
    // Never alert on initial observation of an existing/historical conversation.
    if (!prevKey || prevKey === stepKey) return;
    if (!cfg.enabled || !cfg.cacheMissAlerts || (!cfg.soundEffects && !cfg.desktopToast)) return;

    const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
    const replyMs = latest.createdAt ? Date.parse(latest.createdAt) || 0 : 0;
    if (replyMs > 0 && nowMs - replyMs > 90_000) return;

    const missEval = evaluateCacheMissStep(
      {
        tokens: latest.totalContext,
        freshTokens: latest.freshTokens,
        cacheReadTokens: latest.cacheReadTokens,
        cacheHitPct: latest.cacheHitPct,
        model: latest.model || publicSnap.model || '',
        createdAt: latest.createdAt || '',
        stepIndex: latest.stepIndex ?? null,
        stepKey,
        hasPriorReply: (publicSnap.modelSteps || 0) > 1,
      },
      cfg
    );
    if (!missEval.isMiss) return;
    if (transcriptPath && hasHookAlreadyNotifiedMiss(transcriptPath, convId, stepKey)) return;

    if (typeof options.sendNativeAlertFn === 'function') {
      options.sendNativeAlertFn({
        level: 'cache_miss',
        title: missEval.title,
        body: missEval.body,
        config: cfg,
      });
    } else {
      sendNativeAlert({
        level: 'cache_miss',
        title: missEval.title,
        body: missEval.body,
        config: cfg,
        platform: options.platform,
      });
    }
  }

  const gitDriftTracker =
    options.gitDriftTracker ||
    createGitDriftTracker({
      now: options.now,
      execFileFn: options.gitExecFileFn,
    });

  const getDefaultProjectId =
    typeof options.getDefaultProjectId === 'function'
      ? options.getDefaultProjectId
      : () => options.defaultProjectId || '';

  const resolveConvWorkspace = (convId, transcriptPath, explicitUri = '') => {
    const fromExplicit = uriToLocalPath(explicitUri);
    if (fromExplicit) {
      return { workspacePath: fromExplicit, projectId: getDefaultProjectId() };
    }
    const meta = lsClient.getCachedTrajectoryMeta(convId, true);
    if (meta?.workspacePath) {
      return {
        workspacePath: meta.workspacePath,
        projectId: meta.projectId || getDefaultProjectId(),
      };
    }
    const inferredFile = transcriptPath ? inferWorkspacePathFromTranscript(transcriptPath) : '';
    const gitRoot = inferredFile ? gitDriftTracker.resolveRoot(inferredFile) : '';
    return {
      workspacePath: gitRoot || '',
      projectId: meta?.projectId || getDefaultProjectId(),
    };
  };

  let statsController = options.statsController || null;
  let ownsStatsController = false;
  function getStatsController() {
    if (!statsController) {
      const dirs = resolveAppDataDirs();
      statsController = createStatsController({
        antigravityDir: options.statsAntigravityDir || dirs[0] || undefined,
        dataDir: options.statsDataDir || options.executableDataDir || undefined,
        homeDir: options.homeDir,
        pricingCatalogPath: options.statsPricingCatalogPath,
        ttlMs: options.statsTtlMs,
        useWorker: options.statsUseWorker,
        initialWaitMs: options.statsInitialWaitMs,
        now: options.now,
        getLiveModels: () => lsClient.getCachedModels(true)?.models || [],
      });
      ownsStatsController = true;
    }
    return statsController;
  }

  function getAssetCacheBust() {
    const ver = options.pluginVersion || readPluginVersion(baseDir);
    let maxMtime = 0;
    for (const [file] of Object.values(STATIC_ROUTES)) {
      try {
        const m = Math.floor(statSync(join(baseDir, file)).mtimeMs);
        if (m > maxMtime) maxMtime = m;
      } catch {
        // ignore missing static file
      }
    }
    return maxMtime > 0 ? `${ver}-${maxMtime}` : ver;
  }

  function handlePage() {
    const html = readFileSync(join(baseDir, 'index.html'), 'utf-8').replaceAll(
      '{{VERSION}}',
      encodeURIComponent(getAssetCacheBust())
    );
    return {
      body: html,
      contentType: 'text/html; charset=utf-8',
      headers: NO_CACHE,
    };
  }

  function handleStatic(route) {
    if (!route || !Object.hasOwn(STATIC_ROUTES, route)) return null;
    const [file, contentType] = STATIC_ROUTES[route];
    return {
      body: readFileSync(join(baseDir, file), 'utf-8'),
      contentType,
      headers: NO_CACHE,
    };
  }

  function resolveBurnCurrency() {
    try {
      const dirs = resolveAppDataDirs();
      const paths = resolveStatsPaths({
        antigravityDir: options.statsAntigravityDir || dirs[0] || undefined,
        dataDir: options.statsDataDir || options.executableDataDir || undefined,
        homeDir: options.homeDir,
      });
      const prefs = loadStatsPreferences(paths.preferencesPath);
      const catalog = loadPricingCatalog(options.statsPricingCatalogPath);
      const code = prefs.currency || 'USD';
      const rate = Number(catalog.fxRates?.[code]) || 1;
      return { code, rate };
    } catch {
      return { code: 'USD', rate: 1 };
    }
  }

  function handleContext(data = {}) {
    const update = getUpdateSnapshot();
    const updateSig = getUpdateSig();
    const budgetConfig = getBudgetConfig();
    const budgetSig = getBudgetSignature(budgetConfig);
    const emptyBudget = { config: budgetConfig, ...evaluateBudgetState(0, budgetConfig) };
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    if (!convId || !ID_RE.test(convId)) {
      return {
        conversationId: null,
        pluginVersion,
        hasData: false,
        reason: 'no_conversation',
        compactionGuide: null,
        budget: emptyBudget,
        keepAlive: keepAliveController.getStatus('', budgetConfig),
        update,
      };
    }

    const title = String(getTitle(convId) || '');
    const dirs = resolveAppDataDirs();
    const located = locateTranscript(convId, dirs);

    if (located.status === 'unreadable') {
      return {
        conversationId: convId,
        pluginVersion,
        title,
        hasData: false,
        reason: 'unreadable',
        errorCode: located.errorCode || 'EIO',
        errorMessage: located.errorMessage || 'Unable to read conversation log',
        compactionGuide: null,
        budget: emptyBudget,
        update,
      };
    }

    if (located.status === 'missing' || !located.path) {
      const etag = `${pluginVersion}|${convId}|empty|${title}|${updateSig}|${budgetSig}`;
      if (data?.etag && data.etag === etag) return { unchanged: true, etag };
      return {
        conversationId: convId,
        pluginVersion,
        title,
        hasData: false,
        reason: 'waiting_for_transcript',
        compactionGuide: null,
        budget: emptyBudget,
        update,
        etag,
      };
    }

    const snap = parseTranscriptIncremental(located.path, parseCache);
    if (snap === null) {
      const etag = `${pluginVersion}|${convId}|empty|${title}|${updateSig}|${budgetSig}`;
      if (data?.etag && data.etag === etag) return { unchanged: true, etag };
      return {
        conversationId: convId,
        pluginVersion,
        title,
        hasData: false,
        reason: 'waiting_for_transcript',
        compactionGuide: null,
        budget: emptyBudget,
        update,
        etag,
      };
    }

    if (snap.unreadable) {
      return {
        conversationId: convId,
        pluginVersion,
        title,
        hasData: false,
        reason: 'unreadable',
        errorCode: snap.errorCode || 'EIO',
        errorMessage: snap.errorMessage || 'Unable to read conversation log',
        compactionGuide: null,
        budget: emptyBudget,
        update,
      };
    }

    const findHelperTranscript = (helperId) => locateTranscript(helperId, dirs);

    const discoverHelpers = (helperId, transcriptPath) => {
      const convDirs = [];
      if (transcriptPath) {
        convDirs.push(dirname(dirname(dirname(transcriptPath))));
      }
      for (const appData of dirs) {
        const candidate = join(appData, 'brain', helperId);
        if (!convDirs.includes(candidate)) convDirs.push(candidate);
      }
      const found = [];
      let truncated = false;
      const sqlChildren = getCachedSqlChildren(helperId, dirs);
      for (const kid of sqlChildren) found.push(kid);
      for (const convDir of convDirs) {
        const helperItems = discoverDiskHelpers(convDir, {
          cache: diskHelperCache,
          ...(maxHelpers !== undefined ? { maxHelpers } : {}),
          ...(options.helperFsOps ? { fsOps: options.helperFsOps } : {}),
        });
        if (helperItems?.[HELPER_TRUNCATED_SYM]) truncated = true;
        for (const item of helperItems) found.push(item);
      }
      if (truncated) {
        Object.defineProperty(found, HELPER_TRUNCATED_SYM, { value: true });
      }
      return found;
    };

    const { subagentEntries, compactionEvents, isBrowserHelper, ...publicSnap } = snap;
    const sub = aggregateSubagents(
      subagentEntries,
      convId,
      findHelperTranscript,
      parseCache,
      {
        maxHelpers,
        discoverHelpers,
        parentTranscriptPath: located.path,
      }
    );

    if (sub.summary?.items?.length) {
      compactionLearner.markHelpers(sub.summary.items.map((item) => item.id));
    }
    compactionLearner.recordLiveTranscript(convId, compactionEvents, {
      isBrowserHelper: Boolean(isBrowserHelper),
    });

    const compactionGuide = publicSnap.hasData
      ? compactionLearner.getGuide(publicSnap.model, publicSnap.contextWindow)
      : null;
    const guideSig = compactionGuide
      ? `${compactionGuide.scanState}:${compactionGuide.observedCompactTokens ?? 'none'}:${compactionGuide.sampleCount}:${compactionGuide.heavyAt}:${compactionGuide.heavyBasis}`
      : 'none';

    const budget = buildBudgetPayload(publicSnap.hasData ? publicSnap.currentContext : 0);
    maybeFireLiveCacheMissAlert(convId, located.path, publicSnap, budget.config);
    const tailMeta =
      (budget.config.cacheKeepAlive || keepAliveController.hasActiveHold()) && located.path
        ? getCachedTailMeta(located.path, snap.sig)
        : publicSnap.hasData && publicSnap.latest
          ? {
              tokens: publicSnap.currentContext,
              freshTokens: publicSnap.latest.freshTokens,
              cacheReadTokens: publicSnap.latest.cacheReadTokens,
              cacheHitPct: publicSnap.latest.cacheHitPct,
              model: publicSnap.model || '',
              createdAt: publicSnap.latest.createdAt || '',
              lastReplyMs: publicSnap.latest.createdAt
                ? Date.parse(publicSnap.latest.createdAt) || 0
                : 0,
              stepIndex: publicSnap.latest.stepIndex ?? null,
              stepKey: `${publicSnap.latest.stepIndex ?? ''}:${publicSnap.latest.createdAt || ''}:${publicSnap.latest.totalContext}`,
              hasPriorReply: (publicSnap.modelSteps || 0) > 1,
              isIdle: (publicSnap.latest.toolsCount || 0) === 0,
              lastUserWasKeepAlive: false,
            }
          : null;
    const keepAlive = keepAliveController.observe({
      conversationId: convId,
      transcriptPath: located.path,
      meta: tailMeta,
      config: budget.config,
    });
    const keepAliveSig = `${keepAlive.enabled ? 1 : 0}:${keepAlive.holdActive ? 1 : 0}:${keepAlive.state}:${keepAlive.pingsSent}:${keepAlive.maxPings}:${keepAlive.lastError ? 1 : 0}`;
    const quota = lsClient.getCachedQuota(true);
    const quotaSig = getQuotaSignature(quota);
    const wsInfo = resolveConvWorkspace(convId, located.path, data?.workspaceUri || '');
    const lastReplyMs = publicSnap.latest?.createdAt
      ? Date.parse(publicSnap.latest.createdAt) || 0
      : 0;
    const gitDrift =
      options.enableGitDrift === false || !wsInfo.workspacePath
        ? null
        : gitDriftTracker.getDrift(wsInfo.workspacePath, lastReplyMs);
    const gitSig = getGitDriftSignature(gitDrift);

    const burnCurrency = resolveBurnCurrency();
    const rawSpeed = publicSnap.hasData ? getCachedSpeedStats(convId, dirs) : null;
    let speedSummary = null;
    let enrichedSnap = publicSnap;
    if (rawSpeed) {
      const { byStepIndex, ...speedMeta } = rawSpeed;
      speedSummary = speedMeta;
      if (byStepIndex && Array.isArray(publicSnap.steps)) {
        let matchedAny = false;
        const nextSteps = publicSnap.steps.map((s) => {
          const info = byStepIndex[s.stepIndex];
          if (!info) return s;
          matchedAny = true;
          return {
            ...s,
            tps: info.tps,
            ttftSec: info.ttftSec,
            thinkingTokens: info.thinkingTokens,
            responseOutputTokens: info.responseOutputTokens,
          };
        });
        if (matchedAny) {
          const nextLatest =
            publicSnap.latest && byStepIndex[publicSnap.latest.stepIndex]
              ? {
                  ...publicSnap.latest,
                  tps: byStepIndex[publicSnap.latest.stepIndex].tps,
                  ttftSec: byStepIndex[publicSnap.latest.stepIndex].ttftSec,
                  thinkingTokens: byStepIndex[publicSnap.latest.stepIndex].thinkingTokens,
                  responseOutputTokens: byStepIndex[publicSnap.latest.stepIndex].responseOutputTokens,
                }
              : publicSnap.latest;
          enrichedSnap = { ...publicSnap, steps: nextSteps, latest: nextLatest };
        }
      }
    }
    const speedSig = speedSummary
      ? `${speedSummary.latestTps ?? 'x'}:${speedSummary.avgTps ?? 'x'}:${speedSummary.latestTtftSec ?? 'x'}:${speedSummary.validSpeedSteps}`
      : 'none';

    const tracedSnap = enrichedSnap.hasData
      ? quotaTracer.enrichSnapshot(convId, enrichedSnap, quota)
      : enrichedSnap;
    const watchdog = evaluateWatchdog(
      convId,
      located.path,
      tracedSnap,
      sub.summary,
      speedSummary,
      dirs,
      budget.config
    );
    const swarmGuard = evaluateSwarmGuard(convId, tracedSnap, sub.summary, budget.config);
    if (budget.config.loopDetector !== false && tracedSnap.loopWarning && tracedSnap.latest) {
      fireDebouncedGuardAlert(
        `loop:${convId}:${tracedSnap.loopWarning.kind}:${tracedSnap.latest.turnNum}`,
        'warn',
        tracedSnap.loopWarning.title,
        tracedSnap.loopWarning.body,
        budget.config,
        180_000
      );
    }

    const wdSig = `${watchdog.isRunning ? 1 : 0}:${watchdog.stalled ? 1 : 0}:${watchdog.stalledWorkers.length}:${watchdog.isRunning ? Math.floor(watchdog.silentSec / 15) : 0}`;
    const sgSig = swarmGuard
      ? `${swarmGuard.enabled ? 1 : 0}:${swarmGuard.overBudget ? 1 : 0}:${swarmGuard.flagshipCount}:${swarmGuard.swarmSharePct ?? 'x'}`
      : 'none';
    const rwSig = tracedSnap.quotaRunway
      ? `${tracedSnap.quotaRunway.runwayMin ?? 'x'}:${tracedSnap.quotaRunway.willExhaustBeforeReset ? 1 : 0}`
      : 'none';
    const qbSig = tracedSnap.quotaBurn
      ? `${tracedSnap.quotaBurn.session5hPct}:${tracedSnap.quotaBurn.sessionWeeklyPct}:${tracedSnap.quotaBurn.fiveHCalibrated ? 1 : 0}:${tracedSnap.quotaBurn.weeklyCalibrated ? 1 : 0}`
      : 'none';
    const etag = `${pluginVersion}|${convId}|${snap.sig}|${title}|${sub.sigPart}|${guideSig}|${updateSig}|${budgetSig}|${keepAliveSig}|${quotaSig}|${gitSig}|${burnCurrency.code}|${qbSig}|${speedSig}|${wdSig}|${sgSig}|${rwSig}`;
    if (data?.etag && data.etag === etag) {
      return { unchanged: true, etag };
    }

    return {
      conversationId: convId,
      pluginVersion,
      title,
      etag,
      subagents: sub.summary,
      speed: speedSummary,
      watchdog,
      swarmGuard,
      compactionGuide,
      budget,
      keepAlive,
      quota,
      gitDrift,
      burnCurrency,
      workspacePath: wsInfo.workspacePath,
      update,
      ...tracedSnap,
      ...(tracedSnap.hasData ? {} : { reason: 'waiting_for_first_turn' }),
    };
  }

  async function handleQuotaGet() {
    const quota = await lsClient.fetchQuota(false);
    return { ok: Boolean(quota), quota, available: lsClient.isConfigured() };
  }

  async function handleQuotaRefresh() {
    const quota = await lsClient.fetchQuota(true);
    return { ok: Boolean(quota), quota, available: lsClient.isConfigured() };
  }

  async function handleModelsGet() {
    const res = await lsClient.fetchModels(false);
    return { ok: res.available, ...res };
  }

  async function handleHandoffLocal(data = {}) {
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    if (!convId || !ID_RE.test(convId)) {
      return { ok: false, error: 'No active conversation selected.' };
    }
    const dirs = resolveAppDataDirs();
    const located = locateTranscript(convId, dirs);
    const meta = (await lsClient.fetchTrajectoryMeta(convId, false)) || null;
    const explicitPath = uriToLocalPath(data?.workspaceUri || '');
    const inferredFile = located.path ? inferWorkspacePathFromTranscript(located.path) : '';
    const gitRoot = inferredFile ? gitDriftTracker.resolveRoot(inferredFile) : '';
    const workspacePath = explicitPath || meta?.workspacePath || gitRoot || '';

    const built = buildInstantLocalHandoff({
      transcriptPath: located.path || '',
      workspacePath,
      focusTopic: String(data?.focusTopic || ''),
    });
    return { ok: true, ...built, workspacePath };
  }

  async function handleHandoffSmart(data = {}) {
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    if (!convId || !ID_RE.test(convId)) {
      return { ok: false, error: 'No active conversation selected.' };
    }
    const meta = (await lsClient.fetchTrajectoryMeta(convId, false)) || null;
    const workspacePath = uriToLocalPath(data?.workspaceUri || '') || meta?.workspacePath || '';
    const requestText = buildSmartHandoffRequest({
      workspacePath,
      focusTopic: String(data?.focusTopic || ''),
    });
    const sent = await lsClient.sendUserMessage(convId, requestText);
    if (!sent.ok) return { ok: false, error: sent.error };
    return { ok: true, status: 'generating' };
  }

  function handleHandoffStatus(data = {}) {
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    if (!convId || !ID_RE.test(convId)) {
      return { ok: false, status: 'idle', prompt: '' };
    }
    const dirs = resolveAppDataDirs();
    const located = locateTranscript(convId, dirs);
    if (!located.path) return { ok: true, status: 'idle', prompt: '' };
    const extracted = extractLatestSmartHandoff(located.path);
    return { ok: true, ...extracted };
  }

  async function handleHandoffCancel(data = {}) {
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    if (!convId || !ID_RE.test(convId)) return { ok: false, error: 'Missing conversation ID' };
    return lsClient.cancelInvocation(convId);
  }

  async function handleHandoffLaunch(data = {}) {
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    const message = String(data?.message || '').trim();
    if (!message) return { ok: false, error: 'Handoff prompt cannot be empty.' };

    let workspacePath = uriToLocalPath(data?.workspaceUri || '');
    let projectId = String(data?.projectId || '').trim();
    if (convId && ID_RE.test(convId) && (!workspacePath || !projectId)) {
      const meta = (await lsClient.fetchTrajectoryMeta(convId, false)) || null;
      if (!workspacePath && meta?.workspacePath) workspacePath = meta.workspacePath;
      if (!projectId && meta?.projectId) projectId = meta.projectId;
      if (!workspacePath) {
        const dirs = resolveAppDataDirs();
        const located = locateTranscript(convId, dirs);
        const inferred = located.path ? inferWorkspacePathFromTranscript(located.path) : '';
        if (inferred) workspacePath = gitDriftTracker.resolveRoot(inferred) || '';
      }
    }
    if (!projectId) projectId = getDefaultProjectId();

    return lsClient.startFreshConversation({
      message,
      workspacePath,
      projectId,
      modelEnum: String(data?.modelEnum || '').trim(),
      isAlias: Boolean(data?.isAlias),
    });
  }

  function handleHandoffCopy(data = {}) {
    const text = String(data?.text || '');
    if (!text.trim()) return { ok: false, error: 'Nothing to copy.' };
    if (typeof options.copyClipboardFn === 'function') {
      return options.copyClipboardFn(text);
    }
    return copyTextToClipboard(text);
  }

  function handleHandoffApiConfigGet() {
    const apiOpts = options.handoffApiConfigPath
      ? { configPath: options.handoffApiConfigPath, env: options.env }
      : { env: options.env };
    return { ok: true, config: getPublicHandoffApiConfig(apiOpts) };
  }

  function handleHandoffApiConfigUpdate(data = {}) {
    const apiOpts = options.handoffApiConfigPath
      ? { configPath: options.handoffApiConfigPath, env: options.env }
      : { env: options.env };
    const config = saveHandoffApiConfig(data || {}, apiOpts);
    return { ok: true, config };
  }

  const polishJobs = new Map();
  let polishJobSeq = 0;

  function serializePolishJob(job) {
    if (!job) return { ok: true, status: 'idle' };
    return {
      ok: true,
      jobId: job.jobId,
      conversationId: job.conversationId,
      status: job.status,
      configured: job.configured,
      model: job.model,
      thinkingLevel: job.thinkingLevel,
      fallbackUsed: Boolean(job.fallbackUsed),
      thinkingText: job.thinkingText,
      outputText: job.outputText,
      prompt: job.prompt,
      fallbackPrompt: job.fallbackPrompt,
      error: job.error,
      usage: job.usage,
      spineChars: job.spineChars,
      elapsedMs: Math.max(0, (job.finishedAtMs || Date.now()) - job.startedAtMs),
    };
  }

  function notifyPolishToast(level, title, body, withSound = false) {
    const bCfg = getBudgetConfig();
    if (!bCfg.enabled || bCfg.turnStatusAlerts === false || (!bCfg.desktopToast && !(withSound && bCfg.soundEffects))) {
      return;
    }
    const alertCfg = withSound ? bCfg : { ...bCfg, soundEffects: false };
    if (typeof options.sendNativeAlertFn === 'function') {
      options.sendNativeAlertFn({ level, title, body, config: alertCfg });
    } else {
      sendNativeAlert({ level, title, body, config: alertCfg, platform: options.platform });
    }
  }

  async function resolveHandoffTarget(data = {}) {
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    if (!convId || !ID_RE.test(convId)) {
      return { error: 'No active conversation selected.' };
    }
    const dirs = resolveAppDataDirs();
    const located = locateTranscript(convId, dirs);
    const meta = (await lsClient.fetchTrajectoryMeta(convId, false)) || null;
    const explicitPath = uriToLocalPath(data?.workspaceUri || '');
    const inferredFile = located.path ? inferWorkspacePathFromTranscript(located.path) : '';
    const gitRoot = inferredFile ? gitDriftTracker.resolveRoot(inferredFile) : '';
    const workspacePath = explicitPath || meta?.workspacePath || gitRoot || '';
    return { convId, transcriptPath: located.path || '', workspacePath };
  }

  async function handleHandoffPolish(data = {}) {
    const target = await resolveHandoffTarget(data);
    if (target.error) return { ok: false, error: target.error };

    const apiOpts = options.handoffApiConfigPath
      ? { configPath: options.handoffApiConfigPath, env: options.env }
      : { env: options.env };
    const apiPublic = getPublicHandoffApiConfig(apiOpts);
    const reqModel = String(data?.model || '').trim();
    const thinkingLevel = normalizeThinkingLevel(data?.thinkingLevel, 'off');
    if (apiPublic.configured) {
      notifyPolishToast(
        'warn',
        'Polishing handoff (API)…',
        `Refining stripped spine via ${reqModel || apiPublic.model || 'Gemini API'} (0 Antigravity quota).`,
        false
      );
    }

    const polished = await polishHandoffWithGeminiApi({
      transcriptPath: target.transcriptPath,
      workspacePath: target.workspacePath,
      focusTopic: String(data?.focusTopic || ''),
      pendingPrompt: String(data?.pendingPrompt || ''),
      model: reqModel,
      thinkingLevel,
      configPath: options.handoffApiConfigPath || '',
      env: options.env,
      requestFn: options.geminiRequestFn || null,
    });

    if (polished.ok) {
      const inTok = polished.usage?.inputTokens ? `${Math.round(polished.usage.inputTokens / 100) / 10}k in` : '';
      const outTok = polished.usage?.outputTokens ? `${polished.usage.outputTokens} out` : '';
      const stats = [inTok, outTok].filter(Boolean).join(' / ');
      notifyPolishToast(
        'warn',
        `Handoff polish complete (${polished.model})`,
        `${stats ? `${stats} · ` : ''}0 Antigravity quota. Review & copy in AgyToolkit.`,
        true
      );
    } else if (polished.configured !== false) {
      notifyPolishToast(
        'cap',
        'Handoff polish fell back to local (0 tok)',
        String(polished.error || 'Gemini API unavailable; mechanical handoff is ready.').slice(0, 160),
        false
      );
    }

    return polished;
  }

  async function handleHandoffPolishStart(data = {}) {
    const target = await resolveHandoffTarget(data);
    if (target.error) return { ok: false, error: target.error };

    const apiOpts = options.handoffApiConfigPath
      ? { configPath: options.handoffApiConfigPath, env: options.env }
      : { env: options.env };
    const apiPublic = getPublicHandoffApiConfig(apiOpts);
    const reqModel = String(data?.model || '').trim();
    const thinkingLevel = normalizeThinkingLevel(data?.thinkingLevel, 'medium');

    if (!apiPublic.configured) {
      const fallback = buildInstantLocalHandoff({
        transcriptPath: target.transcriptPath,
        workspacePath: target.workspacePath,
        focusTopic: String(data?.focusTopic || ''),
        pendingPrompt: String(data?.pendingPrompt || ''),
      });
      return {
        ok: false,
        configured: false,
        error: 'Optional Gemini API key is not configured.',
        fallbackPrompt: fallback.prompt,
      };
    }

    // Abort any still-running polish job for the same conversation.
    for (const prev of polishJobs.values()) {
      if (prev.conversationId === target.convId && (prev.status === 'starting' || prev.status === 'thinking' || prev.status === 'generating')) {
        prev.controller.abort();
        prev.status = 'cancelled';
        prev.finishedAtMs = Date.now();
      }
    }

    polishJobSeq += 1;
    const jobId = `polish-${Date.now()}-${polishJobSeq}`;
    const controller = new AbortController();
    const job = {
      jobId,
      conversationId: target.convId,
      status: 'starting',
      configured: true,
      model: reqModel || apiPublic.model || 'gemini-2.5-flash',
      thinkingLevel,
      fallbackUsed: false,
      thinkingText: '',
      outputText: '',
      prompt: '',
      fallbackPrompt: '',
      error: '',
      usage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0 },
      spineChars: 0,
      startedAtMs: Date.now(),
      finishedAtMs: 0,
      controller,
    };
    polishJobs.set(jobId, job);
    if (polishJobs.size > 8) {
      const oldestKey = polishJobs.keys().next().value;
      polishJobs.delete(oldestKey);
    }

    notifyPolishToast(
      'warn',
      'Polishing handoff (API)…',
      `Streaming via ${job.model}${thinkingLevel !== 'off' ? ` (thinking: ${thinkingLevel})` : ''} · 0 Antigravity quota.`,
      false
    );

    void polishHandoffWithGeminiApi({
      transcriptPath: target.transcriptPath,
      workspacePath: target.workspacePath,
      focusTopic: String(data?.focusTopic || ''),
      pendingPrompt: String(data?.pendingPrompt || ''),
      model: reqModel,
      thinkingLevel,
      stream: true,
      signal: controller.signal,
      configPath: options.handoffApiConfigPath || '',
      env: options.env,
      requestFn: options.geminiRequestFn || null,
      onProgress: (prog) => {
        if (job.status === 'cancelled') return;
        job.status = prog.phase === 'generating' ? 'generating' : 'thinking';
        if (prog.model) job.model = prog.model;
        job.thinkingText = prog.thinkingText || '';
        job.outputText = prog.outputText || '';
        if (prog.usage) job.usage = prog.usage;
      },
    })
      .then((res) => {
        if (job.status === 'cancelled' || res?.cancelled) {
          job.status = 'cancelled';
          job.finishedAtMs = Date.now();
          return;
        }
        job.finishedAtMs = Date.now();
        if (res?.ok) {
          job.status = 'done';
          job.model = res.model || job.model;
          job.fallbackUsed = Boolean(res.fallbackUsed);
          job.thinkingText = res.thinkingText || job.thinkingText;
          job.outputText = res.prompt || job.outputText;
          job.prompt = res.prompt || '';
          job.usage = res.usage || job.usage;
          job.spineChars = res.spineChars || 0;
          const inTok = job.usage?.inputTokens ? `${Math.round(job.usage.inputTokens / 100) / 10}k in` : '';
          const thinkTok = job.usage?.thinkingTokens ? `${job.usage.thinkingTokens} think` : '';
          const outTok = job.usage?.outputTokens ? `${job.usage.outputTokens} out` : '';
          const stats = [inTok, thinkTok, outTok].filter(Boolean).join(' / ');
          notifyPolishToast(
            'warn',
            `Handoff polish complete (${job.model})`,
            `${stats ? `${stats} · ` : ''}0 Antigravity quota. Review & copy in the Handoff tab.`,
            true
          );
        } else {
          job.status = 'error';
          job.error = res?.error || 'Gemini API polish failed.';
          job.fallbackPrompt = res?.fallbackPrompt || '';
          if (res?.thinkingText) job.thinkingText = res.thinkingText;
          notifyPolishToast(
            'cap',
            'Handoff polish fell back to local (0 tok)',
            String(job.error).slice(0, 160),
            false
          );
        }
      })
      .catch((err) => {
        if (job.status === 'cancelled') return;
        job.status = 'error';
        job.finishedAtMs = Date.now();
        job.error = err?.message || 'Unexpected polish error.';
      });

    return serializePolishJob(job);
  }

  function handleHandoffPolishStatus(data = {}) {
    const jobId = String(data?.jobId || '').trim();
    if (jobId && polishJobs.has(jobId)) {
      return serializePolishJob(polishJobs.get(jobId));
    }
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    let latest = null;
    for (const job of polishJobs.values()) {
      if (!convId || job.conversationId === convId) {
        latest = job;
      }
    }
    return serializePolishJob(latest);
  }

  function handleHandoffPolishCancel(data = {}) {
    const jobId = String(data?.jobId || '').trim();
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    let cancelled = false;
    for (const job of polishJobs.values()) {
      if ((jobId && job.jobId === jobId) || (!jobId && convId && job.conversationId === convId)) {
        if (job.status === 'starting' || job.status === 'thinking' || job.status === 'generating') {
          job.controller.abort();
          job.status = 'cancelled';
          job.finishedAtMs = Date.now();
          cancelled = true;
        }
      }
    }
    return { ok: true, cancelled };
  }

  function handleBudgetGet() {
    return {
      ok: true,
      config: getBudgetConfig(),
    };
  }

  function handleBudgetUpdate(data = {}) {
    const config = saveBudgetConfig(data, budgetOpts);
    return {
      ok: true,
      config,
    };
  }

  function handleBudgetTestAlert(data = {}) {
    const config = getBudgetConfig();
    const level =
      data?.level === 'cache_miss'
        ? 'cache_miss'
        : data?.level === 'cap'
          ? 'cap'
          : 'warn';
    const capFmt = fmtCompactTokens(config.capTokens);
    const warnFmt = fmtCompactTokens(config.warnTokens);
    const title =
      level === 'cache_miss'
        ? 'Cache miss — full rerun (preview)'
        : level === 'cap'
          ? `AgyToolkit Test (${capFmt} target reached)`
          : `AgyToolkit Test (nearing ${capFmt} target)`;
    const body =
      level === 'cache_miss'
        ? 'Sample cache-miss alert & custom descending SFX (triggers on cold reruns after turn 1).'
        : `Warning-only alerts active: early toast at ${warnFmt}, target alert at ${capFmt}. Prompts are never blocked.`;
    const alertCfg =
      level === 'cache_miss' || data?.forceSound
        ? { ...config, soundEffects: true }
        : config;
    const dispatched =
      typeof options.sendNativeAlertFn === 'function'
        ? options.sendNativeAlertFn({ level, title, body, config: alertCfg })
        : sendNativeAlert({ level, title, body, config: alertCfg, platform: options.platform });
    return {
      ok: Boolean(dispatched?.toast || dispatched?.sound),
      dispatched,
      config,
    };
  }

  async function handleKeepAlivePing(data = {}) {
    const convId = String(
      data?.conversationId ||
        keepAliveController.getActiveConversationId() ||
        getDefaultConversationId() ||
        ''
    ).trim();
    if (!convId || !ID_RE.test(convId)) {
      return { ok: false, error: 'No active conversation selected.' };
    }
    return keepAliveController.triggerPing(convId, getBudgetConfig(), { manual: true });
  }

  function handleKeepAliveHold(data = {}) {
    const convId = String(
      data?.conversationId ||
        keepAliveController.getActiveConversationId() ||
        getDefaultConversationId() ||
        ''
    ).trim();
    if (!convId || !ID_RE.test(convId)) {
      return { ok: false, error: 'No active conversation selected.' };
    }
    const cfg = getBudgetConfig();
    const cur = keepAliveController.getStatus(convId, cfg);
    const nextActive = typeof data?.active === 'boolean' ? data.active : !cur.holdActive;
    const dirs = resolveAppDataDirs();
    const located = locateTranscript(convId, dirs);
    if (located.path) {
      const freshMeta = readLatestTranscriptMeta(located.path);
      if (freshMeta && freshMeta.tokens > 0) {
        keepAliveController.observe({
          conversationId: convId,
          transcriptPath: located.path,
          meta: freshMeta,
          config: cfg,
        });
      }
    }
    return keepAliveController.setHold(convId, nextActive, cfg);
  }

  function handleKeepAliveReset(data = {}) {
    const convId = String(
      data?.conversationId ||
        keepAliveController.getActiveConversationId() ||
        getDefaultConversationId() ||
        ''
    ).trim();
    if (convId) keepAliveController.reset(convId);
    return { ok: true, status: keepAliveController.getStatus(convId, getBudgetConfig()) };
  }

  async function tickKeepAlive() {
    return keepAliveController.tick(getBudgetConfig());
  }

  function handleUpdateStatus() {
    return updater ? updater.getSnapshot() : createDisabledUpdateSnapshot(pluginVersion);
  }

  async function handleUpdateCheck() {
    if (!updater) {
      return {
        ok: false,
        error: 'Update checks are disabled.',
        update: createDisabledUpdateSnapshot(pluginVersion),
      };
    }
    const update = await updater.checkNow();
    return { ok: true, update };
  }

  function handleUpdateApply() {
    if (!updater) {
      return {
        ok: false,
        error: 'Update checks are disabled.',
        update: createDisabledUpdateSnapshot(pluginVersion),
      };
    }
    return updater.applyUpdate();
  }

  function handleUpdateDismiss(data = {}) {
    if (!updater) {
      return {
        ok: false,
        update: createDisabledUpdateSnapshot(pluginVersion),
      };
    }
    return updater.dismiss(data?.version);
  }

  async function handleStatsGet(data = {}) {
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    let activeWorkspacePath = '';
    if (convId && ID_RE.test(convId)) {
      const dirs = resolveAppDataDirs();
      const located = locateTranscript(convId, dirs);
      const wsInfo = resolveConvWorkspace(convId, located.path || '', data?.workspaceUri || '');
      activeWorkspacePath = wsInfo.workspacePath || '';
    }
    return getStatsController().getStats({
      ...data,
      activeWorkspacePath,
    });
  }

  function handleStatsPreferencesUpdate(data = {}) {
    return getStatsController().updatePreferences(data || {});
  }

  function destroy() {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    if (eventPruneInitTimer) {
      clearTimeout(eventPruneInitTimer);
      eventPruneInitTimer = null;
    }
    if (eventPruneInterval) {
      clearInterval(eventPruneInterval);
      eventPruneInterval = null;
    }
    for (const job of polishJobs.values()) {
      try {
        job.controller?.abort?.();
      } catch {
        // Ignore.
      }
    }
    polishJobs.clear();
    if (ownsUpdater) {
      updater?.stop?.();
    }
    if (ownsStatsController) {
      statsController?.destroy?.();
    }
  }

  return {
    pluginVersion,
    handlePage,
    handleStatic,
    handleContext,
    handleStatsGet,
    handleStatsPreferencesUpdate,
    handleBudgetGet,
    handleBudgetUpdate,
    handleBudgetTestAlert,
    handleKeepAlivePing,
    handleKeepAliveHold,
    handleKeepAliveReset,
    tickKeepAlive,
    handleQuotaGet,
    handleQuotaRefresh,
    handleModelsGet,
    handleHandoffLocal,
    handleHandoffSmart,
    handleHandoffStatus,
    handleHandoffCancel,
    handleHandoffLaunch,
    handleHandoffCopy,
    handleHandoffApiConfigGet,
    handleHandoffApiConfigUpdate,
    handleHandoffPolish,
    handleHandoffPolishStart,
    handleHandoffPolishStatus,
    handleHandoffPolishCancel,
    handleUpdateStatus,
    handleUpdateCheck,
    handleUpdateApply,
    handleUpdateDismiss,
    handleStorageHealthGet,
    handleStoragePruneEvents,
    handleStorageCleanScratch,
    handleStorageCleanTasks,
    handleStorageCleanOrphans,
    handleStorageOpenFolder,
    handleWatchdogCancel,
    handleCompactionRescueAnchor,
    destroy,
    updater,
    whenScanReady: () => compactionLearner.whenReady(),
  };
}
