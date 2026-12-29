import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createFakeClock,
  createMonitorDom,
  dispatchPointer,
  loadMonitorAppModule,
} from './dom-harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MONITOR_DIR = dirname(__dirname);

function makeStep(turnNum, overrides = {}) {
  const totalContext = overrides.totalContext ?? 10_000 * turnNum;
  const cacheReadTokens = overrides.cacheReadTokens ?? Math.round(totalContext * 0.8);
  const freshTokens = overrides.freshTokens ?? totalContext - cacheReadTokens;
  const cacheHitPct =
    overrides.cacheHitPct ??
    (totalContext > 0 ? Number(((cacheReadTokens / totalContext) * 100).toFixed(1)) : 0);
  return {
    turnNum,
    createdAt: overrides.createdAt ?? `2026-12-01T09:${String(Math.min(59, turnNum)).padStart(2, '0')}:00Z`,
    totalContext,
    cacheReadTokens,
    freshTokens,
    outputTokens: overrides.outputTokens ?? 250,
    cacheHitPct,
    delta: overrides.delta ?? (turnNum === 1 ? totalContext : 10_000),
    compacted: Boolean(overrides.compacted),
    manualCompact: Boolean(overrides.manualCompact),
    model: overrides.model ?? 'claude-sonnet-4-5',
    modelLabel: overrides.modelLabel ?? 'Claude Sonnet 4.5',
    modelSwitched: Boolean(overrides.modelSwitched),
    prevModelLabel: overrides.prevModelLabel ?? '',
    mediaCount: overrides.mediaCount ?? 0,
    mediaTypes: overrides.mediaTypes ?? [],
    toolsCount: overrides.toolsCount ?? 0,
    tools: overrides.tools ?? [],
    toolReturnsCount: overrides.toolReturnsCount ?? 0,
    incomingBytes: overrides.incomingBytes ?? 0,
    heavyReturns: overrides.heavyReturns ?? [],
    ...(overrides.categoryDeltas ? { categoryDeltas: overrides.categoryDeltas } : {}),
    ...(overrides.categoryBreakdown ? { categoryBreakdown: overrides.categoryBreakdown } : {}),
  };
}

function makeSnapshot(overrides = {}) {
  const steps = overrides.steps ?? [makeStep(1), makeStep(2)];
  const latest = overrides.latest ?? steps[steps.length - 1];
  const contextWindow = overrides.contextWindow ?? 200_000;
  const currentContext = overrides.currentContext ?? latest.totalContext;
  const totalCache = steps.reduce((acc, s) => acc + s.cacheReadTokens, 0);
  const totalFresh = steps.reduce((acc, s) => acc + s.freshTokens, 0);
  const totalInput = totalCache + totalFresh;
  const totalOutput = steps.reduce((acc, s) => acc + s.outputTokens, 0);
  const totalMedia = steps.reduce((acc, s) => acc + (s.mediaCount || 0), 0);
  const mediaSteps = steps.filter((s) => (s.mediaCount || 0) > 0).length;
  const toolCalls = steps.reduce((acc, s) => acc + (s.toolsCount || 0), 0);
  const toolReturns = steps.reduce((acc, s) => acc + (s.toolReturnsCount || 0), 0);
  const { totals: totalsOverrides, subagents = null, ...restOverrides } = overrides;

  return {
    hasData: true,
    pluginVersion: '1.2.0',
    conversationId: 'conv-calm-1111-2222-333333333333',
    title: 'Calm Summary Test',
    model: latest.model,
    modelLabel: latest.modelLabel,
    modelFamily: 'claude',
    contextWindow,
    currentContext,
    remainingTokens: Math.max(0, contextWindow - currentContext),
    fillPct: Number(((currentContext / contextWindow) * 100).toFixed(1)),
    avgStepDelta: 10_000,
    estStepsLeft: 18,
    compactions: steps.filter((s) => s.compacted).length,
    userTurns: 1,
    modelSteps: steps.length,
    subagents,
    ...restOverrides,
    latest,
    steps,
    totals: {
      cacheRead: totalCache,
      freshInput: totalFresh,
      output: totalOutput,
      sessionCacheHitPct: totalInput > 0 ? Number(((totalCache / totalInput) * 100).toFixed(1)) : 0,
      warmCacheHitPct: steps.length > 1 ? 82.4 : null,
      mediaItems: totalMedia,
      mediaSteps,
      toolCalls,
      toolReturns,
      ...(totalsOverrides || {}),
    },
  };
}

