/**
 * Per-model automatic compaction threshold learner and capped async startup scanner.
 *
 * Strictly local and read-only on Antigravity conversation logs.
 * Intentionally uses only Node.js built-ins and exports from `./parser.mjs`
 * to keep the sidecar module graph acyclic (`service.mjs -> { parser, compaction-learner }`).
 */
import { promises as fsPromisesDefault } from 'node:fs';
import { join } from 'node:path';
import {
  ID_RE,
  advancePlannerCompactionState,
  discoverDiskHelpers,
  isBrowserCheckpointRecord,
  isCompactionCheckpointRecord,
  isCompactionDrop,
  isManualCompactInput,
  isMissingFsError,
  isPlannerResponseRecord,
  positiveIntOr,
} from './parser.mjs';

export { isBrowserCheckpointRecord, isCompactionCheckpointRecord, isManualCompactInput };

const DEFAULT_HEAVY_AT = 360_000;
const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 96 * 1024 * 1024;
const DEFAULT_MAX_BRAIN_DIRS = 4000;
const READ_CHUNK_BYTES = 64 * 1024;
const EFFORT_SUFFIX_RE =
  /(?:-(?:tiered|effort))?-(?:xhigh|extra[-_]?high|high|medium|low|minimal)$/;
const PRESERVED_CAPABILITY_SUFFIX_RE = /-(?:1m|thinking)$/;

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function normalizeModelKey(model) {
  return typeof model === 'string' ? model.trim().toLowerCase() : '';
}

/**
 * Normalize a model ID into a compaction-learning bucket by stripping trailing
 * thinking-effort modifiers (e.g. `-high`, `-xhigh`, `-tiered-high`, `-medium`)
 * so effort variants of the same model pool observations together without merging
 * distinct models or explicit `-1m` context variants.
 *
 * @param {string} model
 * @returns {string}
 */
export function normalizeCompactionModelKey(model) {
  let key = normalizeModelKey(model);
  if (!key) return '';
  const preservedTags = [];
  let prev = '';
  while (key !== prev) {
    prev = key;
    const strippedEffort = key.replace(EFFORT_SUFFIX_RE, '');
    if (strippedEffort !== key) {
      key = strippedEffort;
      continue;
    }
    const capMatch = key.match(PRESERVED_CAPABILITY_SUFFIX_RE);
    if (capMatch) {
      preservedTags.unshift(capMatch[0]);
      key = key.slice(0, -capMatch[0].length);
    }
  }
  return preservedTags.length > 0 ? `${key}${preservedTags.join('')}` : key;
}

function normalizeConvId(convId) {
  return typeof convId === 'string' ? convId.trim().toLowerCase() : '';
}

/**
 * Compute the exact integer median of a list of numeric token counts.
 * Odd counts return the middle value; even counts return `Math.round((a + b) / 2)`.
 *
 * @param {number[]} values
 * @returns {number|null}
 */
export function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values
    .map(toFiniteNumber)
    .filter((v) => v !== null)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Return true when a candidate compaction event reflects a genuine automatic compaction.
 * Excludes non-drops, zero-token steps, missing/mismatched models, mid-chat model switches,
 * manual `/compact` prompts, browser helper checkpoints, and helper transcripts.
 *
 * @param {object} event
 * @returns {boolean}
 */
export function isGenuineAutoCompaction(event) {
  if (!event || typeof event !== 'object') return false;
  const preTokens = toFiniteNumber(event.preTokens ?? event.prevTotalContext ?? 0);
  const postTokens = toFiniteNumber(event.postTokens ?? event.totalContext ?? 0);
  if (preTokens === null || postTokens === null) return false;
  if (!isCompactionDrop(preTokens, postTokens)) return false;

  const rawPrev = normalizeModelKey(event.prevModel);
  const rawStep = normalizeModelKey(event.model ?? event.stepModel);
  const prevKey = normalizeCompactionModelKey(rawPrev);
  const stepKey = normalizeCompactionModelKey(rawStep);
  if (!prevKey || !stepKey || prevKey !== stepKey) return false;
  let sawInterveningModel = false;
  if (Array.isArray(event.interveningModels)) {
    for (const rawIntervening of event.interveningModels) {
      const interveningKey = normalizeCompactionModelKey(rawIntervening);
      if (interveningKey) {
        sawInterveningModel = true;
        if (interveningKey !== stepKey) return false;
      }
    }
  }
  if (!sawInterveningModel && event.modelSwitched && rawPrev === rawStep) return false;
  if (event.manualCompact) return false;
  if (event.browserCheckpoint) return false;
  if (event.isBrowserHelper || event.isHelper) return false;
  return true;
}

