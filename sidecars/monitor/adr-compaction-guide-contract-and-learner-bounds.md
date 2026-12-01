# ADR: Frozen `compactionGuide` Snapshot Contract and Bounded Auto-Compaction Learner

**Status:** Accepted  
**Applies to:** `sidecars/monitor/service.mjs`, `sidecars/monitor/compaction-learner.mjs`, `sidecars/monitor/parser.mjs`

## Context

Context Monitor must surface honest early-warning thresholds (`"Getting heavy"` and learned `"Auto-compact (observed)"`) across models without guessing provider auto-compaction limits (`C3`), without modifying Antigravity logs (`C1`), without blocking initial sidecar responses while scanning local transcripts, and with zero external runtime or test dependencies. Because `compactionGuide` is a cross-epic contract produced by the backend (`service.mjs` + `compaction-learner.mjs`) and consumed by browser UI modules (`chart-guides.js`, `app.js`, and Phase 3 heads-up/explanation features), its schema, deduplication rules, startup scan bounds, and threshold math must be explicit and stable.

## Decision

### 1. Frozen `compactionGuide` Snapshot Contract and `null` No-Data Rule

- On active snapshots (`hasData: true`), `/api/context` attaches a read-only `Object.freeze(...)` `compactionGuide` object built by `computeCompactionGuide()` (`sidecars/monitor/compaction-learner.mjs`):
  - `observedCompactTokens`: `number | null` — positive integer median (`Math.round(...) > 0`) of observed pre-compaction context sizes for the active model, or `null` when `sampleCount === 0` (including sub-`0.5` or non-numeric inputs rejected after rounding by `toFiniteNumber`).
  - `sampleCount`: `number` — integer count of distinct conversations with at least one genuine auto-compaction for that model (`0` when `observedCompactTokens === null`).
  - `heavyAt`: `number` — token threshold for `"Getting heavy"`.
  - `heavyBasis`: `'learned' | 'starter_capped' | 'starter_default'` — provenance of `heavyAt`.
  - `scanState`: `'scanning' | 'ready' | 'error'` — status of the background startup scan.
- On all four `hasData: false` states (`no_conversation`, `unreadable`, `waiting_for_transcript`, `waiting_for_first_turn`), `service.mjs` emits `compactionGuide: null`. ETag construction handles `null` safely via `guideSig = 'none'`, while `hasData: true` encodes `scanState:observedCompactTokens:sampleCount:heavyAt:heavyBasis` into the ETag so `'scanning' -> 'ready'` transitions (even with `0` observations), `0 -> 1` promotions, `sampleCount`-only changes with an unchanged median, and model switches all invalidate ETags.
- Internal learner fields (`subagentEntries`, `compactionEvents`, `isBrowserHelper`) remain stripped from `/api/context`, while public `steps[]` exposes per-step `manualCompact: boolean` (`true` only on a compaction step immediately following a manual `/compact` input).

### 2. Per-`(model, convId)` Median Deduplication and Genuine Filtering

- Compaction drop detection (`isCompactionDrop` in `sidecars/monitor/parser.mjs`) requires `prevTotalContext > 15_000`, `totalContext > 0`, and `totalContext < prevTotalContext * 0.72`. Shared `advancePlannerCompactionState(state, obj)` preserves `prevTotalContext` and pending flags across zero-context output-only steps (`totalContext === 0`, `output_tokens > 0`, `delta: 0`).
- `isGenuineAutoCompaction` rejects non-drops, missing/mismatched models, `modelSwitched`, manual `/compact` inputs (`manualCompact`), `Browser Session Checkpoint` records (`browserCheckpoint` / `isBrowserHelper`), and helper conversations (`discoverDiskHelpers` and live `markHelpers()`).
- Within each `(model, convId)` pair, multiple genuine auto-compactions collapse to that conversation's integer median via `computeMedian` (`Math.round((a + b) / 2)` for even counts). Across conversations for a model (`Map<modelKey, Map<convKey, chatMedian>>`), `observedCompactTokens` is the integer median of per-conversation medians. Live updates (`recordLiveTranscript`) replace prior observations for the same `convId` idempotently and guard against stale startup writes via `liveUpdatedConvIds`.

