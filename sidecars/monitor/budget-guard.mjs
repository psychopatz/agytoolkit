/**
 * Context Budget Warning, Stale Cold-Cache Guard & Native Desktop Alert Engine
 * (zero dependencies).
 *
 * Shared by:
 *   1. The AgyToolkit sidecar (`service.mjs`) for settings persistence, UI
 *      status/banner, and manual test alerts.
 *   2. The Antigravity plugin lifecycle hook (`hooks/context-cap-guard.mjs`) so
 *      native desktop toasts/sounds and stale cold-cache confirmation popups
 *      fire even when the AgyToolkit side pane is closed or off-screen.
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildInstantLocalHandoff,
  copyTextToClipboard,
  inferWorkspacePathFromTranscript,
} from './handoff.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const MIN_CAP_TOKENS = 50_000;
export const MAX_CAP_TOKENS = 1_000_000;
export const MIN_WARN_RATIO = 0.5;
export const MAX_WARN_RATIO = 0.95;
export const MIN_STALE_TOKENS = 50_000;
export const MAX_STALE_TOKENS = 1_000_000;
export const MIN_STALE_IDLE_SEC = 60;
export const MAX_STALE_IDLE_SEC = 7_200;
export const MIN_CACHE_MISS_TOKENS = 5_000;
export const MAX_CACHE_MISS_TOKENS = 500_000;
export const MIN_CACHE_MISS_HIT_PCT = 5;
export const MAX_CACHE_MISS_HIT_PCT = 60;
export const MIN_KEEP_ALIVE_TOKENS = 20_000;
export const MAX_KEEP_ALIVE_TOKENS = 500_000;
export const MIN_KEEP_ALIVE_INTERVAL_SEC = 60;
export const MAX_KEEP_ALIVE_INTERVAL_SEC = 1_800;
export const MIN_KEEP_ALIVE_MAX_PINGS = 1;
export const MAX_KEEP_ALIVE_MAX_PINGS = 10;
export const MIN_HEARTBEAT_TOKENS = 20_000;
export const MAX_HEARTBEAT_TOKENS = 500_000;
export const MIN_HEARTBEAT_SEC = 60;
export const MAX_HEARTBEAT_SEC = 300;
export const MIN_HEARTBEAT_CHAINS = 1;
export const MAX_HEARTBEAT_CHAINS = 10;
export const MIN_STALL_THRESHOLD_SEC = 45;
export const MAX_STALL_THRESHOLD_SEC = 900;
export const MIN_SWARM_BUDGET_USD = 2;
export const MAX_SWARM_BUDGET_USD = 200;
export const CHART_CACHE_STYLES = Object.freeze(['frost_rail', 'minimal_rail', 'prefix_cut']);
export const CACHE_KEEP_ALIVE_PREFIX = '[AgyToolkit Cache Keep-Alive]';
export const SHORT_KEEP_ALIVE_PREFIX = '[ka]';
export const DEFAULT_KEEP_ALIVE_PROMPT =
  '[ka] Reply "." only. Do not call tools or continue tasks.';

export const DEFAULT_LINUX_WARN_SOUND =
  '/usr/share/sounds/freedesktop/stereo/message-new-instant.oga';
export const DEFAULT_LINUX_CAP_SOUND =
  '/usr/share/sounds/freedesktop/stereo/dialog-warning.oga';
export const DEFAULT_MAC_WARN_SOUND = '/System/Library/Sounds/Pop.aiff';
export const DEFAULT_MAC_CAP_SOUND = '/System/Library/Sounds/Glass.aiff';
export const DEFAULT_CACHE_MISS_SOUND = join(
  dirname(dirname(__dirname)),
  'assets',
  'cache-miss.wav'
);

export const DEFAULT_BUDGET_CONFIG = Object.freeze({
  enabled: true,
  capTokens: 300_000,
  warnRatio: 0.8,
  desktopToast: true,
  soundEffects: true,
  quotaAlerts: true,
  quotaWarnRemainingPct: 25,
  quotaCriticalRemainingPct: 10,
  turnStatusAlerts: true,
  cacheMissAlerts: true,
  cacheMissMinTokens: 20_000,
  cacheMissMaxHitPct: 30,
  cacheKeepAlive: false,
  cacheKeepAliveHeliumOnly: true,
  cacheKeepAliveMinTokens: 120_000,
  cacheKeepAliveIntervalSec: 95,
  cacheKeepAliveMaxPings: 4,
  cacheKeepAlivePrompt: DEFAULT_KEEP_ALIVE_PROMPT,
  commandHeartbeat: true,
  commandHeartbeatHeliumOnly: true,
  commandHeartbeatMinTokens: 80_000,
  commandHeartbeatHeliumSec: 100,
  commandHeartbeatDefaultSec: 180,
  commandHeartbeatMaxChains: 4,
  staleContextGuard: false,
  staleMinTokens: 150_000,
  staleHeliumIdleSec: 180,
  staleDefaultIdleSec: 1800,
  stallWatchdog: true,
  stallThresholdSec: 180,
  loopDetector: true,
  swarmGuard: true,
  swarmFlagshipAlert: true,
  swarmBudgetUsd: 15,
  quotaRunway: true,
  compactionRescue: true,
  chartCacheStyle: 'frost_rail',
  warnSound: DEFAULT_LINUX_WARN_SOUND,
  capSound: DEFAULT_LINUX_CAP_SOUND,
  cacheMissSound: DEFAULT_CACHE_MISS_SOUND,
});

const TAIL_READ_BYTES = 128 * 1024;
const OVER_TARGET_STEP_TOKENS = 100_000;
const SMART_HANDOFF_PREFIXES = ['[AGY Cockpit Smart Handoff]', '[AgyToolkit Smart Handoff]'];
const STALE_DIALOG_TIMEOUT_SEC = 20;

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function defaultSoundsForPlatform(platform = process.platform) {
  if (platform === 'darwin') {
    return { warnSound: DEFAULT_MAC_WARN_SOUND, capSound: DEFAULT_MAC_CAP_SOUND };
  }
  return { warnSound: DEFAULT_LINUX_WARN_SOUND, capSound: DEFAULT_LINUX_CAP_SOUND };
}

export function resolveBudgetConfigPath(options = {}) {
  if (options.configPath) return String(options.configPath);
  if (process.env.CONTEXT_MONITOR_BUDGET_PATH) {
    return String(process.env.CONTEXT_MONITOR_BUDGET_PATH);
  }
  const home = options.homeDir || homedir();
  const nextPath = join(home, '.gemini', 'config', 'agytoolkit-budget.json');
  const legacyPath = join(home, '.gemini', 'config', 'agytoolkit-budget.json');
  if (!existsSync(nextPath) && existsSync(legacyPath)) {
    return legacyPath;
  }
  return nextPath;
}

export function normalizeBudgetConfig(raw = {}, options = {}) {
  const platform = options.platform || process.platform;
  const fallbackSounds = defaultSoundsForPlatform(platform);
  const src = raw && typeof raw === 'object' ? raw : {};

  const capTokens = Math.round(
    clampNumber(src.capTokens, MIN_CAP_TOKENS, MAX_CAP_TOKENS, DEFAULT_BUDGET_CONFIG.capTokens)
  );
  const warnRatio =
    Math.round(
      clampNumber(src.warnRatio, MIN_WARN_RATIO, MAX_WARN_RATIO, DEFAULT_BUDGET_CONFIG.warnRatio) *
        100
    ) / 100;

  const warnSound =
    typeof src.warnSound === 'string' && src.warnSound.trim()
      ? src.warnSound.trim()
      : fallbackSounds.warnSound;
  const capSound =
    typeof src.capSound === 'string' && src.capSound.trim()
      ? src.capSound.trim()
      : fallbackSounds.capSound;
  const cacheMissSound =
    typeof src.cacheMissSound === 'string' && src.cacheMissSound.trim()
      ? src.cacheMissSound.trim()
      : DEFAULT_CACHE_MISS_SOUND;

  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_BUDGET_CONFIG.enabled,
    capTokens,
    warnRatio,
    warnTokens: Math.round(capTokens * warnRatio),
    desktopToast:
      src.desktopToast !== undefined
        ? Boolean(src.desktopToast)
        : DEFAULT_BUDGET_CONFIG.desktopToast,
    soundEffects:
      src.soundEffects !== undefined
        ? Boolean(src.soundEffects)
        : DEFAULT_BUDGET_CONFIG.soundEffects,
    quotaAlerts:
      src.quotaAlerts !== undefined
        ? Boolean(src.quotaAlerts)
        : DEFAULT_BUDGET_CONFIG.quotaAlerts,
    quotaWarnRemainingPct: Math.round(
      clampNumber(
        src.quotaWarnRemainingPct,
        5,
        50,
        DEFAULT_BUDGET_CONFIG.quotaWarnRemainingPct
      )
    ),
    quotaCriticalRemainingPct: Math.round(
      clampNumber(
        src.quotaCriticalRemainingPct,
        1,
        25,
        DEFAULT_BUDGET_CONFIG.quotaCriticalRemainingPct
      )
    ),
    turnStatusAlerts:
      src.turnStatusAlerts !== undefined
        ? Boolean(src.turnStatusAlerts)
        : DEFAULT_BUDGET_CONFIG.turnStatusAlerts,
    cacheMissAlerts:
      src.cacheMissAlerts !== undefined
        ? Boolean(src.cacheMissAlerts)
        : DEFAULT_BUDGET_CONFIG.cacheMissAlerts,
    cacheMissMinTokens: Math.round(
      clampNumber(
        src.cacheMissMinTokens,
        MIN_CACHE_MISS_TOKENS,
        MAX_CACHE_MISS_TOKENS,
        DEFAULT_BUDGET_CONFIG.cacheMissMinTokens
      )
    ),
    cacheMissMaxHitPct: Math.round(
      clampNumber(
        src.cacheMissMaxHitPct,
        MIN_CACHE_MISS_HIT_PCT,
        MAX_CACHE_MISS_HIT_PCT,
        DEFAULT_BUDGET_CONFIG.cacheMissMaxHitPct
      )
    ),
    cacheKeepAlive:
      src.cacheKeepAlive !== undefined
        ? Boolean(src.cacheKeepAlive)
        : DEFAULT_BUDGET_CONFIG.cacheKeepAlive,
    cacheKeepAliveHeliumOnly:
      src.cacheKeepAliveHeliumOnly !== undefined
        ? Boolean(src.cacheKeepAliveHeliumOnly)
        : DEFAULT_BUDGET_CONFIG.cacheKeepAliveHeliumOnly,
    cacheKeepAliveMinTokens: Math.round(
      clampNumber(
        src.cacheKeepAliveMinTokens,
        MIN_KEEP_ALIVE_TOKENS,
        MAX_KEEP_ALIVE_TOKENS,
        DEFAULT_BUDGET_CONFIG.cacheKeepAliveMinTokens
      )
    ),
    cacheKeepAliveIntervalSec: Math.round(
      clampNumber(
        src.cacheKeepAliveIntervalSec,
        MIN_KEEP_ALIVE_INTERVAL_SEC,
        MAX_KEEP_ALIVE_INTERVAL_SEC,
        DEFAULT_BUDGET_CONFIG.cacheKeepAliveIntervalSec
      )
    ),
    cacheKeepAliveMaxPings: Math.round(
      clampNumber(
        src.cacheKeepAliveMaxPings,
        MIN_KEEP_ALIVE_MAX_PINGS,
        MAX_KEEP_ALIVE_MAX_PINGS,
        DEFAULT_BUDGET_CONFIG.cacheKeepAliveMaxPings
      )
    ),
    cacheKeepAlivePrompt:
      typeof src.cacheKeepAlivePrompt === 'string' && src.cacheKeepAlivePrompt.trim()
        ? src.cacheKeepAlivePrompt.trim().slice(0, 240)
        : DEFAULT_BUDGET_CONFIG.cacheKeepAlivePrompt,
    commandHeartbeat:
      src.commandHeartbeat !== undefined
        ? Boolean(src.commandHeartbeat)
        : DEFAULT_BUDGET_CONFIG.commandHeartbeat,
    commandHeartbeatHeliumOnly:
      src.commandHeartbeatHeliumOnly !== undefined
        ? Boolean(src.commandHeartbeatHeliumOnly)
        : DEFAULT_BUDGET_CONFIG.commandHeartbeatHeliumOnly,
    commandHeartbeatMinTokens: Math.round(
      clampNumber(
        src.commandHeartbeatMinTokens,
        MIN_HEARTBEAT_TOKENS,
        MAX_HEARTBEAT_TOKENS,
        DEFAULT_BUDGET_CONFIG.commandHeartbeatMinTokens
      )
    ),
    commandHeartbeatHeliumSec: Math.round(
      clampNumber(
        src.commandHeartbeatHeliumSec,
        MIN_HEARTBEAT_SEC,
        MAX_HEARTBEAT_SEC,
        DEFAULT_BUDGET_CONFIG.commandHeartbeatHeliumSec
      )
    ),
    commandHeartbeatDefaultSec: Math.round(
      clampNumber(
        src.commandHeartbeatDefaultSec,
        MIN_HEARTBEAT_SEC,
        MAX_HEARTBEAT_SEC,
        DEFAULT_BUDGET_CONFIG.commandHeartbeatDefaultSec
      )
    ),
    commandHeartbeatMaxChains: Math.round(
      clampNumber(
        src.commandHeartbeatMaxChains,
        MIN_HEARTBEAT_CHAINS,
        MAX_HEARTBEAT_CHAINS,
        DEFAULT_BUDGET_CONFIG.commandHeartbeatMaxChains
      )
    ),
    staleContextGuard:
      src.staleContextGuard !== undefined
        ? Boolean(src.staleContextGuard)
        : DEFAULT_BUDGET_CONFIG.staleContextGuard,
    staleMinTokens: Math.round(
      clampNumber(
        src.staleMinTokens,
        MIN_STALE_TOKENS,
        MAX_STALE_TOKENS,
        DEFAULT_BUDGET_CONFIG.staleMinTokens
      )
    ),
    staleHeliumIdleSec: Math.round(
      clampNumber(
        src.staleHeliumIdleSec,
        MIN_STALE_IDLE_SEC,
        MAX_STALE_IDLE_SEC,
        DEFAULT_BUDGET_CONFIG.staleHeliumIdleSec
      )
    ),
    staleDefaultIdleSec: Math.round(
      clampNumber(
        src.staleDefaultIdleSec,
        MIN_STALE_IDLE_SEC,
        MAX_STALE_IDLE_SEC,
        DEFAULT_BUDGET_CONFIG.staleDefaultIdleSec
      )
    ),
    stallWatchdog:
      src.stallWatchdog !== undefined
        ? Boolean(src.stallWatchdog)
        : DEFAULT_BUDGET_CONFIG.stallWatchdog,
    stallThresholdSec: Math.round(
      clampNumber(
        src.stallThresholdSec,
        MIN_STALL_THRESHOLD_SEC,
        MAX_STALL_THRESHOLD_SEC,
        DEFAULT_BUDGET_CONFIG.stallThresholdSec
      )
    ),
    loopDetector:
      src.loopDetector !== undefined
        ? Boolean(src.loopDetector)
        : DEFAULT_BUDGET_CONFIG.loopDetector,
    swarmGuard:
      src.swarmGuard !== undefined
        ? Boolean(src.swarmGuard)
        : DEFAULT_BUDGET_CONFIG.swarmGuard,
    swarmFlagshipAlert:
      src.swarmFlagshipAlert !== undefined
        ? Boolean(src.swarmFlagshipAlert)
        : DEFAULT_BUDGET_CONFIG.swarmFlagshipAlert,
    swarmBudgetUsd: Math.round(
      clampNumber(
        src.swarmBudgetUsd,
        MIN_SWARM_BUDGET_USD,
        MAX_SWARM_BUDGET_USD,
        DEFAULT_BUDGET_CONFIG.swarmBudgetUsd
      )
    ),
    quotaRunway:
      src.quotaRunway !== undefined
        ? Boolean(src.quotaRunway)
        : DEFAULT_BUDGET_CONFIG.quotaRunway,
    compactionRescue:
      src.compactionRescue !== undefined
        ? Boolean(src.compactionRescue)
        : DEFAULT_BUDGET_CONFIG.compactionRescue,
    chartCacheStyle: CHART_CACHE_STYLES.includes(String(src.chartCacheStyle || ''))
      ? String(src.chartCacheStyle)
      : DEFAULT_BUDGET_CONFIG.chartCacheStyle,
    warnSound,
    capSound,
    cacheMissSound,
  };
}

export function loadBudgetConfig(options = {}) {
  const cfgPath = resolveBudgetConfigPath(options);
  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    return normalizeBudgetConfig(raw, options);
  } catch {
    return normalizeBudgetConfig({}, options);
  }
}

export function saveBudgetConfig(patch = {}, options = {}) {
  const cfgPath = resolveBudgetConfigPath(options);
  const current = loadBudgetConfig(options);
  const next = normalizeBudgetConfig(
    { ...current, ...(patch && typeof patch === 'object' ? patch : {}) },
    options
  );
  const dir = dirname(cfgPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${cfgPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
  renameSync(tmpPath, cfgPath);
  return next;
}

export function getBudgetSignature(cfg) {
  if (!cfg || typeof cfg !== 'object') return 'none';
  return [
    cfg.enabled ? 1 : 0,
    cfg.capTokens,
    cfg.warnRatio,
    cfg.desktopToast ? 1 : 0,
    cfg.soundEffects ? 1 : 0,
    cfg.quotaAlerts ? 1 : 0,
    cfg.quotaWarnRemainingPct ?? 25,
    cfg.quotaCriticalRemainingPct ?? 10,
    cfg.turnStatusAlerts !== false ? 1 : 0,
    cfg.cacheMissAlerts !== false ? 1 : 0,
    cfg.cacheMissMinTokens ?? DEFAULT_BUDGET_CONFIG.cacheMissMinTokens,
    cfg.cacheMissMaxHitPct ?? DEFAULT_BUDGET_CONFIG.cacheMissMaxHitPct,
    cfg.cacheKeepAlive ? 1 : 0,
    cfg.cacheKeepAliveHeliumOnly !== false ? 1 : 0,
    cfg.cacheKeepAliveMinTokens ?? DEFAULT_BUDGET_CONFIG.cacheKeepAliveMinTokens,
    cfg.cacheKeepAliveIntervalSec ?? DEFAULT_BUDGET_CONFIG.cacheKeepAliveIntervalSec,
    cfg.cacheKeepAliveMaxPings ?? DEFAULT_BUDGET_CONFIG.cacheKeepAliveMaxPings,
    cfg.commandHeartbeat !== false ? 1 : 0,
    cfg.commandHeartbeatHeliumOnly !== false ? 1 : 0,
    cfg.commandHeartbeatMinTokens ?? DEFAULT_BUDGET_CONFIG.commandHeartbeatMinTokens,
    cfg.commandHeartbeatHeliumSec ?? DEFAULT_BUDGET_CONFIG.commandHeartbeatHeliumSec,
    cfg.commandHeartbeatDefaultSec ?? DEFAULT_BUDGET_CONFIG.commandHeartbeatDefaultSec,
    cfg.commandHeartbeatMaxChains ?? DEFAULT_BUDGET_CONFIG.commandHeartbeatMaxChains,
    cfg.staleContextGuard ? 1 : 0,
    cfg.staleMinTokens ?? DEFAULT_BUDGET_CONFIG.staleMinTokens,
    cfg.staleHeliumIdleSec ?? DEFAULT_BUDGET_CONFIG.staleHeliumIdleSec,
    cfg.staleDefaultIdleSec ?? DEFAULT_BUDGET_CONFIG.staleDefaultIdleSec,
    cfg.stallWatchdog !== false ? 1 : 0,
    cfg.stallThresholdSec ?? DEFAULT_BUDGET_CONFIG.stallThresholdSec,
    cfg.loopDetector !== false ? 1 : 0,
    cfg.swarmGuard !== false ? 1 : 0,
    cfg.swarmFlagshipAlert !== false ? 1 : 0,
    cfg.swarmBudgetUsd ?? DEFAULT_BUDGET_CONFIG.swarmBudgetUsd,
    cfg.quotaRunway !== false ? 1 : 0,
    cfg.compactionRescue !== false ? 1 : 0,
    cfg.chartCacheStyle || DEFAULT_BUDGET_CONFIG.chartCacheStyle,
  ].join(':');
}

export function fmtCompactTokens(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) {
    const m = num / 1_000_000;
    return `${m >= 10 || Math.abs(m - Math.round(m)) < 0.05 ? Math.round(m) : m.toFixed(1)}M`;
  }
  if (num >= 1_000) {
    const k = num / 1_000;
    return `${k >= 100 || Math.abs(k - Math.round(k)) < 0.05 ? Math.round(k) : k.toFixed(1)}k`;
  }
  return String(Math.round(num));
}

export function fmtIdleDuration(idleMs) {
  const sec = Math.max(0, Math.round((Number(idleMs) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 10) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

export function resolveStaleCacheThresholdMs(model, config = DEFAULT_BUDGET_CONFIG) {
  const cfg = normalizeBudgetConfig(config);
  const isHelium = /helium/i.test(String(model || ''));
  return (isHelium ? cfg.staleHeliumIdleSec : cfg.staleDefaultIdleSec) * 1000;
}

export function resolveCommandHeartbeatSec(model, config = DEFAULT_BUDGET_CONFIG) {
  const cfg = normalizeBudgetConfig(config);
  const isHelium = /helium/i.test(String(model || ''));
  return isHelium ? cfg.commandHeartbeatHeliumSec : cfg.commandHeartbeatDefaultSec;
}

export function findActiveBackgroundTaskFromLines(text) {
  if (!text || typeof text !== 'string') return '';
  const lines = text.split(/\r?\n/);
  const activeTasks = new Map(); // taskId -> { openTimer: boolean }
  const finishedTasks = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const content = typeof obj.content === 'string' ? obj.content : '';
    const rawStr = content || JSON.stringify(obj);

    // Detect background run_command launches
    if (obj.type === 'GENERIC' && content) {
      const startMatch = /Tool is running as a background task with task id:\s*([A-Za-z0-9_/-]+)/i.exec(content);
      if (startMatch) {
        const taskId = startMatch[1];
        const isDaemon = /"IsDaemon"\s*:\s*true|IsDaemon:\s*true|\bdaemon\s*=\s*true/i.test(content);
        if (!isDaemon && !finishedTasks.has(taskId)) {
          activeTasks.set(taskId, { openTimer: false });
        }
      }
      // Also parse running-task list summaries if present
      const listMatch = /You have \d+ background task\(s\) currently running:\s*(\[[\s\S]*\])/i.exec(content);
      if (listMatch) {
        try {
          const items = JSON.parse(listMatch[1]);
          if (Array.isArray(items)) {
            for (const item of items) {
              if (!item || typeof item !== 'object') continue;
              const tid = String(item.taskId || '').trim();
              const tName = String(item.toolName || '');
              if (tid && (!tName || tName === 'run_command') && !item.isDaemon && !finishedTasks.has(tid)) {
                if (!activeTasks.has(tid)) activeTasks.set(tid, { openTimer: false });
              }
            }
          }
        } catch {
          // Truncated JSON list; ignore.
        }
      }
      // Detect explicit task completion/cancellation status check
      const statusMatch = /^Task:\s*([A-Za-z0-9_/-]+)[\s\S]*?^Status:\s*(DONE|COMPLETED|CANCELED|CANCELLED|FAILED|ERROR)\b/im.exec(content);
      if (statusMatch) {
        finishedTasks.add(statusMatch[1]);
        activeTasks.delete(statusMatch[1]);
      }
    }

    // Detect finished/canceled system messages
    if (obj.type === 'SYSTEM_MESSAGE' && content) {
      const doneMatch = /Task id "([^"]+)"\s+(?:finished|completed|canceled|cancelled|failed|exited|terminated)/i.exec(content);
      if (doneMatch) {
        finishedTasks.add(doneMatch[1]);
        activeTasks.delete(doneMatch[1]);
      }
      const expMatch = /Scheduled timer of [^(\n]+\(task "([^"]+)"\) has expired/i.exec(content);
      if (expMatch) {
        const entry = activeTasks.get(expMatch[1]);
        if (entry) entry.openTimer = false;
      }
    }

    // Detect open schedule() timer waiting on a task
    if (/TimerCondition/i.test(rawStr)) {
      for (const [tid, entry] of activeTasks.entries()) {
        if (rawStr.includes(tid)) {
          entry.openTimer = true;
        }
      }
    }
  }

  let candidate = '';
  for (const [tid, entry] of activeTasks.entries()) {
    if (!entry.openTimer) candidate = tid;
  }
  return candidate;
}

export function findActiveBackgroundTask(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  const candidates = [transcriptPath];
  if (transcriptPath.endsWith('transcript.jsonl')) {
    candidates.push(transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl'));
  }
  const MAX_SCAN_BYTES = 256 * 1024;
  for (const filePath of candidates) {
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size === 0) continue;
      if (st.size <= MAX_SCAN_BYTES) {
        return findActiveBackgroundTaskFromLines(readFileSync(filePath, 'utf-8'));
      }
      const fd = openSync(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(MAX_SCAN_BYTES);
        const bytesRead = readSync(fd, buf, 0, MAX_SCAN_BYTES, st.size - MAX_SCAN_BYTES);
        return findActiveBackgroundTaskFromLines(buf.subarray(0, bytesRead).toString('utf-8'));
      } finally {
        closeSync(fd);
      }
    } catch {
      // Try next candidate.
    }
  }
  return '';
}

export function evaluateBudgetState(tokens, config) {
  const cfg = normalizeBudgetConfig(config);
  const cur = Number.isFinite(Number(tokens)) ? Math.max(0, Math.round(Number(tokens))) : 0;
  const fillPct = cfg.capTokens > 0 ? Math.round((cur / cfg.capTokens) * 1000) / 10 : 0;
  const remainingToCap = Math.max(0, cfg.capTokens - cur);

  let level = 'ok';
  if (cfg.enabled) {
    if (cur >= cfg.capTokens) level = 'cap';
    else if (cur >= cfg.warnTokens) level = 'warn';
  }

  return {
    level,
    tokens: cur,
    capTokens: cfg.capTokens,
    warnTokens: cfg.warnTokens,
    fillPct,
    remainingToCap,
  };
}

export function buildCacheMissStepKey({
  stepIndex = null,
  createdAt = '',
  tokens = 0,
  freshTokens = 0,
  cacheReadTokens = 0,
} = {}) {
  const idx = stepIndex === null || stepIndex === undefined ? '' : String(stepIndex);
  const ts = typeof createdAt === 'string' ? createdAt : '';
  return `${idx}:${ts}:${Math.round(Number(tokens) || 0)}:${Math.round(Number(freshTokens) || 0)}:${Math.round(Number(cacheReadTokens) || 0)}`;
}

const IGNORED_META_TYPES = new Set(['CHECKPOINT', 'SYSTEM_MESSAGE', 'ERROR_MESSAGE']);

function extractLatestMetaFromLines(text, options = {}) {
  const lines = text.split(/\r?\n/);
  const hasEarlierBytes = Boolean(options.hasEarlierBytes);
  let latestActivityMs = 0;
  let foundMeta = null;
  let lastValidObj = null;
  let lastUserInputText = '';

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    try {
      const obj = JSON.parse(line);
      if (!lastValidObj) lastValidObj = obj;
      if (obj.type === 'USER_INPUT' && !lastUserInputText && typeof obj.content === 'string') {
        lastUserInputText = obj.content;
      }
      if (obj.type !== 'USER_INPUT') {
        const ts = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) || 0 : 0;
        if (ts > latestActivityMs) latestActivityMs = ts;
        if (obj.type === 'GENERIC' && typeof obj.content === 'string') {
          const m = /^Completed At:\s*(\S+)/m.exec(obj.content);
          if (m) {
            const doneTs = Date.parse(m[1]) || 0;
            if (doneTs > latestActivityMs) latestActivityMs = doneTs;
          }
        }
      }

      if (
        !IGNORED_META_TYPES.has(obj.type) &&
        ('input_tokens' in obj || 'cache_read_tokens' in obj)
      ) {
        const inp = Number(obj.input_tokens);
        const cr = Number(obj.cache_read_tokens);
        const hasInp = Number.isFinite(inp) && inp >= 0;
        const hasCr = Number.isFinite(cr) && cr >= 0;
        if (hasInp || hasCr) {
          if (!foundMeta) {
            const freshTokens = Math.round(hasInp ? inp : 0);
            const cacheReadTokens = Math.round(hasCr ? cr : 0);
            const tokens = freshTokens + cacheReadTokens;
            const cacheHitPct =
              tokens > 0 ? Math.round((cacheReadTokens / tokens) * 1000) / 10 : 0;
            const createdAt = typeof obj.created_at === 'string' ? obj.created_at : '';
            const createdAtMs = createdAt ? Date.parse(createdAt) || 0 : 0;
            const stepIndex = Number.isFinite(Number(obj.step_index))
              ? Number(obj.step_index)
              : null;
            foundMeta = {
              tokens,
              freshTokens,
              cacheReadTokens,
              cacheHitPct,
              model: typeof obj.model === 'string' ? obj.model : '',
              createdAt,
              lastReplyMs: Math.max(createdAtMs, latestActivityMs),
              stepIndex,
              stepKey: buildCacheMissStepKey({
                stepIndex,
                createdAt,
                tokens,
                freshTokens,
                cacheReadTokens,
              }),
              hasPriorReply: false,
              isIdle: false,
              lastUserWasKeepAlive: false,
            };
          } else {
            foundMeta.hasPriorReply = true;
            if (lastUserInputText) break;
          }
        }
      }
    } catch {
      // Ignore partial first line from tail read or malformed JSON.
    }
  }
  if (foundMeta) {
    if (!foundMeta.hasPriorReply && hasEarlierBytes) {
      foundMeta.hasPriorReply = true;
    }
    foundMeta.isIdle = Boolean(
      lastValidObj &&
        lastValidObj.type === 'PLANNER_RESPONSE' &&
        (!lastValidObj.status || lastValidObj.status === 'DONE') &&
        !(Array.isArray(lastValidObj.tool_calls) && lastValidObj.tool_calls.length > 0)
    );
    foundMeta.lastUserWasKeepAlive = isCacheKeepAlivePrompt(lastUserInputText);
  }
  return foundMeta;
}

const EMPTY_TRANSCRIPT_META = Object.freeze({
  tokens: 0,
  freshTokens: 0,
  cacheReadTokens: 0,
  cacheHitPct: 0,
  model: '',
  createdAt: '',
  lastReplyMs: 0,
  stepIndex: null,
  stepKey: '',
  hasPriorReply: false,
  isIdle: false,
  lastUserWasKeepAlive: false,
});

/**
 * Fast tail-read of transcript.jsonl to get the latest context tokens, cache-hit
 * stats, model, and reply timestamp.
 */