/**
 * Build a frozen read-only `compactionGuide` snapshot summary for the active model.
 *
 * @param {{ observedCompactTokens?: number|null, sampleCount?: number, contextWindow?: number, scanState?: 'scanning'|'ready'|'error' }} [params]
 * @returns {Readonly<{ observedCompactTokens: number|null, sampleCount: number, heavyAt: number, heavyBasis: 'learned'|'starter_capped'|'starter_default', scanState: 'scanning'|'ready'|'error' }>}
 */
export function computeCompactionGuide({
  observedCompactTokens = null,
  sampleCount = 0,
  contextWindow = 0,
  scanState = 'ready',
} = {}) {
  const parsedCount = toFiniteNumber(sampleCount);
  const flooredCount = parsedCount !== null ? Math.floor(parsedCount) : 0;
  const validCount = flooredCount >= 1 ? flooredCount : 0;

  const parsedObserved = validCount > 0 ? toFiniteNumber(observedCompactTokens) : null;
  const roundedObserved = parsedObserved !== null ? Math.round(parsedObserved) : null;
  const validObserved =
    roundedObserved !== null && roundedObserved > 0 ? roundedObserved : null;

  const finalCount = validObserved !== null ? validCount : 0;
  const safeScanState =
    scanState === 'scanning' || scanState === 'ready' || scanState === 'error'
      ? scanState
      : 'ready';

  let heavyAt;
  let heavyBasis;
  if (validObserved !== null) {
    heavyAt = Math.round(validObserved * 0.75);
    heavyBasis = 'learned';
  } else {
    const win = toFiniteNumber(contextWindow);
    if (win !== null && win > 0) {
      const seventyPct = Math.round(win * 0.7);
      if (seventyPct < DEFAULT_HEAVY_AT) {
        heavyAt = seventyPct;
        heavyBasis = 'starter_capped';
      } else {
        heavyAt = DEFAULT_HEAVY_AT;
        heavyBasis = 'starter_default';
      }
    } else {
      heavyAt = DEFAULT_HEAVY_AT;
      heavyBasis = 'starter_default';
    }
  }

  return Object.freeze({
    observedCompactTokens: validObserved,
    sampleCount: finalCount,
    heavyAt,
    heavyBasis,
    scanState: safeScanState,
  });
}

function consumeCompleteLines(combinedBuf, onLine) {
  let pos = 0;
  let nl = combinedBuf.indexOf(0x0a, pos);
  while (nl !== -1) {
    onLine(combinedBuf.subarray(pos, nl).toString('utf8'));
    pos = nl + 1;
    nl = combinedBuf.indexOf(0x0a, pos);
  }
  return pos >= combinedBuf.length ? Buffer.alloc(0) : Buffer.from(combinedBuf.subarray(pos));
}

/**
 * Stream a transcript JSONL file in async 64 KB chunks and extract candidate + genuine auto-compactions.
 * Strictly read-only; unreadable, oversized, or prefix-truncated files are excluded without throwing.
 *
 * @param {string} filePath
 * @param {{ maxFileBytes?: number, maxReadBytes?: number, chunkBytes?: number, fsPromises?: object }} [options]
 * @returns {Promise<{ events: object[], genuineEvents: object[], isBrowserHelper: boolean, bytesRead: number, truncated: boolean, unreadable?: boolean, errorCode?: string, skippedOversized?: boolean }>}
 */
