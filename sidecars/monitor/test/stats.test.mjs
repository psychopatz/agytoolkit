import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  readProtoDurationSec,
  readProtoTimestampMs,
  readStringMapEntry,
  readVarintU32,
} from '../stats-proto.mjs';
import {
  getDatabaseSync,
  isSqliteSupported,
  parseGeneratorMetadataBlob,
  parseStepMetadataBlob,
  readConversationDatabase,
  readFallbackTranscript,
  readSummariesDatabase,
} from '../stats-sqlite.mjs';
import {
  UsageScanner,
  loadStatsPreferences,
  saveStatsPreferences,
} from '../stats-scanner.mjs';
import {
  aggregateUsageStats,
  buildLiveModelMap,
  computeCallEconomicsUsd,
  loadPricingCatalog,
  resolveModelMeta,
} from '../stats-aggregator.mjs';
import { createStatsController } from '../stats-service.mjs';
import { STATIC_ROUTES, createMonitorService } from '../service.mjs';
import { createFakeClock, createMonitorDom, loadMonitorAppModule } from './dom-harness.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'cm-stats-test-'));
}

// Minimal protobuf encoder helpers strictly for generating synthetic unit-test fixtures.
function encodeVarint(val) {
  let n = BigInt(val);
  if (n < 0n) n = (1n << 64n) + n;
  const out = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Buffer.from(out);
}

function pbVarint(field, val) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)]);
}

function pbBytes(field, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(b.length), b]);
}

function pbTimestamp(ms) {
  const secs = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return Buffer.concat([pbVarint(1, secs), pbVarint(2, nanos)]);
}

function pbDuration(sec) {
  const whole = Math.floor(sec);
  const nanos = Math.round((sec - whole) * 1_000_000_000);
  return Buffer.concat([pbVarint(1, whole), pbVarint(2, nanos)]);
}

test('stats-proto decodes timestamps, durations, map entries, and survives truncated blobs', () => {
  const tsMs = Date.parse('2026-12-21T10:15:30.250Z');
  const tsBuf = pbTimestamp(tsMs);
  assert.equal(readProtoTimestampMs(tsBuf, { pos: 0 }, tsBuf.length), tsMs);

  const durBuf = pbDuration(2.5);
  assert.equal(readProtoDurationSec(durBuf, { pos: 0 }, durBuf.length), 2.5);

  const mapBuf = Buffer.concat([pbBytes(1, 'model_enum'), pbBytes(2, 'MODEL_PLACEHOLDER_M535')]);
  assert.deepEqual(readStringMapEntry(mapBuf, { pos: 0 }, mapBuf.length), [
    'model_enum',
    'MODEL_PLACEHOLDER_M535',
  ]);

  // Truncated / malformed varint should terminate safely without throwing
  const truncated = Uint8Array.from([0x80, 0x80, 0x80]);
  const cursor = { pos: 0 };
  assert.equal(typeof readVarintU32(truncated, cursor, truncated.length), 'number');
  assert.equal(cursor.pos, truncated.length);
});

