/**
 * Background Worker Thread runner for Context Monitor Usage Statistics.
 *
 * Isolates strictly read-only SQLite + JSONL scanning off the main sidecar event loop
 * so scanning hundreds of megabytes of local conversation DBs never stalls `/api/context`.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { UsageScanner } from './stats-scanner.mjs';

if (parentPort) {
  const scanner = new UsageScanner({ paths: workerData?.paths });

  parentPort.on('message', (msg) => {
    if (!msg || msg.type !== 'scan') return;
    const requestId = msg.requestId;
    try {
      const result = scanner.scan({
        force: Boolean(msg.force),
        onProgress: ({ scanned, total }) => {
          parentPort.postMessage({ type: 'progress', requestId, scanned, total });
        },
      });
      parentPort.postMessage({ type: 'done', requestId, result });
    } catch (err) {
      parentPort.postMessage({
        type: 'error',
        requestId,
        error: err?.message || 'Usage scan failed',
      });
    }
  });
}
