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
import { createMonitorService } from './service.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();
const service = createMonitorService({
  baseDir: __dirname,
  getDefaultConversationId: () => app.config?.conversationId,
});

app.page('/', () => {
  const res = service.handlePage();
  return new Response(res.body, {
    contentType: res.contentType,
    headers: res.headers,
  });
});

for (const route of [
  '/styles.css',
  '/ui-utils.js',
  '/heads-up.js',
  '/change-note.js',
  '/chart-guides.js',
  '/calm-summary.js',
  '/app.js',
]) {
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

app.run();