test('stats-sqlite decodes protobuf step & gen_metadata blobs and reads SQLite + JSONL fallback', () => {
  const t0 = Date.parse('2026-12-21T11:00:00.000Z');
  const t1 = Date.parse('2026-12-21T11:00:05.000Z');
  const usageBlob = Buffer.concat([
    pbBytes(1, 'gemini-4-helium-high'),
    pbVarint(2, 2500),
    pbVarint(3, 800),
    pbVarint(5, 97500),
    pbVarint(9, 300),
    pbVarint(10, 500),
  ]);
  const chatBlob = Buffer.concat([
    pbBytes(4, usageBlob),
    pbBytes(11, pbDuration(0.8)),
    pbBytes(12, pbDuration(4.0)),
    pbBytes(19, 'gemini-4-helium-high'),
    pbBytes(21, 'Gemini 4 Helium (High)'),
  ]);
  const genBlob = Buffer.concat([pbBytes(1, chatBlob), pbVarint(2, 1), pbBytes(4, 'exec-1')]);

  const parsedGen = parseGeneratorMetadataBlob(genBlob);
  assert.ok(parsedGen);
  assert.equal(parsedGen.chat.responseModel, 'gemini-4-helium-high');
  assert.equal(parsedGen.chat.usage.inputTokens, 2500);
  assert.equal(parsedGen.chat.usage.cacheReadTokens, 97500);
  assert.equal(parsedGen.chat.usage.thinkingTokens, 300);
  assert.equal(parsedGen.chat.ttftSec, 0.8);
  assert.equal(parsedGen.chat.streamingSec, 4.0);

  const stepBlob = Buffer.concat([
    pbBytes(1, pbTimestamp(t0)),
    pbBytes(8, pbTimestamp(t1)),
    pbBytes(12, 'exec-1'),
    pbBytes(20, Buffer.concat([pbVarint(2, 1), pbBytes(4, '11111111-1111-1111-1111-111111111111')])),
    pbBytes(32, pbTimestamp(t0)),
  ]);
  const parsedStep = parseStepMetadataBlob(stepBlob, 1);
  assert.equal(parsedStep.createdAtMs, t0);
  assert.equal(parsedStep.originCascadeId, '11111111-1111-1111-1111-111111111111');

  const dir = makeTempDir();
  try {
    // Fallback transcript test (runs on every Node version including Node 18/20)
    const trPath = join(dir, 'transcript.jsonl');
    writeFileSync(
      trPath,
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: new Date(t0).toISOString() }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: new Date(t0 + 1000).toISOString(),
          model: 'claude-opus-5-5-medium',
          input_tokens: 1000,
          cache_read_tokens: 19000,
          output_tokens: 400,
          thinking_output_tokens: 120,
        }),
        JSON.stringify({ type: 'STEP_END', created_at: new Date(t0 + 5000).toISOString() }),
      ].join('\n')
    );
    const tr = readFallbackTranscript(trPath, '22222222-2222-2222-2222-222222222222');
    assert.ok(tr);
    assert.equal(tr.promptTimestamps.length, 1);
    assert.equal(tr.calls.length, 1);
    assert.equal(tr.calls[0].cacheReadTokens, 19000);
    assert.equal(tr.calls[0].thinkingTokens, 120);

    // Real SQLite read-only test when Node >= 22.5 provides node:sqlite
    if (isSqliteSupported()) {
      const DatabaseSync = getDatabaseSync();
      const convId = '11111111-1111-1111-1111-111111111111';
      const summariesDb = join(dir, 'conversation_summaries.db');
      const sdb = new DatabaseSync(summariesDb);
      sdb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER,
          last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT,
          project_id TEXT, agent_name TEXT, parent_conversation_id TEXT,
          nesting_depth INTEGER, last_user_input_time TEXT
        );
      `);
      sdb
        .prepare(
          `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          convId,
          'Optimize Cache Pipeline',
          3,
          new Date(t1).toISOString(),
          JSON.stringify(['file:///tmp/demo-project']),
          'DONE',
          'IDE',
          'proj-1',
          '',
          '',
          0,
          new Date(t0).toISOString()
        );
      sdb.close();

      const summaries = readSummariesDatabase(summariesDb);
      assert.equal(summaries.get(convId)?.title, 'Optimize Cache Pipeline');

      const convDbPath = join(dir, `${convId}.db`);
      const cdb = new DatabaseSync(convDbPath);
      cdb.exec(`
        CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `);
      // Cloned step from another parent conversation must be skipped
      const clonedStep = Buffer.concat([
        pbBytes(1, pbTimestamp(t0 - 1000)),
        pbBytes(20, Buffer.concat([pbVarint(2, 0), pbBytes(4, '99999999-9999-9999-9999-999999999999')])),
      ]);
      const userStep = Buffer.concat([pbBytes(1, pbTimestamp(t0))]);
      cdb.prepare('INSERT INTO steps VALUES (0, 14, 3, ?)').run(clonedStep);
      cdb.prepare('INSERT INTO steps VALUES (1, 14, 3, ?)').run(userStep);
      cdb.prepare('INSERT INTO steps VALUES (2, 2, 3, ?)').run(stepBlob);
      cdb.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(
        Buffer.concat([pbBytes(1, chatBlob), pbVarint(2, 2), pbBytes(4, 'exec-1')])
      );
      cdb.close();

      const parsedDb = readConversationDatabase(convDbPath, convId);
      assert.ok(parsedDb);
      assert.equal(parsedDb.promptTimestamps.length, 1); // cloned step skipped!
      assert.equal(parsedDb.calls.length, 1);
      assert.equal(parsedDb.calls[0].streamingTps, 200);
      assert.equal(parsedDb.calls[0].ttftSec, 0.8);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stats-scanner archives deleted chats privacy-safely and persists currency preferences', () => {
  const dir = makeTempDir();
  try {
    const agyDir = join(dir, 'antigravity');
    const dataDir = join(dir, 'sidecar_data');
    const convId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const logsDir = join(agyDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          text: 'TOP SECRET PROMPT TEXT THAT MUST NEVER BE ARCHIVED',
          created_at: '2026-12-21T08:00:00.000Z',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-21T08:00:02.000Z',
          model: 'gemini-4-helium-high',
          input_tokens: 1000,
          cache_read_tokens: 49000,
          output_tokens: 500,
        }),
      ].join('\n')
    );

    const scanner = new UsageScanner({ antigravityDir: agyDir, dataDir });
    const first = scanner.scan();
    assert.equal(first.conversations.length, 1);
    assert.equal(first.audit.cacheMisses, 1);

    // Second scan hits mtime cache
    const second = scanner.scan();
    assert.equal(second.audit.cacheHits, 1);
    assert.equal(second.audit.cacheMisses, 0);

    // Verify gzipped archive file exists and contains ZERO prompt text
    const rawArchive = gunzipSync(readFileSync(join(dataDir, 'stats-history-archive.json.gz'))).toString('utf8');
    assert.ok(!rawArchive.includes('TOP SECRET PROMPT TEXT'));
    assert.equal(existsSync(join(dataDir, 'stats-scan-cache.json.gz')), true);

    // Delete live brain dir -> conversation stays in stats via permanent archive
    rmSync(join(agyDir, 'brain', convId), { recursive: true, force: true });
    const afterDelete = scanner.scan();
    assert.equal(afterDelete.conversations.length, 1);
    assert.equal(afterDelete.conversations[0].archivedDeleted, true);
    assert.equal(afterDelete.audit.archivedDeletedConversations, 1);

    // Legacy uncompressed JSON auto-migrates to .json.gz on next UsageScanner construction
    const migDir = join(dir, 'legacy-mig');
    mkdirSync(migDir, { recursive: true });
    writeFileSync(
      join(migDir, 'stats-history-archive.json'),
      JSON.stringify({ version: 1, entries: { [convId]: { sig: 's', calls: [{ model: 'm' }], promptTimestamps: [] } } })
    );
    const migScanner = new UsageScanner({ antigravityDir: agyDir, dataDir: migDir });
    assert.ok(migScanner.archive.entries[convId]);
    assert.equal(existsSync(join(migDir, 'stats-history-archive.json.gz')), true);
    assert.equal(existsSync(join(migDir, 'stats-history-archive.json')), false);

    // Preferences persistence (USD / PHP / EUR)
    const prefsPath = join(dataDir, 'stats-preferences.json');
    assert.deepEqual(loadStatsPreferences(prefsPath), { currency: 'USD' });
    assert.deepEqual(saveStatsPreferences(prefsPath, dataDir, { currency: 'PHP' }), {
      currency: 'PHP',
    });
    assert.deepEqual(loadStatsPreferences(prefsPath), { currency: 'PHP' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stats-aggregator computes 5h buckets, cache savings, PHP/EUR FX, live model fallback, and Sessions breakdown', () => {
  const catalog = loadPricingCatalog();
  const nowMs = Date.parse('2026-12-21T12:00:00.000Z');
  const twoHoursAgo = nowMs - 2 * 60 * 60 * 1000;
  const twoDaysAgo = nowMs - 2 * 24 * 60 * 60 * 1000;

  // Verify exact cache savings math for Gemini 4 Helium ($1.50/M input, $0.075/M cache, $7.50/M output)
  const meta = resolveModelMeta('gemini-4-helium-high', '', catalog);
  const econ = computeCallEconomicsUsd(
    { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000, timestampMs: nowMs },
    meta
  );
  assert.equal(Number(econ.costUsd.toFixed(4)), 9.075);
  assert.equal(Number(econ.savingsUsd.toFixed(4)), 1.425); // 1.50 - 0.075

  // Verify gemini-flash-worker-agy orchestrator pricing is mapped
  const workerMeta = resolveModelMeta(
    'gemini-flash-worker-agy',
    'Gemini 4 Hydrogen (Orchestrator)',
    catalog
  );
  assert.ok(workerMeta.pricingEntry);
  assert.equal(workerMeta.pricingEntry.input, 1.5);

  // Live LS model fallback overrides unknown placeholder enum
  const liveMap = buildLiveModelMap([
    { modelEnum: 'MODEL_PLACEHOLDER_M999', label: 'Gemini 5 Nova (High)', modelId: 'gemini-4-neon-high' },
  ]);
  const liveMeta = resolveModelMeta('MODEL_PLACEHOLDER_M999', '', catalog, liveMap);
  assert.equal(liveMeta.baseName, 'Gemini 5 Nova');
  assert.equal(liveMeta.effort, 'high');

  const scanResult = {
    conversations: [
      {
        conversationId: 'conv-recent',
        title: 'Big Refactor Session',
        workspaces: ['/tmp/proj-alpha'],
        projectKey: '/tmp/proj-alpha',
        projectName: 'proj-alpha',
        projectPath: '/tmp/proj-alpha',
        projectExistsOnDisk: true,
        parentConversationId: '',
        promptTimestamps: [twoHoursAgo],
        lastTimestampMs: twoHoursAgo,
        calls: [
          {
            timestampMs: twoHoursAgo,
            model: 'MODEL_PLACEHOLDER_M999',
            modelDisplayName: '',
            inputTokens: 100_000,
            cacheReadTokens: 900_000,
            cacheWriteTokens: 0,
            outputTokens: 20_000,
            thinkingTokens: 5_000,
            responseOutputTokens: 15_000,
            tps: 90,
            streamingTps: 110,
            ttftSec: 1.2,
          },
        ],
      },
      {
        conversationId: 'conv-old',
        title: 'Older Chat',
        workspaces: ['/tmp/proj-beta'],
        projectKey: '/tmp/proj-beta',
        projectName: 'proj-beta',
        projectPath: '/tmp/proj-beta',
        projectExistsOnDisk: false,
        parentConversationId: '',
        promptTimestamps: [twoDaysAgo],
        lastTimestampMs: twoDaysAgo,
        calls: [
          {
            timestampMs: twoDaysAgo,
            model: 'claude-opus-5-5-medium',
            modelDisplayName: 'Claude Opus 5.5 (Medium)',
            inputTokens: 50_000,
            cacheReadTokens: 200_000,
            cacheWriteTokens: 0,
            outputTokens: 10_000,
            thinkingTokens: 2_000,
            responseOutputTokens: 8_000,
            tps: 60,
            streamingTps: 75,
            ttftSec: 2.0,
          },
        ],
      },
    ],
    audit: { totalConversations: 2, sqliteConversations: 2, archivedDeletedConversations: 0, scanDurationMs: 12 },
  };

  // Rolling 5h window: only conv-recent included, 20 x 15-min buckets
  const stats5h = aggregateUsageStats(scanResult, {
    range: '5h',
    nowMs,
    catalog,
    liveModelMap: liveMap,
    preferences: { currency: 'PHP' },
  });
  assert.equal(stats5h.activity.granularity, '15m');
  assert.equal(stats5h.activity.buckets.length, 20);
  assert.equal(stats5h.summary.sessions, 1);
  assert.equal(stats5h.models[0].baseName, 'Gemini 5 Nova');
  assert.equal(stats5h.sessions.length, 1);
  assert.equal(stats5h.sessions[0].title, 'Big Refactor Session');
  assert.equal(stats5h.efficiency.cacheHitRatePct, 90);
  assert.ok(stats5h.summary.cacheSavingsUsd > 0);
  assert.ok(stats5h.meta.fxRates.PHP > 40);
  // Zero cacheWriteTokens must be omitted from tokenComposition
  assert.equal(stats5h.tokenComposition.some((c) => c.key === 'cacheWrite'), false);

  // All-time includes both projects & sessions
  const statsAll = aggregateUsageStats(scanResult, { range: 'all', nowMs, catalog, liveModelMap: liveMap });
  assert.equal(statsAll.summary.sessions, 2);
  assert.equal(statsAll.projectBreakdown.length, 2);
  assert.equal(statsAll.sessions.length, 2);
});

