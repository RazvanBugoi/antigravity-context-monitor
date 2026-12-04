/**
 * Pure transcript parser, model metadata inference, incremental byte-offset
 * reader, and subagent/worker aggregator for Context Monitor.
 *
 * Intentionally imports only Node.js built-ins (no sidecar_sdk) so it can be
 * tested directly with `node --test` in any Node 18+ environment.
 */
import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { basename, join } from 'node:path';

const MAX_CACHE_ENTRIES = 128;
const MAX_HELPER_CACHE_ENTRIES = 2048;
const MAX_RECENT_STEPS = 60;
const MAX_SUBAGENT_REFS = 256;
const DEFAULT_MAX_HELPERS = 64;
const DEFAULT_HELPER_DIR_MAX_FILES = 64;
const DEFAULT_HELPER_MAX_FILE_BYTES = 256 * 1024;
const MIN_HEAVY_PAYLOAD_BYTES = 1024;
const COMPACTION_DROP_MIN_PREV = 15_000;
const COMPACTION_DROP_RATIO = 0.72;

export const ID_RE = /^[0-9a-f-]{8,}$/i;
const LEADING_TS_RE = /^(?:(?:Created At|Completed At):[^\r\n]*(?:\r?\n|$))+/i;
const TRUNCATION_RE = /^The tool['’]?s output was truncated\b/i;
const PREVIEW_HEADER_RE = /(?:^|\r?\n)Here is a preview[^\r\n]*:\s*(?:\r?\n|$)/i;
const COMPACT_COMMAND_RE = /^\/compact(?:\s|$|<)/i;
const COMPACT_SLASH_DESC_RE = /\/compact\s+is\s+a\s+\[Slash Command\]/i;
const BROWSER_CHECKPOINT_RE = /^\s*(?:#+\s*)?Browser Session Checkpoint\b/i;
const COMPACTION_CHECKPOINT_RE = /^\s*(?:#+\s*)?resuming from a compaction\b/i;
const ONE_MILLION_TOKEN_RE = /(?:^|[-_/\s[(])1m(?=$|[-_/\s\])])/i;

const DEFAULT_FS_OPS = {
  statSync,
  accessSync,
  openSync,
  readSync,
  closeSync,
  readdirSync,
  readFileSync,
};

const SUBAGENT_CREATED_PREFIX_RE = /^Created the following subagent:\s*/i;
const MANAGE_SUBAGENTS_PREFIX_RE = /^You have \d+ active subagent\(s\):\s*/i;
const SWARM_HEADER_RE =
  /^(?:(?:Swarm|Team|Worker)\b[^\r\n]*:|(?:Added|Created|Spawned|Active|Current)\s+(?:the\s+following\s+)?(?:\d+\s+)?(?:swarm|team|worker)s?\b)/i;
const SWARM_TOOL_NAME_RE = /swarm|team|worker/i;
const READ_OR_CMD_PREFIX_RE = /^(?:Showing lines \d+-\d+ of \d+|Command exited with code |Command output:)/;

const TOOL_SIGNATURES = [
  [/^Showing lines \d+-\d+ of \d+/, 'read_file'],
  [/^(?:Command exited with code |Command output:)/, 'run_command'],
  [/^The search for "[^\r\n]*" returned the following summary:/, 'search_web'],
  [/^Created the following subagent:/, 'invoke_subagent'],
  [/^You have \d+ active subagent\(s\):/, 'manage_subagents'],
  [/^\[Browser Step \d+\]/, 'webview_browser'],
  [/^Made \d+ replacement/, 'edit_file'],
  [/^(?:Created|Updated|Overwrote|Appended to) file\./, 'write_file'],
  [/^Message sent to "/, 'send_message'],
  [/^Task:\s*\S+\r?\nStatus:\s/, 'manage_task'],
];

const NON_SWARM_TOOLS = new Set(TOOL_SIGNATURES.map(([, tool]) => tool));

const HELPER_SCAN_DIRS = ['subagents', 'swarm', 'workers', 'team'];
const HELPER_SCAN_FILES = ['swarm.json', 'roster.json', 'workers.json', 'team.json'];
const ROSTER_ARRAY_KEYS = new Set(['workers', 'roster', 'team', 'members', 'subagents', 'agents']);
const HELPER_TRUNCATED_SYM = Symbol.for('contextMonitor.helperTruncated');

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
      contextWindow: ONE_MILLION_TOKEN_RE.test(m) ? 1_000_000 : 200_000,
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
    return {
      contextWindow: ONE_MILLION_TOKEN_RE.test(m) ? 1_000_000 : 512_000,
      family: 'gemini',
      inferred: true,
    };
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
      if (/^\d+(?:\.\d+)?$/.test(part)) return part;
      if (/^\d+(?:\.\d+)?[kmb]$/i.test(part)) return part.toUpperCase();
      const lower = part.toLowerCase();
      if (lower === 'xhigh') return 'X-High';
      if (lower === 'agy') return 'AGY';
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

function parseToolArgs(args) {
  if (!args) return {};
  if (typeof args === 'object') return args;
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function stripToolReturnHeader(content) {
  let body = typeof content === 'string' ? content : '';
  body = body.replace(LEADING_TS_RE, '').replace(/^(?:\r?\n)+/, '');
  if (TRUNCATION_RE.test(body)) {
    const previewMatch = body.match(PREVIEW_HEADER_RE);
    if (previewMatch) {
      body = body.slice(previewMatch.index + previewMatch[0].length);
      body = body.replace(LEADING_TS_RE, '').replace(/^(?:\r?\n)+/, '');
    }
  }
  return body;
}

function matchToolSignature(strippedBody, uniqueTools) {
  if (!strippedBody) return null;
  for (const [re, toolName] of TOOL_SIGNATURES) {
    if (re.test(strippedBody)) {
      return uniqueTools.includes(toolName) ? toolName : null;
    }
  }
  return null;
}

function extractBalancedJsonValues(text) {
  const values = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') {
      i += 1;
      continue;
    }
    const stack = [ch === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i + 1; j < text.length; j += 1) {
      const c = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === '{') {
        stack.push('}');
      } else if (c === '[') {
        stack.push(']');
      } else if (c === '}' || c === ']') {
        if (stack[stack.length - 1] === c) {
          stack.pop();
          if (stack.length === 0) {
            end = j;
            break;
          }
        } else {
          break;
        }
      }
    }
    if (end !== -1) {
      try {
        values.push(JSON.parse(text.slice(i, end + 1)));
        i = end + 1;
        continue;
      } catch {
        // Continue scanning after opening bracket if slice was not valid JSON.
      }
    }
    i += 1;
  }
  return values;
}

function pickHelperId(obj, allowBareId = false) {
  if (!obj || typeof obj !== 'object') return '';
  const candidates = [
    obj.workerConversationId,
    obj.worker_conversation_id,
    obj.conversationId,
    obj.conversation_id,
  ];
  if (allowBareId) candidates.push(obj.id);
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (ID_RE.test(trimmed)) return trimmed;
    }
  }
  return '';
}

