import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeClock, createMonitorDom, loadMonitorAppModule } from './dom-harness.mjs';
import {
  buildQuotaFromModelConfigs,
  createLsClient,
  parseCascadeModelConfigs,
  parseUserQuotaSummary,
} from '../ls-rpc.mjs';
import { createQuotaAlertTracker, DEFAULT_BUDGET_CONFIG } from '../budget-guard.mjs';
import {
  buildInstantLocalHandoff,
  buildPolishSpine,
  buildSmartHandoffRequest,
  extractLatestSmartHandoff,
  getPublicHandoffApiConfig,
  isFillerUserMessage,
  polishHandoffWithGeminiApi,
  saveHandoffApiConfig,
  stripMarkdownFileUris,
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

    // Filler filtering, file:/// URI stripping, CHECKPOINT digest, and pendingPrompt
    assert.equal(isFillerUserMessage('okay lets start'), true);
    assert.equal(isFillerUserMessage('okay lets add those indeed'), true);
    assert.equal(isFillerUserMessage('Fix the CRT scanline overlay persistence bug'), false);
    assert.equal(
      stripMarkdownFileUris('Fixed [View.lua](file:///home/user/very/long/path/View.lua#L10-L20).'),
      'Fixed `View.lua`.'
    );

    const richPath = join(dir, 'rich_transcript.jsonl');
    writeFileSync(
      richPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-21T08:00:00Z',
          content: '<USER_REQUEST>\nBuild unified conversation adapter\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'CHECKPOINT',
          content: '# Resuming from a compaction\nIgnored boilerplate\n# User Requests\n1. Repeated opening goal\n## 2. Progress\n- Unified adapter committed.\n## 3. Key Findings\n- Single adapter owns channel state.',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nokay lets start\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          content: 'Completed phase 1 adapter wiring cleanly.',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nFix CRT overlay persistence across restarts\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 5,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nPatch Settings.lua save call now\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 6,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nPatch Settings.lua save call now\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 7,
          type: 'GENERIC',
          content: 'Command exited with code 1\nAssertionError: crtEnabled expected true',
        }),
        JSON.stringify({
          step_index: 8,
          type: 'PLANNER_RESPONSE',
          content: 'Investigated [Settings.lua](file:///home/psychopatz/Settings.lua#L12) and found missing save call.',
        }),
      ].join('\n') + '\n',
      'utf-8'
    );
    const rich = buildInstantLocalHandoff({
      transcriptPath: richPath,
      workspacePath: '/repo',
      pendingPrompt: 'Patch Settings.lua save call now',
      gitSnapshot: { branch: 'main', head: 'def5678', dirtyLines: [] },
    });
    assert.equal(rich.hasCheckpoint, true);
    assert.ok(rich.prompt.includes('Build unified conversation adapter'));
    assert.ok(!rich.prompt.includes('okay lets start'));
    assert.ok(rich.prompt.includes('Single adapter owns channel state'));
    assert.ok(!rich.prompt.includes('Repeated opening goal'));
    assert.ok(rich.prompt.includes('`Settings.lua`'));
    assert.ok(!rich.prompt.includes('file:///home/psychopatz'));
    assert.ok(rich.prompt.includes('AssertionError: crtEnabled expected true'));
    assert.ok(rich.prompt.includes('Patch Settings.lua save call now'));
    // pendingPrompt should appear only once (in Immediate Next Step, not duplicated in Recent User Requests)
    assert.equal(rich.prompt.split('Patch Settings.lua save call now').length - 1, 1);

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
      now: () => Date.parse('2026-12-20T10:01:00Z'),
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

    assert.equal(svc.handleCompact, undefined);
    const holdOn = svc.handleKeepAliveHold({ conversationId: convId, active: true });
    assert.equal(holdOn.ok, true);
    assert.equal(holdOn.status.holdActive, true);
    const holdOff = svc.handleKeepAliveHold({ conversationId: convId, active: false });
    assert.equal(holdOff.ok, true);
    assert.equal(holdOff.status.holdActive, false);

    assert.ok(rpcCalls.some((c) => c.method === 'StartCascade'));
    svc.destroy();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('optional Gemini API polisher stores masked key locally, sends stripped spine via header, and falls back cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-handoff-api-'));
  const apiCfgPath = join(dir, 'handoff-api.json');
  const convId = '22222222-3333-4444-5555-666666666666';
  const logsDir = join(dir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const trPath = join(logsDir, 'transcript.jsonl');

  try {
    writeFileSync(
      trPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-21T10:00:00Z',
          content: '<USER_REQUEST>\nRefactor conversation UI and CRT filter\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nokay lets start\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          content: 'Fixed CRT scanlines and persisted toggle in Settings.lua.',
        }),
      ].join('\n') + '\n',
      'utf-8'
    );

    // 1. Unconfigured by default -> gracefully returns fallback mechanical prompt
    const pubEmpty = getPublicHandoffApiConfig({ configPath: apiCfgPath, env: {} });
    assert.equal(pubEmpty.configured, false);
    assert.equal(pubEmpty.source, 'none');
    assert.equal('apiKey' in pubEmpty, false);

    const noKeyRes = await polishHandoffWithGeminiApi({
      transcriptPath: trPath,
      workspacePath: '/repo',
      gitSnapshot: { branch: 'main', head: '1234abc', dirtyLines: [] },
      configPath: apiCfgPath,
      env: {},
    });
    assert.equal(noKeyRes.ok, false);
    assert.equal(noKeyRes.configured, false);
    assert.ok(noKeyRes.fallbackPrompt.includes('Refactor conversation UI'));

    // 2. Save optional key -> masked in public config, never exposes raw key
    const saved = saveHandoffApiConfig(
      { apiKey: 'AIzaSyTESTKEY1234567890', model: 'gemini-2.5-flash-lite' },
      { configPath: apiCfgPath, env: {} }
    );
    assert.equal(saved.configured, true);
    assert.equal(saved.source, 'file');
    assert.equal(saved.maskedKey, 'AIza…7890');
    assert.equal(saved.model, 'gemini-2.5-flash-lite');
    assert.equal('apiKey' in saved, false);

    // 3. Stripped spine excludes filler messages
    const { spine } = buildPolishSpine({
      transcriptPath: trPath,
      workspacePath: '/repo',
      gitSnapshot: { branch: 'main', head: '1234abc', dirtyLines: [] },
    });
    assert.ok(spine.includes('Refactor conversation UI'));
    assert.ok(!spine.includes('okay lets start'));

    // 4. Mock Gemini REST request -> verifies x-goog-api-key header & clean output
    const captured = [];
    const mockReqFn = (opts, cb) => {
      let body = '';
      return {
        on() {},
        write(chunk) {
          body += chunk.toString('utf-8');
        },
        end() {
          captured.push({ opts, body: JSON.parse(body) });
          const res = {
            statusCode: 200,
            on(ev, fn) {
              if (ev === 'data') {
                fn(
                  Buffer.from(
                    JSON.stringify({
                      candidates: [
                        {
                          content: {
                            parts: [
                              {
                                text: '```markdown\nAll required context for continuing this task is provided below. Do NOT search or read transcript.jsonl files from previous conversations.\n\n## State\nCRT filter persisted.\n```',
                              },
                            ],
                          },
                        },
                      ],
                      usageMetadata: { promptTokenCount: 412, candidatesTokenCount: 95 },
                    })
                  )
                );
              }
              if (ev === 'end') fn();
            },
          };
          cb(res);
        },
      };
    };

    const polishAlerts = [];
    const svc = createMonitorService({
      appDataDirs: [dir],
      budgetConfigPath: join(dir, 'budget.json'),
      handoffApiConfigPath: apiCfgPath,
      env: {},
      geminiRequestFn: mockReqFn,
      sendNativeAlertFn: (a) => {
        polishAlerts.push(a);
        return { toast: true, sound: false };
      },
      enableGitDrift: false,
    });

    const cfgGot = svc.handleHandoffApiConfigGet();
    assert.equal(cfgGot.ok, true);
    assert.equal(cfgGot.config.configured, true);
    assert.equal(cfgGot.config.maskedKey, 'AIza…7890');

    const polished = await svc.handleHandoffPolish({ conversationId: convId, focusTopic: 'Test CRT' });
    assert.equal(polished.ok, true);
    assert.equal(polished.mode, 'api');
    assert.equal(polished.model, 'gemini-2.5-flash-lite');
    assert.equal(polished.usage.inputTokens, 412);
    assert.equal(polished.usage.outputTokens, 95);
    assert.ok(!polished.prompt.startsWith('```'));
    assert.ok(polished.prompt.includes('CRT filter persisted.'));
    assert.equal(captured.length, 1);
    assert.equal(captured[0].opts.headers['x-goog-api-key'], 'AIzaSyTESTKEY1234567890');
    assert.equal(captured[0].body.generationConfig?.thinkingConfig?.thinkingBudget, 0);
    assert.ok(!captured[0].opts.path.includes('AIza'));
    assert.equal(polishAlerts.length, 2);
    assert.ok(polishAlerts[0].title.includes('Polishing handoff'));
    assert.ok(polishAlerts[1].title.includes('polish complete'));

    // 4b. HTTP 503 overload automatically falls back to next flash model
    let fallbackAttempts = 0;
    const fbRes = await polishHandoffWithGeminiApi({
      transcriptPath: trPath,
      workspacePath: '/repo',
      gitSnapshot: { branch: 'main', head: '1234abc', dirtyLines: [] },
      configPath: apiCfgPath,
      model: 'gemini-3.8-flash',
      env: {},
      requestFn: (opts, cb) => ({
        on() {},
        write() {},
        end() {
          fallbackAttempts += 1;
          const ok = fallbackAttempts >= 2;
          cb({
            statusCode: ok ? 200 : 503,
            on(ev, fn) {
              if (ev === 'data') {
                fn(
                  Buffer.from(
                    JSON.stringify(
                      ok
                        ? {
                            candidates: [{ content: { parts: [{ text: 'Polished after fallback.' }] } }],
                            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
                          }
                        : { error: { message: 'high demand' } }
                    )
                  )
                );
              }
              if (ev === 'end') fn();
            },
          });
        },
      }),
    });
    assert.equal(fbRes.ok, true);
    assert.equal(fbRes.fallbackUsed, true);
    assert.equal(fbRes.model, 'gemini-2.5-flash');
    assert.equal(fallbackAttempts, 2);

    // 5. Rate-limit (429) falls back cleanly to mechanical prompt
    const rateLimited = await polishHandoffWithGeminiApi({
      transcriptPath: trPath,
      workspacePath: '/repo',
      gitSnapshot: { branch: 'main', head: '1234abc', dirtyLines: [] },
      configPath: apiCfgPath,
      env: {},
      requestFn: (_opts, cb) => ({
        on() {},
        write() {},
        end() {
          cb({
            statusCode: 429,
            on(ev, fn) {
              if (ev === 'data') fn(Buffer.from(JSON.stringify({ error: { message: 'quota' } })));
              if (ev === 'end') fn();
            },
          });
        },
      }),
    });
    assert.equal(rateLimited.ok, false);
    assert.ok(rateLimited.error.includes('429'));
    assert.ok(rateLimited.fallbackPrompt.includes('Refactor conversation UI'));

    // 6. Clearing key returns back to 100% local mode
    const cleared = svc.handleHandoffApiConfigUpdate({ clearKey: true });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.config.configured, false);
    assert.equal(cleared.config.source, 'none');

    // 7. Streaming SSE polish job emits live thinking + output via start/status/cancel
    saveHandoffApiConfig(
      { apiKey: 'AIzaSySTREAMTEST12345678', model: 'gemini-2.5-flash' },
      { configPath: apiCfgPath, env: {} }
    );
    const sseReqFn = (opts, cb) => {
      assert.ok(opts.path.includes(':streamGenerateContent?alt=sse'));
      let body = '';
      return {
        on() {},
        destroy() {},
        write(chunk) {
          body += chunk.toString('utf-8');
        },
        end() {
          const parsedBody = JSON.parse(body);
          assert.equal(parsedBody.generationConfig?.thinkingConfig?.includeThoughts, true);
          assert.equal(parsedBody.generationConfig?.thinkingConfig?.thinkingBudget, 2048);
          const handlers = {};
          const res = {
            statusCode: 200,
            on(ev, fn) {
              handlers[ev] = fn;
            },
          };
          cb(res);
          const ssePayload = [
            `data: ${JSON.stringify({
              candidates: [{ content: { parts: [{ thought: true, text: 'Checking CRT state and commits.' }] } }],
            })}`,
            `data: ${JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ text: 'All required context for continuing this task is provided below. Do NOT search or read transcript.jsonl files from previous conversations.\n\n## State\nStreamed cleanly.' }],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 310, candidatesTokenCount: 64, thoughtsTokenCount: 128 },
            })}`,
            '',
          ].join('\n');
          handlers.data?.(Buffer.from(ssePayload));
          handlers.end?.();
        },
      };
    };

    const streamSvc = createMonitorService({
      appDataDirs: [dir],
      budgetConfigPath: join(dir, 'budget.json'),
      handoffApiConfigPath: apiCfgPath,
      env: {},
      geminiRequestFn: sseReqFn,
      sendNativeAlertFn: () => ({ toast: true, sound: false }),
      enableGitDrift: false,
    });

    const started = await streamSvc.handleHandoffPolishStart({
      conversationId: convId,
      thinkingLevel: 'medium',
    });
    assert.equal(started.ok, true);
    assert.ok(started.jobId);
    // Let microtask promise finish
    await new Promise((r) => setTimeout(r, 20));
    const st = streamSvc.handleHandoffPolishStatus({ jobId: started.jobId });
    assert.equal(st.status, 'done');
    assert.equal(st.thinkingText, 'Checking CRT state and commits.');
    assert.ok(st.prompt.includes('Streamed cleanly.'));
    assert.equal(st.usage.thinkingTokens, 128);
    assert.equal(st.usage.outputTokens, 64);

    // Dedicated Handoff tab exists in rendered index.html
    const page = streamSvc.handlePage();
    assert.ok(page.body.includes('id="tab-btn-handoff"'));
    assert.ok(page.body.includes('id="cm-tab-handoff"'));
    assert.ok(page.body.includes('id="handoff-studio"'));

    streamSvc.destroy();
    svc.destroy();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota card renders compact single-line 5h/weekly rows above Recent replies with matching CSS classes', () => {
  const monitorDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const html = readFileSync(join(monitorDir, 'index.html'), 'utf8');
  const css = readFileSync(join(monitorDir, 'styles.css'), 'utf8');

  // Placement: inside #dashboard directly above Recent replies (.steps-card)
  const dashIdx = html.indexOf('id="dashboard"');
  const quotaIdx = html.indexOf('id="quota-card"');
  const stepsIdx = html.indexOf('class="card steps-card"');
  assert.ok(dashIdx > 0 && quotaIdx > dashIdx && quotaIdx < stepsIdx);

  // CSS class alignment contract
  for (const cls of [
    '.quota-card',
    '.quota-card-head',
    '.quota-list',
    '.quota-row',
    '.quota-family',
    '.quota-buckets',
    '.quota-bar-item',
    '.quota-bar-head',
    '.quota-bar-label-wrap',
    '.quota-win',
    '.quota-sep',
    '.quota-pct',
    '.quota-pct.ok',
    '.quota-pct.mid',
    '.quota-pct.warn',
    '.quota-pct.error',
    '.quota-reset',
    '.quota-bar-track',
    '.quota-bar-fill',
    '.quota-bar-fill.has-fill',
    '.quota-bar-fill.ok',
    '.quota-bar-fill.mid',
    '.quota-bar-fill.warn',
    '.quota-bar-fill.error',
  ]) {
    assert.ok(css.includes(cls), `styles.css missing ${cls}`);
  }

  const clock = createFakeClock(Date.parse('2026-12-22T06:00:00Z'));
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
      hasData: true,
      conversationId: 'conv-quota-1111-2222-333333333333',
      title: 'Quota Layout Test',
      model: 'gemini-4-helium-high',
      modelLabel: 'Gemini Helium High',
      modelFamily: 'gemini',
      contextWindow: 512_000,
      currentContext: 125_200,
      remainingTokens: 386_800,
      fillPct: 24.5,
      avgStepDelta: 7_000,
      estStepsLeft: 53,
      compactions: 0,
      userTurns: 1,
      modelSteps: 1,
      latest: {
        turnNum: 1,
        createdAt: '2026-12-22T05:59:52Z',
        totalContext: 125_200,
        cacheReadTokens: 121_400,
        freshTokens: 3_800,
        outputTokens: 400,
        cacheHitPct: 97,
        delta: 3_500,
        compacted: false,
      },
      steps: [
        {
          turnNum: 1,
          createdAt: '2026-12-22T05:59:52Z',
          totalContext: 125_200,
          cacheReadTokens: 121_400,
          freshTokens: 3_800,
          outputTokens: 400,
          cacheHitPct: 97,
          delta: 3_500,
          compacted: false,
        },
      ],
      totals: { cacheRead: 121_400, freshInput: 3_800, output: 400, sessionCacheHitPct: 97, warmCacheHitPct: 97 },
      quota: {
        groups: [
          {
            key: 'gemini',
            label: 'Google Gemini',
            buckets: [
              { id: '5h', windowKind: '5h', remainingPct: 9, resetMs: clock.now() + 170 * 60_000 },
              { id: 'wk', windowKind: 'weekly', remainingPct: 37, resetMs: clock.now() + 122 * 3600_000 },
            ],
          },
          {
            key: 'claude',
            label: 'Claude & GPT',
            buckets: [
              { id: '5h', windowKind: '5h', remainingPct: 24, resetMs: 0 },
              { id: 'wk', windowKind: 'weekly', remainingPct: 100, resetMs: 0 },
            ],
          },
        ],
      },
    });

    const quotaCard = doc.getElementById('quota-card');
    assert.equal(quotaCard.classList.contains('hidden'), false);
    const rows = doc.querySelectorAll('#quota-body .quota-row');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].querySelector('.quota-family').textContent, 'Gemini');
    const geminiBuckets = rows[0].querySelectorAll('.quota-buckets .quota-bar-item');
    assert.equal(geminiBuckets.length, 2);
    assert.equal(geminiBuckets[0].classList.contains('is-error'), true);
    assert.equal(geminiBuckets[0].querySelector('.quota-win').textContent, '5-hour');
    assert.equal(geminiBuckets[0].querySelector('.quota-pct').textContent, '9%');
    assert.equal(geminiBuckets[0].querySelector('.quota-reset').textContent, '2h 50m');
    assert.equal(geminiBuckets[0].querySelector('.quota-bar-fill').style.width, '9%');
    assert.equal(geminiBuckets[0].querySelector('.quota-bar-fill').classList.contains('error'), true);
    assert.equal(geminiBuckets[0].querySelector('.quota-bar-fill').classList.contains('has-fill'), true);
    assert.equal(geminiBuckets[1].classList.contains('is-mid'), true);
    assert.equal(geminiBuckets[1].querySelector('.quota-win').textContent, 'Weekly');
    assert.equal(geminiBuckets[1].querySelector('.quota-pct').textContent, '37%');
    assert.equal(geminiBuckets[1].querySelector('.quota-reset').textContent, '5d 2h');
    assert.equal(geminiBuckets[1].querySelector('.quota-bar-fill').style.width, '37%');
    assert.equal(geminiBuckets[1].querySelector('.quota-bar-fill').classList.contains('mid'), true);

    assert.equal(rows[1].querySelector('.quota-family').textContent, 'Claude & GPT');
    const claudeBuckets = rows[1].querySelectorAll('.quota-buckets .quota-bar-item');
    assert.equal(claudeBuckets.length, 2);
    assert.equal(claudeBuckets[0].classList.contains('is-warn'), true);
    assert.equal(claudeBuckets[0].querySelector('.quota-bar-fill').classList.contains('warn'), true);
    assert.equal(claudeBuckets[1].classList.contains('is-ok'), true);
    assert.equal(claudeBuckets[1].querySelector('.quota-bar-fill').classList.contains('ok'), true);
  } finally {
    app.destroy();
  }
});