export function readLatestTranscriptMeta(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return { ...EMPTY_TRANSCRIPT_META };
  }
  const candidates = [transcriptPath];
  if (transcriptPath.endsWith('transcript.jsonl')) {
    candidates.push(transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl'));
  }

  for (const filePath of candidates) {
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size === 0) continue;

      if (st.size <= TAIL_READ_BYTES) {
        const found = extractLatestMetaFromLines(readFileSync(filePath, 'utf-8'), {
          hasEarlierBytes: false,
        });
        if (found !== null) return found;
        continue;
      }

      const fd = openSync(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(TAIL_READ_BYTES);
        const bytesRead = readSync(fd, buf, 0, TAIL_READ_BYTES, st.size - TAIL_READ_BYTES);
        const chunk = buf.subarray(0, bytesRead).toString('utf-8');
        const found = extractLatestMetaFromLines(chunk, { hasEarlierBytes: true });
        if (found !== null) return found;
      } finally {
        closeSync(fd);
      }

      const fullFound = extractLatestMetaFromLines(readFileSync(filePath, 'utf-8'), {
        hasEarlierBytes: false,
      });
      if (fullFound !== null) return fullFound;
    } catch {
      // Try next candidate.
    }
  }
  return { ...EMPTY_TRANSCRIPT_META };
}

