import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildQuotaFromModelConfigs,
  createLsClient,
  parseCascadeModelConfigs,
  parseUserQuotaSummary,
} from '../ls-rpc.mjs';
import { createQuotaAlertTracker, DEFAULT_BUDGET_CONFIG } from '../budget-guard.mjs';
import {
  buildInstantLocalHandoff,
  buildSmartHandoffRequest,
  extractLatestSmartHandoff,
} from '../handoff.mjs';
import { computeDriftFromCommits, createGitDriftTracker } from '../git-drift.mjs';
import { createMonitorService } from '../service.mjs';

test('ls-rpc parses 5h/weekly quota summaries, model catalog, and model_config fallback', async () => {
  const summary = parseUserQuotaSummary({
    groups: [
      {
        displayName: 'Google Gemini',
        buckets: [
          {
            bucketId: 'gemini_weekly',
            window: '168h',
            remainingFraction: 0.22,
            resetTime: '2026-12-27T00:00:00Z',
          },
          {
            bucketId: 'gemini_5h',
            window: '5h',
            remainingFraction: 0.78,
            resetTime: '2026-12-20T22:00:00Z',
          },
        ],
      },
    ],
  });

  assert.equal(summary.groups.length, 1);
  assert.equal(summary.groups[0].key, 'gemini');
  // Sorted 5-hour first, weekly second
  assert.equal(summary.groups[0].buckets[0].windowKind, '5h');
  assert.equal(summary.groups[0].buckets[0].remainingPct, 78);
  assert.equal(summary.groups[0].buckets[1].windowKind, 'weekly');
  assert.equal(summary.groups[0].buckets[1].remainingPct, 22);
  assert.equal(summary.groups[0].minRemainingPct, 22);

  const parsedModels = parseCascadeModelConfigs({
    defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_GEMINI_NEON' } },
    clientModelConfigs: [
      {
        label: 'Gemini Neon (Medium)',
        modelOrAlias: { model: 'MODEL_GEMINI_NEON' },
        modelId: 'gemini-4-neon-medium',
        quotaInfo: { remainingFraction: 0.45, resetTime: '2026-12-21T00:00:00Z' },
      },
      {
        label: 'Gemini Helium (High)',
        modelOrAlias: { model: 'MODEL_GEMINI_HELIUM' },
        modelId: 'gemini-4-helium-high',
        quotaInfo: { remainingFraction: 0.15, resetTime: '2026-12-21T00:00:00Z' },
      },
    ],
  });
  assert.equal(parsedModels.models.length, 2);
  assert.equal(parsedModels.defaultModelEnum, 'MODEL_GEMINI_NEON');

  const fallbackQuota = buildQuotaFromModelConfigs(parsedModels.modelQuotas);
  assert.equal(fallbackQuota.source, 'model_config');
  assert.equal(fallbackQuota.groups[0].buckets[0].remainingPct, 15);
});

test('createQuotaAlertTracker fires debounced 25% warn and 10% critical native alerts', () => {
  const fired = [];
  const tracker = createQuotaAlertTracker({
    alertFn: (a) => fired.push(a),
  });
  const cfg = { ...DEFAULT_BUDGET_CONFIG, quotaAlerts: true, quotaWarnRemainingPct: 25, quotaCriticalRemainingPct: 10 };

  const mkQuota = (remPct) => ({
    groups: [
      {
        key: 'gemini',
        label: 'Google Gemini',
        buckets: [
          {
            id: 'weekly',
            windowKind: 'weekly',
            windowLabel: 'Weekly',
            remainingPct: remPct,
            resetMs: 1_800_000_000_000,
            disabled: false,
          },
        ],
      },
    ],
  });

  // Above 25% -> silent
  assert.equal(tracker.checkQuota(mkQuota(40), cfg).length, 0);
  // Drops to 24% -> warn fires once
  assert.equal(tracker.checkQuota(mkQuota(24), cfg).length, 1);
  assert.equal(fired[0].level, 'warn');
  // Still 20% -> debounced
  assert.equal(tracker.checkQuota(mkQuota(20), cfg).length, 0);
  // Drops to 9% -> critical escalates once
  assert.equal(tracker.checkQuota(mkQuota(9), cfg).length, 1);
  assert.equal(fired[1].level, 'cap');
  // Still 7% -> debounced
  assert.equal(tracker.checkQuota(mkQuota(7), cfg).length, 0);
  // Recovers to 100% -> resets latch
  assert.equal(tracker.checkQuota(mkQuota(100), cfg).length, 0);
  assert.equal(tracker.checkQuota(mkQuota(22), cfg).length, 1);
});