function pickHelperRole(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const candidates = [
    obj.role,
    obj.subagentDescriptor?.role,
    obj.descriptor?.role,
    obj.name,
    obj.workerName,
    obj.worker_name,
    obj.subagentDescriptor?.typeName,
    obj.descriptor?.typeName,
    obj.typeName,
    obj.type,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

function upsertHelperEntry(targetMap, id, role = '', maxEntries = MAX_SUBAGENT_REFS) {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!cleanId || !ID_RE.test(cleanId)) return;
  const cleanRole = typeof role === 'string' ? role.trim() : '';
  const existing = targetMap.get(cleanId);
  if (existing) {
    if (!existing.role && cleanRole) existing.role = cleanRole;
    return;
  }
  if (targetMap.size < maxEntries) {
    targetMap.set(cleanId, { id: cleanId, role: cleanRole });
  } else {
    targetMap[HELPER_TRUNCATED_SYM] = true;
  }
}

function collectHelpersFromValue(value, targetMap, allowBareId = false, maxEntries = MAX_SUBAGENT_REFS) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) {
      collectHelpersFromValue(item, targetMap, allowBareId, maxEntries);
    }
    return;
  }
  const id = pickHelperId(value, allowBareId);
  if (id) {
    upsertHelperEntry(targetMap, id, pickHelperRole(value), maxEntries);
  }
  for (const [k, v] of Object.entries(value)) {
    if (v && typeof v === 'object') {
      collectHelpersFromValue(v, targetMap, ROSTER_ARRAY_KEYS.has(k), maxEntries);
    }
  }
}

function extractHelpersFromTextFallback(text, targetMap, maxEntries = MAX_SUBAGENT_REFS) {
  const idRe = /"(?:workerConversationId|worker_conversation_id|conversationId|conversation_id)"\s*:\s*"([0-9a-f-]{8,})"/gi;
  let match;
  while ((match = idRe.exec(text)) !== null) {
    const id = match[1];
    const windowStart = Math.max(0, text.lastIndexOf('{', match.index));
    const nextBrace = text.indexOf('}', match.index);
    const windowEnd = nextBrace !== -1 ? nextBrace + 1 : Math.min(text.length, match.index + 300);
    const slice = text.slice(windowStart, windowEnd);
    const roleMatch = slice.match(/"(?:role|name|workerName|worker_name)"\s*:\s*"([^"]+)"/i);
    upsertHelperEntry(targetMap, id, roleMatch ? roleMatch[1] : '', maxEntries);
  }
}