export async function scanTranscriptForCompactions(filePath, options = {}) {
  if (!filePath) {
    return {
      events: [],
      genuineEvents: [],
      isBrowserHelper: false,
      bytesRead: 0,
      truncated: false,
    };
  }

  const maxFileBytes = positiveIntOr(options?.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
  const maxReadBytes = positiveIntOr(options?.maxReadBytes, maxFileBytes);
  const chunkBytes = positiveIntOr(options?.chunkBytes, READ_CHUNK_BYTES);
  const fsPromises = options?.fsPromises
    ? { ...fsPromisesDefault, ...options.fsPromises }
    : fsPromisesDefault;

  const state = {
    latestModel: '',
    prevContextModel: '',
    prevTotalContext: 0,
    pendingManualCompact: false,
    pendingBrowserCheckpoint: false,
    pendingCompaction: null,
    interveningModels: [],
  };
  let isBrowserHelper = false;
  const events = [];

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') return;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (obj.type === 'USER_INPUT') {
      if (isManualCompactInput(obj)) state.pendingManualCompact = true;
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
          preTokens: cpPre > 0 ? cpPre : state.prevTotalContext || 0,
          manualCompact: Boolean(state.pendingManualCompact),
          summaryTokens: Number.isFinite(cpOut) && cpOut > 0 ? cpOut : 0,
        };
      } else if (isBrowserCheckpointRecord(obj)) {
        state.pendingBrowserCheckpoint = true;
        isBrowserHelper = true;
      }
      return;
    }

    if (!isPlannerResponseRecord(obj)) return;

    const step = advancePlannerCompactionState(state, obj);
    if (step?.event) {
      events.push(step.event);
    }
  };

  let handle = null;
  let offset = 0;
  let fileSize = 0;
  try {
    handle = await fsPromises.open(filePath, 'r');
    const st = await handle.stat();
    if (!st.isFile()) {
      return {
        events: [],
        genuineEvents: [],
        isBrowserHelper: false,
        bytesRead: 0,
        truncated: false,
        unreadable: true,
        errorCode: st.isDirectory() ? 'EISDIR' : 'EINVAL',
      };
    }
    fileSize = st.size;
    if (st.size > maxFileBytes) {
      return {
        events: [],
        genuineEvents: [],
        isBrowserHelper: false,
        bytesRead: 0,
        truncated: false,
        skippedOversized: true,
      };
    }

    const readLimit = Math.min(st.size, maxFileBytes, maxReadBytes);
    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1, readLimit)));
    let carry = Buffer.alloc(0);

    while (offset < readLimit) {
      const toRead = Math.min(buf.length, readLimit - offset);
      const { bytesRead } = await handle.read(buf, 0, toRead, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      carry = consumeCompleteLines(combined, handleLine);
    }

    if (carry.length > 0 && offset >= st.size) {
      const tail = carry.toString('utf8').trim();
      if (tail && tail[0] === '{') handleLine(tail);
    }
  } catch (err) {
    return {
      events: [],
      genuineEvents: [],
      isBrowserHelper: false,
      bytesRead: offset,
      truncated: false,
      unreadable: true,
      errorCode: err?.code || 'EIO',
    };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close errors on read-only handles.
      }
    }
  }

  const truncated = offset < fileSize;
  const genuineEvents =
    isBrowserHelper || truncated ? [] : events.filter(isGenuineAutoCompaction);
  return {
    events,
    genuineEvents,
    isBrowserHelper,
    bytesRead: offset,
    truncated,
  };
}

/**
 * Create a non-blocking per-model auto-compaction learner backed by a capped startup scan
 * and idempotent live-transcript updates.
 *
 * @param {{
 *   appDataDirs?: string[] | (() => string[]),
 *   maxFiles?: number,
 *   maxFileBytes?: number,
 *   maxTotalBytes?: number,
 *   maxBrainDirs?: number,
 *   chunkBytes?: number,
 *   fsPromises?: object,
 *   fsOps?: object,
 * }} [options]
 */