function setupSummary(options = {}) {
  const clock = createFakeClock(options.startMs ?? Date.parse('2026-12-01T10:05:00Z'));
  const dom = createMonitorDom({
    width: options.width ?? 360,
    height: options.height ?? 640,
    measureRect: (el) => {
      if (el.id === 'cm-tooltip') {
        if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
        const rows = (el.innerHTML.match(/tt-row|tt-note/g) || []).length;
        return { left: 0, top: 0, width: 220, height: 50 + rows * 18 };
      }
      if (el.id === 'ctx-limit') return { left: 100, top: 90, width: 120, height: 18 };
      if (el.id === 'fast-memory-trigger') return { left: 20, top: 180, width: 140, height: 22 };
      if (el.id === 'stat-media-wrap') return { left: 180, top: 230, width: 70, height: 16 };
      if (el.id === 'stat-helpers-wrap') return { left: 250, top: 230, width: 90, height: 16 };
      return { left: 20, top: 20, width: 60, height: 20 };
    },
  });

  const { api, uiUtils, calmSummary } = loadMonitorAppModule({
    window: dom.window,
    document: dom.document,
    disableAutoBoot: true,
    globals: {
      MutationObserver: dom.MutationObserver,
    },
  });

  const app = api.createMonitorApp({
    window: dom.window,
    document: dom.document,
    getComputedStyle: () => ({ color: 'rgb(247, 247, 248)' }),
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

  return { app, api, uiUtils, calmSummary, clock, dom };
}

test('ui-utils exports unified formatting, escaping, and scale utilities', () => {
  const { app, uiUtils } = setupSummary();
  try {
    assert.equal(uiUtils.fmtGuideTokens(0), '0');
    assert.equal(uiUtils.fmtGuideTokens(999), '999');
    assert.equal(uiUtils.fmtGuideTokens(1500), '1.50k');
    assert.equal(uiUtils.fmtGuideTokens(2000), '2k');
    assert.equal(uiUtils.fmtGuideTokens(12_340), '12.3k');
    assert.equal(uiUtils.fmtGuideTokens(1_250_000), '1.25M');
    assert.equal(uiUtils.fmtGuideTokens(NaN), '0');
    assert.equal(uiUtils.fmtGuideTokens(-50), '0');

    assert.equal(uiUtils.fmtExact(12345.6), (12346).toLocaleString());
    assert.equal(uiUtils.fmtExact(null), '0');

    assert.equal(uiUtils.fmtSignedTokens(0), '0');
    assert.equal(uiUtils.fmtSignedTokens(2500), '+2.50k');
    assert.equal(uiUtils.fmtSignedTokens(-2500), '-2.50k');
    assert.equal(uiUtils.fmtSignedExact(0), '0');
    assert.equal(uiUtils.fmtSignedExact(-42), '-42');

    assert.equal(uiUtils.fmtBytes(-10), '0 B');
    assert.equal(uiUtils.fmtBytes(512), '512 B');
    assert.equal(uiUtils.fmtBytes(1536), '1.5 KB');
    assert.equal(uiUtils.fmtBytes(15 * 1024), '15 KB');
    assert.equal(uiUtils.fmtBytes(2.5 * 1024 * 1024), '2.5 MB');

    assert.equal(uiUtils.fmtDuration(-5), '00:00');
    assert.equal(uiUtils.fmtDuration(65), '01:05');
    assert.equal(uiUtils.fmtDuration(3665), '1h 01m');
    assert.equal(uiUtils.fmtClock('invalid'), '');
    assert.ok(uiUtils.fmtClock('2026-12-01T09:05:00Z').length > 0);

    assert.equal(uiUtils.esc(`<a href="x" data-x='y'>&`), '&lt;a href=&quot;x&quot; data-x=&#39;y&#39;&gt;&amp;');
    assert.equal(uiUtils.esc(null), '');

    assert.equal(uiUtils.niceScaleMax(0), 1);
    assert.equal(uiUtils.niceScaleMax(230), 250);
    assert.equal(uiUtils.niceScaleMax(900), 1000);
  } finally {
    app.destroy();
  }
});

test('unified summary card renders Chat space, C4 full-window anchor, status tiers, and footer helpers', () => {
  const { app, calmSummary, dom } = setupSummary();
  try {
    const doc = dom.document;
    const statusPill = doc.getElementById('ctx-status-pill');
    const ctxBar = doc.getElementById('ctx-bar');

    // < 45% without learned heads-up (even past starter 160k) -> Plenty of room
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(1, { totalContext: 200_000, delta: 10_000 })],
      compactionGuide: { observedCompactTokens: null, sampleCount: 0, heavyAt: 160_000, heavyBasis: 'starter_default', scanState: 'ready' },
    }));
    assert.equal(statusPill.textContent, 'Plenty of room');
    assert.equal(statusPill.className, 'status-pill ok');
    assert.equal(ctxBar.style.width, '20%');
    assert.equal(ctxBar.className, 'bar-fill');

    // < 45% with learned heavyAt crossed -> Getting close to compact + warn bar while width stays anchored to 1.00M (C4)
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(1, { totalContext: 268_000, delta: 14_800 })],
      compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, heavyBasis: 'learned', scanState: 'ready' },
      estStepsLeft: 1,
      compactions: 1,
      userTurns: 1,
      modelSteps: 1,
      subagents: { count: 1, totalInput: 5_400, output: 120, steps: 2, cacheHitPct: 80, items: [] },
    }));
    assert.equal(doc.getElementById('ctx-current').textContent, '268k');
    assert.equal(doc.getElementById('ctx-limit').textContent, '/ 1.00M full window');
    assert.equal(doc.getElementById('space-delta').textContent, '+14.8k added');
    assert.equal(statusPill.textContent, 'Getting close to compact');
    assert.equal(statusPill.className, 'status-pill warn');
    assert.equal(ctxBar.style.width, '26.8%');
    assert.equal(ctxBar.className, 'bar-fill warn');
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('732k left before full window'));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('~1 reply'));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('1 compact'));
    assert.equal(doc.getElementById('ctx-window-pct').textContent, '26.8% of window');
    assert.equal(doc.getElementById('stat-turns').textContent, '1 turn · 1 reply');
    assert.equal(doc.getElementById('stat-output').textContent, '250 output');
    assert.equal(doc.getElementById('stat-helpers-wrap').textContent, '1 helper · 5.40k');

    // Negative sub.count is guarded in both footer wrap and helpers tooltip
    const negSnap = makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(1, { totalContext: 50_000 })],
      subagents: { count: -1, totalInput: 5_000, output: 100, steps: 1, cacheHitPct: 50, items: [] },
    });
    app.render(negSnap);
    assert.equal(doc.getElementById('stat-helpers-wrap').classList.contains('hidden'), true);
    assert.equal(doc.getElementById('stat-helpers-wrap').textContent, '');
    assert.equal(calmSummary.buildHelpersTooltip(negSnap), '');

    // >= 80% overrides hasLearnedHeadsUp -> Nearly full
    assert.deepEqual({ ...calmSummary.resolveCtxStatus(82, true) }, { label: 'Nearly full', cls: 'error' });
    assert.deepEqual({ ...calmSummary.resolveCtxStatus(26.8, true) }, { label: 'Getting close to compact', cls: 'warn' });

    // 45%..69.9% -> Past halfway (bar turns warn at >= 60%)
    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(1, { totalContext: 120_000, delta: -4_000 })],
      estStepsLeft: 501,
      compactions: 2,
      userTurns: 3,
      modelSteps: 4,
    }));
    assert.equal(statusPill.textContent, 'Past halfway');
    assert.equal(statusPill.className, 'status-pill ok');
    assert.equal(ctxBar.className, 'bar-fill warn');
    assert.equal(doc.getElementById('space-delta').textContent, '-4k');
    assert.equal(doc.getElementById('ctx-headroom').textContent.includes('~501'), false);
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('2 compacts'));
    assert.equal(doc.getElementById('stat-turns').textContent, '3 turns · 4 replies');

    // 70%..79.9% -> Getting full
    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(1, { totalContext: 144_000, delta: 0 })],
      estStepsLeft: 0,
    }));
    assert.equal(statusPill.textContent, 'Getting full');
    assert.equal(statusPill.className, 'status-pill warn');
    assert.equal(doc.getElementById('space-delta').textContent, 'No change');
    assert.equal(doc.getElementById('ctx-headroom').textContent.includes('~0'), false);

    // >= 80% -> Nearly full (error red) + compacted delta (shrinking vs non-shrinking)
    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(1, { totalContext: 164_000, compacted: true, delta: -80_000 })],
    }));
    assert.equal(statusPill.textContent, 'Nearly full');
    assert.equal(statusPill.className, 'status-pill error');
    assert.equal(ctxBar.className, 'bar-fill error');
    assert.equal(doc.getElementById('space-delta').textContent, 'Shrank by 80k');
    assert.deepEqual(
      { ...calmSummary.formatStepDelta({ turnNum: 2, compacted: true, delta: -80_000 }) },
      { text: 'Shrank after compact', cls: 'step-delta compact' }
    );

    // Compacted with delta >= 0 avoids contradictory "Shrank" copy
    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [
        makeStep(1, { totalContext: 10_000 }),
        makeStep(2, { totalContext: 15_000, compacted: true, delta: 5_000 }),
      ],
    }));
    assert.equal(doc.getElementById('space-delta').textContent, 'Compacted');
    assert.deepEqual(
      { ...calmSummary.formatStepDelta({ turnNum: 2, compacted: true, delta: 5_000 }) },
      { text: 'Compacted', cls: 'step-delta compact' }
    );
    assert.deepEqual(
      { ...calmSummary.formatStepDelta({ turnNum: 2, compacted: true, delta: 0 }) },
      { text: 'Compacted', cls: 'step-delta compact' }
    );
  } finally {
    app.destroy();
  }
});