function extractHelpersFromReturn(state, strippedBody, explicitTool, signatureTool) {
  if (!strippedBody) return;

  // (1) invoke_subagent: ^Created the following subagent: { ... }
  if (SUBAGENT_CREATED_PREFIX_RE.test(strippedBody)) {
    const after = strippedBody.replace(SUBAGENT_CREATED_PREFIX_RE, '');
    const values = extractBalancedJsonValues(after);
    const argRole = state.lastSubagentRoles.shift() || '';
    if (values.length > 0 && values[0] && typeof values[0] === 'object') {
      const id = pickHelperId(values[0], false);
      const role = pickHelperRole(values[0]) || argRole;
      if (id) upsertHelperEntry(state.subagentMap, id, role);
    } else {
      const idMatch = after.match(/"conversationId"\s*:\s*"([0-9a-f-]{8,})"/i);
      if (idMatch?.[1]) {
        upsertHelperEntry(state.subagentMap, idMatch[1], argRole);
      }
    }
    return;
  }

  // (2) manage_subagents: ^You have N active subagent(s): [ ... ]
  if (MANAGE_SUBAGENTS_PREFIX_RE.test(strippedBody)) {
    const after = strippedBody.replace(MANAGE_SUBAGENTS_PREFIX_RE, '');
    const values = extractBalancedJsonValues(after);
    if (values.length > 0) {
      for (const val of values) {
        collectHelpersFromValue(val, state.subagentMap, false);
      }
    } else {
      extractHelpersFromTextFallback(after, state.subagentMap);
    }
    return;
  }

  // (3) swarm / team worker returns (guarded against read_file / run_command / other tool outputs)
  if (READ_OR_CMD_PREFIX_RE.test(strippedBody)) return;
  if (signatureTool && NON_SWARM_TOOLS.has(signatureTool)) return;

  const hasSwarmTool =
    (explicitTool && SWARM_TOOL_NAME_RE.test(explicitTool)) ||
    state.lastStepToolNames.some((name) => SWARM_TOOL_NAME_RE.test(name));
  const hasSwarmHeader = SWARM_HEADER_RE.test(strippedBody);
  if (!hasSwarmTool && !hasSwarmHeader) return;

  const beforeSize = state.subagentMap.size;
  const values = extractBalancedJsonValues(strippedBody);
  if (values.length > 0) {
    for (const val of values) {
      collectHelpersFromValue(val, state.subagentMap, false);
    }
  }
  if (state.subagentMap.size === beforeSize) {
    extractHelpersFromTextFallback(strippedBody, state.subagentMap);
  }
}

function matchesCompactText(raw) {
  if (!raw) return false;
  if (COMPACT_SLASH_DESC_RE.test(raw)) return true;
  const stripped = raw
    .trim()
    .replace(/^<USER_REQUEST>\s*/i, '')
    .replace(/\s*<\/USER_REQUEST>\s*$/i, '')
    .trim();
  return COMPACT_COMMAND_RE.test(stripped);
}

/**
 * Return true when a USER_INPUT record (or user message) invokes `/compact`.
 * @param {object|string} obj
 * @returns {boolean}
 */
export function isManualCompactInput(obj) {
  if (typeof obj === 'string') return matchesCompactText(obj);
  if (!obj || typeof obj !== 'object') return false;
  if (obj.type && obj.type !== 'USER_INPUT') return false;
  for (const field of [obj.command, obj.slash_command]) {
    if (typeof field === 'string' && COMPACT_COMMAND_RE.test(field.trim())) {
      return true;
    }
  }
  for (const field of [obj.content, obj.text]) {
    if (typeof field === 'string' && matchesCompactText(field)) {
      return true;
    }
  }
  return false;
}

/**
 * Return true when a CHECKPOINT record marks a browser helper checkpoint.
 * @param {object|string} obj
 * @returns {boolean}
 */
export function isBrowserCheckpointRecord(obj) {
  if (typeof obj === 'string') return BROWSER_CHECKPOINT_RE.test(obj);
  if (!obj || typeof obj !== 'object') return false;
  if (obj.type && obj.type !== 'CHECKPOINT') return false;
  for (const field of [obj.content, obj.title, obj.summary, obj.message]) {
    if (typeof field === 'string' && BROWSER_CHECKPOINT_RE.test(field)) {
      return true;
    }
  }
  return false;
}

/**
 * Return true when a CHECKPOINT record marks a completed conversation compaction
 * (`# Resuming from a compaction`) rather than a browser helper checkpoint.
 * @param {object|string} obj
 * @returns {boolean}
 */
export function isCompactionCheckpointRecord(obj) {
  if (typeof obj === 'string') {
    return COMPACTION_CHECKPOINT_RE.test(obj);
  }
  if (!obj || typeof obj !== 'object') return false;
  if (obj.type && obj.type !== 'CHECKPOINT') return false;
  for (const field of [obj.content, obj.title, obj.summary, obj.message]) {
    if (typeof field === 'string' && COMPACTION_CHECKPOINT_RE.test(field)) {
      return true;
    }
  }
  return false;
}

/**
 * Return true when a parsed JSONL record represents a model planner response.
 * @param {object} obj
 * @returns {boolean}
 */
export function isPlannerResponseRecord(obj) {
  if (!obj || typeof obj !== 'object') return false;
  const hasTokens =
    typeof obj.input_tokens === 'number' ||
    typeof obj.cache_read_tokens === 'number' ||
    typeof obj.output_tokens === 'number';
  return obj.type === 'PLANNER_RESPONSE' || (!obj.type && obj.source !== 'SYSTEM' && hasTokens);
}

/**
 * Return true when consecutive total context sizes indicate a compaction drop.
 * Requires a positive current totalContext so zero-context output-only steps do not trigger.
 * @param {number} prevTotalContext
 * @param {number} totalContext
 * @returns {boolean}
 */
export function isCompactionDrop(prevTotalContext, totalContext) {
  return (
    Number.isFinite(prevTotalContext) &&
    Number.isFinite(totalContext) &&
    totalContext > 0 &&
    prevTotalContext > COMPACTION_DROP_MIN_PREV &&
    totalContext < prevTotalContext * COMPACTION_DROP_RATIO
  );
}

/**
 * Advance shared planner compaction/model state for one PLANNER_RESPONSE record.
 * Returns null if the record carries zero context and zero output tokens.
 * When `totalContext === 0` (output-only step), preserves `prevTotalContext`,
 * `prevContextModel`, and pending manual/browser flags, sets `delta: 0`, and never compacts.
 *
 * @param {object} state
 * @param {object} obj
 * @returns {object|null}
 */
