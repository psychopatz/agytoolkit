import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_BUDGET_CONFIG,
  evaluateBudgetState,
  evaluateHookEvent,
  loadBudgetConfig,
  readLatestContextTokens,
  saveBudgetConfig,
  sendNativeAlert,
} from '../budget-guard.mjs';
import { createMonitorService } from '../service.mjs';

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
    assert.equal('enforceHardCap' in def, false);

    const saved = saveBudgetConfig(
      { capTokens: 250_000, warnRatio: 0.75, soundEffects: false },
      { configPath: cfgPath, platform: 'linux' }
    );
    assert.equal(saved.capTokens, 250_000);
    assert.equal(saved.warnTokens, 187_500);
    assert.equal(saved.soundEffects, false);

    const reloaded = loadBudgetConfig({ configPath: cfgPath, platform: 'linux' });
    assert.equal(reloaded.capTokens, 250_000);
    assert.equal(reloaded.soundEffects, false);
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
