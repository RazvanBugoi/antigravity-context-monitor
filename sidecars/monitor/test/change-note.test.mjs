import test from 'node:test';
import assert from 'node:assert/strict';
import { createMonitorDom, loadMonitorAppModule } from './dom-harness.mjs';

function setupChangeNote() {
  const dom = createMonitorDom();
  const { changeNote } = loadMonitorAppModule({
    window: dom.window,
    document: dom.document,
    disableAutoBoot: true,
  });
  return { dom, changeNote };
}

function makeStep(turnNum, overrides = {}) {
  return {
    turnNum,
    createdAt: 'createdAt' in overrides ? overrides.createdAt : `2026-12-01T08:${String(Math.min(59, turnNum)).padStart(2, '0')}:00Z`,
    totalContext: overrides.totalContext ?? 40_000 + turnNum * 5_000,
    cacheReadTokens: overrides.cacheReadTokens ?? 35_000,
    freshTokens: overrides.freshTokens ?? 5_000,
    outputTokens: overrides.outputTokens ?? 300,
    cacheHitPct: overrides.cacheHitPct ?? 85,
    delta: overrides.delta ?? 5_000,
    compacted: Boolean(overrides.compacted),
    manualCompact: Boolean(overrides.manualCompact),
    model: overrides.model ?? 'gemini-3-1-pro-high',
    modelLabel: overrides.modelLabel ?? 'Gemini 3.1 Pro High',
    modelSwitched: Boolean(overrides.modelSwitched),
    prevModelLabel: overrides.prevModelLabel ?? '',
    mediaCount: overrides.mediaCount ?? 0,
    mediaTypes: overrides.mediaTypes ?? [],
    toolReturnsCount: overrides.toolReturnsCount ?? 0,
    incomingBytes: overrides.incomingBytes ?? 0,
    heavyReturns: overrides.heavyReturns ?? [],
  };
}

test('fmtFriendlyGap formats minute and hour durations cleanly including 60m rollover', () => {
  const { changeNote } = setupChangeNote();
  assert.equal(changeNote.fmtFriendlyGap(20), '1 minute');
  assert.equal(changeNote.fmtFriendlyGap(420), '7 minutes');
  assert.equal(changeNote.fmtFriendlyGap(2100), '35 minutes');
  assert.equal(changeNote.fmtFriendlyGap(3600), '1 hour');
  assert.equal(changeNote.fmtFriendlyGap(4320), '1 hour 12 minutes');
  assert.equal(changeNote.fmtFriendlyGap(7190), '2 hours');
  assert.equal(changeNote.fmtFriendlyGap(NaN), '1 minute');
});