export function advancePlannerCompactionState(state, obj) {
  const rawFresh = Number(obj?.input_tokens);
  const rawCached = Number(obj?.cache_read_tokens);
  const rawOut = Number(obj?.output_tokens);
  const fresh = Number.isFinite(rawFresh) ? rawFresh : 0;
  const cachedTok = Number.isFinite(rawCached) ? rawCached : 0;
  const outTok = Number.isFinite(rawOut) ? rawOut : 0;
  const totalContext = fresh + cachedTok;
  if (totalContext <= 0 && outTok <= 0) return null;

  const prevModel = state.latestModel || '';
  const stepModel = obj?.model ? String(obj.model) : prevModel || '';
  const modelSwitched = Boolean(prevModel && stepModel && stepModel !== prevModel);
  if (stepModel) state.latestModel = stepModel;

  const hasContext = totalContext > 0;
  const prevTotalContext = state.prevTotalContext || 0;
  const hasPendingCompaction = Boolean(
    state.pendingCompaction &&
      typeof state.pendingCompaction === 'object' &&
      !Array.isArray(state.pendingCompaction)
  );
  const pendingPre = hasPendingCompaction ? Number(state.pendingCompaction.preTokens) : 0;
  const effectivePendingPre = Number.isFinite(pendingPre) && pendingPre > 0 ? pendingPre : 0;
  const preTokens = Math.max(prevTotalContext, effectivePendingPre);
  const preModel = state.prevContextModel ?? prevModel;
  const delta = hasContext
    ? prevTotalContext > 0
      ? totalContext - prevTotalContext
      : totalContext
    : 0;
  const compacted = hasContext && (hasPendingCompaction || isCompactionDrop(preTokens, totalContext));
  const manualCompact = Boolean(
    compacted &&
      (state.pendingManualCompact || (hasPendingCompaction && state.pendingCompaction.manualCompact))
  );
  const browserCheckpoint = Boolean(compacted && state.pendingBrowserCheckpoint);
  const checkpointConfirmed = Boolean(compacted && hasPendingCompaction);
  const summaryTokens =
    checkpointConfirmed && Number.isFinite(state.pendingCompaction.summaryTokens)
      ? state.pendingCompaction.summaryTokens
      : 0;
  const interveningModels = Array.isArray(state.interveningModels)
    ? state.interveningModels.slice()
    : [];

  const event = compacted
    ? {
        prevModel: preModel,
        model: stepModel,
        modelSwitched: Boolean(modelSwitched || (preModel && stepModel && stepModel !== preModel)),
        preTokens,
        postTokens: totalContext,
        manualCompact,
        browserCheckpoint,
        ...(checkpointConfirmed ? { checkpointConfirmed: true } : {}),
        ...(summaryTokens > 0 ? { summaryTokens } : {}),
        ...(interveningModels.length > 0 ? { interveningModels } : {}),
      }
    : null;

  if (hasContext) {
    state.prevTotalContext = totalContext;
    state.prevContextModel = stepModel;
    state.pendingManualCompact = false;
    state.pendingBrowserCheckpoint = false;
    state.pendingCompaction = null;
    state.interveningModels = [];
  } else if (stepModel) {
    if (!Array.isArray(state.interveningModels)) state.interveningModels = [];
    if (!state.interveningModels.includes(stepModel)) {
      state.interveningModels.push(stepModel);
    }
  }

  return {
    fresh,
    cachedTok,
    outTok,
    totalContext,
    prevModel,
    stepModel,
    modelSwitched,
    delta,
    compacted,
    manualCompact,
    browserCheckpoint,
    event,
  };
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
    prevContextModel: '',
    prevTotalContext: 0,
    pendingToolReturns: 0,
    pendingMediaCount: 0,
    pendingMediaTypes: new Set(),
    pendingPayloads: [],
    lastStepToolNames: [],
    lastSubagentRoles: [],
    subagentMap: new Map(),
    pendingManualCompact: false,
    pendingBrowserCheckpoint: false,
    pendingCompaction: null,
    interveningModels: [],
    isBrowserHelper: false,
    compactionEvents: [],
  };
}

function collectMedia(state, media) {
  if (!Array.isArray(media) || media.length === 0) return;
  state.pendingMediaCount += media.length;
  for (const m of media) {
    if (m?.mime_type) state.pendingMediaTypes.add(String(m.mime_type));
  }
}

function resolvePayloadTool(state, obj, strippedBody) {
  const explicitTool =
    typeof obj.tool_name === 'string'
      ? obj.tool_name.trim()
      : typeof obj.tool === 'string'
        ? obj.tool.trim()
        : typeof obj.tool?.name === 'string'
          ? obj.tool.name.trim()
          : '';

  const uniqueTools = [...new Set(state.lastStepToolNames)];
  const signatureTool =
    uniqueTools.length >= 2 ? matchToolSignature(strippedBody, uniqueTools) : null;

  let tool = null;
  let ambiguous = false;
  let parallelCount = 0;
  let candidates;
  if (explicitTool) {
    tool = explicitTool;
  } else if (uniqueTools.length === 1) {
    tool = uniqueTools[0];
  } else if (uniqueTools.length >= 2) {
    if (signatureTool) {
      tool = signatureTool;
    } else {
      ambiguous = true;
      parallelCount = state.lastStepToolNames.length || uniqueTools.length;
      candidates = uniqueTools.slice(0, 12);
    }
  } else {
    tool = 'tool_return';
  }

  return { tool, ambiguous, parallelCount, candidates, explicitTool, signatureTool };
}

