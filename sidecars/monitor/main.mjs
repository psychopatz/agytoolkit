/**
 * Context Monitor Sidecar Backend.
 *
 * Read-only monitor of Antigravity conversation transcripts:
 *   <appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *
 * Thin `sidecar_sdk` adapter wiring routes to `createMonitorService` in `./service.mjs`.
 */
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { STATIC_ROUTES, createMonitorService } from './service.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();
const service = createMonitorService({
  baseDir: __dirname,
  getDefaultConversationId: () => app.config?.conversationId,
  getDefaultProjectId: () => app.config?.projectId,
  enableUpdateCheck: process.env.CONTEXT_MONITOR_DISABLE_UPDATE_CHECK !== '1',
  enableKeepAliveTimer: true,
  enableEventPruning: true,
});

app.page('/', () => {
  const res = service.handlePage();
  return new Response(res.body, {
    contentType: res.contentType,
    headers: res.headers,
  });
});

for (const route of Object.keys(STATIC_ROUTES)) {
  app.api(
    route,
    () => {
      const res = service.handleStatic(route);
      return new Response(res.body, {
        contentType: res.contentType,
        headers: res.headers,
      });
    },
    'GET'
  );
}

app.api('/api/context', (data) => service.handleContext(data), 'GET');
app.api('/api/stats', (data) => service.handleStatsGet(data), 'GET');
app.api('/api/stats/preferences', (data) => service.handleStatsPreferencesUpdate(data), 'POST');
app.api('/api/budget', () => service.handleBudgetGet(), 'GET');
app.api('/api/budget', (data) => service.handleBudgetUpdate(data), 'POST');
app.api('/api/budget/test-alert', (data) => service.handleBudgetTestAlert(data), 'POST');
app.api('/api/keep-alive/ping', (data) => service.handleKeepAlivePing(data), 'POST');
app.api('/api/keep-alive/hold', (data) => service.handleKeepAliveHold(data), 'POST');
app.api('/api/keep-alive/reset', (data) => service.handleKeepAliveReset(data), 'POST');
app.api('/api/quota', () => service.handleQuotaGet(), 'GET');
app.api('/api/quota/refresh', () => service.handleQuotaRefresh(), 'POST');
app.api('/api/models', () => service.handleModelsGet(), 'GET');
app.api('/api/handoff/local', (data) => service.handleHandoffLocal(data), 'POST');
app.api('/api/handoff/smart', (data) => service.handleHandoffSmart(data), 'POST');
app.api('/api/handoff/status', (data) => service.handleHandoffStatus(data), 'GET');
app.api('/api/handoff/cancel', (data) => service.handleHandoffCancel(data), 'POST');
app.api('/api/handoff/launch', (data) => service.handleHandoffLaunch(data), 'POST');
app.api('/api/handoff/copy', (data) => service.handleHandoffCopy(data), 'POST');
app.api('/api/handoff/api-config', () => service.handleHandoffApiConfigGet(), 'GET');
app.api('/api/handoff/api-config', (data) => service.handleHandoffApiConfigUpdate(data), 'POST');
app.api('/api/handoff/polish', (data) => service.handleHandoffPolish(data), 'POST');
app.api('/api/handoff/polish/start', (data) => service.handleHandoffPolishStart(data), 'POST');
app.api('/api/handoff/polish/status', (data) => service.handleHandoffPolishStatus(data), 'GET');
app.api('/api/handoff/polish/cancel', (data) => service.handleHandoffPolishCancel(data), 'POST');
app.api('/api/update', () => service.handleUpdateStatus(), 'GET');
app.api('/api/update/check', () => service.handleUpdateCheck(), 'POST');
app.api('/api/update/apply', () => service.handleUpdateApply(), 'POST');
app.api('/api/update/dismiss', (data) => service.handleUpdateDismiss(data), 'POST');
app.api('/api/storage-health', (data) => service.handleStorageHealthGet(data), 'GET');
app.api('/api/storage-health/prune-events', (data) => service.handleStoragePruneEvents(data), 'POST');
app.api('/api/storage-health/clean-scratch', (data) => service.handleStorageCleanScratch(data), 'POST');
app.api('/api/storage-health/clean-tasks', (data) => service.handleStorageCleanTasks(data), 'POST');
app.api('/api/storage-health/clean-orphans', (data) => service.handleStorageCleanOrphans(data), 'POST');
app.api('/api/storage-health/open-folder', (data) => service.handleStorageOpenFolder(data), 'POST');
app.api('/api/watchdog/cancel', (data) => service.handleWatchdogCancel(data), 'POST');
app.api('/api/rescue/anchor', (data) => service.handleCompactionRescueAnchor(data), 'POST');

app.run();
