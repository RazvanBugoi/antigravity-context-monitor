/**
 * Pure transcript parser, model metadata inference, incremental byte-offset
 * reader, and subagent aggregator for Context Monitor.
 *
 * Intentionally imports only Node.js built-ins (no sidecar_sdk) so it can be
 * tested directly with `node --test` in any Node 18+ environment.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';

const MAX_CACHE_ENTRIES = 128;
const MAX_RECENT_STEPS = 60;
const MAX_SUBAGENTS = 24;
const SUBAGENT_AGG_LIMIT = 20;
const MIN_HEAVY_PAYLOAD_BYTES = 1024;
const SUBAGENT_CREATED_RE =
  /Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([0-9a-f-]{8,})"/i;

/**
 * Infer model family and context window from a model identifier string.
 * @param {string} model
 * @returns {{ contextWindow: number, family: 'claude'|'gemini'|'openai'|'unknown', inferred: boolean }}
 */
export function inferModelMeta(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return { contextWindow: 1_000_000, family: 'unknown', inferred: true };
  if (m.includes('claude')) {
    return {
      contextWindow: m.includes('1m') ? 1_000_000 : 200_000,
      family: 'claude',
      inferred: true,
    };
  }
  if (m.includes('gpt-5')) {
    return { contextWindow: 400_000, family: 'openai', inferred: true };
  }
  if (m.includes('gpt-4.1')) {
    return { contextWindow: 1_000_000, family: 'openai', inferred: true };
  }
  if (/\bo[134](?:\b|-)/.test(m) || m.includes('o3') || m.includes('o4') || m.includes('o1')) {
    return { contextWindow: 200_000, family: 'openai', inferred: true };
  }
  if (m.includes('gpt-4')) {
    return { contextWindow: 128_000, family: 'openai', inferred: true };
  }
  if (m.includes('gemini')) {
    return { contextWindow: 1_000_000, family: 'gemini', inferred: true };
  }
  return { contextWindow: 1_000_000, family: 'unknown', inferred: true };
}

/**
 * Backwards-compatible context window helper.
 * @param {string} model
 * @returns {number}
 */
export function inferContextWindow(model) {
  return inferModelMeta(model).contextWindow;
}

/**
 * Format a hyphenated model ID into a readable label.
 * @param {string} model
 * @returns {string}
 */
export function formatModelName(model) {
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

function unquoteArg(val) {
  if (val == null) return '';
  const s = String(val).trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // Fall through to raw string.
    }
  }
  return s;
}

function createParserState() {
  return {
    steps: [],
    userTurns: 0,
    totalFreshInput: 0,
    totalCacheRead: 0,
    totalOutput: 0,
    totalToolCalls: 0,
    totalToolReturns: 0,
    totalMediaItems: 0,
    mediaSteps: 0,
    compactions: 0,
    modelSwitches: 0,
    latestModel: '',
    prevTotalContext: 0,
    pendingToolReturns: 0,
    pendingMediaCount: 0,
    pendingMediaTypes: new Set(),
    pendingPayloads: [],
    lastStepToolNames: [],
    lastSubagentRoles: [],
    subagentMap: new Map(),
  };
}

function collectMedia(state, media) {
  if (!Array.isArray(media) || media.length === 0) return;
  state.pendingMediaCount += media.length;
  for (const m of media) {
    if (m?.mime_type) state.pendingMediaTypes.add(String(m.mime_type));
  }
}