function buildHeavyReturns(state) {
  const exact = [];
  let unmatchedBytes = 0;
  let parallelCount = 0;
  let candidates = [];

  for (const p of state.pendingPayloads) {
    if (p.bytes < MIN_HEAVY_PAYLOAD_BYTES) continue;
    if (p.ambiguous) {
      unmatchedBytes += p.bytes;
      if (p.parallelCount && p.parallelCount > parallelCount) {
        parallelCount = p.parallelCount;
      }
      if (Array.isArray(p.candidates)) {
        for (const c of p.candidates) {
          if (!candidates.includes(c)) candidates.push(c);
        }
      }
    } else if (p.tool) {
      exact.push({ tool: p.tool, bytes: p.bytes });
    }
  }

  if (unmatchedBytes > 0) {
    const uniqueFallback = [...new Set(state.lastStepToolNames)];
    if (candidates.length === 0) candidates = uniqueFallback;
    if (!parallelCount) parallelCount = state.lastStepToolNames.length || candidates.length;
    exact.push({
      tool: `From ${parallelCount} parallel actions`,
      bytes: unmatchedBytes,
      ambiguous: true,
      parallelCount,
      candidates: candidates.slice(0, 12),
    });
  }

  return exact.sort((a, b) => b.bytes - a.bytes).slice(0, 3);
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
    if (isManualCompactInput(obj)) {
      state.pendingManualCompact = true;
    }
    collectMedia(state, obj.media);
    return;
  }

  if (obj.type === 'CHECKPOINT') {
    if (isCompactionCheckpointRecord(obj)) {
      const cpFresh = Number(obj.input_tokens);
      const cpCached = Number(obj.cache_read_tokens);
      const cpOut = Number(obj.output_tokens);
      const cpPre =
        (Number.isFinite(cpFresh) && cpFresh > 0 ? cpFresh : 0) +
        (Number.isFinite(cpCached) && cpCached > 0 ? cpCached : 0);
      state.pendingCompaction = {
        createdAt: obj.created_at || null,
        preTokens: cpPre > 0 ? cpPre : state.prevTotalContext || 0,
        summaryTokens: Number.isFinite(cpOut) && cpOut > 0 ? cpOut : 0,
        manualCompact: Boolean(state.pendingManualCompact),
      };
    } else if (isBrowserCheckpointRecord(obj)) {
      state.pendingBrowserCheckpoint = true;
      state.isBrowserHelper = true;
    }
    return;
  }

  if (obj.type === 'GENERIC') {
    if (obj.source === 'MODEL' || obj.source === 'TOOL') {
      state.pendingToolReturns += 1;
      const contentStr = typeof obj.content === 'string' ? obj.content : '';
      const strippedBody = stripToolReturnHeader(contentStr);
      const bytes = contentStr ? Buffer.byteLength(contentStr, 'utf8') : 0;
      const { tool, ambiguous, parallelCount, candidates, explicitTool, signatureTool } =
        resolvePayloadTool(state, obj, strippedBody);

      if (bytes > 0) {
        state.pendingPayloads.push(
          ambiguous
            ? { tool, bytes, ambiguous, parallelCount, candidates }
            : { tool, bytes, ambiguous }
        );
      }

      if (strippedBody) {
        extractHelpersFromReturn(state, strippedBody, explicitTool, signatureTool);
      }
    }
    collectMedia(state, obj.media);
    return;
  }

  if (isPlannerResponseRecord(obj)) {
    const step = advancePlannerCompactionState(state, obj);
    if (!step) return;

    if (step.modelSwitched) state.modelSwitches += 1;

    const cacheHitPct = step.totalContext > 0 ? (step.cachedTok / step.totalContext) * 100 : 0;
    const stepIndex = typeof obj.step_index === 'number' ? obj.step_index : state.steps.length;
    const turnNum = state.steps.length + 1;

    if (step.compacted) {
      state.compactions += 1;
      state.compactionEvents.push({
        stepIndex,
        turnNum,
        ...step.event,
      });
    }

    const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    const tools = toolCalls.map((t) => t?.name).filter(Boolean);
    const incomingBytes = state.pendingPayloads.reduce((sum, p) => sum + p.bytes, 0);
    const heavyReturns = buildHeavyReturns(state);

    state.lastStepToolNames = tools;
    state.lastSubagentRoles = toolCalls
      .filter((t) => t?.name === 'invoke_subagent')
      .map((t) => {
        const args = parseToolArgs(t?.args);
        return unquoteArg(args.Role || args.role || args.TypeName || args.typeName || '');
      });

    const stepToolReturns = state.pendingToolReturns;
    const stepMediaCount = state.pendingMediaCount;
    const stepMediaTypes = [...state.pendingMediaTypes];

    state.steps.push({
      stepIndex,
      turnNum,
      createdAt: obj.created_at || null,
      model: step.stepModel,
      modelLabel: formatModelName(step.stepModel),
      modelSwitched: step.modelSwitched,
      prevModelLabel: step.modelSwitched ? formatModelName(step.prevModel) : '',
      freshTokens: step.fresh,
      cacheReadTokens: step.cachedTok,
      totalContext: step.totalContext,
      outputTokens: step.outTok,
      cacheHitPct: Math.round(cacheHitPct * 10) / 10,
      delta: step.delta,
      compacted: step.compacted,
      manualCompact: step.manualCompact,
      toolsCount: tools.length,
      tools: tools.slice(0, 8),
      toolReturnsCount: stepToolReturns,
      heavyReturns,
      incomingBytes,
      mediaCount: stepMediaCount,
      mediaTypes: stepMediaTypes,
    });

    state.totalFreshInput += step.fresh;
    state.totalCacheRead += step.cachedTok;
    state.totalOutput += step.outTok;
    state.totalToolCalls += tools.length;
    state.totalToolReturns += stepToolReturns;
    state.totalMediaItems += stepMediaCount;
    if (stepMediaCount > 0) state.mediaSteps += 1;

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
    pendingCompaction: state.pendingCompaction ? { ...state.pendingCompaction } : null,
    subagentEntries: [...state.subagentMap.values()],
    compactionEvents: state.compactionEvents.slice(),
    isBrowserHelper: state.isBrowserHelper,
  };
}