test('handoff builds 0-token local handoff and extracts LLM <HANDOFF_PROMPT> cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-handoff-'));
  const trPath = join(dir, 'transcript.jsonl');
  try {
    writeFileSync(
      trPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nFix Radio OS navigation lag\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: 'Patched Navigation.lua and verified Tier 0 passes.',
          tool_calls: [
            { name: 'edit_file', args: { Path: '/repo/Navigation.lua' } },
            { name: 'read_file', args: { Path: '/repo/Helper.lua' } },
          ],
        }),
      ].join('\n') + '\n',
      'utf-8'
    );

    const local = buildInstantLocalHandoff({
      transcriptPath: trPath,
      workspacePath: '/repo',
      focusTopic: 'Finish portrait scaling',
      gitSnapshot: { branch: 'main', head: 'abc1234', dirtyLines: [' M Navigation.lua'] },
    });
    assert.equal(local.mode, 'local');
    assert.equal(local.editedCount, 1);
    assert.ok(local.prompt.includes('Do NOT search or read transcript.jsonl'));
    assert.ok(local.prompt.includes('Finish portrait scaling'));
    assert.ok(local.prompt.includes('/repo/Navigation.lua'));
    assert.ok(local.prompt.includes('main'));

    // Append Smart Handoff request + model <HANDOFF_PROMPT> reply
    const reqText = buildSmartHandoffRequest({ workspacePath: '/repo', focusTopic: 'Next step' });
    writeFileSync(
      trPath,
      [
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: reqText }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Here it is:\n<HANDOFF_PROMPT>\nTightly scoped summary.\n</HANDOFF_PROMPT>',
        }),
      ].join('\n') + '\n',
      { flag: 'a', encoding: 'utf-8' }
    );

    const extracted = extractLatestSmartHandoff(trPath);
    assert.equal(extracted.status, 'ready');
    assert.equal(extracted.prompt, 'Tightly scoped summary.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('git-drift computes commits behind HEAD and caches via .git mtime', () => {
  const baseMs = 1_700_000_000_000;
  const commits = [
    { hash: 'aaa', short: 'aaa1111', tsMs: baseMs + 60_000, subject: 'external fix 2' },
    { hash: 'bbb', short: 'bbb2222', tsMs: baseMs + 30_000, subject: 'external fix 1' },
    { hash: 'ccc', short: 'ccc3333', tsMs: baseMs - 5_000, subject: 'in-session commit' },
  ];
  const drift = computeDriftFromCommits(commits, baseMs);
  assert.equal(drift.commitsBehind, 2);
  assert.deepEqual(drift.recentSubjects, ['aaa1111 external fix 2', 'bbb2222 external fix 1']);

  const dir = mkdtempSync(join(tmpdir(), 'cm-git-drift-'));
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf-8');
  try {
    let execCalls = 0;
    const tracker = createGitDriftTracker({
      now: () => baseMs + 120_000,
      execFileFn: (_cmd, args, _opts, cb) => {
        execCalls += 1;
        if (args.includes('log')) {
          cb(null, `aaa\x1faaa1111\x1f${Math.floor((baseMs + 60_000) / 1000)}\x1fexternal fix\n`);
        } else {
          cb(null, '## main...origin/main\n M app.js\n');
        }
      },
    });
    const d1 = tracker.getDrift(dir, baseMs);
    assert.equal(d1.hasGit, true);
    const d2 = tracker.getDrift(dir, baseMs);
    assert.equal(d2.branch, 'main');
    assert.equal(d2.dirtyCount, 1);
    assert.equal(d2.commitsBehind, 1);
    assert.equal(execCalls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service wires quota, models, dual-mode handoff, and fresh chat launch via LS RPC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-cockpit-svc-'));
  const convId = '11111111-2222-3333-4444-555555555555';
  const logsDir = join(dir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Implement feature X' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-medium',
        input_tokens: 15000,
        cache_read_tokens: 180000,
        output_tokens: 500,
        created_at: '2026-12-20T10:00:00Z',
        content: 'Done with step 1.',
      }),
    ].join('\n') + '\n',
    'utf-8'
  );

  const rpcCalls = [];
  const lsClient = createLsClient({
    callRpc: async (method, payload) => {
      rpcCalls.push({ method, payload });
      if (method === 'RetrieveUserQuotaSummary') {
        return {
          groups: [
            {
              displayName: 'Google Gemini',
              buckets: [{ bucketId: 'w', window: '168h', remainingFraction: 0.64 }],
            },
          ],
        };
      }
      if (method === 'GetCascadeModelConfigData') {
        return {
          defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_NEON' } },
          clientModelConfigs: [
            { label: 'Gemini Neon (Medium)', modelOrAlias: { model: 'MODEL_NEON' } },
          ],
        };
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        return { workspaceUris: [`file://${dir}`], projectId: 'proj-1' };
      }
      if (method === 'StartCascade') {
        return { cascadeId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' };
      }
      if (method === 'SendUserCascadeMessage' || method === 'CancelCascadeInvocation') {
        return { ok: true };
      }
      return {};
    },
  });

  try {
    const svc = createMonitorService({
      appDataDirs: [dir],
      budgetConfigPath: join(dir, 'budget.json'),
      lsClient,
      enableGitDrift: false,
    });

    const qRes = await svc.handleQuotaRefresh();
    assert.equal(qRes.ok, true);
    assert.equal(qRes.quota.groups[0].buckets[0].remainingPct, 64);

    const mRes = await svc.handleModelsGet();
    assert.equal(mRes.ok, true);
    assert.equal(mRes.models.length, 1);

    const locHandoff = await svc.handleHandoffLocal({ conversationId: convId, focusTopic: 'Step 2' });
    assert.equal(locHandoff.ok, true);
    assert.ok(locHandoff.prompt.includes('Step 2'));

    const smartRes = await svc.handleHandoffSmart({ conversationId: convId, focusTopic: 'Step 2' });
    assert.equal(smartRes.ok, true);
    assert.equal(smartRes.status, 'generating');

    const launchRes = await svc.handleHandoffLaunch({
      conversationId: convId,
      message: locHandoff.prompt,
      modelEnum: 'MODEL_NEON',
    });
    assert.equal(launchRes.ok, true);
    assert.equal(launchRes.conversationId, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');

    const cancelRes = await svc.handleHandoffCancel({ conversationId: convId });
    assert.equal(cancelRes.ok, true);

    const compactPlain = await svc.handleCompact({ conversationId: convId });
    assert.equal(compactPlain.ok, true);
    assert.equal(compactPlain.command, '/compact');

    const compactFocused = await svc.handleCompact({
      conversationId: convId,
      focusTopic: 'keep UI layout state',
    });
    assert.equal(compactFocused.ok, true);
    assert.equal(compactFocused.command, '/compact keep UI layout state');

    assert.ok(rpcCalls.some((c) => c.method === 'StartCascade'));
    assert.ok(
      rpcCalls.some(
        (c) =>
          c.method === 'SendUserCascadeMessage' &&
          c.payload?.items?.[0]?.text === '/compact keep UI layout state'
      )
    );
    svc.destroy();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