export function createCompactionLearner(options = {}) {
  const getAppDataDirs = options?.appDataDirs ?? [];
  const maxFiles = positiveIntOr(options?.maxFiles, DEFAULT_MAX_FILES);
  const maxFileBytes = positiveIntOr(options?.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
  const maxTotalBytes = positiveIntOr(options?.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES);
  const maxBrainDirs = positiveIntOr(options?.maxBrainDirs, DEFAULT_MAX_BRAIN_DIRS);
  const chunkBytes = positiveIntOr(options?.chunkBytes, READ_CHUNK_BYTES);
  const fsPromises = options?.fsPromises
    ? { ...fsPromisesDefault, ...options.fsPromises }
    : fsPromisesDefault;
  const fsOps = options?.fsOps;

  /** @type {'scanning'|'ready'|'error'} */
  let scanState = 'scanning';
  /** @type {Map<string, Map<string, number>>} modelKey -> (convKey -> chatMedianPreTokens) */
  const observationsByModel = new Map();
  const helperIds = new Set();
  const liveUpdatedConvIds = new Set();

  function removeConvFromObservations(convKey) {
    for (const [mKey, convMap] of observationsByModel.entries()) {
      convMap.delete(convKey);
      if (convMap.size === 0) observationsByModel.delete(mKey);
    }
  }

  function markHelpers(ids) {
    for (const rawId of ids || []) {
      const convKey = normalizeConvId(rawId);
      if (!convKey || !ID_RE.test(convKey)) continue;
      if (!helperIds.has(convKey)) {
        helperIds.add(convKey);
        removeConvFromObservations(convKey);
      }
    }
  }

  function applyTranscriptEvents(convId, events, { isBrowserHelper = false, isLive = false } = {}) {
    const convKey = normalizeConvId(convId);
    if (!convKey || !ID_RE.test(convKey)) return;
    if (!isLive && liveUpdatedConvIds.has(convKey)) return;
    if (isLive) liveUpdatedConvIds.add(convKey);

    if (isBrowserHelper || helperIds.has(convKey)) {
      removeConvFromObservations(convKey);
      return;
    }

    const byModel = new Map();
    for (const ev of events || []) {
      if (!isGenuineAutoCompaction(ev)) continue;
      const mKey = normalizeCompactionModelKey(ev.model ?? ev.stepModel);
      if (!mKey) continue;
      let list = byModel.get(mKey);
      if (!list) {
        list = [];
        byModel.set(mKey, list);
      }
      list.push(Number(ev.preTokens ?? ev.prevTotalContext));
    }

    for (const [mKey, convMap] of observationsByModel.entries()) {
      if (!byModel.has(mKey)) {
        convMap.delete(convKey);
        if (convMap.size === 0) observationsByModel.delete(mKey);
      }
    }

    for (const [mKey, preList] of byModel.entries()) {
      const chatMedian = computeMedian(preList);
      if (chatMedian === null) continue;
      let convMap = observationsByModel.get(mKey);
      if (!convMap) {
        convMap = new Map();
        observationsByModel.set(mKey, convMap);
      }
      convMap.set(convKey, chatMedian);
    }
  }

  function recordLiveTranscript(convId, events, opts = {}) {
    applyTranscriptEvents(convId, events, {
      isBrowserHelper: Boolean(opts?.isBrowserHelper),
      isLive: true,
    });
  }

  function getGuide(model, contextWindow) {
    const mKey = normalizeCompactionModelKey(model);
    const convMap = mKey ? observationsByModel.get(mKey) : null;
    const sampleCount = convMap ? convMap.size : 0;
    const observedCompactTokens = sampleCount > 0 ? computeMedian([...convMap.values()]) : null;
    return computeCompactionGuide({
      observedCompactTokens,
      sampleCount,
      contextWindow,
      scanState,
    });
  }

  async function runStartupScan() {
    // Yield first so synchronous initial handleContext() always observes 'scanning'.
    await new Promise((resolve) => setImmediate(resolve));

    try {
      const dirs = typeof getAppDataDirs === 'function' ? getAppDataDirs() : getAppDataDirs;
      const brainDirs = [];

      for (const appData of dirs || []) {
        if (brainDirs.length >= maxBrainDirs) break;
        if (!appData) continue;
        const brainRoot = join(appData, 'brain');
        let entries;
        try {
          entries = await fsPromises.readdir(brainRoot);
        } catch (err) {
          if (isMissingFsError(err) || err?.code === 'EACCES' || err?.code === 'EPERM') continue;
          throw err;
        }
        for (const name of entries) {
          if (brainDirs.length >= maxBrainDirs) break;
          if (typeof name !== 'string' || !ID_RE.test(name)) continue;
          brainDirs.push({
            convId: name,
            convDir: join(brainRoot, name),
          });
        }
      }

      const helperCache = new Map();
      for (let i = 0; i < brainDirs.length; i += 1) {
        if (i > 0 && i % 32 === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        try {
          const helpers = discoverDiskHelpers(brainDirs[i].convDir, {
            cache: helperCache,
            ...(fsOps ? { fsOps } : {}),
          });
          if (helpers.length > 0) {
            markHelpers(helpers.map((h) => h.id));
          }
        } catch {
          // Skip unreadable helper metadata directories silently.
        }
      }

      const candidates = [];
      for (const entry of brainDirs) {
        const convKey = normalizeConvId(entry.convId);
        if (helperIds.has(convKey)) continue;
        const transcriptPath = join(entry.convDir, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const st = await fsPromises.stat(transcriptPath);
          if (!st.isFile() || st.size <= 0 || st.size > maxFileBytes) continue;
          candidates.push({
            convId: entry.convId,
            path: transcriptPath,
            mtimeMs: st.mtimeMs,
          });
        } catch {
          // Silently skip missing or unreadable peer transcripts/dirs.
        }
      }

      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.convId.localeCompare(b.convId));
      const limited = candidates.slice(0, maxFiles);

      let totalBytesRead = 0;
      for (const candidate of limited) {
        if (totalBytesRead >= maxTotalBytes) break;
        const convKey = normalizeConvId(candidate.convId);
        if (helperIds.has(convKey) || liveUpdatedConvIds.has(convKey)) continue;

        const remainingTotal = maxTotalBytes - totalBytesRead;
        const res = await scanTranscriptForCompactions(candidate.path, {
          maxFileBytes,
          maxReadBytes: Math.min(maxFileBytes, remainingTotal),
          chunkBytes,
          fsPromises,
        });
        totalBytesRead += res.bytesRead;
        if (
          !res.unreadable &&
          !res.truncated &&
          !res.isBrowserHelper &&
          res.genuineEvents.length > 0
        ) {
          applyTranscriptEvents(candidate.convId, res.genuineEvents, {
            isBrowserHelper: false,
            isLive: false,
          });
        }
      }

      scanState = 'ready';
    } catch {
      scanState = 'error';
    }
  }

  const scanPromise = runStartupScan();

  return {
    getGuide,
    recordLiveTranscript,
    markHelpers,
    getScanState: () => scanState,
    whenReady: () => scanPromise,
  };
}