/**
 * Determine whether a completed reply suffered a prompt-cache miss (cold rerun)
 * that should trigger the cache-miss SFX / notification.
 */
export function evaluateCacheMissStep(meta, config = DEFAULT_BUDGET_CONFIG) {
  const cfg = normalizeBudgetConfig(config);
  if (!cfg.enabled || !cfg.cacheMissAlerts) return { isMiss: false };
  if (!meta || !meta.hasPriorReply) return { isMiss: false };

  const tokens = Number(meta.tokens) || 0;
  const freshTokens = Number(meta.freshTokens) || 0;
  const cacheReadTokens = Number(meta.cacheReadTokens) || 0;
  const cacheHitPct =
    typeof meta.cacheHitPct === 'number' && Number.isFinite(meta.cacheHitPct)
      ? meta.cacheHitPct
      : tokens > 0
        ? Math.round((cacheReadTokens / tokens) * 1000) / 10
        : 0;

  if (tokens <= 0 || freshTokens < cfg.cacheMissMinTokens) return { isMiss: false };
  if (cacheHitPct >= cfg.cacheMissMaxHitPct) return { isMiss: false };

  const freshFmt = fmtCompactTokens(freshTokens);
  const totalFmt = fmtCompactTokens(tokens);
  const isFullRerun = cacheReadTokens === 0;
  const title = isFullRerun
    ? `Cache miss — full rerun (${freshFmt} fresh)`
    : `Cache miss — ${Math.round(cacheHitPct)}% hit (${freshFmt} fresh)`;
  const modelPart = meta.model ? ` on ${meta.model}` : '';
  const body = isFullRerun
    ? `0% cache reuse${modelPart} (${totalFmt} re-read from scratch). Consider Instant Handoff if misses persist.`
    : `Only ${Math.round(cacheHitPct)}% reused${modelPart} (${freshFmt} / ${totalFmt} rebuilt fresh).`;

  const stepKey =
    meta.stepKey ||
    buildCacheMissStepKey({
      stepIndex: meta.stepIndex,
      createdAt: meta.createdAt,
      tokens,
      freshTokens,
      cacheReadTokens,
    });

  return {
    isMiss: true,
    isFullRerun,
    tokens,
    freshTokens,
    cacheReadTokens,
    cacheHitPct,
    stepKey,
    title,
    body,
  };
}