test('Fast memory renders Turn 1, missing createdAt, Claude/OpenAI/Gemini/unknown warmth & sloped bars, and reuse lines', () => {
  const { app, clock, dom } = setupSummary({ startMs: Date.parse('2026-12-01T10:05:00Z') });
  try {
    const doc = dom.document;
    const pillEl = doc.getElementById('memory-status-pill');
    const clockEl = doc.getElementById('memory-clock');
    const barEl = doc.getElementById('memory-bar');
    const reuseEl = doc.getElementById('memory-reuse-line');

    // Missing createdAt
    app.renderFreshness();
    assert.equal(pillEl.textContent, '—');
    assert.equal(clockEl.textContent, '—');
    assert.equal(barEl.style.width, '0%');

    const baseIso = '2026-12-01T10:00:00Z';
    const check = (family, model, elapsedSec, stepOverrides = {}, snapOverrides = {}) => {
      clock.setTime(Date.parse(baseIso) + elapsedSec * 1000);
      app.render(makeSnapshot({
        model,
        modelFamily: family,
        modelSteps: snapOverrides.modelSteps ?? 2,
        steps: [makeStep(1, { createdAt: baseIso, model, ...stepOverrides })],
        ...snapOverrides,
      }));
    };

    // Turn 1 with 0 cacheReadTokens -> First reply
    check('claude', 'claude-sonnet-4-5', 10, { cacheReadTokens: 0, cacheHitPct: 0 }, { modelSteps: 1 });
    assert.equal(pillEl.textContent, 'First reply');
    assert.equal(pillEl.className, 'status-pill cold');
    assert.equal(clockEl.textContent, '00:10 ago');
    assert.equal(barEl.style.width, '0%');
    assert.equal(reuseEl.textContent, 'Starting fresh · memory warms up on reply 2');

    // Claude: Warm (>60s left), Cooling down (<=60s left), Cooled off
    check('claude', 'claude-sonnet-4-5', 30, { cacheHitPct: 85 });
    assert.equal(pillEl.textContent, 'Warm · 04:30 left');
    assert.equal(pillEl.className, 'status-pill ok');
    assert.equal(clockEl.textContent, '00:30 ago');
    assert.equal(barEl.style.width, '90.0%');
    assert.equal(reuseEl.textContent, 'Reusing 85% of memory');

    check(undefined, 'claude-opus-4', 260, { cacheHitPct: 45 });
    assert.equal(pillEl.textContent, 'Cooling down · 00:40 left');
    assert.equal(pillEl.className, 'status-pill warn');
    assert.equal(barEl.className, 'memory-fill warn');
    assert.equal(reuseEl.textContent, 'Reusing 45% · partially fresh');

    check('claude', 'claude-sonnet-4-5', 310, { cacheHitPct: 10 });
    assert.equal(pillEl.textContent, 'Cooled off');
    assert.equal(pillEl.className, 'status-pill cold');
    assert.equal(clockEl.textContent, '05:10 ago');
    assert.equal(barEl.style.width, '0%');
    assert.equal(reuseEl.textContent, 'Reused 10% · rebuilding fresh');

    // OpenAI: Warm (<300s), Cooling down sloped (300..599s), Cooled off (>=600s)
    check('openai', 'gpt-5-codex', 60);
    assert.equal(pillEl.textContent, 'Warm');
    assert.equal(barEl.style.width, '94.0%');
    check('openai', 'gpt-5-codex', 450);
    assert.equal(pillEl.textContent, 'Cooling down');
    assert.equal(barEl.style.width, '39.0%');
    check('openai', 'gpt-5-codex', 700);
    assert.equal(pillEl.textContent, 'Cooled off');
    assert.equal(barEl.style.width, '0%');

    // Gemini: Warm (<300s), Cooling down sloped (300..1799s), Cooled off (>=1800s)
    check('gemini', 'gemini-3-pro', 150);
    assert.equal(pillEl.textContent, 'Warm');
    assert.equal(barEl.style.width, '90.0%');
    check('gemini', 'gemini-3-pro', 299);
    assert.equal(pillEl.textContent, 'Warm');
    assert.equal(pillEl.className, 'status-pill ok');
    check('gemini', 'gemini-3-pro', 300);
    assert.equal(pillEl.textContent, 'Cooling down');
    assert.equal(pillEl.className, 'status-pill warn');
    check(undefined, 'gemini-3-pro', 1050);
    assert.equal(pillEl.textContent, 'Cooling down');
    assert.equal(barEl.style.width, '43.0%');
    check('gemini', 'gemini-3-pro', 1799);
    assert.equal(pillEl.textContent, 'Cooling down');
    assert.equal(pillEl.className, 'status-pill warn');
    check('gemini', 'gemini-3-pro', 1800);
    assert.equal(pillEl.textContent, 'Cooled off');
    assert.equal(pillEl.className, 'status-pill cold');
    assert.equal(barEl.style.width, '0%');
    check('gemini', 'gemini-3-pro', 2000);
    assert.equal(pillEl.textContent, 'Cooled off');
    assert.equal(barEl.style.width, '0%');

    // Generic / unknown + negative elapsed clamp
    check('unknown', 'custom-model', -15);
    assert.equal(pillEl.textContent, 'Warm');
    assert.equal(clockEl.textContent, '00:00 ago');
    assert.equal(barEl.style.width, '75%');
    check('unknown', 'custom-model', 400);
    assert.equal(pillEl.textContent, 'Cooled off');
    assert.equal(barEl.style.width, '0%');
  } finally {
    app.destroy();
  }
});