function setCacheEntry(cacheMap, key, entry, maxEntries) {
  cacheMap.delete(key);
  cacheMap.set(key, entry);
  if (cacheMap.size > maxEntries) {
    cacheMap.delete(cacheMap.keys().next().value);
  }
}

/**
 * Return a positive integer >= 1 from a numeric input, or `fallback`.
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
export function positiveIntOr(value, fallback) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) {
    return fallback;
  }
  const num = Number(value);
  return Number.isFinite(num) && num >= 1 ? Math.floor(num) : fallback;
}

function readBytesRange(filePath, startOffset, endOffset, fs = DEFAULT_FS_OPS) {
  const len = Math.max(0, endOffset - startOffset);
  if (len === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(len);
  const fd = fs.openSync(filePath, 'r');
  let totalRead = 0;
  try {
    while (totalRead < len) {
      const n = fs.readSync(fd, buf, totalRead, len - totalRead, startOffset + totalRead);
      if (n === 0) break;
      totalRead += n;
    }
  } finally {
    fs.closeSync(fd);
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

function makeUnreadableSnapshot(errorCode, errorMessage) {
  return {
    hasData: false,
    unreadable: true,
    errorCode: errorCode || 'EIO',
    errorMessage: errorMessage || 'Unable to read transcript file',
  };
}

/**
 * Return true when an error reflects a missing path rather than a permission/IO error.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isMissingFsError(err) {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}

/**
 * Incrementally parse a transcript JSONL file using byte offsets and an LRU cache.
 * Distinguishes missing files (null) from unreadable files ({ hasData: false, unreadable: true }).
 *
 * @param {string} filePath
 * @param {Map<string, object>} [cacheMap]
 * @param {{ fsOps?: object }} [options]
 * @returns {object|null}
 */
export function parseTranscriptIncremental(filePath, cacheMap = new Map(), options = {}) {
  if (!filePath) return null;
  const resolvedCache = cacheMap instanceof Map ? cacheMap : new Map();
  const fs = options?.fsOps ? { ...DEFAULT_FS_OPS, ...options.fsOps } : DEFAULT_FS_OPS;

  let st;
  try {
    st = fs.statSync(filePath);
  } catch (err) {
    resolvedCache.delete(filePath);
    if (isMissingFsError(err)) return null;
    return makeUnreadableSnapshot(err?.code, err?.message);
  }

  if (!st.isFile()) {
    resolvedCache.delete(filePath);
    const isDir = st.isDirectory();
    return makeUnreadableSnapshot(
      isDir ? 'EISDIR' : 'EINVAL',
      isDir ? 'Transcript path is a directory' : 'Transcript path is not a regular file'
    );
  }

  try {
    fs.accessSync(filePath, constants.R_OK);
  } catch (err) {
    resolvedCache.delete(filePath);
    if (isMissingFsError(err)) return null;
    return makeUnreadableSnapshot(err?.code || 'EACCES', err?.message);
  }

  const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
  const cached = resolvedCache.get(filePath);

  if (
    cached &&
    cached.ino === st.ino &&
    cached.mtimeMs === st.mtimeMs &&
    cached.rawSize === st.size
  ) {
    // Refresh LRU position.
    setCacheEntry(resolvedCache, filePath, cached, MAX_CACHE_ENTRIES);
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
    chunk = readBytesRange(filePath, entry.offset, st.size, fs);
  } catch (err) {
    resolvedCache.delete(filePath);
    if (isMissingFsError(err)) return null;
    return makeUnreadableSnapshot(err?.code, err?.message);
  }

  const combined = entry.carry.length > 0 ? Buffer.concat([entry.carry, chunk]) : chunk;
  entry.carry = consumeBufferLines(entry.state, combined);
  entry.offset += chunk.length;
  entry.mtimeMs = st.mtimeMs;
  entry.rawSize = st.size;
  entry.sig = sig;
  entry.snapshot = buildSnapshot(entry.state);

  setCacheEntry(resolvedCache, filePath, entry, MAX_CACHE_ENTRIES);

  return { sig, ...entry.snapshot };
}