function processLine(state, line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== '{') return;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (obj.type === 'USER_INPUT') {
    state.userTurns += 1;
    state.lastStepToolNames = [];
    state.lastSubagentRoles = [];
    collectMedia(state, obj.media);
    return;
  }

  if (obj.type === 'GENERIC') {
    if (obj.source === 'MODEL' || obj.source === 'TOOL') {
      state.pendingToolReturns += 1;
      const contentStr = typeof obj.content === 'string' ? obj.content : '';
      const bytes = contentStr ? Buffer.byteLength(contentStr, 'utf8') : 0;
      const toolName = state.lastStepToolNames[state.pendingToolReturns - 1] || 'tool_return';
      if (bytes > 0) {
        state.pendingPayloads.push({ tool: toolName, bytes });
      }
      if (contentStr && contentStr.includes('Created the following subagent:')) {
        const match = contentStr.match(SUBAGENT_CREATED_RE);
        if (match && match[1]) {
          const subId = match[1];
          const role = state.lastSubagentRoles.shift() || '';
          if (!state.subagentMap.has(subId) && state.subagentMap.size < MAX_SUBAGENTS) {
            state.subagentMap.set(subId, { id: subId, role });
          }
        }
      }
    }
    collectMedia(state, obj.media);
    return;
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
    if (totalContext === 0 && outTok === 0) return;

    const prevModel = state.latestModel;
    const stepModel = obj.model ? String(obj.model) : prevModel || '';
    const modelSwitched = Boolean(prevModel && stepModel && stepModel !== prevModel);
    if (modelSwitched) state.modelSwitches += 1;
    if (stepModel) state.latestModel = stepModel;

    const cacheHitPct = totalContext > 0 ? (cachedTok / totalContext) * 100 : 0;
    const delta = state.prevTotalContext > 0 ? totalContext - state.prevTotalContext : totalContext;
    const compacted = state.prevTotalContext > 15_000 && totalContext < state.prevTotalContext * 0.72;
    if (compacted) state.compactions += 1;

    const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    const tools = toolCalls.map((t) => t?.name).filter(Boolean);
    state.lastStepToolNames = tools;
    state.lastSubagentRoles = toolCalls
      .filter((t) => t?.name === 'invoke_subagent')
      .map((t) => unquoteArg(t?.args?.Role || t?.args?.TypeName || ''));

    const incomingBytes = state.pendingPayloads.reduce((sum, p) => sum + p.bytes, 0);
    const heavyReturns = state.pendingPayloads
      .filter((p) => p.bytes >= MIN_HEAVY_PAYLOAD_BYTES)
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 3);

    const stepToolReturns = state.pendingToolReturns;
    const stepMediaCount = state.pendingMediaCount;
    const stepMediaTypes = [...state.pendingMediaTypes];

    state.steps.push({
      stepIndex: typeof obj.step_index === 'number' ? obj.step_index : state.steps.length,
      turnNum: state.steps.length + 1,
      createdAt: obj.created_at || null,
      model: stepModel,
      modelLabel: formatModelName(stepModel),
      modelSwitched,
      prevModelLabel: modelSwitched ? formatModelName(prevModel) : '',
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
      heavyReturns,
      incomingBytes,
      mediaCount: stepMediaCount,
      mediaTypes: stepMediaTypes,
    });

    state.totalFreshInput += fresh;
    state.totalCacheRead += cachedTok;
    state.totalOutput += outTok;
    state.totalToolCalls += tools.length;
    state.totalToolReturns += stepToolReturns;
    state.totalMediaItems += stepMediaCount;
    if (stepMediaCount > 0) state.mediaSteps += 1;
    state.prevTotalContext = totalContext;

    state.pendingToolReturns = 0;
    state.pendingMediaCount = 0;
    state.pendingMediaTypes = new Set();
    state.pendingPayloads = [];
  }
}

