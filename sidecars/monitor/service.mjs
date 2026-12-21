/**
 * Zero-dependency backend service layer for Context Monitor.
 *
 * Extracted from main.mjs so route handlers, path discovery, ETag caching,
 * unreadable-log handling, and helper aggregation can be tested directly with
 * `node --test` without `sidecar_sdk`.
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, readFileSync, readdirSync, statSync } from 'node:fs';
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
  createQuotaAlertTracker,
  evaluateBudgetState,
  fmtCompactTokens,
  getBudgetSignature,
  loadBudgetConfig,
  saveBudgetConfig,
  sendNativeAlert,
} from './budget-guard.mjs';
import { createLsClient, getQuotaSignature, uriToLocalPath } from './ls-rpc.mjs';
import {
  buildInstantLocalHandoff,
  buildSmartHandoffRequest,
  extractLatestSmartHandoff,
  inferWorkspacePathFromTranscript,
} from './handoff.mjs';
import { createGitDriftTracker, getGitDriftSignature } from './git-drift.mjs';
import { createStatsController } from './stats-service.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export { ID_RE };
export const NO_CACHE = { 'Cache-Control': 'no-store' };

const TITLE_RETRY_MS = 15_000;
const MAX_TITLE_CACHE = 128;
const HELPER_TRUNCATED_SYM = Symbol.for('contextMonitor.helperTruncated');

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
 * Create pure handler functions for the Context Monitor HTTP/sidecar API.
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

  function handlePage() {
    const html = readFileSync(join(baseDir, 'index.html'), 'utf-8').replaceAll(
      '{{VERSION}}',
      encodeURIComponent(pluginVersion)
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

    const etag = `${pluginVersion}|${convId}|${snap.sig}|${title}|${sub.sigPart}|${guideSig}|${updateSig}|${budgetSig}|${quotaSig}|${gitSig}`;
    if (data?.etag && data.etag === etag) {
      return { unchanged: true, etag };
    }

    return {
      conversationId: convId,
      pluginVersion,
      title,
      etag,
      subagents: sub.summary,
      compactionGuide,
      budget,
      quota,
      gitDrift,
      workspacePath: wsInfo.workspacePath,
      update,
      ...publicSnap,
      ...(publicSnap.hasData ? {} : { reason: 'waiting_for_first_turn' }),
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

  async function handleCompact(data = {}) {
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    if (!convId || !ID_RE.test(convId)) {
      return { ok: false, error: 'No active conversation selected.' };
    }
    const focus = String(data?.focusTopic || '').trim();
    const cmdText = focus ? `/compact ${focus}` : '/compact';
    const sent = await lsClient.sendUserMessage(convId, cmdText);
    if (!sent.ok) return { ok: false, error: sent.error };
    return { ok: true, command: cmdText };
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
    const level = data?.level === 'cap' ? 'cap' : 'warn';
    const capFmt = fmtCompactTokens(config.capTokens);
    const warnFmt = fmtCompactTokens(config.warnTokens);
    const title =
      level === 'cap'
        ? `Context Monitor Test (${capFmt} target reached)`
        : `Context Monitor Test (nearing ${capFmt} target)`;
    const body = `Warning-only alerts active: early toast at ${warnFmt}, target alert at ${capFmt}. Prompts are never blocked.`;
    const dispatched =
      typeof options.sendNativeAlertFn === 'function'
        ? options.sendNativeAlertFn({ level, title, body, config })
        : sendNativeAlert({ level, title, body, config, platform: options.platform });
    return {
      ok: Boolean(dispatched?.toast || dispatched?.sound),
      dispatched,
      config,
    };
  }

  function handleUpdateStatus() {
    return updater ? updater.getSnapshot() : createDisabledUpdateSnapshot(pluginVersion);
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
    handleQuotaGet,
    handleQuotaRefresh,
    handleModelsGet,
    handleHandoffLocal,
    handleHandoffSmart,
    handleHandoffStatus,
    handleHandoffCancel,
    handleHandoffLaunch,
    handleCompact,
    handleUpdateStatus,
    handleUpdateApply,
    handleUpdateDismiss,
    destroy,
    updater,
    whenScanReady: () => compactionLearner.whenReady(),
  };
}
