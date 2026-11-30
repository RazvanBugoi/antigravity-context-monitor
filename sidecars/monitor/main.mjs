/**
 * Context Monitor Sidecar Backend.
 *
 * Read-only monitor of Antigravity conversation transcripts:
 *   <appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *
 * Computes real-time context window utilization, per-step and session-wide
 * prompt-cache hit rates, token totals, model switches, heavy payloads,
 * subagent totals, and compaction events.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { aggregateSubagents, parseTranscriptIncremental } from './parser.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ID_RE = /^[0-9a-f-]{8,}$/i;
const TITLE_RETRY_MS = 15_000;
const MAX_TITLE_CACHE = 128;

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

function readPluginVersion() {
  for (const rel of ['../../plugin.json', './package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(join(__dirname, rel), 'utf-8'));
      if (parsed?.version) return String(parsed.version).trim();
    } catch {
      // Try next fallback.
    }
  }
  return '1.2.0';
}

const PLUGIN_VERSION = readPluginVersion();

function safeReaddir(p) {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}

function findAppDataDirs() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (existsSync(join(appData, 'brain'))) return [appData];
    }
  }
  const root = join(homedir(), '.gemini');
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((dir) => existsSync(join(dir, 'brain')));
}

function findTranscriptPath(convId) {
  for (const appData of findAppDataDirs()) {
    const p = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(p)) return p;
  }
  return null;
}

const parseCache = new Map();

// Lightweight async conversation title cache via agentapi.
// Empty titles expire after TITLE_RETRY_MS so newly created chats pick up their generated title.
const titleCache = new Map();

function setTitleEntry(convId, entry) {
  titleCache.delete(convId);
  titleCache.set(convId, entry);
  if (titleCache.size > MAX_TITLE_CACHE) {
    titleCache.delete(titleCache.keys().next().value);
  }
}

function getTitleAsync(convId) {
  const existing = titleCache.get(convId);
  if (existing?.value) {
    // Refresh LRU order.
    setTitleEntry(convId, existing);
    return existing.value;
  }

  const now = Date.now();
  const shouldFetch =
    !existing || (!existing.inFlight && now - existing.fetchedAt >= TITLE_RETRY_MS);

  if (shouldFetch) {
    setTitleEntry(convId, { value: '', fetchedAt: existing?.fetchedAt || 0, inFlight: true });
    const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
    const file = exe || 'agentapi';
    const args = [...(exe ? ['agentapi'] : []), 'get-conversation-metadata', convId];
    execFile(file, args, { encoding: 'utf-8', timeout: 4000 }, (err, stdout) => {
      let title = '';
      if (!err) {
        try {
          const md = JSON.parse(stdout || '{}');
          const convMeta =
            md?.response?.conversationMetadata || md?.response?.conversation_metadata || md;
          title = String(
            convMeta?.annotations?.title ||
              convMeta?.state?.summary ||
              convMeta?.title ||
              convMeta?.summary ||
              convMeta?.metadata?.title ||
              ''
          ).trim();
        } catch {
          title = '';
        }
      }
      setTitleEntry(convId, { value: title, fetchedAt: Date.now(), inFlight: false });
    });
  }

  return existing?.value || '';
}

const app = new SidecarApp();

const NO_CACHE = { 'Cache-Control': 'no-store' };

app.page('/', () => {
  const html = readFileSync(join(__dirname, 'index.html'), 'utf-8').replaceAll(
    '{{VERSION}}',
    encodeURIComponent(PLUGIN_VERSION)
  );
  return new Response(html, {
    contentType: 'text/html; charset=utf-8',
    headers: NO_CACHE,
  });
});

for (const [route, [file, contentType]] of Object.entries(STATIC)) {
  app.api(route, () => new Response(readFileSync(join(__dirname, file), 'utf-8'), {
    contentType,
    headers: NO_CACHE,
  }), 'GET');
}

app.api('/api/context', (data) => {
  const convId = String(data.conversationId || app.config.conversationId || '').trim();
  if (!convId || !ID_RE.test(convId)) {
    return {
      conversationId: null,
      pluginVersion: PLUGIN_VERSION,
      hasData: false,
      reason: 'no_conversation',
    };
  }

  const title = getTitleAsync(convId);
  const transcriptPath = findTranscriptPath(convId);
  if (!transcriptPath) {
    const etag = `${PLUGIN_VERSION}|${convId}|empty|${title}`;
    if (data.etag && data.etag === etag) return { unchanged: true, etag };
    return {
      conversationId: convId,
      pluginVersion: PLUGIN_VERSION,
      title,
      hasData: false,
      reason: 'waiting_for_transcript',
      etag,
    };
  }

  const snap = parseTranscriptIncremental(transcriptPath, parseCache);
  if (!snap) {
    return {
      conversationId: convId,
      pluginVersion: PLUGIN_VERSION,
      title,
      hasData: false,
      reason: 'unreadable',
    };
  }

  const { subagentEntries, ...publicSnap } = snap;
  const sub = aggregateSubagents(subagentEntries, convId, findTranscriptPath, parseCache);
  const etag = `${PLUGIN_VERSION}|${convId}|${snap.sig}|${title}|${sub.sigPart}`;
  if (data.etag && data.etag === etag) {
    return { unchanged: true, etag };
  }

  return {
    conversationId: convId,
    pluginVersion: PLUGIN_VERSION,
    title,
    etag,
    subagents: sub.summary,
    ...publicSnap,
  };
}, 'GET');

app.run();