/**
 * Fast tail-read of a transcript.jsonl file to get the latest context token count.
 */
export function readLatestContextTokens(transcriptPath) {
  return readLatestTranscriptMeta(transcriptPath).tokens;
}

/**
 * Show an interactive native desktop dialog before sending a turn into a stale,
 * high-context conversation whose prompt cache is likely cold.
 *
 * Returns: 'handoff' | 'proceed' | 'cancel' | 'unavailable'
 */
export function promptStaleContextDialog({
  tokens = 0,
  idleMs = 0,
  model = '',
  platform = process.platform,
  spawnSyncFn = spawnSync,
  existsFn = existsSync,
  env = process.env,
} = {}) {
  const curFmt = fmtCompactTokens(tokens);
  const idleFmt = fmtIdleDuration(idleMs);
  const modelLabel = model ? ` (${model})` : '';
  const body =
    `This chat is at ${curFmt} tokens and has been idle for ${idleFmt}${modelLabel}.\n\n` +
    `Prompt cache is likely cold — continuing here may bill a ~${curFmt} uncached refill.\n\n` +
    `Choose "Copy Handoff & Cancel" to copy a 0-token handoff (with your prompt attached) so you can review and paste into a fresh chat.`;

  if (platform === 'linux') {
    if (!env?.DISPLAY && !env?.WAYLAND_DISPLAY) {
      return 'unavailable';
    }
    const zenityBin = existsFn('/usr/bin/zenity') ? '/usr/bin/zenity' : 'zenity';
    const res = spawnSyncFn(
      zenityBin,
      [
        '--question',
        '--no-markup',
        '--title=Stale High-Context Chat — Save Quota?',
        `--text=${body}`,
        '--ok-label=Copy Handoff & Cancel (0 tok)',
        '--cancel-label=Cancel Turn',
        '--extra-button=Proceed Anyway',
        '--width=460',
        `--timeout=${STALE_DIALOG_TIMEOUT_SEC}`,
      ],
      {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: (STALE_DIALOG_TIMEOUT_SEC + 8) * 1000,
        env,
      }
    );
    if (res?.error) return 'unavailable';
    const stdout = String(res?.stdout || '').trim();
    if (res?.status === 0) return 'handoff';
    if (stdout === 'Proceed Anyway') return 'proceed';
    // Timeout (status 5) fails open so an unseen dialog never silently stops a turn.
    if (res?.status === 5) return 'proceed';
    if (res?.status === 1) return 'cancel';
    return 'unavailable';
  }

  if (platform === 'darwin') {
    const safeBody = body.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    const script =
      `set r to display dialog "${safeBody}" with title "Stale High-Context Chat — Save Quota?" ` +
      `buttons {"Cancel Turn", "Proceed Anyway", "Copy Handoff (0 tok)"} default button "Copy Handoff (0 tok)" giving up after ${STALE_DIALOG_TIMEOUT_SEC}\n` +
      `if gave up of r then return "TIMEOUT"\n` +
      `return button returned of r`;
    const res = spawnSyncFn('osascript', ['-e', script], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: (STALE_DIALOG_TIMEOUT_SEC + 8) * 1000,
      env,
    });
    if (res?.error) return 'unavailable';
    const out = String(res?.stdout || '').trim();
    if (out === 'Copy Handoff (0 tok)') return 'handoff';
    if (out === 'Proceed Anyway' || out === 'TIMEOUT') return 'proceed';
    return 'cancel';
  }

  return 'unavailable';
}

function spawnDetached(spawnFn, cmd, args) {
  try {
    const child = spawnFn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    if (child && typeof child.on === 'function') {
      child.on('error', () => {});
    }
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
    return true;
  } catch {
    return false;
  }
}

