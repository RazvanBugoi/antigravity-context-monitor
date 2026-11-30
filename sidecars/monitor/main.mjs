/**
 * Context Monitor Sidecar Backend.
 *
 * Read-only monitor of Antigravity conversation transcripts:
 *   <appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *
 * Computes real-time context window utilization, per-step and session-wide
 * prompt-cache hit rates, token totals, and compaction events.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ID_RE = /^[0-9a-f-]{8,}$/i;

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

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
  const candidates = safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((dir) => existsSync(join(dir, 'brain')));
  return candidates;
}

function findTranscriptPath(convId) {
  for (const appData of findAppDataDirs()) {
    const p = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(p)) return p;
  }
  return null;
}

// Model context window estimates (in tokens).
function inferContextWindow(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return 1_000_000;
  if (m.includes('claude')) {
    if (m.includes('1m')) return 1_000_000;
    return 200_000;
  }
  if (m.includes('gpt-5') || m.includes('o3') || m.includes('o4')) return 400_000;
  if (m.includes('gpt-4')) return 128_000;
  // Gemini 2.5 / 3 / 4 / Neon / Flash / Pro default to 1M context window.
  return 1_000_000;
}

function formatModelName(model) {
  if (!model) return 'Unknown model';
  return String(model)
    .split('-')
    .map((part) => {
      if (/^\d+(\.\d+)?$/.test(part)) return part;
      if (part.toLowerCase() === 'xhigh') return 'X-High';
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

// Parse cache keyed by path + stat signature so unchanged polls are O(1).
const parseCache = new Map(); // path -> { sig, parsed }

function parseTranscript(filePath) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
  const cached = parseCache.get(filePath);
  if (cached && cached.sig === sig) {
    return { sig, ...cached.parsed };
  }

  let raw;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/);
  const steps = [];
  let userTurns = 0;
  let totalFreshInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalToolCalls = 0;
  let totalToolReturns = 0;
  let totalMediaItems = 0;
  let mediaSteps = 0;
  let compactions = 0;
  let latestModel = '';
  let prevTotalContext = 0;

  let pendingToolReturns = 0;
  let pendingMediaCount = 0;
  let pendingMediaTypes = new Set();

  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.type === 'USER_INPUT') {
      userTurns += 1;
      if (Array.isArray(obj.media) && obj.media.length > 0) {
        pendingMediaCount += obj.media.length;
        for (const m of obj.media) {
          if (m?.mime_type) pendingMediaTypes.add(String(m.mime_type));
        }
      }
      continue;
    }

    if (obj.type === 'GENERIC') {
      if (obj.source === 'MODEL' || obj.source === 'TOOL') {
        pendingToolReturns += 1;
      }
      if (Array.isArray(obj.media) && obj.media.length > 0) {
        pendingMediaCount += obj.media.length;
        for (const m of obj.media) {
          if (m?.mime_type) pendingMediaTypes.add(String(m.mime_type));
        }
      }
      continue;
    }

    const hasTokens =
      typeof obj.input_tokens === 'number' ||
      typeof obj.cache_read_tokens === 'number' ||
      typeof obj.output_tokens === 'number';

    if (obj.type === 'PLANNER_RESPONSE' || hasTokens) {
      const fresh = Number(obj.input_tokens) || 0;
      const cachedTok = Number(obj.cache_read_tokens) || 0;
      const outTok = Number(obj.output_tokens) || 0;
      const totalContext = fresh + cachedTok;
      if (totalContext === 0 && outTok === 0) continue;

      if (obj.model) latestModel = String(obj.model);

      const cacheHitPct = totalContext > 0 ? (cachedTok / totalContext) * 100 : 0;
      const delta = prevTotalContext > 0 ? totalContext - prevTotalContext : totalContext;
      const compacted = prevTotalContext > 15_000 && totalContext < prevTotalContext * 0.72;
      if (compacted) compactions += 1;

      const tools = Array.isArray(obj.tool_calls)
        ? obj.tool_calls.map((t) => t?.name).filter(Boolean)
        : [];

      const stepToolReturns = pendingToolReturns;
      const stepMediaCount = pendingMediaCount;
      const stepMediaTypes = [...pendingMediaTypes];

      steps.push({
        stepIndex: typeof obj.step_index === 'number' ? obj.step_index : steps.length,
        turnNum: steps.length + 1,
        createdAt: obj.created_at || null,
        model: obj.model || latestModel || '',
        freshTokens: fresh,
        cacheReadTokens: cachedTok,
        totalContext,
        outputTokens: outTok,
        cacheHitPct: Math.round(cacheHitPct * 10) / 10,
        delta,
        compacted,
        toolsCount: tools.length,
        tools: tools.slice(0, 8),
        toolReturnsCount: stepToolReturns,
        mediaCount: stepMediaCount,
        mediaTypes: stepMediaTypes,
      });

      totalFreshInput += fresh;
      totalCacheRead += cachedTok;
      totalOutput += outTok;
      totalToolCalls += tools.length;
      totalToolReturns += stepToolReturns;
      totalMediaItems += stepMediaCount;
      if (stepMediaCount > 0) mediaSteps += 1;
      prevTotalContext = totalContext;

      pendingToolReturns = 0;
      pendingMediaCount = 0;
      pendingMediaTypes = new Set();
    }
  }

  const latest = steps.length ? steps[steps.length - 1] : null;
  const totalInputAll = totalFreshInput + totalCacheRead;
  const sessionCacheHitPct = totalInputAll > 0 ? Math.round((totalCacheRead / totalInputAll) * 1000) / 10 : 0;

  // Warm cache average (steps 2+, excluding initial cold turn).
  let warmFresh = 0;
  let warmCached = 0;
  for (let i = 1; i < steps.length; i += 1) {
    warmFresh += steps[i].freshTokens;
    warmCached += steps[i].cacheReadTokens;
  }
  const warmTotal = warmFresh + warmCached;
  const warmCacheHitPct = warmTotal > 0 ? Math.round((warmCached / warmTotal) * 1000) / 10 : null;

  const contextWindow = inferContextWindow(latestModel);
  const currentContext = latest ? latest.totalContext : 0;
  const fillPct = contextWindow > 0 ? Math.round((currentContext / contextWindow) * 1000) / 10 : 0;

  const parsed = {
    hasData: steps.length > 0,
    model: latestModel,
    modelLabel: formatModelName(latestModel),
    contextWindow,
    currentContext,
    fillPct,
    latest,
    userTurns,
    modelSteps: steps.length,
    compactions,
    totals: {
      freshInput: totalFreshInput,
      cacheRead: totalCacheRead,
      totalInput: totalInputAll,
      output: totalOutput,
      sessionCacheHitPct,
      warmCacheHitPct,
      toolCalls: totalToolCalls,
      toolReturns: totalToolReturns,
      mediaItems: totalMediaItems,
      mediaSteps,
    },
    steps: steps.slice(-40),
  };

  parseCache.set(filePath, { sig, parsed });
  if (parseCache.size > 128) {
    parseCache.delete(parseCache.keys().next().value);
  }
  return { sig, ...parsed };
}

// Lightweight async conversation title cache via agentapi.
const titleCache = new Map();
function getTitleAsync(convId) {
  const existing = titleCache.get(convId);
  if (typeof existing === 'string') return existing;
  if (!existing) {
    const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
    const file = exe || 'agentapi';
    const args = [...(exe ? ['agentapi'] : []), 'get-conversation-metadata', convId];
    const p = new Promise((resolve) => {
      execFile(file, args, { encoding: 'utf-8', timeout: 4000 }, (err, stdout) => {
        if (err) return resolve('');
        try {
          const md = JSON.parse(stdout || '{}');
          const convMeta = md?.response?.conversationMetadata || md?.response?.conversation_metadata || md;
          const title =
            convMeta?.annotations?.title ||
            convMeta?.state?.summary ||
            convMeta?.title ||
            convMeta?.summary ||
            convMeta?.metadata?.title ||
            '';
          resolve(String(title || '').trim());
        } catch {
          resolve('');
        }
      });
    }).then((t) => {
      titleCache.set(convId, t);
      return t;
    });
    titleCache.set(convId, p);
  }
  return '';
}

const app = new SidecarApp();

const NO_CACHE = { 'Cache-Control': 'no-store' };

app.page('/', () => new Response(readFileSync(join(__dirname, 'index.html'), 'utf-8'), {
  contentType: 'text/html; charset=utf-8',
  headers: NO_CACHE,
}));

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
      hasData: false,
      reason: 'no_conversation',
    };
  }

  const title = getTitleAsync(convId);
  const transcriptPath = findTranscriptPath(convId);
  if (!transcriptPath) {
    const etag = `${convId}|empty|${title}`;
    if (data.etag && data.etag === etag) return { unchanged: true, etag };
    return {
      conversationId: convId,
      title,
      hasData: false,
      reason: 'waiting_for_transcript',
      etag,
    };
  }

  const snap = parseTranscript(transcriptPath);
  if (!snap) {
    return {
      conversationId: convId,
      title,
      hasData: false,
      reason: 'unreadable',
    };
  }

  const etag = `${convId}|${snap.sig}|${title}`;
  if (data.etag && data.etag === etag) {
    return { unchanged: true, etag };
  }

  return {
    conversationId: convId,
    title,
    etag,
    ...snap,
  };
}, 'GET');

app.run();