test('resolveWhyItChanged enforces strict 4-step priority, seams, and steady/Turn-1 silence', () => {
  const { changeNote } = setupChangeNote();

  // Hidden on !hasData, Turn 1, and steady turn
  assert.equal(changeNote.resolveWhyItChanged(null), null);
  assert.equal(changeNote.resolveWhyItChanged({ hasData: false, steps: [makeStep(1), makeStep(2, { delta: 50_000 })] }), null);
  assert.equal(changeNote.resolveWhyItChanged({ hasData: true, steps: [makeStep(1, { delta: 50_000 })] }), null);
  assert.equal(changeNote.resolveWhyItChanged({ hasData: true, steps: [makeStep(1), makeStep(2, { delta: 8_000, cacheHitPct: 88 })] }), null);

  // Priority 1a: Manual /compact via latest.manualCompact
  const p1Manual = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(24, { totalContext: 248_000 }),
      makeStep(25, { totalContext: 79_400, delta: -168_600, compacted: true, manualCompact: true }),
    ],
  });
  assert.equal(p1Manual.title, 'Why it changed: You ran /compact to shorten earlier steps');
  assert.equal(p1Manual.body, 'Chat size shrank from 248k to 79.4k (168.6k smaller) so you can keep going on this task.');

  // Priority 1b: Manual /compact fallback via compactionEvents when latest.manualCompact is omitted
  const p1Fallback = changeNote.resolveWhyItChanged({
    hasData: true,
    compactionEvents: [{ turnNum: 25, preTokens: 250_000, postTokens: 80_000, manualCompact: true }],
    steps: [
      makeStep(24, { totalContext: 248_000 }),
      makeStep(25, { totalContext: 80_000, delta: -170_000, compacted: true }),
    ],
  });
  assert.equal(p1Fallback.title, 'Why it changed: You ran /compact to shorten earlier steps');
  assert.equal(p1Fallback.body, 'Chat size shrank from 250k to 80k (170k smaller) so you can keep going on this task.');

  // Priority 1c: Auto-compact beats model switch, cooldown, and large delta simultaneously
  const p1AutoTieBreak = changeNote.resolveWhyItChanged({
    hasData: true,
    modelFamily: 'claude',
    compactionEvents: [{ turnNum: 27, preTokens: 322_000, postTokens: 84_200, manualCompact: false }],
    steps: [
      makeStep(26, { totalContext: 322_000, createdAt: '2026-12-01T08:00:00Z' }),
      makeStep(27, {
        totalContext: 84_200,
        delta: -237_800,
        compacted: true,
        modelSwitched: true,
        prevModelLabel: 'Gemini 3.1 Pro High',
        cacheHitPct: 12,
        createdAt: '2026-12-01T09:00:00Z',
      }),
    ],
  });
  assert.equal(p1AutoTieBreak.title, 'Why it changed: Chat auto-compacted earlier steps');
  assert.equal(p1AutoTieBreak.body, 'Automatic compaction summarized older turns (322k → 84.2k) to keep the conversation responsive.');

  // Priority 1d: Compacted with non-shrinking delta (postTokens >= preTokens) avoids contradictory "shrank" copy
  const p1ManualNonShrink = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(4, { totalContext: 10_000 }),
      makeStep(5, { totalContext: 15_000, delta: 5_000, compacted: true, manualCompact: true }),
    ],
  });
  assert.equal(p1ManualNonShrink.kind, 'manual_compact');
  assert.equal(
    p1ManualNonShrink.body,
    'Chat summarized earlier steps (now 15k) so you can keep going on this task.'
  );

  const p1AutoNonShrink = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(4, { totalContext: 40_000 }),
      makeStep(5, { totalContext: 55_000, delta: 15_000, compacted: true, manualCompact: false }),
    ],
  });
  assert.equal(p1AutoNonShrink.kind, 'auto_compact');
  assert.equal(
    p1AutoNonShrink.body,
    'Automatic compaction summarized older turns (now 55k) to keep the conversation responsive.'
  );

  const p1AutoEqual = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(4, { totalContext: 40_000 }),
      makeStep(5, { totalContext: 40_000, delta: 0, compacted: true, manualCompact: false }),
    ],
  });
  assert.equal(
    p1AutoEqual.body,
    'Automatic compaction summarized older turns (now 40k) to keep the conversation responsive.'
  );

  // Priority 2: Model switch beats cooldown and Priority 4 media/tool triggers, with empty prevModelLabel fallback
  const p2TieBreak = changeNote.resolveWhyItChanged({
    hasData: true,
    modelFamily: 'claude',
    modelLabel: 'Claude Sonnet 4',
    steps: [
      makeStep(14, { createdAt: '2026-12-01T08:00:00Z' }),
      makeStep(15, {
        createdAt: '2026-12-01T08:40:00Z',
        modelLabel: 'Claude Sonnet 4',
        modelSwitched: true,
        prevModelLabel: 'Gemini 3.1 Pro High',
        cacheHitPct: 10,
        delta: 42_400,
        mediaCount: 1,
        mediaTypes: ['image/png'],
      }),
    ],
  });
  assert.equal(p2TieBreak.title, 'Why it changed: Switched to Claude Sonnet 4');
  assert.equal(p2TieBreak.body, 'Changed models from Gemini 3.1 Pro High. Fast memory resets for one reply before warming back up.');

  const p2NoPrevCold = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(1),
      makeStep(2, { modelLabel: 'Claude Opus 4', modelSwitched: true, prevModelLabel: '', cacheHitPct: 12 }),
    ],
  });
  assert.equal(p2NoPrevCold.body, 'Changed models mid-chat. Fast memory resets for one reply before warming back up.');

  const p2WarmOrchestrator = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(1),
      makeStep(2, {
        modelLabel: 'Gemini 4 Neon High',
        modelSwitched: true,
        prevModelLabel: 'Gemini 4 Hydrogen X-High',
        cacheHitPct: 88.4,
      }),
    ],
  });
  assert.equal(p2WarmOrchestrator.title, 'Why it changed: Switched to Gemini 4 Neon High');
  assert.equal(
    p2WarmOrchestrator.body,
    'Changed models from Gemini 4 Hydrogen X-High. Fast memory stayed warm (88% reused).'
  );

  // Switch cacheHitPct boundary: 49.9 (cold), 50 (warm), 150 (clamped to 100%), Infinity (cold)
  const p2BoundaryCold = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(1),
      makeStep(2, { modelLabel: 'Gemini 4 Neon High', modelSwitched: true, prevModelLabel: 'Claude Opus 4', cacheHitPct: 49.9 }),
    ],
  });
  assert.equal(
    p2BoundaryCold.body,
    'Changed models from Claude Opus 4. Fast memory resets for one reply before warming back up.'
  );

  const p2BoundaryWarm = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(1),
      makeStep(2, { modelLabel: 'Gemini 4 Neon High', modelSwitched: true, prevModelLabel: 'Claude Opus 4', cacheHitPct: 50 }),
    ],
  });
  assert.equal(
    p2BoundaryWarm.body,
    'Changed models from Claude Opus 4. Fast memory stayed warm (50% reused).'
  );

  const p2Over100Clamped = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(1),
      makeStep(2, { modelLabel: 'Gemini 4 Neon High', modelSwitched: true, prevModelLabel: 'Claude Opus 4', cacheHitPct: 150 }),
    ],
  });
  assert.equal(
    p2Over100Clamped.body,
    'Changed models from Claude Opus 4. Fast memory stayed warm (100% reused).'
  );

  const p2InfinityCold = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(1),
      makeStep(2, { modelLabel: 'Gemini 4 Neon High', modelSwitched: true, prevModelLabel: 'Claude Opus 4', cacheHitPct: Infinity }),
    ],
  });
  assert.equal(
    p2InfinityCold.body,
    'Changed models from Claude Opus 4. Fast memory resets for one reply before warming back up.'
  );

  // Priority 0: Pending compaction checkpoint before next reply arrives (even on Turn 1)
  const p0Manual = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [makeStep(1, { totalContext: 299_000 })],
    pendingCompaction: { preTokens: 302_300, summaryTokens: 6_145, manualCompact: true },
  });
  assert.equal(p0Manual.kind, 'pending_manual_compact');
  assert.equal(p0Manual.title, 'Why it changed: /compact finished');
  assert.equal(
    p0Manual.body,
    'Summarized 302.3k into a ~6.14k checkpoint. Chat space will drop on your next reply.'
  );

  const p0Auto = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [makeStep(1), makeStep(2, { totalContext: 509_000 })],
    pendingCompaction: { preTokens: 514_600, summaryTokens: 0, manualCompact: false },
  });
  assert.equal(p0Auto.kind, 'pending_auto_compact');
  assert.equal(p0Auto.title, 'Why it changed: Auto-compact finished');
  assert.equal(
    p0Auto.body,
    'Summarized 514.6k into a fresh checkpoint. Chat space will drop on your next reply.'
  );

  // Priority 0: !hasPre && hasSum cites ~<sum> checkpoint; !hasPre && !hasSum cites fresh checkpoint; [] is rejected
  const p0SumOnly = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [makeStep(1, { totalContext: 40_000 })],
    pendingCompaction: { preTokens: 0, summaryTokens: 6_145, manualCompact: false },
  });
  assert.equal(p0SumOnly.kind, 'pending_auto_compact');
  assert.equal(
    p0SumOnly.body,
    'Conversation summarized into a ~6.14k checkpoint. Chat space will drop on your next reply.'
  );

  const p0Neither = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [makeStep(1, { totalContext: 40_000 })],
    pendingCompaction: { preTokens: 0, summaryTokens: 0, manualCompact: false },
  });
  assert.equal(
    p0Neither.body,
    'Conversation summarized into a fresh checkpoint. Chat space will drop on your next reply.'
  );

  assert.equal(
    changeNote.resolveWhyItChanged({
      hasData: true,
      steps: [makeStep(1), makeStep(2, { delta: 4_000, cacheHitPct: 90 })],
      pendingCompaction: [],
    }),
    null
  );

  // Priority 3: Cooldown (Claude 300s, OpenAI 600s, Gemini 1800s, unknown 300s) + cacheHitPct < 50 beats Priority 4
  const p3Gemini = changeNote.resolveWhyItChanged({
    hasData: true,
    modelFamily: 'gemini',
    steps: [
      makeStep(14, { createdAt: '2026-12-01T08:00:00Z' }),
      makeStep(15, { createdAt: '2026-12-01T08:35:00Z', cacheHitPct: 15, delta: 30_000 }),
    ],
  });
  assert.equal(p3Gemini.title, 'Why it changed: Fast memory cooled off after a pause');
  assert.equal(p3Gemini.body, '35 minutes passed between replies, so the model rebuilt prompt memory from scratch on this reply.');

  // Missing timestamp or >= 50% cacheHitPct skips Priority 3 -> falls through to Priority 4 or null
  assert.equal(
    changeNote.resolveWhyItChanged({
      hasData: true,
      modelFamily: 'gemini',
      steps: [
        makeStep(14, { createdAt: null }),
        makeStep(15, { createdAt: '2026-12-01T09:00:00Z', cacheHitPct: 10, delta: 5_000 }),
      ],
    }),
    null
  );
  assert.equal(
    changeNote.resolveWhyItChanged({
      hasData: true,
      modelFamily: 'openai',
      steps: [
        makeStep(14, { createdAt: '2026-12-01T08:00:00Z' }),
        makeStep(15, { createdAt: '2026-12-01T08:15:00Z', cacheHitPct: 50, delta: 5_000 }),
      ],
    }),
    null
  );

  // Priority 4a: Media (>= 10k)
  const p4Img = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [makeStep(1), makeStep(2, { delta: 12_500, mediaCount: 1, mediaTypes: ['image/png'] })],
  });
  assert.equal(p4Img.title, 'Why it changed: Added an image');
  assert.equal(p4Img.body, 'New visual or file input added +12.5k to chat space on this reply.');

  const p4Imgs = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [makeStep(1), makeStep(2, { delta: 15_000, mediaCount: 2, mediaTypes: ['image/png', 'image/webp'] })],
  });
  assert.equal(p4Imgs.title, 'Why it changed: Added 2 images');

  const p4MixedMedia = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [makeStep(1), makeStep(2, { delta: 10_000, mediaCount: 2, mediaTypes: ['image/png', 'application/pdf'] })],
  });
  assert.equal(p4MixedMedia.title, 'Why it changed: Added 2 media items');

  // Priority 4b: Parallel ambiguous reads parallelCount first (even when repeated tool collapses candidates to 1)
  const p4Parallel = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(1),
      makeStep(2, {
        delta: 46_400,
        toolReturnsCount: 3,
        heavyReturns: [{ tool: 'From 3 parallel actions', bytes: 186_400, ambiguous: true, parallelCount: 3, candidates: ['read_file'] }],
      }),
    ],
  });
  assert.equal(p4Parallel.title, 'Why it changed: Finished 3 parallel actions with large output');
  assert.equal(p4Parallel.body, 'Several actions returned together (+46.4k added). Hover the reply badge below to inspect the candidate actions.');

  // Priority 4c: Unambiguous single & multi tool outputs
  const p4SingleTool = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(1),
      makeStep(2, { delta: 24_000, incomingBytes: 65_536, heavyReturns: [{ tool: 'read_file', bytes: 65_536, ambiguous: false }] }),
    ],
  });
  assert.equal(p4SingleTool.title, 'Why it changed: Added large output from read_file');
  assert.equal(p4SingleTool.body, 'Incoming results (64 KB) added +24k to chat space on this reply.');

  const p4MultiTools = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [
      makeStep(1),
      makeStep(2, {
        delta: 28_000,
        incomingBytes: 98_304,
        heavyReturns: [
          { tool: 'read_file', bytes: 50_000, ambiguous: false },
          { tool: 'run_command', bytes: 48_304, ambiguous: false },
        ],
      }),
    ],
  });
  assert.equal(p4MultiTools.title, 'Why it changed: Added large output from 2 actions');

  // Priority 4d: Direct large prompt
  const p4Prompt = changeNote.resolveWhyItChanged({
    hasData: true,
    steps: [makeStep(1), makeStep(2, { delta: 21_000 })],
  });
  assert.equal(p4Prompt.title, 'Why it changed: Large message added to the chat');
  assert.equal(p4Prompt.body, 'This reply added +21k to chat space in a single step.');
});