function resolveLinuxSoundCommand(soundFile, existsFn) {
  const candidates = [
    soundFile,
    DEFAULT_LINUX_CAP_SOUND,
    '/usr/share/sounds/freedesktop/stereo/bell.oga',
  ].filter(Boolean);
  const chosen = candidates.find((p) => existsFn(p)) || '';
  if (!chosen) return null;

  const players = [
    ['/usr/bin/paplay', [chosen]],
    ['/usr/bin/pw-play', [chosen]],
    ['/usr/bin/canberra-gtk-play', ['-f', chosen]],
    ['paplay', [chosen]],
  ];
  for (const [bin, args] of players) {
    if (!bin.startsWith('/') || existsFn(bin)) {
      return { cmd: bin, args };
    }
  }
  return null;
}

/**
 * Fire a non-blocking native desktop toast notification and/or sound effect.
 */
export function sendNativeAlert({
  level = 'warn',
  title = 'AgyToolkit',
  body = '',
  config = DEFAULT_BUDGET_CONFIG,
  platform = process.platform,
  spawnFn = spawn,
  existsFn = existsSync,
} = {}) {
  const cfg = normalizeBudgetConfig(config, { platform });
  const dispatched = { toast: false, sound: false };

  if (cfg.desktopToast) {
    if (platform === 'linux') {
      const urgency = level === 'cap' ? 'critical' : 'normal';
      const expireMs = level === 'cap' ? '9000' : level === 'cache_miss' ? '7500' : '7000';
      const icon =
        level === 'cap' || level === 'cache_miss' ? 'dialog-warning' : 'dialog-information';
      const notifyBin = existsFn('/usr/bin/notify-send') ? '/usr/bin/notify-send' : 'notify-send';
      dispatched.toast = spawnDetached(spawnFn, notifyBin, [
        '-a',
        'AgyToolkit',
        '-u',
        urgency,
        '-t',
        expireMs,
        '-i',
        icon,
        String(title),
        String(body),
      ]);
    } else if (platform === 'darwin') {
      const safeTitle = String(title).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const safeBody = String(body).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      dispatched.toast = spawnDetached(spawnFn, 'osascript', [
        '-e',
        `display notification "${safeBody}" with title "${safeTitle}"`,
      ]);
    } else if (platform === 'win32') {
      const safeTitle = String(title).replace(/'/g, "''");
      const safeBody = String(body).replace(/'/g, "''");
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$n = New-Object System.Windows.Forms.NotifyIcon;',
        '$n.Icon = [System.Drawing.SystemIcons]::Warning;',
        '$n.Visible = $true;',
        `$n.ShowBalloonTip(7000, '${safeTitle}', '${safeBody}', [System.Windows.Forms.ToolTipIcon]::Warning);`,
        'Start-Sleep -Seconds 8; $n.Dispose();',
      ].join(' ');
      dispatched.toast = spawnDetached(spawnFn, 'powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        ps,
      ]);
    }
  }

  if (cfg.soundEffects) {
    const soundFile =
      level === 'cache_miss'
        ? cfg.cacheMissSound
        : level === 'cap'
          ? cfg.capSound
          : cfg.warnSound;
    if (platform === 'linux') {
      const player = resolveLinuxSoundCommand(soundFile, existsFn);
      if (player) {
        dispatched.sound = spawnDetached(spawnFn, player.cmd, player.args);
      }
    } else if (platform === 'darwin') {
      if (soundFile && existsFn(soundFile)) {
        dispatched.sound = spawnDetached(spawnFn, 'afplay', [soundFile]);
      }
    } else if (platform === 'win32') {
      let psSound;
      if (level === 'cache_miss' && soundFile && /\.wav$/i.test(soundFile) && existsFn(soundFile)) {
        const safePath = String(soundFile).replace(/'/g, "''");
        psSound = `(New-Object Media.SoundPlayer '${safePath}').PlaySync()`;
      } else {
        psSound =
          level === 'cap'
            ? '[System.Media.SystemSounds]::Exclamation.Play()'
            : level === 'cache_miss'
              ? '[System.Media.SystemSounds]::Hand.Play()'
              : '[System.Media.SystemSounds]::Asterisk.Play()';
      }
      dispatched.sound = spawnDetached(spawnFn, 'powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        psSound,
      ]);
    }
  }

  return dispatched;
}

function resolveHookStatePath(payload, options = {}) {
  if (options.statePath) return String(options.statePath);
  const artDir = payload?.artifactDirectoryPath;
  if (typeof artDir === 'string' && artDir.trim()) {
    return join(artDir, 'scratch', '.context_monitor_budget_state.json');
  }
  return join(tmpdir(), 'agytoolkit-budget-hook-state.json');
}