function buildSnapshot(state) {
  const { steps } = state;
  const latest = steps.length ? steps[steps.length - 1] : null;
  const totalInputAll = state.totalFreshInput + state.totalCacheRead;
  const sessionCacheHitPct =
    totalInputAll > 0 ? Math.round((state.totalCacheRead / totalInputAll) * 1000) / 10 : 0;

  let warmFresh = 0;
  let warmCached = 0;
  for (let i = 1; i < steps.length; i += 1) {
    warmFresh += steps[i].freshTokens;
    warmCached += steps[i].cacheReadTokens;
  }
  const warmTotal = warmFresh + warmCached;
  const warmCacheHitPct = warmTotal > 0 ? Math.round((warmCached / warmTotal) * 1000) / 10 : null;

  const modelMeta = inferModelMeta(state.latestModel);
  const currentContext = latest ? latest.totalContext : 0;
  const fillPct =
    modelMeta.contextWindow > 0
      ? Math.round((currentContext / modelMeta.contextWindow) * 1000) / 10
      : 0;
  const remainingTokens = Math.max(0, modelMeta.contextWindow - currentContext);

  const positiveDeltas = [];
  for (let i = Math.max(1, steps.length - 10); i < steps.length; i += 1) {
    const s = steps[i];
    if (!s.compacted && s.delta > 0) positiveDeltas.push(s.delta);
  }
  const avgStepDelta =
    positiveDeltas.length > 0
      ? Math.round(positiveDeltas.reduce((a, b) => a + b, 0) / positiveDeltas.length)
      : null;
  const estStepsLeft =
    avgStepDelta && avgStepDelta > 0 ? Math.floor(remainingTokens / avgStepDelta) : null;

  return {
    hasData: steps.length > 0,
    model: state.latestModel,
    modelLabel: formatModelName(state.latestModel),
    modelFamily: modelMeta.family,
    contextWindow: modelMeta.contextWindow,
    contextWindowInferred: modelMeta.inferred,
    currentContext,
    fillPct,
    remainingTokens,
    avgStepDelta,
    estStepsLeft,
    latest,
    userTurns: state.userTurns,
    modelSteps: steps.length,
    compactions: state.compactions,
    modelSwitches: state.modelSwitches,
    totals: {
      freshInput: state.totalFreshInput,
      cacheRead: state.totalCacheRead,
      totalInput: totalInputAll,
      output: state.totalOutput,
      sessionCacheHitPct,
      warmCacheHitPct,
      toolCalls: state.totalToolCalls,
      toolReturns: state.totalToolReturns,
      mediaItems: state.totalMediaItems,
      mediaSteps: state.mediaSteps,
    },
    steps: steps.slice(-MAX_RECENT_STEPS),
    subagentEntries: [...state.subagentMap.values()],
  };
}

function readBytesRange(filePath, startOffset, endOffset) {
  const len = Math.max(0, endOffset - startOffset);
  if (len === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync(filePath, 'r');
  let totalRead = 0;
  try {
    while (totalRead < len) {
      const n = readSync(fd, buf, totalRead, len - totalRead, startOffset + totalRead);
      if (n === 0) break;
      totalRead += n;
    }
  } finally {
    closeSync(fd);
  }
  return totalRead === len ? buf : buf.subarray(0, totalRead);
}

function consumeBufferLines(state, combinedBuf) {
  let pos = 0;
  let nl = combinedBuf.indexOf(0x0a, pos);
  while (nl !== -1) {
    const lineStr = combinedBuf.subarray(pos, nl).toString('utf8');
    processLine(state, lineStr);
    pos = nl + 1;
    nl = combinedBuf.indexOf(0x0a, pos);
  }

  if (pos >= combinedBuf.length) {
    return Buffer.alloc(0);
  }

  const tailBuf = combinedBuf.subarray(pos);
  const tailStr = tailBuf.toString('utf8').trim();
  if (!tailStr) return Buffer.alloc(0);

  // If the final line lacks a trailing newline, parse immediately only when it is
  // complete valid JSON; otherwise retain the raw bytes for the next append.
  if (tailStr[0] === '{') {
    try {
      JSON.parse(tailStr);
      processLine(state, tailStr);
      return Buffer.alloc(0);
    } catch {
      return Buffer.from(tailBuf);
    }
  }

  return Buffer.from(tailBuf);
}

/**
 * Incrementally parse a transcript JSONL file using byte offsets and an LRU cache.
 * Falls back to full parse when the file is new, truncated, or replaced (inode change).
 *
 * @param {string} filePath
 * @param {Map<string, object>} [cacheMap]
 * @returns {object|null}
 */
export function parseTranscriptIncremental(filePath, cacheMap = new Map()) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    cacheMap.delete(filePath);
    return null;
  }

  const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
  const cached = cacheMap.get(filePath);

  if (
    cached &&
    cached.ino === st.ino &&
    cached.mtimeMs === st.mtimeMs &&
    cached.rawSize === st.size
  ) {
    // Refresh LRU position.
    cacheMap.delete(filePath);
    cacheMap.set(filePath, cached);
    return { sig: cached.sig, ...cached.snapshot };
  }

  let entry;
  if (cached && cached.ino === st.ino && st.size >= cached.offset) {
    entry = cached;
  } else {
    entry = {
      ino: st.ino,
      offset: 0,
      carry: Buffer.alloc(0),
      state: createParserState(),
      mtimeMs: 0,
      rawSize: 0,
      sig: '',
      snapshot: null,
    };
  }

  let chunk;
  try {
    chunk = readBytesRange(filePath, entry.offset, st.size);
  } catch {
    return null;
  }

  const combined = entry.carry.length > 0 ? Buffer.concat([entry.carry, chunk]) : chunk;
  entry.carry = consumeBufferLines(entry.state, combined);
  entry.offset += chunk.length;
  entry.mtimeMs = st.mtimeMs;
  entry.rawSize = st.size;
  entry.sig = sig;
  entry.snapshot = buildSnapshot(entry.state);

  cacheMap.delete(filePath);
  cacheMap.set(filePath, entry);
  if (cacheMap.size > MAX_CACHE_ENTRIES) {
    cacheMap.delete(cacheMap.keys().next().value);
  }

  return { sig, ...entry.snapshot };
}

