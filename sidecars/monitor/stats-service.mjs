/**
 * Lazy, non-blocking Usage Statistics coordinator for Context Monitor.
 *
 * Runs local SQLite + JSONL scanning inside a dedicated `worker_threads` worker
 * so heavy cold scans never block `/api/context`, while caching the latest scan
 * result in memory (60s TTL) for instant filter/range/tab switching.
 */
import { Worker } from 'node:worker_threads';
import {
  aggregateUsageStats,
  buildLiveModelMap,
  loadPricingCatalog,
} from './stats-aggregator.mjs';
import {
  UsageScanner,
  loadStatsPreferences,
  resolveStatsPaths,
  saveStatsPreferences,
} from './stats-scanner.mjs';

export const DEFAULT_STATS_TTL_MS = 60_000;

/**
 * Create a lazy Usage Statistics service controller.
 * @param {object} [options]
 */
export function createStatsController(options = {}) {
  const paths = options.paths || resolveStatsPaths(options);
  const catalog = options.catalog || loadPricingCatalog(options.pricingCatalogPath);
  const ttlMs = options.ttlMs ?? DEFAULT_STATS_TTL_MS;
  const useWorker = options.useWorker !== false;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const getLiveModels =
    typeof options.getLiveModels === 'function' ? options.getLiveModels : () => [];

  let worker = null;
  let syncScanner = null;
  let lastScan = null;
  let lastScanAtMs = 0;
  let scanPromise = null;
  let scanRequestSeq = 0;
  let scanProgress = { scanned: 0, total: 0 };
  let lastScanError = '';
  let destroyed = false;

  function ensureWorker() {
    if (worker || destroyed) return worker;
    const workerUrl = new URL('./stats-worker.mjs', import.meta.url);
    worker = new Worker(workerUrl, { workerData: { paths } });
    worker.unref?.();
    worker.on('error', (err) => {
      lastScanError = err?.message || 'Background usage scanner encountered an error';
      worker = null;
    });
    worker.on('exit', () => {
      worker = null;
    });
    return worker;
  }

  function runScanInWorker(force) {
    return new Promise((resolve, reject) => {
      let w;
      try {
        w = ensureWorker();
      } catch (err) {
        reject(err);
        return;
      }
      if (!w) {
        reject(new Error('Stats worker unavailable'));
        return;
      }

      const requestId = ++scanRequestSeq;
      const cleanup = () => {
        w.off('message', onMsg);
        w.off('error', onErr);
        w.off('exit', onExit);
      };
      const onMsg = (msg) => {
        if (!msg || msg.requestId !== requestId) return;
        if (msg.type === 'progress') {
          scanProgress = {
            scanned: Number(msg.scanned) || 0,
            total: Number(msg.total) || 0,
          };
        } else if (msg.type === 'done') {
          cleanup();
          resolve(msg.result);
        } else if (msg.type === 'error') {
          cleanup();
          reject(new Error(msg.error || 'Usage scan failed'));
        }
      };
      const onErr = (err) => {
        cleanup();
        reject(err);
      };
      const onExit = (code) => {
        cleanup();
        reject(new Error(`Usage worker exited unexpectedly (${code})`));
      };

      w.on('message', onMsg);
      w.on('error', onErr);
      w.on('exit', onExit);
      w.postMessage({ type: 'scan', requestId, force: Boolean(force) });
    });
  }

  function runScanSync(force) {
    if (!syncScanner) {
      syncScanner = new UsageScanner({ paths });
    }
    return syncScanner.scan({
      force: Boolean(force),
      onProgress: ({ scanned, total }) => {
        scanProgress = { scanned, total };
      },
    });
  }

  function triggerScan(force = false) {
    if (destroyed) return Promise.resolve(lastScan);
    if (scanPromise) return scanPromise;

    lastScanError = '';
    scanProgress = { scanned: 0, total: 0 };

    const runner = useWorker
      ? runScanInWorker(force).catch(() => runScanSync(force))
      : Promise.resolve().then(() => runScanSync(force));

    scanPromise = runner
      .then((result) => {
        lastScan = result;
        lastScanAtMs = nowFn();
        lastScanError = '';
        return result;
      })
      .catch((err) => {
        lastScanError = err?.message || 'Unable to scan local usage data';
        return lastScan;
      })
      .finally(() => {
        scanPromise = null;
      });

    return scanPromise;
  }

  /**
   * Handle `GET /api/stats`.
   * On cold start (no scan yet), kicks off the background worker and returns quickly
   * if the scan takes longer than `initialWaitMs` so the UI shows live progress instead of hanging.
   */
  async function getStats(query = {}) {
    const force =
      query?.forceRefresh === true ||
      query?.forceRefresh === '1' ||
      query?.forceRefresh === 'true';
    const now = nowFn();
    const isStale = !lastScan || now - lastScanAtMs >= ttlMs;

    if (force || isStale) {
      const p = triggerScan(force);
      const waitMs =
        options.initialWaitMs ?? (lastScan && !force ? 0 : force ? 1500 : 1200);
      if (waitMs > 0) {
        await Promise.race([
          p,
          new Promise((resolve) => setTimeout(resolve, waitMs)),
        ]);
      } else if (!useWorker) {
        await p;
      }
    }

    if (!lastScan) {
      return {
        ok: true,
        scanning: Boolean(scanPromise),
        progress: { ...scanProgress },
        error: lastScanError || '',
        stats: null,
      };
    }

    const preferences = loadStatsPreferences(paths.preferencesPath);
    const liveModels = getLiveModels() || [];
    const liveModelMap = buildLiveModelMap(liveModels);

    const stats = aggregateUsageStats(lastScan, {
      range: query?.range || 'all',
      startDate: query?.startDate || '',
      endDate: query?.endDate || '',
      project: query?.project || 'all',
      nowMs: now,
      catalog,
      liveModelMap,
      preferences,
    });

    return {
      ok: true,
      scanning: Boolean(scanPromise),
      progress: { ...scanProgress },
      error: lastScanError || '',
      activeWorkspacePath: String(query?.activeWorkspacePath || ''),
      stats,
    };
  }

  function updatePreferences(patch = {}) {
    const preferences = saveStatsPreferences(paths.preferencesPath, paths.dataDir, patch);
    return { ok: true, preferences };
  }

  function destroy() {
    destroyed = true;
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // Ignore termination error.
      }
      worker = null;
    }
  }

  return {
    paths,
    getStats,
    updatePreferences,
    triggerScan,
    whenIdle: () => scanPromise || Promise.resolve(lastScan),
    destroy,
  };
}