test('renderChangeNote renders in place and auto-hides on steady turn or clearChangeNote', () => {
  const { dom, changeNote } = setupChangeNote();
  const doc = dom.document;
  const noteEl = doc.getElementById('change-note');
  const titleEl = doc.getElementById('change-note-title');
  const bodyEl = doc.getElementById('change-note-body');

  assert.equal(noteEl.classList.contains('hidden'), true);
  assert.equal(noteEl.getAttribute('aria-live'), 'polite');

  changeNote.renderChangeNote(doc, {
    hasData: true,
    steps: [makeStep(1), makeStep(2, { delta: 25_000 })],
  });
  assert.equal(noteEl.classList.contains('hidden'), false);
  assert.equal(titleEl.textContent, 'Why it changed: Large message added to the chat');

  // Next steady reply auto-hides the note
  changeNote.renderChangeNote(doc, {
    hasData: true,
    steps: [makeStep(1), makeStep(2, { delta: 25_000 }), makeStep(3, { delta: 4_000, cacheHitPct: 90 })],
  });
  assert.equal(noteEl.classList.contains('hidden'), true);
  assert.equal(titleEl.textContent, '');
  assert.equal(bodyEl.textContent, '');

  // Show again and clear explicitly
  changeNote.renderChangeNote(doc, {
    hasData: true,
    steps: [makeStep(1), makeStep(2, { delta: 25_000 })],
  });
  assert.equal(noteEl.classList.contains('hidden'), false);
  changeNote.clearChangeNote(doc);
  assert.equal(noteEl.classList.contains('hidden'), true);
});
