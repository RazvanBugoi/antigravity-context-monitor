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
  enableUpdateCheck: process.env.CONTEXT_MONITOR_DISABLE_UPDATE_CHECK !== '1',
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
app.api('/api/update', () => service.handleUpdateStatus(), 'GET');
app.api('/api/update/apply', () => service.handleUpdateApply(), 'POST');
app.api('/api/update/dismiss', (data) => service.handleUpdateDismiss(data), 'POST');

app.run();