function readHookState(statePath) {
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf-8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeHookState(statePath, state) {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    const tmpPath = `${statePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(state), 'utf-8');
    renameSync(tmpPath, statePath);
  } catch {
    // Non-fatal; never fail the hook if scratch is read-only.
  }
}

export function isSmartHandoffPrompt(text) {
  const s = String(text || '').trim();
  return SMART_HANDOFF_PREFIXES.some((p) => s.startsWith(p) || s.includes(p));
}

export function isCacheKeepAlivePrompt(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (s.startsWith(CACHE_KEEP_ALIVE_PREFIX) || s.includes(CACHE_KEEP_ALIVE_PREFIX)) return true;
  const unwrapped = s.replace(/^<USER_REQUEST>\s*/i, '').trim();
  return /^\[ka\](?:\s|$)/i.test(unwrapped);
}

export function formatKeepAliveMessage(promptText) {
  const clean = String(promptText || '').trim();
  if (!clean) return DEFAULT_KEEP_ALIVE_PROMPT;
  if (/^\[ka\](?:\s|$)/i.test(clean) || clean.includes(CACHE_KEEP_ALIVE_PREFIX)) return clean;
  return `${SHORT_KEEP_ALIVE_PREFIX} ${clean}`;
}

/**
 * Stateful, bounded Cache Keep-Alive controller.
 *
 * Sends a tiny wake-up message (`SendUserCascadeMessage`) right before implicit
 * prompt cache expires, subject to strict safety guards:
 *   - Strictly opt-in (`cacheKeepAlive: true`)
 *   - Only fires on idle conversations above `cacheKeepAliveMinTokens`
 *   - Never fires on already-cold historical chats opened later
 *   - Hard cap of `cacheKeepAliveMaxPings` consecutive pings per idle pause
 *   - Auto-resets ping count when the user resumes real work
 *   - Auto-disarms if a keep-alive ping itself suffers a cache miss (<50% hit)
 */
export function createCacheKeepAliveController(options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const sendMessageFn =
    typeof options.sendMessageFn === 'function'
      ? options.sendMessageFn
      : async () => ({ ok: false, error: 'Keep-alive sender unavailable' });
  const isAvailableFn =
    typeof options.isAvailableFn === 'function' ? options.isAvailableFn : () => true;

  const sessions = new Map(); // convId -> session state
  let activeConvId = '';

  function getOrCreateSession(convId) {
    let s = sessions.get(convId);
    if (!s) {
      s = {
        convId,
        pingsSent: 0,
        lastPingAtMs: 0,
        expectingKeepAliveReply: false,
        inFlight: false,
        holdActive: false,
        lastObservedStepKey: '',
        disarmedReason: '', // '' | 'cache_missed'
        lastError: '',
        lastTokens: 0,
        lastReplyMs: 0,
        lastIsIdle: false,
        lastModel: '',
        lastTranscriptPath: '',
      };
      sessions.set(convId, s);
      if (sessions.size > 24) {
        sessions.delete(sessions.keys().next().value);
      }
    }
    return s;
  }

  function observe({
    conversationId = '',
    transcriptPath = '',
    meta = null,
    config = DEFAULT_BUDGET_CONFIG,
  } = {}) {
    const convId = String(conversationId || '').trim();
    if (!convId) return getStatus('', config);
    activeConvId = convId;
    const s = getOrCreateSession(convId);
    if (transcriptPath) s.lastTranscriptPath = transcriptPath;

    const m = meta || (transcriptPath ? readLatestTranscriptMeta(transcriptPath) : null);
    if (m && m.tokens > 0) {
      const prevStepKey = s.lastObservedStepKey;
      const stepChanged = Boolean(m.stepKey && prevStepKey && m.stepKey !== prevStepKey);

      if (stepChanged) {
        const hasKeepAliveFlag = typeof m.lastUserWasKeepAlive === 'boolean';
        const isKeepAliveTurn = hasKeepAliveFlag
          ? m.lastUserWasKeepAlive
          : Boolean(s.expectingKeepAliveReply);
        if (isKeepAliveTurn) {
          s.expectingKeepAliveReply = false;
          if (m.hasPriorReply && typeof m.cacheHitPct === 'number' && m.cacheHitPct < 50) {
            s.disarmedReason = 'cache_missed';
            s.holdActive = false;
          }
        } else {
          // User resumed real conversation — reset consecutive keep-alive counter and release one-shot Hold.
          s.expectingKeepAliveReply = false;
          s.pingsSent = 0;
          s.disarmedReason = '';
          s.lastError = '';
          s.holdActive = false;
        }
      }

      if (m.stepKey) s.lastObservedStepKey = m.stepKey;
      s.lastTokens = Number(m.tokens) || 0;
      s.lastReplyMs = Number(m.lastReplyMs) || 0;
      s.lastIsIdle = Boolean(m.isIdle);
      s.lastModel = String(m.model || '');
    }

    return getStatus(convId, config);
  }

  function getStatus(conversationId = activeConvId, config = DEFAULT_BUDGET_CONFIG) {
    const cfg = normalizeBudgetConfig(config);
    const convId = String(conversationId || activeConvId || '').trim();
    const s = convId && sessions.has(convId) ? sessions.get(convId) : null;
    const holdActive = Boolean(s?.holdActive);
    const effectiveActive = Boolean(cfg.enabled && (cfg.cacheKeepAlive || holdActive));
    const base = {
      enabled: effectiveActive,
      autoEnabled: Boolean(cfg.enabled && cfg.cacheKeepAlive),
      holdActive,
      heliumOnly: Boolean(cfg.cacheKeepAliveHeliumOnly),
      conversationId: convId,
      state: 'off',
      reason: '',
      pingsSent: s ? s.pingsSent : 0,
      maxPings: cfg.cacheKeepAliveMaxPings,
      intervalSec: cfg.cacheKeepAliveIntervalSec,
      minTokens: holdActive ? MIN_KEEP_ALIVE_TOKENS : cfg.cacheKeepAliveMinTokens,
      nextPingInSec: null,
      lastPingAtMs: s ? s.lastPingAtMs : 0,
      lastError: s ? s.lastError : '',
    };

    if (!effectiveActive) {
      return { ...base, state: 'off', reason: 'Disabled in Settings (use Hold for test runs)' };
    }
    if (!isAvailableFn()) {
      return { ...base, state: 'unavailable', reason: 'Language Server RPC unavailable' };
    }
    if (!s) {
      return { ...base, state: 'waiting_threshold', reason: 'Waiting for active conversation' };
    }

    const nowMs = nowFn();
    // Clear stale expecting flag if no reply arrived after 60s.
    if (s.expectingKeepAliveReply && s.lastPingAtMs > 0 && nowMs - s.lastPingAtMs > 60_000) {
      s.expectingKeepAliveReply = false;
    }

    if (s.inFlight || s.expectingKeepAliveReply) {
      return { ...base, state: 'pinging', reason: 'Sending wake-up ping…' };
    }
    if (s.disarmedReason === 'cache_missed') {
      return {
        ...base,
        state: 'cache_missed',
        reason: 'Auto-disarmed after cache miss — resets on your next prompt',
      };
    }
    if (s.disarmedReason === 'error') {
      return {
        ...base,
        state: 'error_disarmed',
        reason: `Auto-disarmed after ping error${s.lastError ? ` (${s.lastError.slice(0, 80)})` : ''} — resets on your next prompt`,
      };
    }
    if (!holdActive && cfg.cacheKeepAliveHeliumOnly && s.lastModel && !/helium/i.test(s.lastModel)) {
      return {
        ...base,
        state: 'model_skipped',
        reason: `Skipped on ${s.lastModel} (Helium-only enabled; Neon stays warm 10m+)`,
      };
    }
    const minTokens = holdActive ? MIN_KEEP_ALIVE_TOKENS : cfg.cacheKeepAliveMinTokens;
    if (s.lastTokens < minTokens) {
      return {
        ...base,
        state: 'waiting_threshold',
        reason: `Arms at ${fmtCompactTokens(minTokens)} tokens`,
      };
    }
    if (!s.lastIsIdle) {
      return { ...base, state: 'busy', reason: 'Paused while chat is generating' };
    }
    if (s.pingsSent >= cfg.cacheKeepAliveMaxPings) {
      s.holdActive = false;
      return {
        ...base,
        holdActive: false,
        state: 'cap_reached',
        reason: `Cap reached (${s.pingsSent}/${cfg.cacheKeepAliveMaxPings}) — resets on your next prompt`,
      };
    }
    if (!s.lastReplyMs) {
      return { ...base, state: 'waiting_threshold', reason: 'Waiting for reply timestamp' };
    }

    const intervalMs = cfg.cacheKeepAliveIntervalSec * 1000;
    const maxWarmWindowMs = Math.max(intervalMs * 2.5, 600_000);
    const idleMs = Math.max(0, nowMs - s.lastReplyMs);
    if (idleMs > maxWarmWindowMs) {
      s.holdActive = false;
      return {
        ...base,
        holdActive: false,
        state: 'already_cold',
        reason: 'Chat is already idle past warm window — skipped to avoid cold refill',
      };
    }

    const remainingMs = Math.max(0, intervalMs - idleMs);
    return {
      ...base,
      state: 'armed',
      reason:
        remainingMs === 0
          ? 'Due for wake-up ping'
          : `Next ping in ${fmtIdleDuration(remainingMs)}`,
      nextPingInSec: Math.ceil(remainingMs / 1000),
    };
  }

  async function triggerPing(conversationId = activeConvId, config = DEFAULT_BUDGET_CONFIG, { manual = false } = {}) {
    const cfg = normalizeBudgetConfig(config);
    const convId = String(conversationId || activeConvId || '').trim();
    if (!convId) return { ok: false, error: 'No active conversation selected.' };
    if (!isAvailableFn()) return { ok: false, error: 'Language Server RPC unavailable.' };

    const s = getOrCreateSession(convId);
    if (s.inFlight) return { ok: false, error: 'Keep-alive ping already in flight.' };
    if (manual) {
      s.disarmedReason = '';
      s.lastError = '';
      if (s.pingsSent >= cfg.cacheKeepAliveMaxPings) {
        s.pingsSent = 0;
      }
    }

    s.inFlight = true;
    const msgText = formatKeepAliveMessage(cfg.cacheKeepAlivePrompt);
    try {
      const res = await sendMessageFn(convId, msgText);
      const sentAt = nowFn();
      if (res?.ok) {
        s.pingsSent += 1;
        s.lastPingAtMs = sentAt;
        s.expectingKeepAliveReply = true;
        s.lastError = '';
        return { ok: true, status: getStatus(convId, cfg) };
      }
      s.lastError = String(res?.error || 'Failed to send wake-up ping');
      s.holdActive = false;
      if (!manual) s.disarmedReason = 'error';
      return { ok: false, error: s.lastError, status: getStatus(convId, cfg) };
    } catch (err) {
      s.lastError = String(err?.message || 'Failed to send wake-up ping');
      s.holdActive = false;
      if (!manual) s.disarmedReason = 'error';
      return { ok: false, error: s.lastError, status: getStatus(convId, cfg) };
    } finally {
      s.inFlight = false;
    }
  }

  async function tick(config = DEFAULT_BUDGET_CONFIG, { readMetaFn = readLatestTranscriptMeta } = {}) {
    const cfg = normalizeBudgetConfig(config);
    if (!cfg.enabled || !activeConvId) {
      return { action: 'noop', status: getStatus(activeConvId, cfg) };
    }
    const s = sessions.get(activeConvId);
    if (!s || (!cfg.cacheKeepAlive && !s.holdActive)) {
      return { action: 'noop', status: getStatus(activeConvId, cfg) };
    }

    if (s.lastTranscriptPath && typeof readMetaFn === 'function') {
      const freshMeta = readMetaFn(s.lastTranscriptPath);
      if (freshMeta && freshMeta.tokens > 0) {
        observe({
          conversationId: activeConvId,
          transcriptPath: s.lastTranscriptPath,
          meta: freshMeta,
          config: cfg,
        });
      }
    }

    const st = getStatus(activeConvId, cfg);
    if (st.state !== 'armed' || st.nextPingInSec !== 0) {
      return { action: 'noop', status: st };
    }

    const nowMs = nowFn();
    if (s.lastPingAtMs > 0 && nowMs - s.lastPingAtMs < Math.min(cfg.cacheKeepAliveIntervalSec * 1000, 30_000)) {
      return { action: 'noop', status: st };
    }

    const res = await triggerPing(activeConvId, cfg, { manual: false });
    return { action: res.ok ? 'pinged' : 'error', ...res };
  }

  function setHold(conversationId = activeConvId, active = true, config = DEFAULT_BUDGET_CONFIG) {
    const cfg = normalizeBudgetConfig(config);
    const convId = String(conversationId || activeConvId || '').trim();
    if (!convId) return { ok: false, error: 'No active conversation selected.' };
    activeConvId = convId;
    const s = getOrCreateSession(convId);
    const wantActive = Boolean(active);
    if (wantActive) {
      if (!isAvailableFn()) {
        return { ok: false, error: 'Language Server RPC unavailable.', status: getStatus(convId, cfg) };
      }
      if (s.lastReplyMs > 0) {
        const intervalMs = cfg.cacheKeepAliveIntervalSec * 1000;
        const maxWarmWindowMs = Math.max(intervalMs * 2.5, 600_000);
        const idleMs = Math.max(0, nowFn() - s.lastReplyMs);
        if (idleMs > maxWarmWindowMs) {
          s.holdActive = false;
          return {
            ok: false,
            error: 'Chat is already cold — use Instant Handoff instead.',
            status: getStatus(convId, cfg),
          };
        }
      }
      s.holdActive = true;
      s.pingsSent = 0;
      s.disarmedReason = '';
      s.lastError = '';
      s.expectingKeepAliveReply = false;
    } else {
      s.holdActive = false;
    }
    return { ok: true, status: getStatus(convId, cfg) };
  }

  function hasActiveHold() {
    for (const s of sessions.values()) {
      if (s.holdActive) return true;
    }
    return false;
  }

  function reset(conversationId = activeConvId) {
    const convId = String(conversationId || activeConvId || '').trim();
    if (!convId || !sessions.has(convId)) return;
    const s = sessions.get(convId);
    s.pingsSent = 0;
    s.disarmedReason = '';
    s.lastError = '';
    s.expectingKeepAliveReply = false;
  }

  return {
    observe,
    getStatus,
    tick,
    triggerPing,
    setHold,
    hasActiveHold,
    reset,
    getActiveConversationId: () => activeConvId,
  };
}

function isSlashCommandPrompt(text) {
  return /^\s*\/[a-z0-9_-]+/i.test(String(text || ''));
}

/**
 * Evaluate live quota buckets against configured low-quota thresholds and fire
 * debounced native desktop toasts + sound effects (once per bucket reset window
 * per threshold tier).
 */
export function createQuotaAlertTracker(options = {}) {
  const notified = new Map(); // key -> 'warn' | 'cap'
  const alertFn =
    typeof options.alertFn === 'function'
      ? options.alertFn
      : (payload) =>
          sendNativeAlert({
            ...payload,
            platform: options.platform,
            spawnFn: options.spawnFn,
            existsFn: options.existsFn,
          });

  function checkQuota(quota, config) {
    const cfg = normalizeBudgetConfig(config, options);
    if (!cfg.enabled || !cfg.quotaAlerts) return [];
    if (!quota || !Array.isArray(quota.groups) || quota.groups.length === 0) return [];

    const warnPct = cfg.quotaWarnRemainingPct;
    const critPct = Math.min(warnPct, cfg.quotaCriticalRemainingPct);
    const fired = [];

    for (const group of quota.groups) {
      for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
        if (!bucket || bucket.disabled || typeof bucket.remainingPct !== 'number') continue;
        const rem = bucket.remainingPct;
        const key = `${group.key || 'gen'}:${bucket.windowKind || bucket.id}:${bucket.resetMs || 0}`;

        if (rem > warnPct + 3) {
          notified.delete(key);
          continue;
        }

        const prev = notified.get(key) || '';
        let nextLevel = '';
        if (rem <= critPct && prev !== 'cap') {
          nextLevel = 'cap';
        } else if (rem <= warnPct && !prev) {
          nextLevel = 'warn';
        }
        if (!nextLevel) continue;

        notified.set(key, nextLevel);
        if (notified.size > 64) {
          notified.delete(notified.keys().next().value);
        }

        const title =
          nextLevel === 'cap'
            ? `Low ${bucket.windowLabel} quota: ${rem}% left (${group.label})`
            : `${bucket.windowLabel} quota at ${rem}% left (${group.label})`;
        const body =
          nextLevel === 'cap'
            ? 'Consider switching to a lighter model or handing off to a fresh chat to conserve quota.'
            : 'Keep chats compact and hand off before hitting large context sizes.';

        alertFn({ level: nextLevel, title, body, config: cfg });
        fired.push({ key, level: nextLevel, title, body, remainingPct: rem });
      }
    }
    return fired;
  }

  return { checkQuota, reset: () => notified.clear() };
}

/**
 * Evaluate an Antigravity PreInvocation / PostInvocation hook payload.
 *
 * 1. On fresh user turns (`PreInvocation` with `invocationNum === 0`) when the
 *    conversation is both high-context and likely cache-cold (model-aware idle
 *    threshold), optionally shows an interactive desktop dialog letting the user:
 *      - Copy a 0-token mechanical handoff (with their prompt attached) & cancel
 *      - Proceed anyway (returns `{}` — zero cache disruption)
 *      - Cancel the turn (0 tokens spent)
 * 2. Fires debounced native desktop toasts + sound effects on budget milestones.
 */
export function evaluateHookEvent(payload = {}, options = {}) {
  const cfg = options.config
    ? normalizeBudgetConfig(options.config, options)
    : loadBudgetConfig(options);

  const isPreToolUse =
    payload?.hookEventName === 'PreToolUse' ||
    Boolean(payload?.toolCall && typeof payload.toolCall === 'object');

  if (!cfg.enabled) {
    return { result: isPreToolUse ? { decision: 'allow' } : {}, alert: null, tokens: 0, level: 'ok' };
  }

  const lastUserInput = String(payload?.lastUserInput || '').trim();
  // Don't nag or toast during Smart Handoff or silent Cache Keep-Alive wake-up pings.
  if (!isPreToolUse && (isSmartHandoffPrompt(lastUserInput) || isCacheKeepAlivePrompt(lastUserInput))) {
    return { result: {}, alert: null, tokens: 0, level: 'ok' };
  }

  const meta = payload?.transcriptPath
    ? readLatestTranscriptMeta(payload.transcriptPath)
    : { ...EMPTY_TRANSCRIPT_META };

  const tokens =
    typeof options.tokensOverride === 'number'
      ? Math.max(0, Math.round(options.tokensOverride))
      : meta.tokens;
  const model =
    typeof options.modelOverride === 'string'
      ? options.modelOverride
      : meta.model || String(payload?.modelName || '');
  const lastReplyMs =
    typeof options.lastReplyMsOverride === 'number' ? options.lastReplyMsOverride : meta.lastReplyMs;

  const budget = evaluateBudgetState(tokens, cfg);
  const convId = String(payload?.conversationId || 'default');
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const isSubagent = Boolean(payload?.isSubagent || payload?.parentConversationId);

  // Layer 1 of Command Heartbeat Hook: cap NotificationTimeoutSeconds on long run_command calls.
  if (isPreToolUse) {
    const tc = payload?.toolCall || {};
    const toolName = String(tc.name || 'run_command');
    const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
    const modelEligible =
      !cfg.commandHeartbeatHeliumOnly || !model || /helium/i.test(model);
    if (
      cfg.commandHeartbeat &&
      modelEligible &&
      !isSubagent &&
      toolName === 'run_command' &&
      args.IsDaemon !== true &&
      tokens >= cfg.commandHeartbeatMinTokens
    ) {
      const targetSec = resolveCommandHeartbeatSec(model, cfg);
      const rawTimeout = args.NotificationTimeoutSeconds;
      const existing =
        typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
          ? rawTimeout
          : null;
      if (existing === null || existing > targetSec) {
        return {
          result: {
            decision: 'allow',
            overwrite: { NotificationTimeoutSeconds: targetSec },
          },
          alert: null,
          heartbeatOverwriteSec: targetSec,
          tokens,
          level: budget.level,
        };
      }
    }
    return { result: { decision: 'allow' }, alert: null, tokens, level: budget.level };
  }

  // Interactive stale high-context guard: fresh user turns only (never mid-tool-loop or subagents).
  const isStopEvent = payload?.hookEventName === 'Stop' || 'terminationReason' in payload;
  const isPostInvocation = payload?.hookEventName === 'PostInvocation' && !isStopEvent;
  const isPreInvocation = payload?.hookEventName === 'PreInvocation' && !isStopEvent;
  const invocationNum = Number(payload?.invocationNum ?? -1);

  const statePath = resolveHookStatePath(payload, options);
  const allState = readHookState(statePath);
  const convState =
    allState[convId] && typeof allState[convId] === 'object'
      ? {
          warnNotifiedAt: Number(allState[convId].warnNotifiedAt) || 0,
          capBucketNotified:
            typeof allState[convId].capBucketNotified === 'number'
              ? allState[convId].capBucketNotified
              : -1,
          capTokens: Number(allState[convId].capTokens) || cfg.capTokens,
          lastCacheMissStepKey:
            typeof allState[convId].lastCacheMissStepKey === 'string'
              ? allState[convId].lastCacheMissStepKey
              : '',
          heartbeatChains: Number(allState[convId].heartbeatChains) || 0,
        }
      : {
          warnNotifiedAt: 0,
          capBucketNotified: -1,
          capTokens: cfg.capTokens,
          lastCacheMissStepKey: '',
          heartbeatChains: 0,
        };
  let stateDirty = false;

  if (isPreInvocation && invocationNum === 0 && convState.heartbeatChains > 0) {
    convState.heartbeatChains = 0;
    stateDirty = true;
  }

  const persistHookStateIfDirty = () => {
    if (!stateDirty) return;
    allState[convId] = convState;
    const keys = Object.keys(allState);
    if (keys.length > 40) {
      for (const oldKey of keys.slice(0, keys.length - 40)) {
        delete allState[oldKey];
      }
    }
    writeHookState(statePath, allState);
    stateDirty = false;
  };

  let cacheMissAlert = null;
  if (!isSubagent && (isPostInvocation || isStopEvent)) {
    const missMeta = options.cacheMissMetaOverride
      ? { ...meta, ...options.cacheMissMetaOverride }
      : meta;
    const missEval = evaluateCacheMissStep(missMeta, cfg);
    if (missEval.isMiss && missEval.stepKey && convState.lastCacheMissStepKey !== missEval.stepKey) {
      cacheMissAlert = {
        level: 'cache_miss',
        title: missEval.title,
        body: missEval.body,
        stepKey: missEval.stepKey,
        cacheHitPct: missEval.cacheHitPct,
        freshTokens: missEval.freshTokens,
      };
      convState.lastCacheMissStepKey = missEval.stepKey;
      stateDirty = true;
      if (typeof options.cacheMissAlertFn === 'function') {
        options.cacheMissAlertFn({
          level: 'cache_miss',
          title: missEval.title,
          body: missEval.body,
          config: cfg,
          miss: missEval,
        });
      } else if (typeof options.alertFn === 'function') {
        options.alertFn({
          level: 'cache_miss',
          title: missEval.title,
          body: missEval.body,
          config: cfg,
        });
      } else if (cfg.desktopToast || cfg.soundEffects) {
        sendNativeAlert({
          level: 'cache_miss',
          title: missEval.title,
          body: missEval.body,
          config: cfg,
          platform: options.platform,
          spawnFn: options.spawnFn,
          existsFn: options.existsFn,
        });
      }
    }
  }

  const emitTurnToast = ({ level = 'warn', title, body, withSound = false }) => {
    const turnAlert = { level, title, body };
    const toastCfg = withSound ? cfg : { ...cfg, soundEffects: false };
    if (typeof options.turnAlertFn === 'function') {
      options.turnAlertFn({ level, title, body, config: toastCfg });
    } else if (toastCfg.desktopToast || (withSound && toastCfg.soundEffects)) {
      sendNativeAlert({
        level,
        title,
        body,
        config: toastCfg,
        platform: options.platform,
        spawnFn: options.spawnFn,
        existsFn: options.existsFn,
      });
    }
    return turnAlert;
  };

  if (isStopEvent) {
    const reason = String(payload?.terminationReason || 'NO_TOOL_CALL');

    // Layer 2 of Command Heartbeat Hook: chain bounded schedule() timers while a non-daemon
    // background command is still running so prompt cache stays warm.
    const heartbeatModelEligible =
      !cfg.commandHeartbeatHeliumOnly || !model || /helium/i.test(model);
    if (
      cfg.commandHeartbeat &&
      heartbeatModelEligible &&
      !isSubagent &&
      payload?.fullyIdle === false &&
      reason === 'NO_TOOL_CALL' &&
      payload?.continuationActive !== true &&
      tokens >= cfg.commandHeartbeatMinTokens &&
      convState.heartbeatChains < cfg.commandHeartbeatMaxChains
    ) {
      const activeTaskId =
        typeof options.activeTaskIdOverride === 'string'
          ? options.activeTaskIdOverride
          : findActiveBackgroundTask(payload?.transcriptPath || '');
      if (activeTaskId) {
        const targetSec = resolveCommandHeartbeatSec(model, cfg);
        convState.heartbeatChains += 1;
        stateDirty = true;
        persistHookStateIfDirty();
        return {
          result: {
            decision: 'continue',
            reason: `[AgyToolkit Heartbeat ${convState.heartbeatChains}/${cfg.commandHeartbeatMaxChains}] Background task "${activeTaskId}" is still running (${fmtCompactTokens(tokens)} ctx). Call schedule(DurationSeconds=${targetSec}, TimerCondition="${activeTaskId}") once to keep the prompt cache warm, then reply with a single short line and no other tool calls.`,
          },
          alert: null,
          cacheMissAlert,
          turnAlert: null,
          heartbeatContinueTaskId: activeTaskId,
          heartbeatChainNum: convState.heartbeatChains,
          tokens,
          level: budget.level,
        };
      }
    }

    if (payload?.fullyIdle !== false && convState.heartbeatChains > 0) {
      convState.heartbeatChains = 0;
      stateDirty = true;
    }
    persistHookStateIfDirty();
    if (!isSubagent && meta.lastUserWasKeepAlive) {
      return { result: {}, alert: null, cacheMissAlert, turnAlert: null, tokens, level: budget.level };
    }
    if (!isSubagent && cfg.turnStatusAlerts && payload?.fullyIdle !== false) {
      if (reason !== 'USER_CANCELED') {
        const isErr = /ERROR/i.test(reason);
        const curFmt = tokens > 0 ? fmtCompactTokens(tokens) : '';
        const title = isErr
          ? `Chat ended with error${curFmt ? ` (${curFmt})` : ''}`
          : `Chat complete${curFmt ? ` (${curFmt})` : ''}`;
        const body = isErr
          ? String(payload?.error || 'Check the conversation for details.').slice(0, 160)
          : budget.level === 'cap'
            ? `Finished at ${curFmt} tokens (over ${fmtCompactTokens(cfg.capTokens)} target). Consider Instant Handoff before continuing.`
            : model
              ? `Finished on ${model}. Ready for your next step.`
              : 'Ready for your next step.';
        const turnAlert = emitTurnToast({
          level: isErr ? 'cap' : 'warn',
          title,
          body,
          // Avoid overlapping two sounds if cache-miss SFX just played on this step.
          withSound: !cacheMissAlert,
        });
        return { result: {}, alert: null, cacheMissAlert, turnAlert, tokens, level: budget.level };
      }
    }
    return { result: {}, alert: null, cacheMissAlert, turnAlert: null, tokens, level: budget.level };
  }
  if (
    cfg.staleContextGuard &&
    isPreInvocation &&
    invocationNum === 0 &&
    !isSubagent &&
    lastUserInput &&
    !isSlashCommandPrompt(lastUserInput) &&
    tokens >= cfg.staleMinTokens &&
    lastReplyMs > 0
  ) {
    const idleMs = Math.max(0, nowMs - lastReplyMs);
    const staleThresholdMs = resolveStaleCacheThresholdMs(model, cfg);
    if (idleMs >= staleThresholdMs) {
      const promptFn =
        typeof options.stalePromptFn === 'function'
          ? options.stalePromptFn
          : (args) =>
              promptStaleContextDialog({
                ...args,
                platform: options.platform,
                spawnSyncFn: options.spawnSyncFn,
                existsFn: options.existsFn,
                env: options.env,
              });

      const decision = promptFn({ tokens, idleMs, model, conversationId: convId });
      const curFmt = fmtCompactTokens(tokens);
      const idleFmt = fmtIdleDuration(idleMs);

      if (decision === 'handoff') {
        const wsFromPayload = Array.isArray(payload?.workspacePaths)
          ? String(payload.workspacePaths[0] || '')
          : '';
        const workspacePath =
          wsFromPayload ||
          String(payload?.cwd || '') ||
          (payload?.transcriptPath ? inferWorkspacePathFromTranscript(payload.transcriptPath) : '');

        const buildFn =
          typeof options.buildHandoffFn === 'function'
            ? options.buildHandoffFn
            : buildInstantLocalHandoff;
        const built = buildFn({
          transcriptPath: payload?.transcriptPath || '',
          workspacePath,
          pendingPrompt: lastUserInput,
        });

        const clipFn =
          typeof options.clipboardFn === 'function'
            ? options.clipboardFn
            : (txt) =>
                copyTextToClipboard(txt, {
                  platform: options.platform,
                  spawnSyncFn: options.spawnSyncFn,
                  existsFn: options.existsFn,
                  env: options.env,
                });
        const copied = clipFn(built?.prompt || '');
        const userMessage = copied?.ok
          ? `Stale cold-cache turn cancelled (${curFmt} tokens, idle ${idleFmt}). 0-token handoff + your prompt copied to clipboard — open a fresh chat, paste (Ctrl+V), review, and send.`
          : `Stale cold-cache turn cancelled (${curFmt} tokens, idle ${idleFmt}). Could not copy to clipboard (${copied?.error || 'unavailable'}); open AgyToolkit → Handoff to copy manually.`;

        return {
          result: {
            injectSteps: [{ errorMessage: { userMessage } }],
            terminationBehavior: 'terminate',
          },
          alert: null,
          staleAction: 'handoff',
          handoffPrompt: built?.prompt || '',
          copied: Boolean(copied?.ok),
          tokens,
          level: budget.level,
        };
      }

      if (decision === 'cancel') {
        return {
          result: {
            injectSteps: [
              {
                errorMessage: {
                  userMessage: `Stale cold-cache turn cancelled (${curFmt} tokens, idle ${idleFmt}) to protect quota. Use AgyToolkit → Handoff or open a fresh chat.`,
                },
              },
            ],
            terminationBehavior: 'terminate',
          },
          alert: null,
          staleAction: 'cancel',
          tokens,
          level: budget.level,
        };
      }
      // decision === 'proceed' or 'unavailable' -> fall through with zero injected steps.
    }
  }

  let turnAlert = null;
  if (
    cfg.turnStatusAlerts &&
    isPreInvocation &&
    invocationNum === 0 &&
    !isSubagent &&
    lastUserInput &&
    !isSlashCommandPrompt(lastUserInput)
  ) {
    const curFmt = tokens > 0 ? fmtCompactTokens(tokens) : 'new chat';
    const preview = lastUserInput.replace(/\s+/g, ' ').slice(0, 96);
    turnAlert = emitTurnToast({
      level: 'warn',
      title: `Chat generating (${curFmt})`,
      body: model ? `${model} · ${preview}` : preview,
      withSound: false,
    });
  }

  // Reset per-conversation alert latches if target changed or context shrank via compaction.
  if (convState.capTokens !== cfg.capTokens || tokens < Math.round(cfg.warnTokens * 0.85)) {
    if (
      convState.warnNotifiedAt !== 0 ||
      convState.capBucketNotified !== -1 ||
      convState.capTokens !== cfg.capTokens
    ) {
      stateDirty = true;
    }
    convState.warnNotifiedAt = 0;
    convState.capBucketNotified = -1;
    convState.capTokens = cfg.capTokens;
  }

  let alert = null;
  const triggerAlert = (level, title, body) => {
    alert = { level, title, body };
    if (typeof options.alertFn === 'function') {
      options.alertFn({ level, title, body, config: cfg });
    } else {
      sendNativeAlert({
        level,
        title,
        body,
        config: cfg,
        platform: options.platform,
        spawnFn: options.spawnFn,
        existsFn: options.existsFn,
      });
    }
  };

  const curFmt = fmtCompactTokens(tokens);
  const capFmt = fmtCompactTokens(cfg.capTokens);
  const remFmt = fmtCompactTokens(budget.remainingToCap);

  if (budget.level === 'warn' && !convState.warnNotifiedAt) {
    triggerAlert(
      'warn',
      `Context nearing ${capFmt} target (${curFmt} / ${capFmt})`,
      `~${remFmt} left before target. Wrap up this step, then use AgyToolkit → Handoff or start a fresh chat.`
    );
    convState.warnNotifiedAt = nowMs;
    stateDirty = true;
  } else if (budget.level === 'cap') {
    const overBucket = Math.floor(Math.max(0, tokens - cfg.capTokens) / OVER_TARGET_STEP_TOKENS);
    if (overBucket > convState.capBucketNotified) {
      const title =
        overBucket === 0
          ? `Context passed ${capFmt} target (${curFmt} / ${capFmt})`
          : `Context heavily over ${capFmt} target (${curFmt})`;
      triggerAlert(
        'cap',
        title,
        'Use AgyToolkit → Handoff or start a fresh chat to save weekly quota.'
      );
      convState.capBucketNotified = overBucket;
      convState.warnNotifiedAt = convState.warnNotifiedAt || nowMs;
      stateDirty = true;
    }
  }

  persistHookStateIfDirty();

  return { result: {}, alert, cacheMissAlert, turnAlert, tokens, level: budget.level };
}
