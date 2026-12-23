import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQuotaTracer } from '../quota-trace.mjs';
import { parseTranscriptIncremental } from '../parser.mjs';

test('quota tracer self-calibrates from active window spend, stamps live replies, projects backward coherently, and persists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-qtrace-'));
  const statePath = join(dir, 'quota-trace.json');
  const convId = 'aaaaaaaa-1111-2222-3333-444444444444';
  const logsDir = join(dir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const trPath = join(logsDir, 'transcript.jsonl');

  const nowMs = Date.parse('2026-12-23T18:00:00Z');
  const fiveHResetMs = nowMs + 2 * 3600 * 1000; // started 3h ago
  const weeklyResetMs = nowMs + 4 * 86400 * 1000; // started 3d ago

  try {
    // 3 replies on gemini-4-neon-medium ($3/M in, $0.15/M cache, $15/M out):
    // Step 1 (10m ago): 1M fresh input -> $3.00
    // Step 2 (5m ago):  1M fresh input -> $3.00
    // Step 3 (30s ago): 1M fresh input + 200k output -> $3.00 + $3.00 = $6.00
    // Total spend in both 5h and Weekly windows = $12.00
    writeFileSync(
      trPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-medium',
          input_tokens: 1_000_000,
          cache_read_tokens: 0,
          output_tokens: 0,
          created_at: new Date(nowMs - 10 * 60_000).toISOString(),
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-medium',
          input_tokens: 1_000_000,
          cache_read_tokens: 0,
          output_tokens: 0,
          created_at: new Date(nowMs - 5 * 60_000).toISOString(),
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-medium',
          input_tokens: 1_000_000,
          cache_read_tokens: 0,
          output_tokens: 200_000,
          created_at: new Date(nowMs - 30_000).toISOString(),
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const parsed = parseTranscriptIncremental(trPath);
    assert.ok(parsed && parsed.steps.length === 3);

    // Live quota reports 40% remaining on 5h (60% used -> $12 / 0.60 = $20 5h budget)
    // and 90% remaining on Weekly (10% used -> $12 / 0.10 = $120 weekly budget).
    const liveQuota = {
      source: 'quota_summary',
      groups: [
        {
          key: 'gemini',
          family: 'gemini',
          families: ['gemini'],
          label: 'Google Gemini',
          buckets: [
            { windowKind: '5h', remainingPct: 40, usedPct: 60, resetMs: fiveHResetMs },
            { windowKind: 'weekly', remainingPct: 90, usedPct: 10, resetMs: weeklyResetMs },
          ],
        },
      ],
    };

    const tracer = createQuotaTracer({
      now: () => nowMs,
      appDataDirs: [dir],
      statePath,
    });
    const enriched = tracer.enrichSnapshot(convId, parsed, liveQuota);

    // Calibrated budgets match spend / usedPct
    assert.equal(enriched.quotaBurn.fiveHCalibrated, true);
    assert.equal(enriched.quotaBurn.weeklyCalibrated, true);
    assert.equal(enriched.quotaBurn.fiveHBudgetUsd, 20);
    assert.equal(enriched.quotaBurn.weeklyBudgetUsd, 120);
    assert.equal(enriched.quotaBurn.session5hPct, 60);
    assert.equal(enriched.quotaBurn.sessionWeeklyPct, 10);

    // Latest step (#3) is live-stamped at 40% 5h / 90% Weekly;
    // step #3 burned 30% (5h) / 5% (Weekly), so step #2 ended at 70% 5h / 95% Weekly;
    // step #2 burned 15% (5h) / 2.5% (Weekly), so step #1 ended at 85% 5h / 97.5% Weekly.
    const [s1, s2, s3] = enriched.steps;
    assert.equal(s3.quotaTrace.stamped, true);
    assert.equal(s3.quotaTrace.rem5hPct, 40);
    assert.equal(s3.quotaTrace.remWeeklyPct, 90);
    assert.equal(s2.quotaTrace.rem5hPct, 70);
    assert.equal(s2.quotaTrace.remWeeklyPct, 95);
    assert.equal(s1.quotaTrace.rem5hPct, 85);
    assert.equal(s1.quotaTrace.remWeeklyPct, 97.5);

    // State persisted to disk and survives restart
    assert.equal(existsSync(statePath), true);
    const reloaded = createQuotaTracer({
      now: () => nowMs + 60_000,
      appDataDirs: [dir],
      statePath,
    });
    assert.equal(reloaded.getStampCount(), 1);
    assert.equal(reloaded.getFamilyBudget('gemini').fiveHBudgetUsd ?? reloaded.getFamilyBudget('gemini').fiveHUsd, 20);
    assert.equal(reloaded.getFamilyBudget('gemini').weeklyUsd, 120);

    // Older chat from 10 days ago (outside active windows) leaves rem5hPct/remWeeklyPct null and exposes cum5hPct/cumWeeklyPct
    const oldSnap = {
      ...parsed,
      steps: parsed.steps.map((s) => ({
        ...s,
        createdAt: new Date(nowMs - 10 * 86400 * 1000).toISOString(),
      })),
    };
    const oldEnriched = reloaded.enrichSnapshot('bbbbbbbb-1111-2222-3333-444444444444', oldSnap, liveQuota);
    assert.equal(oldEnriched.steps[2].quotaTrace.rem5hPct, null);
    assert.equal(oldEnriched.steps[2].quotaTrace.remWeeklyPct, null);
    assert.equal(oldEnriched.steps[2].quotaTrace.cum5hPct, 60);
    assert.equal(oldEnriched.steps[2].quotaTrace.cumWeeklyPct, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