/**
 * Parse and aggregate any subagent transcripts discovered in the parent transcript.
 *
 * @param {Array<{id: string, role: string}>} subagentEntries
 * @param {string} parentConvId
 * @param {(convId: string) => string|null} findTranscriptPath
 * @param {Map<string, object>} [cacheMap]
 * @returns {{ sigPart: string, summary: object|null }}
 */
export function aggregateSubagents(
  subagentEntries,
  parentConvId,
  findTranscriptPath,
  cacheMap = new Map()
) {
  const entries = (subagentEntries || [])
    .filter((e) => e?.id && e.id !== parentConvId)
    .slice(0, SUBAGENT_AGG_LIMIT);

  if (entries.length === 0) {
    return { sigPart: '', summary: null };
  }

  let totalInput = 0;
  let cacheRead = 0;
  let freshInput = 0;
  let output = 0;
  let steps = 0;
  const sigParts = [];
  const items = [];

  for (const entry of entries) {
    const subPath = findTranscriptPath(entry.id);
    const snap = subPath ? parseTranscriptIncremental(subPath, cacheMap) : null;
    sigParts.push(`${entry.id}:${snap ? snap.sig : 'pending'}`);

    if (snap && snap.hasData) {
      totalInput += snap.totals.totalInput;
      cacheRead += snap.totals.cacheRead;
      freshInput += snap.totals.freshInput;
      output += snap.totals.output;
      steps += snap.modelSteps;
      items.push({
        id: entry.id,
        role: entry.role || '',
        modelLabel: snap.modelLabel,
        steps: snap.modelSteps,
        totalInput: snap.totals.totalInput,
        cacheHitPct: snap.totals.sessionCacheHitPct,
        output: snap.totals.output,
      });
    } else {
      items.push({
        id: entry.id,
        role: entry.role || '',
        modelLabel: 'Pending',
        steps: 0,
        totalInput: 0,
        cacheHitPct: 0,
        output: 0,
      });
    }
  }

  const cacheHitPct = totalInput > 0 ? Math.round((cacheRead / totalInput) * 1000) / 10 : 0;

  return {
    sigPart: sigParts.join(','),
    summary: {
      count: entries.length,
      totalInput,
      cacheRead,
      freshInput,
      output,
      steps,
      cacheHitPct,
      items,
    },
  };
}