test('plain-English tooltips render all EXPERIENCE.md triggers and copy cleanly', () => {
  const { app, dom } = setupSummary();
  try {
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');

    app.render(makeSnapshot({
      avgStepDelta: 12_500,
      steps: [
        makeStep(1),
        makeStep(2, {
          delta: -22_000,
          compacted: true,
          manualCompact: true,
          modelSwitched: true,
          prevModelLabel: 'Gemini 3.1 Pro',
          mediaCount: 2,
          mediaTypes: ['image/png', 'image/jpeg'],
          toolsCount: 5,
          tools: ['read_file', 'grep_search', 'run_command'],
          toolReturnsCount: 3,
        }),
        makeStep(3, {
          delta: 22_000,
          incomingBytes: 32_768,
          heavyReturns: [
            { tool: '3 parallel actions', bytes: 20_480, ambiguous: true, candidates: ['read_file', 'grep_search'] },
            { tool: 'run_command', bytes: 12_288, ambiguous: false },
          ],
        }),
      ],
      subagents: {
        count: 8,
        truncated: true,
        totalInput: 45_000,
        output: 1200,
        steps: 9,
        cacheHitPct: 75.5,
        items: [
          { id: 'sub-1', role: 'Helper 1', steps: 2, totalInput: 6000, cacheHitPct: 80 },
          { id: 'sub-2', role: 'Blocked Helper', unreadable: true, errorCode: 'EACCES', steps: 0 },
          ...Array.from({ length: 5 }, (_, i) => ({
            id: `sub-${i + 3}`,
            role: `Helper ${i + 3}`,
            steps: i === 4 ? 0 : 1,
            totalInput: 4000,
            cacheHitPct: 70,
            modelLabel: 'Claude Sonnet',
          })),
        ],
      },
    }));

    // ctx-limit tooltip
    dispatchPointer(doc.getElementById('ctx-limit'), 'pointerover', { clientX: 120, clientY: 95 });
    assert.ok(tip.innerHTML.includes('Full model window'));
    assert.ok(tip.innerHTML.includes('Currently used'));
    assert.ok(tip.innerHTML.includes('Space remaining'));
    assert.ok(tip.innerHTML.includes('Recent pace'));
    assert.ok(tip.innerHTML.includes('+12,500/reply'));

    // fast-memory tooltip
    dispatchPointer(doc.getElementById('fast-memory-trigger'), 'pointerover', { clientX: 60, clientY: 185 });
    assert.ok(tip.innerHTML.includes('Fast memory'));
    assert.ok(tip.innerHTML.includes('This reply reused'));
    assert.ok(tip.innerHTML.includes('Whole chat reused'));
    assert.ok(tip.innerHTML.includes('Since reply 2'));

    // media-summary tooltip
    dispatchPointer(doc.getElementById('stat-media-wrap'), 'pointerover', { clientX: 200, clientY: 235 });
    assert.ok(tip.innerHTML.includes('Images &amp; tool signals'));
    assert.ok(tip.innerHTML.includes('Replies with media'));
    assert.ok(tip.innerHTML.includes('Actions / results'));

    // helpers tooltip (truncated, unreadable, 6-row cap)
    const helpersBtn = doc.getElementById('stat-helpers-wrap');
    assert.equal(helpersBtn.textContent, '8+ helpers · 45k');
    dispatchPointer(helpersBtn, 'pointerover', { clientX: 260, clientY: 235 });
    assert.ok(tip.innerHTML.includes('Helpers (8+)'));
    assert.ok(tip.innerHTML.includes('Combined reuse / replies'));
    assert.ok(tip.innerHTML.includes('Unreadable (EACCES)'));
    assert.ok(tip.innerHTML.includes('+1 more helper'));
    assert.ok(tip.innerHTML.includes('excluded from helper totals'));
    assert.ok(tip.innerHTML.includes('Stopped at 8 helper cap'));

    // Reply row plain-English chips & tooltips (expand collapsed-by-default Recent replies)
    doc.getElementById('replies-toggle').dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    const row2 = doc.querySelector('.step-row[data-turn="2"]');
    assert.ok(row2.innerHTML.includes('Shrank after compact'));
    assert.ok(row2.innerHTML.includes('Manual /compact'));
    assert.ok(row2.innerHTML.includes('2 images'));
    assert.ok(row2.innerHTML.includes('3 results'));
    assert.ok(row2.textContent.includes('reused ('));
    assert.ok(row2.textContent.includes('new ·'));
    assert.ok(row2.textContent.includes('reply'));
    assert.ok(row2.querySelector('.hit-badge').textContent.includes('5h '));
    assert.ok(row2.querySelector('.hit-badge').textContent.includes('Weekly '));

    dispatchPointer(row2.querySelector('.hit-badge'), 'pointerover', { clientX: 250, clientY: 500 });
    assert.ok(tip.innerHTML.includes('Reply #2 Quota Impact'));
    assert.ok(tip.innerHTML.includes('Chat total through #2'));

    // Verify 1-decimal 5h and 2-decimal Weekly precision so adjacent warm replies visibly step
    const { calmSummary } = loadMonitorAppModule({
      window: dom.window,
      document: dom.document,
      disableAutoBoot: true,
    });
    const b1 = calmSummary.formatHitBadge({
      cacheHitPct: 99,
      totalContext: 308_000,
      quotaTrace: { step5hPct: 0.21, stepWeeklyPct: 0.04, cum5hPct: 16.3, cumWeeklyPct: 4.97, rem5hPct: 95.21, remWeeklyPct: null },
    });
    const b2 = calmSummary.formatHitBadge({
      cacheHitPct: 99,
      totalContext: 309_000,
      quotaTrace: { step5hPct: 0.21, stepWeeklyPct: 0.04, cum5hPct: 16.52, cumWeeklyPct: 5.0, rem5hPct: 95.0, remWeeklyPct: null },
    });
    assert.equal(b1.text, '5h 95.2% · Weekly -4.97%');
    assert.equal(b2.text, '5h 95.0% · Weekly -5.00%');
    assert.equal(b2.cls, 'hit-badge ok');
    assert.equal(b2.fiveHTier, 'ok');
    assert.equal(b2.weeklyTier, 'ok');

    // Verify Account Quota 4-tier color coding (>60 ok green, 31-60 mid yellow, 16-30 warn orange, <=15 error red)
    const bMixed = calmSummary.formatHitBadge({
      cacheHitPct: 99,
      totalContext: 300_000,
      quotaTrace: { step5hPct: 0.2, stepWeeklyPct: 0.04, cum5hPct: 10, cumWeeklyPct: 90, rem5hPct: 95, remWeeklyPct: 10 },
    });
    assert.equal(bMixed.fiveHTier, 'ok');
    assert.equal(bMixed.weeklyTier, 'error');
    assert.equal(bMixed.cls, 'hit-badge error is-mixed');
    assert.ok(bMixed.html.includes('class="hit-seg is-ok"'));
    assert.ok(bMixed.html.includes('class="hit-seg is-error"'));

    const bMidWarn = calmSummary.formatHitBadge({
      cacheHitPct: 99,
      totalContext: 300_000,
      quotaTrace: { step5hPct: 0.2, stepWeeklyPct: 0.04, cum5hPct: 50, cumWeeklyPct: 75, rem5hPct: 45, remWeeklyPct: 22 },
    });
    assert.equal(bMidWarn.fiveHTier, 'mid');
    assert.equal(bMidWarn.weeklyTier, 'warn');
    assert.equal(bMidWarn.cls, 'hit-badge warn is-mixed');

    dispatchPointer(doc.querySelector('[data-tt="media"][data-turn="2"]'), 'pointerover', { clientX: 50, clientY: 500 });
    assert.ok(tip.innerHTML.includes('Reply #2 Media'));

    dispatchPointer(doc.querySelector('[data-tt="tools-more"][data-turn="2"]'), 'pointerover', { clientX: 220, clientY: 500 });
    assert.ok(tip.innerHTML.includes('Reply #2 Actions'));
    assert.ok(tip.innerHTML.includes('(+2 more)'));

    dispatchPointer(doc.querySelector('[data-tt="payload"][data-turn="3"][data-tt-idx="1"]'), 'pointerover', { clientX: 150, clientY: 500 });
    assert.ok(tip.innerHTML.includes('Reply #3 Large Results'));
    assert.ok(tip.innerHTML.includes('Candidate actions: read_file, grep_search'));
  } finally {
    app.destroy();
  }
});

