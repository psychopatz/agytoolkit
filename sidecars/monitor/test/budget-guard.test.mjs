import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CACHE_KEEP_ALIVE_PREFIX,
  DEFAULT_BUDGET_CONFIG,
  DEFAULT_CACHE_MISS_SOUND,
  SHORT_KEEP_ALIVE_PREFIX,
  createCacheKeepAliveController,
  evaluateBudgetState,
  evaluateCacheMissStep,
  evaluateHookEvent,
  findActiveBackgroundTaskFromLines,
  formatKeepAliveMessage,
  isCacheKeepAlivePrompt,
  loadBudgetConfig,
  promptStaleContextDialog,
  readLatestContextTokens,
  readLatestTranscriptMeta,
  resolveCommandHeartbeatSec,
  resolveStaleCacheThresholdMs,
  saveBudgetConfig,
  sendNativeAlert,
} from '../budget-guard.mjs';
import { createMonitorService } from '../service.mjs';
import { createFakeClock, createMonitorDom, loadMonitorAppModule } from './dom-harness.mjs';

test('budget config persists and clamps bounds cleanly without blocking fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-budget-cfg-'));
  const cfgPath = join(dir, 'budget.json');
  try {
    const def = loadBudgetConfig({ configPath: cfgPath, platform: 'linux' });
    assert.equal(def.enabled, true);
    assert.equal(def.capTokens, 300_000);
    assert.equal(def.warnTokens, 240_000);
    assert.equal(def.desktopToast, true);
    assert.equal(def.soundEffects, true);
    assert.equal(def.staleContextGuard, false);
    assert.equal('enforceHardCap' in def, false);

    const saved = saveBudgetConfig(
      { capTokens: 250_000, warnRatio: 0.75, soundEffects: false, chartCacheStyle: 'prefix_cut' },
      { configPath: cfgPath, platform: 'linux' }
    );
    assert.equal(saved.capTokens, 250_000);
    assert.equal(saved.warnTokens, 187_500);
    assert.equal(saved.soundEffects, false);
    assert.equal(saved.chartCacheStyle, 'prefix_cut');

    const reloaded = loadBudgetConfig({ configPath: cfgPath, platform: 'linux' });
    assert.equal(reloaded.capTokens, 250_000);
    assert.equal(reloaded.soundEffects, false);
    assert.equal(reloaded.chartCacheStyle, 'prefix_cut');

    const badStyle = saveBudgetConfig({ chartCacheStyle: 'invalid_mode' }, { configPath: cfgPath, platform: 'linux' });
    assert.equal(badStyle.chartCacheStyle, 'frost_rail');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateHookEvent is strictly warning-only (never blocks prompts at any token count)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-budget-hook-'));
  const statePath = join(dir, 'state.json');
  const alerts = [];
  const opts = {
    statePath,
    config: { ...DEFAULT_BUDGET_CONFIG, capTokens: 300_000, warnRatio: 0.8 },
    alertFn: (a) => alerts.push(a),
  };

  try {
    // 1. Below warning threshold -> silent, no block
    const r1 = evaluateHookEvent(
      { conversationId: 'conv-1', hookEventName: 'PreInvocation', invocationNum: 0 },
      { ...opts, tokensOverride: 180_000 }
    );
    assert.deepEqual(r1.result, {});
    assert.equal(r1.alert, null);
    assert.equal(alerts.length, 0);

    // 2. Crosses 240k (80%) -> fires early warning toast+sound once, never blocks
    const r2 = evaluateHookEvent(
      { conversationId: 'conv-1', hookEventName: 'PostInvocation', invocationNum: 1 },
      { ...opts, tokensOverride: 245_000 }
    );
    assert.deepEqual(r2.result, {});
    assert.equal(r2.alert?.level, 'warn');
    assert.equal(alerts.length, 1);

    // 3. Subsequent step at 270k -> debounced (no duplicate warn spam)
    const r3 = evaluateHookEvent(
      { conversationId: 'conv-1', hookEventName: 'PreInvocation', invocationNum: 0 },
      { ...opts, tokensOverride: 270_000 }
    );
    assert.deepEqual(r3.result, {});
    assert.equal(r3.alert, null);
    assert.equal(alerts.length, 1);

    // 4. Crosses 300k target -> fires target warning once, STILL returns {} (ZERO BLOCKING)
    const r4 = evaluateHookEvent(
      { conversationId: 'conv-1', hookEventName: 'PreInvocation', invocationNum: 0 },
      { ...opts, tokensOverride: 373_000 }
    );
    assert.deepEqual(r4.result, {});
    assert.equal(r4.alert?.level, 'cap');
    assert.equal(alerts.length, 2);

    // 5. Next turn at 390k -> debounced, still never blocks
    const r5 = evaluateHookEvent(
      { conversationId: 'conv-1', hookEventName: 'PreInvocation', invocationNum: 0 },
      { ...opts, tokensOverride: 390_000 }
    );
    assert.deepEqual(r5.result, {});
    assert.equal(r5.alert, null);
    assert.equal(alerts.length, 2);

    // 6. Escalation bucket (+100k past target = 405k) -> one fresh reminder, still never blocks
    const r6 = evaluateHookEvent(
      { conversationId: 'conv-1', hookEventName: 'PreInvocation', invocationNum: 0 },
      { ...opts, tokensOverride: 405_000 }
    );
    assert.deepEqual(r6.result, {});
    assert.equal(r6.alert?.level, 'cap');
    assert.equal(alerts.length, 3);

    // 7. Smart Handoff prompt suppresses alert nag
    const r7 = evaluateHookEvent(
      {
        conversationId: 'conv-2',
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        lastUserInput: '[AGY Cockpit Smart Handoff] summarize',
      },
      { ...opts, tokensOverride: 360_000 }
    );
    assert.deepEqual(r7.result, {});
    assert.equal(r7.alert, null);
    assert.equal(alerts.length, 3);

    // 8. Compaction drop resets alert latches so future growth warns again
    evaluateHookEvent(
      { conversationId: 'conv-1', hookEventName: 'PostInvocation' },
      { ...opts, tokensOverride: 95_000 }
    );
    const r8 = evaluateHookEvent(
      { conversationId: 'conv-1', hookEventName: 'PostInvocation' },
      { ...opts, tokensOverride: 245_000 }
    );
    assert.deepEqual(r8.result, {});
    assert.equal(r8.alert?.level, 'warn');
    assert.equal(alerts.length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readLatestContextTokens tail-reads transcript.jsonl and sendNativeAlert spawns Linux toast + sound', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-budget-io-'));
  const trPath = join(dir, 'transcript.jsonl');
  try {
    writeFileSync(
      trPath,
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'hello' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 12000, cache_read_tokens: 240000 }),
        JSON.stringify({ type: 'GENERIC', content: 'tool result' }),
      ].join('\n') + '\n',
      'utf-8'
    );
    assert.equal(readLatestContextTokens(trPath), 252_000);
    assert.equal(evaluateBudgetState(252_000, DEFAULT_BUDGET_CONFIG).level, 'warn');

    const spawned = [];
    const dispatched = sendNativeAlert({
      level: 'warn',
      title: 'Test Title',
      body: 'Test Body',
      config: DEFAULT_BUDGET_CONFIG,
      platform: 'linux',
      existsFn: () => true,
      spawnFn: (cmd, args) => {
        spawned.push({ cmd, args });
        return { on() {}, unref() {} };
      },
    });
    assert.deepEqual(dispatched, { toast: true, sound: true });
    assert.equal(spawned.length, 2);
    assert.ok(spawned[0].cmd.includes('notify-send'));
    assert.ok(spawned[1].cmd.includes('paplay'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service exposes budget API routes and folds budget state into handleContext', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-budget-svc-'));
  const cfgPath = join(dir, 'budget.json');
  const sent = [];
  try {
    const svc = createMonitorService({
      appDataDirs: [],
      budgetConfigPath: cfgPath,
      sendNativeAlertFn: (payload) => {
        sent.push(payload);
        return { toast: true, sound: true };
      },
    });
    const got = svc.handleBudgetGet();
    assert.equal(got.ok, true);
    assert.equal(got.config.capTokens, 300_000);

    const updated = svc.handleBudgetUpdate({ capTokens: 200_000, soundEffects: true });
    assert.equal(updated.ok, true);
    assert.equal(updated.config.capTokens, 200_000);

    const tested = svc.handleBudgetTestAlert({ level: 'warn' });
    assert.equal(tested.ok, true);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].title.includes('200k'));

    const ctx = svc.handleContext({});
    assert.equal(ctx.budget.config.capTokens, 200_000);
    svc.destroy();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stale cold-cache PreInvocation guard respects model idle thresholds and supports handoff/proceed/cancel', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-stale-guard-'));
  const trPath = join(dir, 'transcript.jsonl');
  const statePath = join(dir, 'state.json');
  const baseMs = Date.parse('2026-12-21T10:00:00Z');
  try {
    writeFileSync(
      trPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-21T09:30:00Z',
          content: '<USER_REQUEST>\nRefactor conversation surface\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-helium',
          input_tokens: 12000,
          cache_read_tokens: 210000,
          created_at: '2026-12-21T10:00:00Z',
          content: 'Finished refactoring ConversationView.lua.',
          tool_calls: [{ name: 'edit_file', args: { Path: '/repo/ConversationView.lua' } }],
        }),
      ].join('\n') + '\n',
      'utf-8'
    );

    const meta = readLatestTranscriptMeta(trPath);
    assert.equal(meta.tokens, 222_000);
    assert.equal(meta.model, 'gemini-4-helium');
    assert.equal(meta.lastReplyMs, baseMs);
    assert.equal(resolveStaleCacheThresholdMs('gemini-4-helium', DEFAULT_BUDGET_CONFIG), 180_000);
    assert.equal(resolveStaleCacheThresholdMs('gemini-4-neon', DEFAULT_BUDGET_CONFIG), 1_800_000);

    const optInCfg = { ...DEFAULT_BUDGET_CONFIG, staleContextGuard: true };

    // 0. Default config has staleContextGuard OFF -> never interrupts even when stale
    let promptCalls = 0;
    const defaultOff = evaluateHookEvent(
      {
        conversationId: 'conv-s1',
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        transcriptPath: trPath,
        lastUserInput: 'Fix the button layout',
      },
      {
        statePath,
        config: DEFAULT_BUDGET_CONFIG,
        now: () => baseMs + 600_000,
        stalePromptFn: () => {
          promptCalls += 1;
          return 'cancel';
        },
        alertFn: () => {},
        turnAlertFn: () => {},
      }
    );
    assert.deepEqual(defaultOff.result, {});
    assert.equal(promptCalls, 0);

    // 1. Opt-in ON, Helium at 60s idle (still warm) -> no popup, returns {}
    const warm = evaluateHookEvent(
      {
        conversationId: 'conv-s1',
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        transcriptPath: trPath,
        lastUserInput: 'Fix the button layout',
      },
      {
        statePath,
        config: optInCfg,
        now: () => baseMs + 60_000,
        stalePromptFn: () => {
          promptCalls += 1;
          return 'cancel';
        },
        alertFn: () => {},
        turnAlertFn: () => {},
      }
    );
    assert.deepEqual(warm.result, {});
    assert.equal(promptCalls, 0);

    // 2. Opt-in ON, Helium at 3m30s idle -> user picks 'handoff' -> copies prompt + terminates turn (0 tokens)
    let copiedText = '';
    const handoffRes = evaluateHookEvent(
      {
        conversationId: 'conv-s1',
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        transcriptPath: trPath,
        lastUserInput: 'Fix the button layout',
      },
      {
        statePath,
        config: optInCfg,
        now: () => baseMs + 210_000,
        stalePromptFn: () => {
          promptCalls += 1;
          return 'handoff';
        },
        clipboardFn: (txt) => {
          copiedText = txt;
          return { ok: true, method: 'mock' };
        },
        alertFn: () => {},
        turnAlertFn: () => {},
      }
    );
    assert.equal(promptCalls, 1);
    assert.equal(handoffRes.staleAction, 'handoff');
    assert.equal(handoffRes.result.terminationBehavior, 'terminate');
    assert.ok(handoffRes.result.injectSteps?.[0]?.errorMessage?.userMessage?.includes('copied to clipboard'));
    assert.ok(copiedText.includes('Fix the button layout'));
    assert.ok(copiedText.includes('ConversationView.lua'));

    // 3. User picks 'proceed' -> returns {} with zero injected steps
    const proceedRes = evaluateHookEvent(
      {
        conversationId: 'conv-s1',
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        transcriptPath: trPath,
        lastUserInput: 'Continue anyway',
      },
      {
        statePath,
        config: optInCfg,
        now: () => baseMs + 210_000,
        stalePromptFn: () => 'proceed',
        alertFn: () => {},
        turnAlertFn: () => {},
      }
    );
    assert.deepEqual(proceedRes.result, {});

    // 4. User picks 'cancel' -> terminates turn without clipboard write
    const cancelRes = evaluateHookEvent(
      {
        conversationId: 'conv-s1',
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        transcriptPath: trPath,
        lastUserInput: 'Do something else',
      },
      {
        statePath,
        config: optInCfg,
        now: () => baseMs + 210_000,
        stalePromptFn: () => 'cancel',
        alertFn: () => {},
        turnAlertFn: () => {},
      }
    );
    assert.equal(cancelRes.staleAction, 'cancel');
    assert.equal(cancelRes.result.terminationBehavior, 'terminate');

    // 5. Mid-turn tool continuation (invocationNum > 0) and /compact never trigger popup
    promptCalls = 0;
    const midTurn = evaluateHookEvent(
      {
        conversationId: 'conv-s1',
        hookEventName: 'PreInvocation',
        invocationNum: 2,
        transcriptPath: trPath,
        lastUserInput: 'Fix the button layout',
      },
      {
        statePath,
        config: optInCfg,
        now: () => baseMs + 600_000,
        stalePromptFn: () => {
          promptCalls += 1;
          return 'cancel';
        },
        alertFn: () => {},
        turnAlertFn: () => {},
      }
    );
    assert.deepEqual(midTurn.result, {});
    assert.equal(promptCalls, 0);

    const slashCmd = evaluateHookEvent(
      {
        conversationId: 'conv-s1',
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        transcriptPath: trPath,
        lastUserInput: '/compact',
      },
      {
        statePath,
        config: optInCfg,
        now: () => baseMs + 600_000,
        stalePromptFn: () => {
          promptCalls += 1;
          return 'cancel';
        },
        alertFn: () => {},
        turnAlertFn: () => {},
      }
    );
    assert.deepEqual(slashCmd.result, {});
    assert.equal(promptCalls, 0);

    // 5b. Long tool output (GENERIC Completed At) updates lastReplyMs so immediate follow-up is not flagged stale
    writeFileSync(
      trPath,
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-12-21T10:03:20Z',
        content: 'Created At: 2026-12-21T10:00:05Z\nCompleted At: 2026-12-21T10:03:20Z\nPASS',
      }) + '\n',
      { flag: 'a', encoding: 'utf-8' }
    );
    const metaAfterTool = readLatestTranscriptMeta(trPath);
    assert.equal(metaAfterTool.lastReplyMs, Date.parse('2026-12-21T10:03:20Z'));

    // 6. promptStaleContextDialog maps Linux zenity exit codes cleanly (timeout fails open to proceed)
    assert.equal(
      promptStaleContextDialog({ platform: 'linux', env: {}, tokens: 200_000, idleMs: 200_000 }),
      'unavailable'
    );
    assert.equal(
      promptStaleContextDialog({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        existsFn: () => true,
        spawnSyncFn: () => ({ status: 0, stdout: '' }),
      }),
      'handoff'
    );
    assert.equal(
      promptStaleContextDialog({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        existsFn: () => true,
        spawnSyncFn: () => ({ status: 1, stdout: 'Proceed Anyway\n' }),
      }),
      'proceed'
    );
    assert.equal(
      promptStaleContextDialog({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        existsFn: () => true,
        spawnSyncFn: () => ({ status: 1, stdout: '' }),
      }),
      'cancel'
    );
    assert.equal(
      promptStaleContextDialog({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        existsFn: () => true,
        spawnSyncFn: () => ({ status: 5, stdout: '' }),
      }),
      'proceed'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('turn lifecycle notifications fire on PreInvocation start and Stop completion without mid-turn spam', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-turn-alerts-'));
  const statePath = join(dir, 'state.json');
  const turnAlerts = [];
  const opts = {
    statePath,
    config: { ...DEFAULT_BUDGET_CONFIG, turnStatusAlerts: true, staleContextGuard: false },
    alertFn: () => {},
    turnAlertFn: (a) => turnAlerts.push(a),
  };

  try {
    // 1. Fresh user turn -> fires silent "Chat generating" toast
    const startRes = evaluateHookEvent(
      {
        conversationId: 'conv-t1',
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        lastUserInput: 'Fix the CRT scanline overlay',
      },
      { ...opts, tokensOverride: 42_000, modelOverride: 'gemini-4-helium' }
    );
    assert.deepEqual(startRes.result, {});
    assert.equal(turnAlerts.length, 1);
    assert.ok(turnAlerts[0].title.includes('Chat generating'));
    assert.equal(turnAlerts[0].config.soundEffects, false);

    // 2. Mid-turn follow-up (invocationNum > 0) -> silent
    evaluateHookEvent(
      {
        conversationId: 'conv-t1',
        hookEventName: 'PreInvocation',
        invocationNum: 3,
        lastUserInput: 'Fix the CRT scanline overlay',
      },
      { ...opts, tokensOverride: 55_000, modelOverride: 'gemini-4-helium' }
    );
    assert.equal(turnAlerts.length, 1);

    // 3. Stop (not idle yet) -> silent
    evaluateHookEvent(
      {
        conversationId: 'conv-t1',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: false,
      },
      { ...opts, tokensOverride: 58_000 }
    );
    assert.equal(turnAlerts.length, 1);

    // 4. Stop (USER_CANCELED) -> silent
    evaluateHookEvent(
      {
        conversationId: 'conv-t1',
        hookEventName: 'Stop',
        terminationReason: 'USER_CANCELED',
        fullyIdle: true,
      },
      { ...opts, tokensOverride: 58_000 }
    );
    assert.equal(turnAlerts.length, 1);

    // 5. Stop (NO_TOOL_CALL, fullyIdle) -> fires "Chat complete" toast with sound enabled
    const doneRes = evaluateHookEvent(
      {
        conversationId: 'conv-t1',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      },
      { ...opts, tokensOverride: 58_000, modelOverride: 'gemini-4-helium' }
    );
    assert.deepEqual(doneRes.result, {});
    assert.equal(turnAlerts.length, 2);
    assert.ok(turnAlerts[1].title.includes('Chat complete'));
    assert.ok(turnAlerts[1].title.includes('58k'));
    assert.equal(turnAlerts[1].config.soundEffects, true);

    // 6. Stop (ERROR) -> fires error toast
    evaluateHookEvent(
      {
        conversationId: 'conv-t1',
        hookEventName: 'Stop',
        terminationReason: 'ERROR',
        error: 'Rate limit exceeded',
        fullyIdle: true,
      },
      { ...opts, tokensOverride: 58_000 }
    );
    assert.equal(turnAlerts.length, 3);
    assert.ok(turnAlerts[2].title.includes('ended with error'));
    assert.equal(turnAlerts[2].level, 'cap');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cache-miss SFX asset exists, detects cold reruns after turn 1, deduplicates across PostInvocation/Stop, and plays custom wav', () => {
  assert.equal(existsSync(DEFAULT_CACHE_MISS_SOUND), true);
  const dir = mkdtempSync(join(tmpdir(), 'cm-cache-miss-'));
  const trPath = join(dir, 'transcript.jsonl');
  const statePath = join(dir, 'state.json');

  try {
    // Turn 1 (first reply): 0% cache hit is expected -> must NOT fire cache-miss SFX
    writeFileSync(
      trPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Start task' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-helium-high',
          input_tokens: 45_000,
          cache_read_tokens: 0,
          created_at: '2026-12-22T07:00:00Z',
        }),
      ].join('\n') + '\n',
      'utf-8'
    );
    const meta1 = readLatestTranscriptMeta(trPath);
    assert.equal(meta1.hasPriorReply, false);
    assert.equal(meta1.isIdle, true);
    assert.equal(evaluateCacheMissStep(meta1, DEFAULT_BUDGET_CONFIG).isMiss, false);

    // Turn 2: 0% cache hit on 180k fresh -> MUST fire cache-miss SFX once across PostInvocation + Stop
    writeFileSync(
      trPath,
      [
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: 'Continue' }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-helium-high',
          input_tokens: 180_000,
          cache_read_tokens: 0,
          created_at: '2026-12-22T07:06:00Z',
        }),
      ].join('\n') + '\n',
      { flag: 'a', encoding: 'utf-8' }
    );
    const meta2 = readLatestTranscriptMeta(trPath);
    assert.equal(meta2.hasPriorReply, true);
    assert.equal(meta2.cacheHitPct, 0);

    const missAlerts = [];
    const turnAlerts = [];
    const postRes = evaluateHookEvent(
      {
        conversationId: 'conv-miss-1',
        hookEventName: 'PostInvocation',
        transcriptPath: trPath,
      },
      {
        statePath,
        config: DEFAULT_BUDGET_CONFIG,
        cacheMissAlertFn: (a) => missAlerts.push(a),
        alertFn: () => {},
        turnAlertFn: (a) => turnAlerts.push(a),
      }
    );
    assert.equal(postRes.cacheMissAlert?.level, 'cache_miss');
    assert.equal(missAlerts.length, 1);
    assert.ok(missAlerts[0].title.includes('full rerun'));

    // Stop for the same step -> deduplicated, does NOT fire a second cache-miss alert
    evaluateHookEvent(
      {
        conversationId: 'conv-miss-1',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        transcriptPath: trPath,
      },
      {
        statePath,
        config: DEFAULT_BUDGET_CONFIG,
        cacheMissAlertFn: (a) => missAlerts.push(a),
        alertFn: () => {},
        turnAlertFn: (a) => turnAlerts.push(a),
      }
    );
    assert.equal(missAlerts.length, 1);

    // sendNativeAlert plays DEFAULT_CACHE_MISS_SOUND when level === 'cache_miss'
    const spawned = [];
    const dispatched = sendNativeAlert({
      level: 'cache_miss',
      title: 'Cache miss',
      body: '0% hit',
      config: DEFAULT_BUDGET_CONFIG,
      platform: 'linux',
      existsFn: () => true,
      spawnFn: (cmd, args) => {
        spawned.push({ cmd, args });
        return { on() {}, unref() {} };
      },
    });
    assert.deepEqual(dispatched, { toast: true, sound: true });
    assert.ok(spawned.some((s) => s.args.includes(DEFAULT_CACHE_MISS_SOUND)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cache keep-alive controller enforces threshold, idle state, warm window, ping cap, user reset, and miss disarm', async () => {
  let nowMs = Date.parse('2026-12-22T07:00:00Z');
  const sent = [];
  const ctrl = createCacheKeepAliveController({
    now: () => nowMs,
    sendMessageFn: async (convId, text) => {
      sent.push({ convId, text });
      return { ok: true };
    },
  });

  const cfg = {
    ...DEFAULT_BUDGET_CONFIG,
    cacheKeepAlive: true,
    cacheKeepAliveMinTokens: 120_000,
    cacheKeepAliveIntervalSec: 150,
    cacheKeepAliveMaxPings: 2,
  };

  assert.equal(isCacheKeepAlivePrompt(formatKeepAliveMessage('Reply with .')), true);
  assert.equal(isCacheKeepAlivePrompt(`${CACHE_KEEP_ALIVE_PREFIX} legacy`), true);
  assert.equal(isCacheKeepAlivePrompt('[ka] .'), true);
  assert.ok(formatKeepAliveMessage('Reply with .').startsWith(SHORT_KEEP_ALIVE_PREFIX));

  // 1. Below threshold -> waiting_threshold, does not ping
  ctrl.observe({
    conversationId: 'conv-ka',
    meta: {
      tokens: 80_000,
      lastReplyMs: nowMs,
      stepKey: 's1',
      isIdle: true,
      hasPriorReply: true,
      cacheHitPct: 95,
    },
    config: cfg,
  });
  nowMs += 160_000;
  let tickRes = await ctrl.tick(cfg);
  assert.equal(tickRes.action, 'noop');
  assert.equal(tickRes.status.state, 'waiting_threshold');

  // 2. Above threshold but busy -> does not ping
  ctrl.observe({
    conversationId: 'conv-ka',
    meta: {
      tokens: 200_000,
      lastReplyMs: nowMs - 160_000,
      stepKey: 's2',
      isIdle: false,
      hasPriorReply: true,
      cacheHitPct: 95,
    },
    config: cfg,
  });
  tickRes = await ctrl.tick(cfg);
  assert.equal(tickRes.action, 'noop');
  assert.equal(tickRes.status.state, 'busy');

  // 3. Idle + above threshold + interval reached -> sends ping #1
  ctrl.observe({
    conversationId: 'conv-ka',
    meta: {
      tokens: 200_000,
      lastReplyMs: nowMs - 155_000,
      stepKey: 's3',
      isIdle: true,
      hasPriorReply: true,
      cacheHitPct: 96,
    },
    config: cfg,
  });
  tickRes = await ctrl.tick(cfg);
  assert.equal(tickRes.action, 'pinged');
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.startsWith(SHORT_KEEP_ALIVE_PREFIX));

  // Keep-alive reply comes back warm -> stays armed with pingsSent=1
  nowMs += 5_000;
  ctrl.observe({
    conversationId: 'conv-ka',
    meta: {
      tokens: 200_050,
      lastReplyMs: nowMs,
      stepKey: 's4',
      isIdle: true,
      hasPriorReply: true,
      cacheHitPct: 99,
      lastUserWasKeepAlive: true,
    },
    config: cfg,
  });
  assert.equal(ctrl.getStatus('conv-ka', cfg).pingsSent, 1);

  // 4. Advance past interval again -> sends ping #2 (hits cap 2/2)
  nowMs += 155_000;
  tickRes = await ctrl.tick(cfg);
  assert.equal(tickRes.action, 'pinged');
  assert.equal(sent.length, 2);

  nowMs += 5_000;
  ctrl.observe({
    conversationId: 'conv-ka',
    meta: {
      tokens: 200_100,
      lastReplyMs: nowMs,
      stepKey: 's5',
      isIdle: true,
      hasPriorReply: true,
      cacheHitPct: 99,
      lastUserWasKeepAlive: true,
    },
    config: cfg,
  });
  nowMs += 160_000;
  tickRes = await ctrl.tick(cfg);
  assert.equal(tickRes.action, 'noop');
  assert.equal(tickRes.status.state, 'cap_reached');
  assert.equal(sent.length, 2);

  // 5. Real user turn arrives -> resets ping cap back to 0!
  ctrl.observe({
    conversationId: 'conv-ka',
    meta: {
      tokens: 204_000,
      lastReplyMs: nowMs,
      stepKey: 's6',
      isIdle: true,
      hasPriorReply: true,
      cacheHitPct: 97,
      lastUserWasKeepAlive: false,
    },
    config: cfg,
  });
  assert.equal(ctrl.getStatus('conv-ka', cfg).pingsSent, 0);
  assert.equal(ctrl.getStatus('conv-ka', cfg).state, 'armed');

  // 6. Historical chat already idle for 2 hours -> skipped as already_cold (never pings)
  ctrl.observe({
    conversationId: 'conv-old',
    meta: {
      tokens: 250_000,
      lastReplyMs: nowMs - 7_200_000,
      stepKey: 'old1',
      isIdle: true,
      hasPriorReply: true,
      cacheHitPct: 98,
    },
    config: cfg,
  });
  assert.equal(ctrl.getStatus('conv-old', cfg).state, 'already_cold');
  tickRes = await ctrl.tick(cfg);
  assert.equal(tickRes.action, 'noop');
  assert.equal(sent.length, 2);

  // 7. Keep-alive prompts bypass PreInvocation turn toasts/popups silently
  const dir = mkdtempSync(join(tmpdir(), 'cm-ka-hook-'));
  try {
    let toasted = 0;
    const hookRes = evaluateHookEvent(
      {
        conversationId: 'conv-ka',
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        lastUserInput: formatKeepAliveMessage('Reply with .'),
      },
      {
        statePath: join(dir, 'st.json'),
        config: { ...cfg, staleContextGuard: true, turnStatusAlerts: true },
        tokensOverride: 250_000,
        turnAlertFn: () => {
          toasted += 1;
        },
        stalePromptFn: () => 'cancel',
      }
    );
    assert.deepEqual(hookRes.result, {});
    assert.equal(toasted, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 8. Helium-only passive gating skips Neon, while explicit 1-click Hold overrides and auto-releases on user reply
  const passiveOffCfg = {
    ...DEFAULT_BUDGET_CONFIG,
    cacheKeepAlive: false,
    cacheKeepAliveHeliumOnly: true,
    cacheKeepAliveIntervalSec: 95,
    cacheKeepAliveMaxPings: 3,
  };
  const heliumOnlyAutoCfg = { ...passiveOffCfg, cacheKeepAlive: true };
  ctrl.observe({
    conversationId: 'conv-neon',
    meta: {
      tokens: 220_000,
      model: 'gemini-4-neon-medium',
      lastReplyMs: nowMs,
      stepKey: 'n1',
      isIdle: true,
      hasPriorReply: true,
      cacheHitPct: 98,
    },
    config: heliumOnlyAutoCfg,
  });
  assert.equal(ctrl.getStatus('conv-neon', heliumOnlyAutoCfg).state, 'model_skipped');

  // Explicit Hold arms even with passive cacheKeepAlive=false and on Neon
  const holdRes = ctrl.setHold('conv-neon', true, passiveOffCfg);
  assert.equal(holdRes.ok, true);
  assert.equal(holdRes.status.holdActive, true);
  assert.equal(holdRes.status.state, 'armed');
  assert.equal(ctrl.hasActiveHold(), true);

  nowMs += 100_000;
  tickRes = await ctrl.tick(passiveOffCfg);
  assert.equal(tickRes.action, 'pinged');
  assert.equal(sent.at(-1).text, DEFAULT_BUDGET_CONFIG.cacheKeepAlivePrompt);

  // Real user reply arrives -> auto-releases Hold
  nowMs += 5_000;
  ctrl.observe({
    conversationId: 'conv-neon',
    meta: {
      tokens: 222_000,
      model: 'gemini-4-neon-medium',
      lastReplyMs: nowMs,
      stepKey: 'n2',
      isIdle: true,
      hasPriorReply: true,
      cacheHitPct: 98,
      lastUserWasKeepAlive: false,
    },
    config: passiveOffCfg,
  });
  assert.equal(ctrl.getStatus('conv-neon', passiveOffCfg).holdActive, false);
  assert.equal(ctrl.hasActiveHold(), false);

  // 9. Clicking Hold on an already-cold chat refuses honestly instead of silently disarming
  const coldHoldRes = ctrl.setHold('conv-old', true, passiveOffCfg);
  assert.equal(coldHoldRes.ok, false);
  assert.match(coldHoldRes.error, /already cold/i);

  // 10. Failed auto-ping (e.g., quota exhausted) auto-disarms cleanly without retry spam
  const errCtrl = createCacheKeepAliveController({
    now: () => nowMs,
    sendMessageFn: async () => ({ ok: false, error: 'Individual quota reached' }),
  });
  errCtrl.observe({
    conversationId: 'conv-err',
    meta: {
      tokens: 200_000,
      model: 'gemini-helium-high',
      lastReplyMs: nowMs - 100_000,
      stepKey: 'e1',
      isIdle: true,
      hasPriorReply: true,
      cacheHitPct: 97,
    },
    config: heliumOnlyAutoCfg,
  });
  const errTick = await errCtrl.tick(heliumOnlyAutoCfg);
  assert.equal(errTick.action, 'error');
  assert.equal(errCtrl.getStatus('conv-err', heliumOnlyAutoCfg).state, 'error_disarmed');
  const errTick2 = await errCtrl.tick(heliumOnlyAutoCfg);
  assert.equal(errTick2.action, 'noop');
});

test('command heartbeat PreToolUse & Stop hooks cap run_command timeouts and chain bounded schedule wake-ups', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-cmd-hb-'));
  const statePath = join(dir, 'state.json');
  const trPath = join(dir, 'transcript.jsonl');

  try {
    const cfg = {
      ...DEFAULT_BUDGET_CONFIG,
      enabled: true,
      commandHeartbeat: true,
      commandHeartbeatHeliumOnly: false,
      commandHeartbeatMinTokens: 80_000,
      commandHeartbeatHeliumSec: 100,
      commandHeartbeatDefaultSec: 180,
      commandHeartbeatMaxChains: 2,
    };

    assert.equal(resolveCommandHeartbeatSec('gemini-helium-high', cfg), 100);
    assert.equal(resolveCommandHeartbeatSec('gemini-4-neon-medium', cfg), 180);

    // 0. Helium-only default skips Neon on PreToolUse so Neon never gets noisy hook rewrites
    const neonSkippedHeliumOnly = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'make test' } },
      },
      {
        statePath,
        config: { ...cfg, commandHeartbeatHeliumOnly: true },
        tokensOverride: 150_000,
        modelOverride: 'gemini-4-neon-medium',
      }
    );
    assert.deepEqual(neonSkippedHeliumOnly.result, { decision: 'allow' });

    // 1. PreToolUse: overwrites missing or >target timeout on Helium (100s) and Neon (180s) when ctx >= 80k
    const heliumOverwrite = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'make test', NotificationTimeoutSeconds: 300 } },
      },
      { statePath, config: cfg, tokensOverride: 150_000, modelOverride: 'gemini-helium-high' }
    );
    assert.deepEqual(heliumOverwrite.result, {
      decision: 'allow',
      overwrite: { NotificationTimeoutSeconds: 100 },
    });

    const neonOverwrite = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'make test' } },
      },
      { statePath, config: cfg, tokensOverride: 150_000, modelOverride: 'gemini-4-neon-medium' }
    );
    assert.deepEqual(neonOverwrite.result, {
      decision: 'allow',
      overwrite: { NotificationTimeoutSeconds: 180 },
    });

    // 2. PreToolUse skips shorter valid timeout, daemons, subagents, and small contexts
    const shortKeep = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'ls', NotificationTimeoutSeconds: 30 } },
      },
      { statePath, config: cfg, tokensOverride: 150_000, modelOverride: 'gemini-helium-high' }
    );
    assert.deepEqual(shortKeep.result, { decision: 'allow' });

    const daemonSkip = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } },
      },
      { statePath, config: cfg, tokensOverride: 150_000, modelOverride: 'gemini-helium-high' }
    );
    assert.deepEqual(daemonSkip.result, { decision: 'allow' });

    const smallCtxSkip = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'make test' } },
      },
      { statePath, config: cfg, tokensOverride: 30_000, modelOverride: 'gemini-helium-high' }
    );
    assert.deepEqual(smallCtxSkip.result, { decision: 'allow' });

    // 3. Active background task detection from transcript lines
    const activeLines = [
      JSON.stringify({
        type: 'GENERIC',
        content: 'Tool is running as a background task with task id: conv-hb/task-12\nTask Description: pytest',
      }),
      JSON.stringify({
        type: 'GENERIC',
        content: 'Tool is running as a background task with task id: conv-hb/task-13\nTask Description: make build',
      }),
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content: 'Task id "conv-hb/task-12" finished with result:\nCommand exited with code 0.',
      }),
    ].join('\n');
    assert.equal(findActiveBackgroundTaskFromLines(activeLines), 'conv-hb/task-13');

    // Open schedule timer covering task-13 suppresses duplicate schedule request
    const withOpenTimer = `${activeLines}\n${JSON.stringify({
      type: 'GENERIC',
      content: '{"DurationSeconds":100,"TimerCondition":"conv-hb/task-13"}',
    })}`;
    assert.equal(findActiveBackgroundTaskFromLines(withOpenTimer), '');

    // Expired timer re-exposes task-13 for next heartbeat chain
    const withExpiredTimer = `${withOpenTimer}\n${JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      content: 'Scheduled timer of 1m40s (task "conv-hb/task-13") has expired.',
    })}`;
    assert.equal(findActiveBackgroundTaskFromLines(withExpiredTimer), 'conv-hb/task-13');

    // 4. Stop hook chains bounded schedule() wake-ups up to maxChains, skips fullyIdle / continuationActive
    writeFileSync(
      trPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-helium-high',
          input_tokens: 10_000,
          cache_read_tokens: 180_000,
          created_at: '2026-12-23T18:00:00Z',
        }),
        activeLines,
      ].join('\n'),
      'utf8'
    );

    const stop1 = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: false,
        continuationActive: false,
        transcriptPath: trPath,
      },
      { statePath, config: cfg, turnAlertFn: () => {} }
    );
    assert.equal(stop1.result.decision, 'continue');
    assert.ok(stop1.result.reason.includes('DurationSeconds=100'));
    assert.ok(stop1.result.reason.includes('TimerCondition="conv-hb/task-13"'));

    // continuationActive=true never loops
    const contSkip = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: false,
        continuationActive: true,
        transcriptPath: trPath,
      },
      { statePath, config: cfg, turnAlertFn: () => {} }
    );
    assert.deepEqual(contSkip.result, {});

    // Second chain succeeds (2/2), third hits cap and stops
    const stop2 = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: false,
        continuationActive: false,
        transcriptPath: trPath,
      },
      { statePath, config: cfg, turnAlertFn: () => {} }
    );
    assert.equal(stop2.result.decision, 'continue');

    const stop3Capped = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: false,
        continuationActive: false,
        transcriptPath: trPath,
      },
      { statePath, config: cfg, turnAlertFn: () => {} }
    );
    assert.deepEqual(stop3Capped.result, {});

    // New user turn (PreInvocation invocationNum=0) resets chain counter
    evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        lastUserInput: 'check build output',
        transcriptPath: trPath,
      },
      { statePath, config: cfg, turnAlertFn: () => {}, alertFn: () => {} }
    );
    const stopAfterReset = evaluateHookEvent(
      {
        conversationId: 'conv-hb',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: false,
        continuationActive: false,
        transcriptPath: trPath,
      },
      { statePath, config: cfg, turnAlertFn: () => {} }
    );
    assert.equal(stopAfterReset.result.decision, 'continue');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unified Settings tab renders all settings in one place and removes duplicate popovers/drawers', () => {
  const monitorDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const html = readFileSync(join(monitorDir, 'index.html'), 'utf8');
  assert.ok(html.includes('id="tab-btn-settings"'));
  assert.ok(html.includes('id="cm-tab-settings"'));
  assert.ok(html.includes('id="settings-studio"'));
  assert.equal(html.includes('id="budget-popover"'), false);
  assert.equal(html.includes('id="handoff-pill"'), false);

  const clock = createFakeClock(Date.parse('2026-12-22T07:00:00Z'));
  const dom = createMonitorDom({ width: 480, height: 700 });
  const { api } = loadMonitorAppModule({
    window: dom.window,
    document: dom.document,
    disableAutoBoot: true,
    globals: { MutationObserver: dom.MutationObserver },
  });
  const app = api.createMonitorApp({
    window: dom.window,
    document: dom.document,
    getComputedStyle: () => ({ color: 'rgb(19, 21, 25)' }),
    MutationObserver: dom.MutationObserver,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    now: clock.now,
    autoStart: false,
    console: { warn() {}, error() {}, log() {} },
  });

  try {
    const doc = dom.document;
    app.render({
      hasData: false,
      reason: 'no_conversation',
      budget: { config: DEFAULT_BUDGET_CONFIG, level: 'ok' },
      keepAlive: { enabled: false, state: 'off', pingsSent: 0, maxPings: 3 },
    });

    app.switchMainTab('settings');
    assert.equal(doc.getElementById('cm-tab-settings').classList.contains('hidden'), false);
    assert.equal(doc.getElementById('cm-tab-context').classList.contains('hidden'), true);

    const studio = doc.getElementById('settings-studio');
    // Default Settings sub-tab is Context & Cache (context target + cache protection together, not fragmented)
    assert.ok(studio.innerHTML.includes('data-settings-tab="context"'));
    assert.ok(studio.innerHTML.includes('data-settings-tab="alerts"'));
    assert.ok(studio.innerHTML.includes('data-settings-tab="api"'));
    assert.ok(studio.innerHTML.includes('Context target'));
    assert.ok(studio.innerHTML.includes('Auto cache wake-up ping'));
    assert.ok(studio.innerHTML.includes('Helium-only auto wake-up'));
    assert.ok(studio.innerHTML.includes('Long-command heartbeat hook'));
    assert.ok(studio.innerHTML.includes('Helium-only command heartbeat'));
    assert.ok(studio.innerHTML.includes('Stale cold-cache confirmation popup'));
    assert.equal(studio.innerHTML.includes('Notifications &amp; SFX'), false);
    assert.ok(studio.innerHTML.includes('class="cm-switch"'));
    assert.equal(html.includes('id="heads-up-compact-btn"'), false);
    assert.ok(html.includes('id="heads-up-handoff-btn"'));
    assert.ok(html.includes('id="keepalive-hold-btn"'));

    // Switch to Alerts sub-tab
    studio.querySelector('button[data-settings-tab="alerts"]').dispatchEvent({ type: 'click', bubbles: true });
    assert.ok(studio.innerHTML.includes('Notifications &amp; SFX'));
    assert.ok(studio.innerHTML.includes('Cache-miss SFX'));
    assert.ok(studio.innerHTML.includes('data-settings-action="test-cache-miss"'));

    // Switch to Handoff API sub-tab
    studio.querySelector('button[data-settings-tab="api"]').dispatchEvent({ type: 'click', bubbles: true });
    assert.ok(studio.innerHTML.includes('Handoff Gemini API'));

    const css = readFileSync(join(monitorDir, 'styles.css'), 'utf8');
    for (const cls of ['.settings-subtabs', '.settings-subtab-btn', '.settings-row', '.settings-row-title', '.settings-row-desc', '.cm-switch', '.cm-switch-track', '.settings-control-row', '.settings-api-grid']) {
      assert.ok(css.includes(cls), `styles.css missing ${cls}`);
    }
  } finally {
    app.destroy();
  }
});