function readHelperJsonFile(filePath, helperMap, allowFilenameId, ctx) {
  const { cache, fs, maxFileBytes, maxHelpers, maxCacheEntries } = ctx;
  const fileKey = `file:${filePath}`;

  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    cache?.delete(fileKey);
    return;
  }
  if (!st.isFile() || st.size > maxFileBytes) {
    cache?.delete(fileKey);
    return;
  }

  const cached = cache?.get(fileKey);
  if (
    cached &&
    cached.ino === st.ino &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size &&
    cached.allowFilenameId === allowFilenameId &&
    cached.maxHelpers === maxHelpers
  ) {
    setCacheEntry(cache, fileKey, cached, maxCacheEntries);
    if (cached.truncated) helperMap[HELPER_TRUNCATED_SYM] = true;
    for (const entry of cached.entries) {
      upsertHelperEntry(helperMap, entry.id, entry.role, maxHelpers);
    }
    return;
  }

  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    cache?.delete(fileKey);
    return;
  }

  const fileMap = new Map();
  try {
    const parsed = JSON.parse(raw);
    collectHelpersFromValue(parsed, fileMap, false, maxHelpers);
    if (allowFilenameId && fileMap.size === 0 && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const stem = basename(filePath, '.json');
      if (ID_RE.test(stem)) {
        upsertHelperEntry(fileMap, stem, pickHelperRole(parsed), maxHelpers);
      }
    }
  } catch {
    // Cache empty entries for unchanged malformed JSON so repeated polls skip re-parsing.
  }

  const entries = [...fileMap.values()];
  const fileTruncated = Boolean(fileMap[HELPER_TRUNCATED_SYM]);
  if (fileTruncated) helperMap[HELPER_TRUNCATED_SYM] = true;
  if (cache) {
    setCacheEntry(
      cache,
      fileKey,
      {
        ino: st.ino,
        mtimeMs: st.mtimeMs,
        size: st.size,
        allowFilenameId,
        maxHelpers,
        truncated: fileTruncated,
        entries,
      },
      maxCacheEntries
    );
  }
  for (const entry of entries) {
    upsertHelperEntry(helperMap, entry.id, entry.role, maxHelpers);
  }
}

/**
 * Discover helper/worker records persisted under `<convDir>/.system_generated/`.
 * Strictly read-only, bounded by file size and entry count, and optionally mtime-cached.
 *
 * @param {string} convDir
 * @param {{ cache?: Map<string, object>, maxFileBytes?: number, maxDirFiles?: number, maxHelpers?: number, maxCacheEntries?: number, fsOps?: object }} [options]
 * @returns {Array<{id: string, role: string}>}
 */
export function discoverDiskHelpers(convDir, options = {}) {
  if (!convDir) return [];
  const cache = options?.cache instanceof Map ? options.cache : null;
  const fs = options?.fsOps ? { ...DEFAULT_FS_OPS, ...options.fsOps } : DEFAULT_FS_OPS;
  const maxFileBytes = positiveIntOr(options?.maxFileBytes, DEFAULT_HELPER_MAX_FILE_BYTES);
  const maxDirFiles = positiveIntOr(options?.maxDirFiles, DEFAULT_HELPER_DIR_MAX_FILES);
  const maxHelpers = positiveIntOr(options?.maxHelpers, MAX_SUBAGENT_REFS);
  const maxCacheEntries = positiveIntOr(options?.maxCacheEntries, MAX_HELPER_CACHE_ENTRIES);
  const ctx = { cache, fs, maxFileBytes, maxHelpers, maxCacheEntries };

  const sysDir = join(convDir, '.system_generated');
  const helperMap = new Map();

  for (const sub of HELPER_SCAN_DIRS) {
    const dirPath = join(sysDir, sub);
    const dirKey = `dir:${dirPath}`;
    let dirSt;
    try {
      dirSt = fs.statSync(dirPath);
    } catch {
      cache?.delete(dirKey);
      continue;
    }
    if (!dirSt.isDirectory()) {
      cache?.delete(dirKey);
      continue;
    }

    const cachedDir = cache?.get(dirKey);
    let names;
    let dirTruncated = false;
    if (
      cachedDir &&
      cachedDir.ino === dirSt.ino &&
      cachedDir.mtimeMs === dirSt.mtimeMs &&
      cachedDir.maxDirFiles === maxDirFiles
    ) {
      setCacheEntry(cache, dirKey, cachedDir, maxCacheEntries);
      names = cachedDir.names;
      dirTruncated = Boolean(cachedDir.truncated);
    } else {
      try {
        const allJson = fs
          .readdirSync(dirPath)
          .filter((n) => n.endsWith('.json'))
          .sort();
        dirTruncated = allJson.length > maxDirFiles;
        names = allJson.slice(0, maxDirFiles);
      } catch {
        cache?.delete(dirKey);
        continue;
      }
      if (cache) {
        setCacheEntry(
          cache,
          dirKey,
          {
            ino: dirSt.ino,
            mtimeMs: dirSt.mtimeMs,
            maxDirFiles,
            truncated: dirTruncated,
            names,
          },
          maxCacheEntries
        );
      }
    }
    if (dirTruncated) helperMap[HELPER_TRUNCATED_SYM] = true;

    for (const name of names) {
      readHelperJsonFile(join(dirPath, name), helperMap, true, ctx);
    }
  }

  for (const fileName of HELPER_SCAN_FILES) {
    readHelperJsonFile(join(sysDir, fileName), helperMap, false, ctx);
  }

  const out = [...helperMap.values()];
  if (helperMap[HELPER_TRUNCATED_SYM]) {
    Object.defineProperty(out, HELPER_TRUNCATED_SYM, { value: true });
  }
  return out;
}