test('DESIGN.md tokens & responsive @container pane rules hold with zero color-mix() or retired v1.2.0 tokens', () => {
  const css = readFileSync(join(MONITOR_DIR, 'styles.css'), 'utf8');
  const html = readFileSync(join(MONITOR_DIR, 'index.html'), 'utf8');

  // Zero retired tokens or color-mix()
  assert.equal(css.includes('color-mix('), false, 'styles.css must not use color-mix()');
  for (const retired of ['--cm-cached', '--cm-fresh:', '--cm-warn', '--cm-danger', '--cm-track', 'Active Context', 'Last Step Cache', 'Session Cache', 'Cache Window', '5m TTL', 'Recent Model Steps']) {
    assert.equal(css.includes(retired), false, `styles.css contains retired token/copy: ${retired}`);
  }
  for (const retiredHtml of ['Active Context', 'Last Step Cache', 'Session Cache', 'Cache Window', '5m TTL', 'Recent Model Steps', 'stat-subagents-wrap', 'Context &amp; Cache Trend', 'Fresh (Uncached)']) {
    assert.equal(html.includes(retiredHtml), false, `index.html contains retired v1.2.0 copy/ID: ${retiredHtml}`);
  }

  // Host CSS variable fallbacks retained
  for (const hostVar of [
    'var(--background, #f7f7f8)',
    'var(--card, #ffffff)',
    'var(--foreground, #1d1f21)',
    'var(--muted-foreground, #57606a)',
    'var(--border, #d8dde3)',
    'var(--primary, #1d4ed8)',
    'var(--font-family,',
    'var(--editor-font-family,',
    'var(--background, #131519)',
    'var(--card, #1c1e24)',
    'var(--foreground, #e8eaed)',
    'var(--muted-foreground, #9aa3ad)',
    'var(--border, #323640)',
    'var(--primary, #60a5fa)',
  ]) {
    assert.ok(css.includes(hostVar), `missing host CSS variable fallback: ${hostVar}`);
  }

  // DESIGN.md light & dark semantic tokens
  for (const token of [
    '--cm-reused: #248d42',
    '--cm-reused-text: #15692d',
    '--cm-reused-tint: #eaf7ee',
    '--cm-fresh-input: #3174ec',
    '--cm-fresh-input-text: #1d4ed8',
    '--cm-fresh-input-tint: #edf4ff',
    '--cm-guide-heavy: #c26905',
    '--cm-guide-heavy-text: #854106',
    '--cm-guide-heavy-bg: #fef6e7',
    '--cm-guide-compact: #d94848',
    '--cm-guide-compact-text: #b22222',
    '--cm-guide-compact-bg: #fdf0ef',
    '--cm-status-error: #dc2626',
    '--cm-status-error-text: #b91c1c',
    '--cm-status-error-bg: #fef2f2',
    '--cm-reused: #4ade80',
    '--cm-reused-text: #5ce68d',
    '--cm-reused-tint: #182b22',
    '--cm-fresh-input: #60a5fa',
    '--cm-fresh-input-text: #7ab8fc',
    '--cm-fresh-input-tint: #1a2738',
    '--cm-guide-heavy: #f59e0b',
    '--cm-guide-heavy-text: #fbbf24',
    '--cm-guide-heavy-bg: #2d2312',
    '--cm-guide-compact: #fb716c',
    '--cm-guide-compact-text: #ff8a85',
    '--cm-guide-compact-bg: #311d1e',
    '--cm-status-error: #f87171',
    '--cm-status-error-text: #fca5a5',
    '--cm-status-error-bg: #311b1d',
  ]) {
    assert.ok(css.includes(token), `missing DESIGN.md token: ${token}`);
  }

  assert.match(css, /\.empty-card\.is-error\s*\{/);
  assert.match(css, /@container\s+pane\s*\(max-width:\s*329px\)/);
  assert.match(css, /@container\s+pane\s*\(min-width:\s*330px\)\s*and\s*\(max-width:\s*419px\)/);
  assert.match(css, /@container\s+pane\s*\(min-width:\s*420px\)/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});

test('summary card handles >100% single-step window overshoot cleanly with clamped bar and honest copy', () => {
  const { app, calmSummary, dom } = setupSummary();
  try {
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');
    app.render(makeSnapshot({
      model: 'gemini-4-neon-high',
      modelLabel: 'Gemini 4 Neon High',
      modelFamily: 'gemini',
      contextWindow: 512_000,
      currentContext: 592_000,
      remainingTokens: 0,
      fillPct: 115.6,
      compactions: 1,
      steps: [makeStep(1, { totalContext: 592_000, model: 'gemini-4-neon-high' })],
    }));

    assert.equal(doc.getElementById('ctx-bar').style.width, '100%');
    assert.equal(doc.getElementById('ctx-bar').className, 'bar-fill error');
    assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Over window');
    assert.equal(doc.getElementById('ctx-status-pill').className, 'status-pill error');
    assert.equal(doc.getElementById('ctx-window-pct').textContent, '115.6% of window');
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('Over by 80k'));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('auto-compact likely next'));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('1 compact'));

    dispatchPointer(doc.getElementById('ctx-limit'), 'pointerover', { clientX: 120, clientY: 90 });
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('Over window by'));
    assert.ok(tip.innerHTML.includes('+80,000'));

    // Exact status boundaries & non-finite guard
    assert.deepEqual({ ...calmSummary.resolveCtxStatus(100) }, { label: 'Nearly full', cls: 'error' });
    assert.deepEqual({ ...calmSummary.resolveCtxStatus(100.1) }, { label: 'Over window', cls: 'error' });
    assert.deepEqual({ ...calmSummary.resolveCtxStatus(Infinity) }, { label: 'Plenty of room', cls: 'ok' });

    // Overshoot + active pendingCompaction switches headroom copy to compacted · updates next reply
    app.render(makeSnapshot({
      model: 'gemini-4-neon-high',
      modelLabel: 'Gemini 4 Neon High',
      modelFamily: 'gemini',
      contextWindow: 512_000,
      currentContext: 592_000,
      remainingTokens: 0,
      fillPct: 115.6,
      pendingCompaction: { preTokens: 592_000, summaryTokens: 5_000, manualCompact: false },
      steps: [makeStep(1, { totalContext: 592_000, model: 'gemini-4-neon-high' })],
    }));
    assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Over window');
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('Over by 80k'));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('compacted · updates next reply'));

    // Array pendingCompaction is treated as inactive
    app.render(makeSnapshot({
      model: 'gemini-4-neon-high',
      modelLabel: 'Gemini 4 Neon High',
      modelFamily: 'gemini',
      contextWindow: 512_000,
      currentContext: 592_000,
      remainingTokens: 0,
      fillPct: 115.6,
      pendingCompaction: [],
      steps: [makeStep(1, { totalContext: 592_000, model: 'gemini-4-neon-high' })],
    }));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('auto-compact likely next'));

    // Non-finite fillPct / currentContext / avgStepDelta never leak Infinity or NaN
    const infSnap = makeSnapshot({
      model: 'gemini-4-neon-high',
      contextWindow: 512_000,
      currentContext: Infinity,
      remainingTokens: 0,
      fillPct: Infinity,
      avgStepDelta: Infinity,
      steps: [makeStep(1, { totalContext: 50_000, model: 'gemini-4-neon-high' })],
    });
    app.render(infSnap);
    assert.equal(doc.getElementById('ctx-window-pct').textContent, '0.0% of window');
    assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Plenty of room');
    assert.equal(doc.getElementById('ctx-headroom').textContent.includes('Infinity'), false);
    const ttHtml = calmSummary.buildCtxLimitTooltip(infSnap);
    assert.equal(ttHtml.includes('Infinity'), false);
    assert.equal(ttHtml.includes('NaN'), false);
    assert.equal(ttHtml.includes('Over window by'), false);
    assert.equal(ttHtml.includes('Recent pace'), false);
  } finally {
    app.destroy();
  }
});

