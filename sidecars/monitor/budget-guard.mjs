/**
 * Context Budget Warning & Native Desktop Alert Engine (zero dependencies).
 *
 * Warning-only by design: NEVER blocks or terminates prompts, and NEVER injects
 * extra steps into the conversation trajectory (preserving 100% prompt-cache
 * prefix stability).
 *
 * Shared by:
 *   1. The Context Monitor sidecar (`service.mjs`) for settings persistence, UI
 *      status/banner, and manual test alerts.
 *   2. The Antigravity plugin lifecycle hook (`hooks/context-cap-guard.mjs`) so
 *      native desktop toasts and sound effects fire even when the Context
 *      Monitor side pane is closed or off-screen.
 */
import { spawn } from 'node:child_process';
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

export const MIN_CAP_TOKENS = 50_000;
export const MAX_CAP_TOKENS = 1_000_000;
export const MIN_WARN_RATIO = 0.5;
export const MAX_WARN_RATIO = 0.95;

export const DEFAULT_LINUX_WARN_SOUND =
  '/usr/share/sounds/freedesktop/stereo/message-new-instant.oga';
export const DEFAULT_LINUX_CAP_SOUND =
  '/usr/share/sounds/freedesktop/stereo/dialog-warning.oga';
export const DEFAULT_MAC_WARN_SOUND = '/System/Library/Sounds/Pop.aiff';
export const DEFAULT_MAC_CAP_SOUND = '/System/Library/Sounds/Glass.aiff';

export const DEFAULT_BUDGET_CONFIG = Object.freeze({
  enabled: true,
  capTokens: 300_000,
  warnRatio: 0.8,
  desktopToast: true,
  soundEffects: true,
  quotaAlerts: true,
  quotaWarnRemainingPct: 25,
  quotaCriticalRemainingPct: 10,
  warnSound: DEFAULT_LINUX_WARN_SOUND,
  capSound: DEFAULT_LINUX_CAP_SOUND,
});

const TAIL_READ_BYTES = 128 * 1024;
const OVER_TARGET_STEP_TOKENS = 100_000;
const SMART_HANDOFF_PREFIXES = ['[AGY Cockpit Smart Handoff]', '[Context Monitor Smart Handoff]'];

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
  return join(home, '.gemini', 'config', 'context-monitor-budget.json');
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
    warnSound,
    capSound,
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

function extractTokensFromLines(text) {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    if (!line.includes('input_tokens') && !line.includes('cache_read_tokens')) continue;
    try {
      const obj = JSON.parse(line);
      const inp = Number(obj.input_tokens);
      const cr = Number(obj.cache_read_tokens);
      const hasInp = Number.isFinite(inp) && inp >= 0;
      const hasCr = Number.isFinite(cr) && cr >= 0;
      if (hasInp || hasCr) {
        return Math.round((hasInp ? inp : 0) + (hasCr ? cr : 0));
      }
    } catch {
      // Ignore partial first line from tail read or malformed JSON.
    }
  }
  return null;
}

/**
 * Fast tail-read of a transcript.jsonl file to get the latest context token count.
 * Reads at most the final 128 KiB first; falls back to full read only if needed.
 */
export function readLatestContextTokens(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return 0;
  const candidates = [transcriptPath];
  if (transcriptPath.endsWith('transcript.jsonl')) {
    candidates.push(transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl'));
  }

  for (const filePath of candidates) {
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size === 0) continue;

      if (st.size <= TAIL_READ_BYTES) {
        const found = extractTokensFromLines(readFileSync(filePath, 'utf-8'));
        if (found !== null) return found;
        continue;
      }

      const fd = openSync(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(TAIL_READ_BYTES);
        const bytesRead = readSync(fd, buf, 0, TAIL_READ_BYTES, st.size - TAIL_READ_BYTES);
        const chunk = buf.subarray(0, bytesRead).toString('utf-8');
        const found = extractTokensFromLines(chunk);
        if (found !== null) return found;
      } finally {
        closeSync(fd);
      }

      const fullFound = extractTokensFromLines(readFileSync(filePath, 'utf-8'));
      if (fullFound !== null) return fullFound;
    } catch {
      // Try next candidate.
    }
  }
  return 0;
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
  title = 'Context Monitor',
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
      const expireMs = level === 'cap' ? '9000' : '7000';
      const icon = level === 'cap' ? 'dialog-warning' : 'dialog-information';
      const notifyBin = existsFn('/usr/bin/notify-send') ? '/usr/bin/notify-send' : 'notify-send';
      dispatched.toast = spawnDetached(spawnFn, notifyBin, [
        '-a',
        'Context Monitor',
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
    const soundFile = level === 'cap' ? cfg.capSound : cfg.warnSound;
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
      const psSound =
        level === 'cap'
          ? '[System.Media.SystemSounds]::Exclamation.Play()'
          : '[System.Media.SystemSounds]::Asterisk.Play()';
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
  return join(tmpdir(), 'context-monitor-budget-hook-state.json');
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
 * Warning-only: always returns `result: {}` (never blocks or alters turns) and
 * fires debounced native desktop toasts + sound effects when crossing:
 *   - Approaching target (`warnRatio * capTokens`, e.g., 240k / 300k)
 *   - Target reached (`capTokens`, e.g., 300k)
 *   - Every +100k milestone beyond target (e.g., 400k, 500k)
 */
export function evaluateHookEvent(payload = {}, options = {}) {
  const cfg = options.config
    ? normalizeBudgetConfig(options.config, options)
    : loadBudgetConfig(options);

  if (!cfg.enabled) {
    return { result: {}, alert: null, tokens: 0, level: 'ok' };
  }

  const lastUserInput = String(payload?.lastUserInput || '');
  // Don't nag the user while they are already generating a Smart Handoff.
  if (isSmartHandoffPrompt(lastUserInput)) {
    return { result: {}, alert: null, tokens: 0, level: 'ok' };
  }

  const tokens =
    typeof options.tokensOverride === 'number'
      ? Math.max(0, Math.round(options.tokensOverride))
      : readLatestContextTokens(payload?.transcriptPath);

  const budget = evaluateBudgetState(tokens, cfg);
  const convId = String(payload?.conversationId || 'default');
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();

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
        }
      : { warnNotifiedAt: 0, capBucketNotified: -1, capTokens: cfg.capTokens };

  // Reset per-conversation alert latches if target changed or context shrank via compaction.
  let stateDirty = false;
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
      `~${remFmt} left before target. Wrap up this step, then consider AGY Cockpit → Smart Handoff or a fresh chat.`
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
        'Consider AGY Cockpit → Smart Handoff or a fresh chat to save weekly quota.'
      );
      convState.capBucketNotified = overBucket;
      convState.warnNotifiedAt = convState.warnNotifiedAt || nowMs;
      stateDirty = true;
    }
  }

  if (stateDirty) {
    allState[convId] = convState;
    const keys = Object.keys(allState);
    if (keys.length > 40) {
      for (const oldKey of keys.slice(0, keys.length - 40)) {
        delete allState[oldKey];
      }
    }
    writeHookState(statePath, allState);
  }

  // Always return empty object: never block or inject steps into the conversation.
  return { result: {}, alert, tokens, level: budget.level };
}