### 3. Non-Blocking Startup Scan with Initial `setImmediate` Yield and Bounds

- `runStartupScan()` yields immediately before touching the filesystem (`await new Promise((resolve) => setImmediate(resolve))`) so synchronous initial `handleContext()` requests return promptly with `scanState: 'scanning'` while background learning proceeds asynchronously. Helper directory discovery yields every `32` brain directories via `setImmediate`.
- Resource caps in `sidecars/monitor/compaction-learner.mjs`:
  - `DEFAULT_MAX_BRAIN_DIRS = 500` brain directories enumerated across `appDataDirs`.
  - `DEFAULT_MAX_FILES = 150` newest candidate `transcript.jsonl` files (sorted by `mtimeMs` descending, tie-broken by `convId`).
  - `DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024` (`4 MB`) per transcript file; larger files are skipped.
  - `DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024` (`32 MB`) cumulative read budget across scanned transcripts, streamed in `64 KB` (`64 * 1024`) chunks.
- Error and truncation safety: missing paths (`ENOENT`, `ENOTDIR`) and permission-denied `brain/` roots (`EACCES`, `EPERM`) are skipped silently so readable sibling `appDataDirs` still complete to `scanState: 'ready'`, while fatal errors (e.g., `EIO`) transition to `scanState: 'error'`. Prefix-truncated reads (`offset < st.size`, e.g., when hitting `maxTotalBytes` mid-file) return `truncated: true` with `genuineEvents: []` and are skipped by `runStartupScan()` so trailing `# Browser Session Checkpoint` records or partial histories cannot taint medians.
- Helper metadata caching (`MAX_HELPER_CACHE_ENTRIES = 2048` in `parser.mjs`) prevents self-eviction thrashing near the `64`-helper cap and isolates cached helper-file entries by `maxHelpers`.

### 4. Learned vs. Starter Threshold Math

- **Learned (`sampleCount >= 1`, `observedCompactTokens > 0`):** `heavyAt = Math.round(observedCompactTokens * 0.75)` with `heavyBasis: 'learned'`.
- **Unlearned (`sampleCount === 0`, `observedCompactTokens === null`):** `heavyAt = Math.min(160_000, Math.round(0.70 * contextWindow))` when `contextWindow > 0`:
  - If `Math.round(0.70 * contextWindow) < 160_000`, `heavyBasis` is `'starter_capped'` (e.g., `140_000` for `200_000` windows).
  - Otherwise (or when `contextWindow` is missing/`<= 0`), `heavyAt = 160_000` with `heavyBasis: 'starter_default'`.
- No guessed `observedCompactTokens` value is ever synthesized before at least one genuine auto-compaction is observed locally (`C3`).

## Trade-offs & Consequences

- **Bounded recency vs. complete archive scan:** Capping enumeration (`500` brain dirs before `mtimeMs` sorting, `150` files, `4 MB`/file, `32 MB` total) bounds startup I/O, latency, and memory on large local histories, at the cost that older or `> 4 MB` conversations are skipped on startup until actively polled live.
- **Per-`(model, convId)` deduplication vs. event-weighted medians:** Equal weighting per conversation prevents a single marathon session from skewing a model's threshold, while compressing within-conversation variance to one median.
- **Strict truncation & permission resilience vs. partial recall:** Rejecting prefix-truncated transcripts (`truncated: true`) sacrifices potential early events near the `32 MB` boundary to guarantee a trailing browser-helper checkpoint cannot be missed; skipping `EACCES`/`EPERM` `brain/` roots keeps healthy sibling roots usable instead of failing the entire learner to `'error'`.
- **`compactionGuide: null` on `hasData: false` vs. starter payloads:** Emitting `null` across all four no-data states prevents downstream UI consumers from displaying model guides before a transcript turn exists and simplifies null-safe snapshot checks.