test('segmented Chat space bar supports hover-only tooltips, hover dimming, click-to-filter, and inline worker switcher', async () => {
  const { app, dom } = setupSummary();
  try {
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');
    const ctxBar = doc.getElementById('ctx-bar');
    const trackEl = doc.getElementById('ctx-bar-track');
    const workerStrip = doc.getElementById('worker-strip');
    const filterChip = doc.getElementById('steps-filter-chip');

    const helperId = 'bbbbbbbb-1111-2222-3333-444444444444';
    const baseSnap = makeSnapshot({
      model: 'gemini-4-neon-xhigh',
      modelLabel: 'Gemini 4 Neon X-High',
      modelFamily: 'gemini',
      contextWindow: 512_000,
      currentContext: 322_000,
      remainingTokens: 190_000,
      fillPct: 62.9,
      contextBreakdown: {
        totalTokens: 322_000,
        contextWindow: 512_000,
        basis: 'delta_attributed',
        segments: [
          {
            key: 'tool_results',
            label: 'Tool Results',
            tokens: 196_000,
            pctOfContext: 60.9,
            pctOfWindow: 38.3,
            count: 42,
            topContributors: [
              { label: 'read_file', tokens: 112_000 },
              { label: 'run_command', tokens: 58_000 },
            ],
          },
          { key: 'assistant', label: 'Assistant', tokens: 72_000, pctOfContext: 22.4, pctOfWindow: 14.1, count: 25 },
          { key: 'system_tools', label: 'System & Tools', tokens: 24_000, pctOfContext: 7.5, pctOfWindow: 4.7, count: 0 },
          { key: 'subagent', label: 'Subagent', tokens: 18_500, pctOfContext: 5.7, pctOfWindow: 3.6, count: 6 },
          { key: 'checkpoint', label: 'Checkpoint', tokens: 11_500, pctOfContext: 3.6, pctOfWindow: 2.2, count: 1 },
        ],
      },
      steps: [
        makeStep(1, {
          totalContext: 24_000,
          delta: 24_000,
          categoryDeltas: { system_tools: 24_000 },
          categoryBreakdown: { system_tools: 24_000 },
        }),
        makeStep(2, {
          totalContext: 180_000,
          delta: 156_000,
          categoryDeltas: { tool_results: 140_000, assistant: 16_000 },
          categoryBreakdown: { tool_results: 140_000, system_tools: 24_000, assistant: 16_000 },
        }),
        makeStep(3, {
          totalContext: 322_000,
          delta: 400,
          categoryDeltas: { assistant: 56_000, subagent: 18_500 },
          categoryBreakdown: { tool_results: 196_000, assistant: 72_000, system_tools: 24_000, subagent: 18_500, checkpoint: 11_500 },
        }),
      ],
      subagents: {
        count: 5,
        activeCount: 1,
        truncated: false,
        totalInput: 295_000,
        output: 14_200,
        steps: 24,
        cacheHitPct: 81.2,
        costUsd: 1.85,
        models: [
          {
            model: 'gemini-helium-medium',
            modelLabel: 'Gemini Helium Medium',
            shortLabel: 'Helium Med',
            count: 3,
            activeCount: 1,
            totalInput: 210_000,
            output: 10_000,
            steps: 16,
            cacheHitPct: 84.0,
            costUsd: 1.15,
            maxContext: 194_500,
            pctOfInput: 71.2,
            pctOfCost: 62.2,
          },
          {
            model: 'gemini-4-neon-high',
            modelLabel: 'Gemini 4 Neon High',
            shortLabel: 'Neon Hi',
            count: 2,
            activeCount: 0,
            totalInput: 85_000,
            output: 4_200,
            steps: 8,
            cacheHitPct: 74.5,
            costUsd: 0.70,
            maxContext: 112_000,
            pctOfInput: 28.8,
            pctOfCost: 37.8,
          },
        ],
        roles: [
          { role: 'Code Explorer', count: 3, activeCount: 1, models: ['Helium Med'], totalInput: 210_000, output: 10_000, costUsd: 1.15, maxContext: 194_500 },
          { role: 'Test Runner', count: 2, activeCount: 0, models: ['Neon Hi'], totalInput: 85_000, output: 4_200, costUsd: 0.70, maxContext: 112_000 },
        ],
        items: [
          {
            id: helperId,
            role: 'Code Explorer',
            isRunning: true,
            status: 'running',
            model: 'gemini-helium-medium',
            modelLabel: 'Gemini Helium Medium',
            shortModel: 'Helium Med',
            steps: 5,
            totalInput: 65_000,
            cacheHitPct: 84,
            output: 2_800,
            currentContext: 112_000,
            contextWindow: 512_000,
            fillPct: 21.9,
          },
          {
            id: 'cccccccc-1111-2222-3333-444444444444',
            role: 'Test Runner',
            model: 'gemini-4-neon-high',
            modelLabel: 'Gemini 4 Neon High',
            shortModel: 'Neon Hi',
            steps: 3,
            totalInput: 30_000,
            cacheHitPct: 76,
            output: 1_400,
            currentContext: 194_500,
            contextWindow: 512_000,
            fillPct: 38.0,
          },
          {
            id: 'dddddddd-1111-2222-3333-444444444444',
            role: 'Code Explorer',
            model: 'gemini-helium-medium',
            modelLabel: 'Gemini Helium Medium',
            shortModel: 'Helium Med',
            steps: 4,
            totalInput: 70_000,
            cacheHitPct: 85,
            output: 3_000,
            currentContext: 80_000,
            contextWindow: 512_000,
            fillPct: 15.6,
          },
          {
            id: 'eeeeeeee-1111-2222-3333-444444444444',
            role: 'Code Explorer',
            model: 'gemini-helium-medium',
            modelLabel: 'Gemini Helium Medium',
            shortModel: 'Helium Med',
            steps: 4,
            totalInput: 75_000,
            cacheHitPct: 82,
            output: 3_200,
            currentContext: 90_000,
            contextWindow: 512_000,
            fillPct: 17.6,
          },
          {
            id: 'ffffffff-1111-2222-3333-444444444444',
            role: 'Test Runner',
            model: 'gemini-4-neon-high',
            modelLabel: 'Gemini 4 Neon High',
            shortModel: 'Neon Hi',
            steps: 8,
            totalInput: 55_000,
            cacheHitPct: 72,
            output: 3_800,
            currentContext: 105_000,
            contextWindow: 512_000,
            fillPct: 20.5,
          },
        ],
      },
      speed: {
        latestTps: 215.9,
        avgTps: 295.2,
        latestTtftSec: 3.63,
        avgTtftSec: 5.8,
        validSpeedSteps: 135,
        totalCalls: 135,
        latestThinkingTokens: 41,
        latestResponseOutputTokens: 4363,
      },
      totals: { costUsd: 12.34 },
    });

    app.render(baseSnap);

    // Bar preserves width/className contract without clashing track border while rendering 5 segments
    assert.equal(ctxBar.style.width, '62.9%');
    assert.equal(ctxBar.className, 'bar-fill warn');
    assert.equal(ctxBar.getAttribute('data-segmented'), 'true');
    assert.equal(trackEl.hasAttribute('data-pressure'), false);
    assert.equal(ctxBar.children.length, 5);

    // Live speed micro-strip and tooltip render cleanly
    const speedStrip = doc.getElementById('speed-strip');
    assert.equal(speedStrip.classList.contains('hidden'), false);
    assert.ok(speedStrip.textContent.includes('215.9 tok/s'));
    assert.ok(speedStrip.textContent.includes('3.6s first'));
    assert.ok(speedStrip.textContent.includes('$12.34'));
    dispatchPointer(speedStrip, 'pointerover', { clientX: 80, clientY: 130 });
    assert.ok(tip.innerHTML.includes('Model speed'));
    assert.ok(tip.innerHTML.includes('295.2 tok/s'));
    assert.ok(tip.innerHTML.includes('135/135 steps'));

    // Swarm & Models bar renders model-split segments with hover dimming and tooltips
    const swarmSection = doc.getElementById('swarm-section');
    const swarmBar = doc.getElementById('swarm-model-bar');
    assert.equal(swarmSection.classList.contains('hidden'), false);
    assert.equal(doc.getElementById('swarm-active-pill').textContent, '1 active');
    assert.ok(doc.getElementById('swarm-meta').textContent.includes('5 workers'));
    assert.equal(swarmBar.children.length, 2);
    const heliumSeg = swarmBar.querySelector('[data-model-key="gemini-helium-medium"]');
    assert.ok(heliumSeg);
    dispatchPointer(heliumSeg, 'pointerover', { clientX: 110, clientY: 220 });
    assert.equal(swarmBar.getAttribute('data-has-hover'), 'true');
    assert.equal(heliumSeg.classList.contains('is-hovered'), true);
    assert.ok(tip.innerHTML.includes('Gemini Helium Medium'));
    assert.ok(tip.innerHTML.includes('62.2% of swarm cost'));
    dispatchPointer(heliumSeg, 'pointerout', { clientX: 0, clientY: 0, relatedTarget: doc.body });
    assert.equal(swarmBar.hasAttribute('data-has-hover'), false);

    // Swarm overview tooltip shows role breakdown
    dispatchPointer(doc.getElementById('swarm-trigger'), 'pointerover', { clientX: 70, clientY: 210 });
    assert.ok(tip.innerHTML.includes('Swarm &amp; Subagents (5)'));
    assert.ok(tip.innerHTML.includes('Code Explorer'));
    assert.ok(tip.innerHTML.includes('Test Runner'));

    const toolSeg = ctxBar.querySelector('[data-seg-key="tool_results"]');
    const assistSeg = ctxBar.querySelector('[data-seg-key="assistant"]');
    assert.ok(toolSeg);
    assert.ok(assistSeg);

    // Hovering a segment dims siblings via data-has-hover + .is-hovered and opens rich tooltip
    dispatchPointer(toolSeg, 'pointerover', { clientX: 90, clientY: 110 });
    assert.equal(ctxBar.getAttribute('data-has-hover'), 'true');
    assert.equal(toolSeg.classList.contains('is-hovered'), true);
    assert.equal(assistSeg.classList.contains('is-hovered'), false);
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('Tool Results'));
    assert.ok(tip.innerHTML.includes('60.9%'));
    assert.ok(tip.innerHTML.includes('38.3%'));
    assert.ok(tip.innerHTML.includes('read_file'));
    assert.ok(tip.innerHTML.includes('run_command'));

    // Re-render preserves segment DOM identity & hover state across polls
    app.render(baseSnap);
    assert.equal(ctxBar.querySelector('[data-seg-key="tool_results"]'), toolSeg);
    assert.equal(ctxBar.getAttribute('data-has-hover'), 'true');

    // Leaving segment clears hover dimming
    dispatchPointer(toolSeg, 'pointerout', { clientX: 0, clientY: 0, relatedTarget: doc.body });
    assert.equal(ctxBar.hasAttribute('data-has-hover'), false);
    assert.equal(toolSeg.classList.contains('is-hovered'), false);

    // Clicking Tool Results segment filters Recent replies and dims non-matching chart bars
    toolSeg.dispatchEvent(new dom.DomEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(ctxBar.getAttribute('data-has-filter'), 'true');
    assert.equal(toolSeg.classList.contains('is-selected'), true);
    assert.equal(toolSeg.getAttribute('aria-pressed'), 'true');
    assert.equal(filterChip.classList.contains('hidden'), false);
    assert.ok(filterChip.textContent.includes('Tool Results (1)'));
    assert.equal(doc.querySelectorAll('#steps-list .step-row').length, 1);
    assert.equal(doc.querySelector('#steps-list .step-row').dataset.turn, '2');
    assert.equal(doc.querySelector('.bar-col[data-turn="2"]').classList.contains('bar-cat-match'), true);
    assert.equal(doc.querySelector('.bar-col[data-turn="3"]').classList.contains('bar-cat-dim'), true);

    // Clicking filter chip clears category filter
    filterChip.dispatchEvent(new dom.DomEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(ctxBar.hasAttribute('data-has-filter'), false);
    assert.equal(filterChip.classList.contains('hidden'), true);
    assert.equal(doc.querySelectorAll('#steps-list .step-row').length, 3);
    assert.equal(doc.querySelector('.bar-col[data-turn="3"]').classList.contains('bar-cat-dim'), false);

    // Inline worker strip renders Main + W1..W4 + overflow picker toggle
    assert.equal(workerStrip.classList.contains('hidden'), false);
    const pills = workerStrip.querySelectorAll('.worker-pill');
    assert.equal(pills.length, 6);
    assert.equal(pills[0].textContent, 'Main 62.9%');
    assert.equal(pills[0].classList.contains('is-active'), true);
    assert.equal(pills[1].textContent, 'W1 22%');
    assert.ok(pills[1].querySelector('.worker-dot'));
    assert.equal(pills[2].textContent, 'W2 38%');
    assert.ok(pills[5].textContent.includes('+1 more'));

    // Overflow pill toggles expandable worker picker listing all 5 workers with model tags
    const picker = doc.getElementById('worker-picker');
    assert.equal(picker.classList.contains('hidden'), true);
    pills[5].dispatchEvent(new dom.DomEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(picker.classList.contains('hidden'), false);
    assert.equal(picker.querySelectorAll('.worker-picker-item').length, 5);
    assert.ok(picker.textContent.includes('Helium Med'));

    dispatchPointer(pills[1], 'pointerover', { clientX: 140, clientY: 95 });
    assert.ok(tip.innerHTML.includes('Code Explorer (W1)'));
    assert.ok(tip.innerHTML.includes('112k / 512k (21.9%)'));

    // Switching worker via mock sidecar fetch updates Chat space, shows Inspect banner, and Back to Main returns
    const workerSnap = makeSnapshot({
      conversationId: helperId,
      model: 'gemini-helium-medium',
      modelLabel: 'Gemini Helium Medium',
      modelFamily: 'gemini',
      contextWindow: 512_000,
      currentContext: 112_000,
      remainingTokens: 400_000,
      fillPct: 21.9,
      contextBreakdown: {
        totalTokens: 112_000,
        contextWindow: 512_000,
        basis: 'delta_attributed',
        segments: [
          { key: 'tool_results', label: 'Tool Results', tokens: 80_000, pctOfContext: 71.4, pctOfWindow: 15.6, count: 12 },
          { key: 'system_tools', label: 'System & Tools', tokens: 32_000, pctOfContext: 28.6, pctOfWindow: 6.3, count: 0 },
        ],
      },
      steps: [makeStep(1, { totalContext: 112_000, model: 'gemini-helium-medium', modelLabel: 'Gemini Helium Medium' })],
    });
    dom.window.sidecar = {
      conversationId: baseSnap.conversationId,
      fetch: async (url) => ({
        ok: true,
        status: 200,
        async json() {
          assert.ok(String(url).includes(helperId));
          return workerSnap;
        },
      }),
    };

    pills[1].dispatchEvent(new dom.DomEvent('click', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(doc.getElementById('ctx-current').textContent, '112k');
    assert.equal(workerStrip.querySelector('[data-agent-id="' + helperId + '"]').classList.contains('is-active'), true);
    assert.equal(picker.classList.contains('hidden'), true);
    assert.equal(doc.getElementById('inspect-banner').classList.contains('hidden'), false);
    assert.ok(doc.getElementById('inspect-banner-text').textContent.includes('Inspecting Code Explorer (W1)'));
    assert.equal(ctxBar.children.length, 2);

    // Clicking Back to Main returns immediately to main snapshot
    doc.getElementById('inspect-back-btn').dispatchEvent(new dom.DomEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(doc.getElementById('ctx-current').textContent, '322k');
    assert.equal(doc.getElementById('inspect-banner').classList.contains('hidden'), true);
    assert.equal(pills[0].classList.contains('is-active'), true);
    assert.equal(ctxBar.children.length, 5);

    // Unified Breakdown + Cache chart renders all 3 Settings styles (frost_rail, minimal_rail, prefix_cut) without separate tab toggle
    const chartLegend = doc.getElementById('chart-legend');
    const chartStage = doc.getElementById('chart-stage');
    const chartWrap = doc.getElementById('chart-wrap');
    assert.equal(doc.getElementById('chart-mode-toggle'), null);
    assert.equal(chartWrap.getAttribute('data-chart-style'), 'frost_rail');
    assert.equal(chartStage.classList.contains('has-cache-rail'), true);
    assert.equal(doc.getElementById('chart-rail-label').classList.contains('hidden'), false);
    assert.equal(doc.getElementById('chart-rail-bg').classList.contains('hidden'), false);
    assert.ok(chartLegend.innerHTML.includes('fresh-hatch'));
    assert.ok(chartLegend.innerHTML.includes('Rail:'));

    const bar3 = doc.querySelector('.bar-col[data-turn="3"]');
    assert.equal(bar3.querySelector('.seg-reused').style.display, 'none');
    assert.equal(bar3.querySelector('.seg-cat.seg-tool_results').style.display, '');
    assert.equal(bar3.querySelector('.bar-fresh-overlay').style.display, '');
    assert.equal(bar3.querySelector('.bar-cached-veil').style.display, 'none');
    assert.equal(bar3.querySelector('.bar-cache-rail').className, 'bar-cache-rail is-hit');
    dispatchPointer(bar3, 'pointerover', { clientX: 200, clientY: 320 });
    assert.ok(tip.innerHTML.includes('Tool Results'));
    assert.ok(tip.innerHTML.includes('60.9%'));
    assert.ok(tip.innerHTML.includes('Assistant'));
    assert.ok(tip.innerHTML.includes('22.4%'));

    // Minimal Rail style hides hatch overlay while keeping 3px cache rail + cold miss beacon
    const coldStep2 = makeStep(2, {
      totalContext: 180_000,
      cacheReadTokens: 18_000,
      freshTokens: 162_000,
      cacheHitPct: 10,
      delta: 156_000,
      categoryDeltas: { tool_results: 140_000, assistant: 16_000 },
      categoryBreakdown: { tool_results: 140_000, system_tools: 24_000, assistant: 16_000 },
    });
    app.render({
      ...baseSnap,
      budget: { config: { chartCacheStyle: 'minimal_rail' } },
      steps: [baseSnap.steps[0], coldStep2, baseSnap.steps[2]],
    });
    assert.equal(chartWrap.getAttribute('data-chart-style'), 'minimal_rail');
    assert.equal(chartStage.classList.contains('has-cache-rail'), true);
    const bar2Min = doc.querySelector('.bar-col[data-turn="2"]');
    assert.equal(bar2Min.classList.contains('bar-cache-miss'), true);
    assert.equal(bar2Min.querySelector('.bar-fresh-overlay').style.display, 'none');
    assert.equal(bar2Min.querySelector('.bar-cache-rail').className, 'bar-cache-rail is-miss');

    // Prefix Cut-Line style shows cached prefix veil + horizon line and hides bottom rail
    app.render({
      ...baseSnap,
      budget: { config: { chartCacheStyle: 'prefix_cut' } },
      steps: [baseSnap.steps[0], coldStep2, baseSnap.steps[2]],
    });
    assert.equal(chartWrap.getAttribute('data-chart-style'), 'prefix_cut');
    assert.equal(chartStage.classList.contains('has-cache-rail'), false);
    assert.ok(chartLegend.innerHTML.includes('prefix-cut'));
    const bar3Cut = doc.querySelector('.bar-col[data-turn="3"]');
    assert.equal(bar3Cut.querySelector('.bar-cached-veil').style.display, '');
    assert.equal(bar3Cut.querySelector('.bar-cache-rail').style.display, 'none');

    // Restore baseSnap for Spikes check
    app.render(baseSnap);

    // Spikes filter button filters Recent replies down to notable turns (delta >= 5k: turns 1 & 2, excluding turn 3 with +400)
    const spikesBtn = doc.getElementById('steps-spikes-btn');
    assert.equal(spikesBtn.classList.contains('hidden'), false);
    assert.equal(spikesBtn.textContent, 'Spikes (2)');
    spikesBtn.dispatchEvent(new dom.DomEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(spikesBtn.classList.contains('is-active'), true);
    assert.equal(doc.getElementById('steps-body').classList.contains('hidden'), false);
    assert.equal(doc.querySelectorAll('#steps-list .step-row').length, 2);
    assert.equal(doc.querySelector('#steps-list .step-row[data-turn="3"]'), null);
  } finally {
    app.destroy();
  }
});