test('stats-service worker thread & unified in-pane Context | Usage tab stay lazy and wired cleanly', async () => {
  const dir = makeTempDir();
  const agyDir = join(dir, 'antigravity');
  const dataDir = join(dir, 'sidecar_data');
  const convId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const logsDir = join(agyDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: new Date().toISOString(),
      model: 'gemini-4-helium-high',
      input_tokens: 1500,
      cache_read_tokens: 8500,
      output_tokens: 300,
    }) + '\n'
  );

  // Verify real worker_threads execution completes off the main thread
  const controller = createStatsController({
    antigravityDir: agyDir,
    dataDir,
    useWorker: true,
    initialWaitMs: 5000,
  });
  const svc = createMonitorService({
    appDataDirs: [agyDir],
    statsController: controller,
    enableUpdateCheck: false,
  });

  try {
    const page = svc.handlePage();
    assert.equal(page.contentType, 'text/html; charset=utf-8');
    assert.ok(page.body.includes('/stats.css?v='));
    assert.ok(page.body.includes('/stats-ui.js?v='));
    assert.ok(page.body.includes('id="tab-btn-usage"'));

    assert.ok(STATIC_ROUTES['/stats.css']);
    assert.ok(STATIC_ROUTES['/stats-ui.js']);
    assert.ok(svc.handleStatic('/stats.css')?.body?.length > 0);
    assert.ok(svc.handleStatic('/stats-ui.js')?.body?.length > 0);

    const res = await svc.handleStatsGet({ range: 'all' });
    assert.equal(res.ok, true);
    assert.ok(res.stats);
    assert.equal(res.stats.summary.tokens.total, 10300);

    const prefRes = svc.handleStatsPreferencesUpdate({ currency: 'PHP' });
    assert.equal(prefRes.ok, true);
    assert.equal(prefRes.preferences.currency, 'PHP');

    // Verify DOM tab switching is lazy (no /api/stats call until Usage tab is clicked)
    const dom = createMonitorDom({ width: 460, height: 760 });
    const clock = createFakeClock();
    const fetchedUrls = [];
    const fetchMock = async (url, init = {}) => {
      fetchedUrls.push(url);
      if (url.startsWith('/api/stats/preferences')) {
        const payload = svc.handleStatsPreferencesUpdate(JSON.parse(init.body || '{}'));
        return { ok: true, status: 200, async json() { return payload; } };
      }
      if (url.startsWith('/api/stats')) {
        const parsed = new URL(url, 'http://127.0.0.1');
        const payload = await svc.handleStatsGet({
          range: parsed.searchParams.get('range') || '7d',
          project: parsed.searchParams.get('project') || 'all',
        });
        return { ok: true, status: 200, async json() { return payload; } };
      }
      return { ok: true, status: 200, async json() { return { hasData: false, reason: 'no_conversation' }; } };
    };

    const { api } = loadMonitorAppModule({
      window: dom.window,
      document: dom.document,
      disableAutoBoot: true,
      globals: { fetch: fetchMock, MutationObserver: dom.MutationObserver },
    });
    const app = api.createMonitorApp({
      window: dom.window,
      document: dom.document,
      fetch: fetchMock,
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
      // Initially Context tab is visible, Usage tab is hidden, zero /api/stats calls made
      assert.equal(dom.document.getElementById('cm-tab-context').classList.contains('hidden'), false);
      assert.equal(dom.document.getElementById('cm-tab-usage').classList.contains('hidden'), true);
      assert.equal(fetchedUrls.filter((u) => u.startsWith('/api/stats')).length, 0);

      // Clicking Usage switches panels, widens shell, and fetches /api/stats
      app.switchMainTab('usage');
      await clock.flushMicrotasks(20);
      assert.equal(dom.document.getElementById('cm-tab-context').classList.contains('hidden'), true);
      assert.equal(dom.document.getElementById('cm-tab-usage').classList.contains('hidden'), false);
      assert.equal(dom.document.getElementById('cm-shell').classList.contains('is-usage-wide'), true);
      assert.ok(fetchedUrls.some((u) => u.startsWith('/api/stats')));
      assert.equal(dom.document.getElementById('kpi-tokens').textContent, '10.3K');
      assert.ok(dom.document.getElementById('kpi-cost').textContent.startsWith('₱'));

      // Switching back to Context restores clean main tab
      app.switchMainTab('context');
      assert.equal(dom.document.getElementById('cm-tab-context').classList.contains('hidden'), false);
      assert.equal(dom.document.getElementById('cm-tab-usage').classList.contains('hidden'), true);
      assert.equal(dom.document.getElementById('cm-shell').classList.contains('is-usage-wide'), false);
    } finally {
      app.destroy();
    }
  } finally {
    svc.destroy();
    controller.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});