/**
 * Recursively parse and aggregate reachable subagents and swarm/team workers via bounded BFS.
 *
 * @param {Array<{id: string, role?: string}>} subagentEntries
 * @param {string} parentConvId
 * @param {(convId: string) => string|object|null} findTranscriptPath
 * @param {Map<string, object>} [cacheMap]
 * @param {{ maxHelpers?: number, discoverHelpers?: (convId: string, transcriptPath: string|null) => Array<{id: string, role?: string}>, parentTranscriptPath?: string|null }} [options]
 * @returns {{ sigPart: string, summary: object|null }}
 */
export function aggregateSubagents(
  subagentEntries,
  parentConvId,
  findTranscriptPath,
  cacheMap = new Map(),
  options = {}
) {
  const maxHelpers = positiveIntOr(options?.maxHelpers, DEFAULT_MAX_HELPERS);
  const discoverHelpers =
    typeof options?.discoverHelpers === 'function' ? options.discoverHelpers : null;

  const visited = new Set();
  if (parentConvId) visited.add(parentConvId);

  const queue = [];
  const queuedNodeById = new Map();
  let truncated = false;

  const enqueue = (entry) => {
    const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
    if (!id || !ID_RE.test(id)) return;
    const role = typeof entry?.role === 'string' ? entry.role.trim() : '';

    if (visited.has(id)) {
      const existing = queuedNodeById.get(id);
      if (existing && !existing.role && role) {
        existing.role = role;
      }
      return;
    }

    if (queue.length >= maxHelpers) {
      truncated = true;
      return;
    }

    visited.add(id);
    const node = { id, role };
    queue.push(node);
    queuedNodeById.set(id, node);
  };

  for (const entry of subagentEntries || []) {
    enqueue(entry);
  }

  if (discoverHelpers && parentConvId) {
    try {
      const rootDisk = discoverHelpers(parentConvId, options?.parentTranscriptPath ?? null);
      if (rootDisk?.[HELPER_TRUNCATED_SYM]) truncated = true;
      for (const entry of rootDisk || []) enqueue(entry);
    } catch {
      // Ignore unreadable helper discovery errors.
    }
  }

  if (queue.length === 0) {
    return { sigPart: '', summary: null };
  }

  let totalInput = 0;
  let cacheRead = 0;
  let freshInput = 0;
  let output = 0;
  let steps = 0;
  const sigTokens = [];
  const items = [];

  for (let i = 0; i < queue.length; i += 1) {
    const node = queue[i];
    const located = findTranscriptPath ? findTranscriptPath(node.id) : null;
    const locator =
      located && typeof located === 'object'
        ? located
        : { status: located ? 'found' : 'missing', path: located || null };
    const subPath = locator.path || null;

    const snap =
      locator.status === 'unreadable'
        ? { unreadable: true, errorCode: locator.errorCode }
        : subPath
          ? parseTranscriptIncremental(subPath, cacheMap)
          : null;

    let sigToken = 'pending';
    if (snap?.unreadable) {
      const errorCode = snap.errorCode || 'EIO';
      sigToken = `unreadable:${errorCode}`;
      items.push({
        id: node.id,
        role: node.role,
        modelLabel: 'Unreadable',
        unreadable: true,
        errorCode,
        steps: 0,
        totalInput: 0,
        cacheHitPct: 0,
        output: 0,
      });
    } else if (snap && snap.hasData) {
      sigToken = snap.sig;
      totalInput += snap.totals.totalInput;
      cacheRead += snap.totals.cacheRead;
      freshInput += snap.totals.freshInput;
      output += snap.totals.output;
      steps += snap.modelSteps;
      items.push({
        id: node.id,
        role: node.role,
        modelLabel: snap.modelLabel,
        steps: snap.modelSteps,
        totalInput: snap.totals.totalInput,
        cacheHitPct: snap.totals.sessionCacheHitPct,
        output: snap.totals.output,
      });
    } else {
      sigToken = snap?.sig || 'pending';
      items.push({
        id: node.id,
        role: node.role,
        modelLabel: 'Pending',
        steps: 0,
        totalInput: 0,
        cacheHitPct: 0,
        output: 0,
      });
    }
    sigTokens.push(sigToken);

    if (snap && Array.isArray(snap.subagentEntries)) {
      for (const child of snap.subagentEntries) enqueue(child);
    }
    if (discoverHelpers) {
      try {
        const childDisk = discoverHelpers(node.id, subPath || null);
        if (childDisk?.[HELPER_TRUNCATED_SYM]) truncated = true;
        for (const child of childDisk || []) enqueue(child);
      } catch {
        // Ignore unreadable helper discovery errors.
      }
    }
  }

  const sigParts = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const node = queuedNodeById.get(item.id);
    if (node && node.role && !item.role) {
      item.role = node.role;
    }
    sigParts.push(`${item.id}:${sigTokens[i]}:${encodeURIComponent(item.role || '')}`);
  }

  const cacheHitPct = totalInput > 0 ? Math.round((cacheRead / totalInput) * 1000) / 10 : 0;
  const sigPart = `${sigParts.join(',')}${truncated ? '|truncated' : ''}`;

  return {
    sigPart,
    summary: {
      count: items.length,
      totalInput,
      cacheRead,
      freshInput,
      output,
      steps,
      cacheHitPct,
      truncated,
      items,
    },
  };
}
