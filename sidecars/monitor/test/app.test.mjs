import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createFakeClock,
  createMonitorDom,
  dispatchKey,
  dispatchPointer,
  dispatchScroll,
  loadMonitorAppModule,
} from './dom-harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MONITOR_DIR = dirname(__dirname);

function makeStep(turnNum, overrides = {}) {
  const totalContext = overrides.totalContext ?? 10_000 * turnNum;
  const cacheReadTokens = overrides.cacheReadTokens ?? Math.round(totalContext * 0.8);
  const freshTokens = overrides.freshTokens ?? totalContext - cacheReadTokens;
  const cacheHitPct = overrides.cacheHitPct ?? (totalContext > 0 ? Number(((cacheReadTokens / totalContext) * 100).toFixed(1)) : 0);
  return {
    turnNum,
    createdAt: overrides.createdAt ?? `2026-12-01T09:${String(Math.min(59, turnNum)).padStart(2, '0')}:00Z`,
    totalContext,
    cacheReadTokens,
    freshTokens,
    outputTokens: overrides.outputTokens ?? 250,
    cacheHitPct,
    delta: overrides.delta ?? (turnNum === 1 ? totalContext : 10_000),
    compacted: Boolean(overrides.compacted),
    model: overrides.model ?? 'claude-sonnet-4-5',
    modelLabel: overrides.modelLabel ?? 'Claude Sonnet 4.5',
    modelSwitched: Boolean(overrides.modelSwitched),
    prevModelLabel: overrides.prevModelLabel ?? '',
    mediaCount: overrides.mediaCount ?? 0,
    mediaTypes: overrides.mediaTypes ?? [],
    toolsCount: overrides.toolsCount ?? 0,
    tools: overrides.tools ?? [],
    toolReturnsCount: overrides.toolReturnsCount ?? 0,
    incomingBytes: overrides.incomingBytes ?? 0,
    heavyReturns: overrides.heavyReturns ?? [],
  };
}

function makeSnapshot(overrides = {}) {
  const steps = overrides.steps ?? [makeStep(1), makeStep(2)];
  const latest = overrides.latest ?? steps[steps.length - 1];
  const contextWindow = overrides.contextWindow ?? 200_000;
  const currentContext = overrides.currentContext ?? latest.totalContext;
  const totalCache = steps.reduce((acc, s) => acc + s.cacheReadTokens, 0);
  const totalFresh = steps.reduce((acc, s) => acc + s.freshTokens, 0);
  const totalInput = totalCache + totalFresh;
  const totalOutput = steps.reduce((acc, s) => acc + s.outputTokens, 0);
  const totalMedia = steps.reduce((acc, s) => acc + (s.mediaCount || 0), 0);
  const mediaSteps = steps.filter((s) => (s.mediaCount || 0) > 0).length;
  const toolCalls = steps.reduce((acc, s) => acc + (s.toolsCount || 0), 0);
  const toolReturns = steps.reduce((acc, s) => acc + (s.toolReturnsCount || 0), 0);
  const {
    totals: totalsOverrides,
    steps: _steps,
    latest: _latest,
    subagents = null,
    ...restOverrides
  } = overrides;

  return {
    hasData: true,
    pluginVersion: '1.2.0',
    conversationId: 'conv-aaaa-1111-2222-333333333333',
    title: 'Alpha Session',
    model: latest.model,
    modelLabel: latest.modelLabel,
    modelFamily: 'claude',
    contextWindow,
    currentContext,
    remainingTokens: Math.max(0, contextWindow - currentContext),
    fillPct: Number(((currentContext / contextWindow) * 100).toFixed(1)),
    avgStepDelta: overrides.avgStepDelta ?? 10_000,
    estStepsLeft: overrides.estStepsLeft ?? 18,
    compactions: steps.filter((s) => s.compacted).length,
    userTurns: overrides.userTurns ?? 1,
    modelSteps: overrides.modelSteps ?? steps.length,
    subagents,
    ...restOverrides,
    latest,
    steps,
    totals: {
      cacheRead: totalCache,
      freshInput: totalFresh,
      output: totalOutput,
      sessionCacheHitPct: totalInput > 0 ? Number(((totalCache / totalInput) * 100).toFixed(1)) : 0,
      warmCacheHitPct: steps.length > 1 ? 82.4 : null,
      mediaItems: totalMedia,
      mediaSteps,
      toolCalls,
      toolReturns,
      ...(totalsOverrides || {}),
    },
  };
}

function setupApp(options = {}) {
  const clock = createFakeClock(options.startMs ?? Date.parse('2026-12-01T09:05:00Z'));
  const dom = createMonitorDom({
    width: options.width ?? 380,
    height: options.height ?? 680,
    search: options.search ?? '',
    measureRect: options.measureRect ?? ((el) => {
      if (el.id === 'cm-tooltip') {
        if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
        const rows = (el.innerHTML.match(/tt-row|tt-note/g) || []).length;
        return { left: 0, top: 0, width: 220, height: 50 + rows * 18 };
      }
      if (el.id === 'ctx-limit') return { left: 110, top: 90, width: 90, height: 18 };
      if (el.id === 'split-cached') return { left: 20, top: 200, width: 120, height: 8 };
      if (el.id === 'sess-split-fresh') return { left: 260, top: 200, width: 80, height: 8 };
      if (el.id === 'stat-media-wrap') return { left: 180, top: 300, width: 70, height: 16 };
      if (el.id === 'stat-subagents-wrap') return { left: 260, top: 300, width: 90, height: 16 };
      if (el.id === 'guide-pill-heavy') return { left: 220, top: 390, width: 120, height: 18 };
      if (el.id === 'guide-pill-compact') return { left: 210, top: 365, width: 130, height: 18 };
      if (el.id === 'guide-key-heavy') return { left: 20, top: 495, width: 130, height: 18 };
      if (el.id === 'guide-key-compact') return { left: 160, top: 495, width: 180, height: 18 };
      if (el.classList.contains('bar-col')) {
        const turn = Number(el.dataset.turn || 1);
        return { left: 20 + turn * 16, top: 360, width: 12, height: 118 };
      }
      if (el.dataset.tt === 'hit') return { left: 290, top: 530, width: 48, height: 20 };
      if (el.dataset.tt === 'media') return { left: 30, top: 560, width: 64, height: 18 };
      if (el.dataset.tt === 'payload') {
        const idx = Number(el.dataset.ttIdx || 0);
        return { left: 100 + idx * 90, top: 560, width: 80, height: 18 };
      }
      if (el.dataset.tt === 'tools-more') return { left: 220, top: 560, width: 60, height: 18 };
      return { left: 10, top: 10, width: 40, height: 20 };
    }),
  });

  const fetchImpl = options.fetch ?? (async () => ({
    ok: true,
    status: 200,
    async json() {
      return { hasData: false, reason: 'waiting_for_first_turn', etag: 'init' };
    },
  }));

  if (options.sidecar) {
    dom.window.sidecar = options.sidecar;
  }

  const { api, chartGuides, context } = loadMonitorAppModule({
    window: dom.window,
    document: dom.document,
    disableAutoBoot: true,
    globals: {
      fetch: fetchImpl,
      MutationObserver: dom.MutationObserver,
    },
  });

  const app = api.createMonitorApp({
    window: dom.window,
    document: dom.document,
    fetch: fetchImpl,
    getComputedStyle: options.getComputedStyle ?? (() => ({ color: 'rgb(247, 247, 248)' })),
    MutationObserver: dom.MutationObserver,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    now: clock.now,
    autoStart: options.autoStart ?? false,
    console: options.console ?? { warn() {}, error() {}, log() {} },
  });

  return { app, api, chartGuides, clock, dom, context };
}

function trackHiddenFlicker(tooltipEl) {
  let hiddenCallsDuringStay = 0;
  const origAdd = tooltipEl.classList.add.bind(tooltipEl.classList);
  tooltipEl.classList.add = (...tokens) => {
    if (tokens.includes('hidden')) hiddenCallsDuringStay++;
    return origAdd(...tokens);
  };
  return {
    reset() {
      hiddenCallsDuringStay = 0;
    },
    get hiddenAdds() {
      return hiddenCallsDuringStay;
    },
  };
}

test('pure helpers format values, escape HTML, classify cache tiers, compute nice scale, and render freshness', () => {
  const { app, clock, dom } = setupApp({ startMs: Date.parse('2026-12-01T10:05:00Z') });
  try {
    const h = app.helpers;
    assert.equal(h.fmtTokens(0), '0');
    assert.equal(h.fmtTokens(999), '999');
    assert.equal(h.fmtTokens(1500), '1.50k');
    assert.equal(h.fmtTokens(12_340), '12.3k');
    assert.equal(h.fmtTokens(1_250_000), '1.25M');
    assert.equal(h.fmtTokens(NaN), '0');

    assert.equal(h.fmtExact(12345.6), (12346).toLocaleString());
    assert.equal(h.fmtExact(null), '0');

    assert.equal(h.fmtSignedTokens(0), '0');
    assert.equal(h.fmtSignedTokens(2500), '+2.50k');
    assert.equal(h.fmtSignedTokens(-2500), '-2.50k');
    assert.equal(h.fmtSignedExact(0), '0');
    assert.equal(h.fmtSignedExact(-42), '-42');

    assert.equal(h.fmtDelta(-50_000, true), 'Compacted (50.0k)');
    assert.equal(h.fmtDelta(0, false), 'No change');
    assert.equal(h.fmtDelta(4000, false), '+4.00k this step');
    assert.equal(h.fmtDelta(-500, false), '-500 this step');

    assert.equal(h.fmtBytes(-10), '0 B');
    assert.equal(h.fmtBytes(512), '512 B');
    assert.equal(h.fmtBytes(1536), '1.5 KB');
    assert.equal(h.fmtBytes(15 * 1024), '15 KB');
    assert.equal(h.fmtBytes(2.5 * 1024 * 1024), '2.5 MB');

    assert.equal(h.fmtDuration(-5), '00:00');
    assert.equal(h.fmtDuration(65), '01:05');
    assert.equal(h.fmtDuration(3665), '1h 01m');

    assert.equal(h.esc(`<a href="x" data-x='y'>&`), '&lt;a href=&quot;x&quot; data-x=&#39;y&#39;&gt;&amp;');
    assert.equal(h.esc(null), '');

    assert.equal(h.cacheTier(70), 'good');
    assert.equal(h.cacheTier(69.9), 'mid');
    assert.equal(h.cacheTier(30), 'mid');
    assert.equal(h.cacheTier(29.9), 'cold');

    assert.equal(h.niceScaleMax(0), 1);
    assert.equal(h.niceScaleMax(-5), 1);
    assert.equal(h.niceScaleMax(100), 100);
    assert.equal(h.niceScaleMax(110), 120);
    assert.equal(h.niceScaleMax(140), 150);
    assert.equal(h.niceScaleMax(190), 200);
    assert.equal(h.niceScaleMax(230), 250);
    assert.equal(h.niceScaleMax(280), 300);
    assert.equal(h.niceScaleMax(350), 400);
    assert.equal(h.niceScaleMax(450), 500);
    assert.equal(h.niceScaleMax(550), 600);
    assert.equal(h.niceScaleMax(750), 800);
    assert.equal(h.niceScaleMax(900), 1000);

    const statusEl = dom.document.getElementById('timer-status');
    const clockEl = dom.document.getElementById('timer-clock');
    const barEl = dom.document.getElementById('timer-bar');

    // Missing timestamp
    app.renderFreshness();
    assert.equal(statusEl.textContent, '—');
    assert.equal(barEl.style.width, '0%');

    // Claude TTL states: hot (>60s left), warm (<=60s left), expired (>=300s)
    const baseIso = '2026-12-01T10:00:00Z';
    const checkFreshness = (family, model, elapsedSec) => {
      clock.setTime(Date.parse(baseIso) + elapsedSec * 1000);
      app.render(makeSnapshot({
        model,
        modelFamily: family,
        steps: [makeStep(1, { createdAt: baseIso, model })],
      }));
    };

    checkFreshness('claude', 'claude-sonnet-4-5', 30);
    assert.equal(statusEl.textContent, 'Hot (5m TTL)');
    assert.equal(clockEl.textContent, '04:30 left');
    assert.equal(statusEl.className, 'timer-status hot');

    checkFreshness(undefined, 'claude-opus-4', 260);
    assert.equal(statusEl.textContent, 'Expiring soon');
    assert.equal(statusEl.className, 'timer-status warm');
    assert.equal(barEl.className, 'timer-fill warm');

    checkFreshness('claude', 'claude-sonnet-4-5', 310);
    assert.equal(statusEl.textContent, 'Expired · Cold');
    assert.equal(clockEl.textContent, '05:10 ago');
    assert.equal(barEl.style.width, '0%');
    assert.equal(barEl.className, 'timer-fill cold');

    // OpenAI states
    checkFreshness('openai', 'gpt-5-codex', 60);
    assert.equal(statusEl.textContent, 'Hot (~5m window)');
    checkFreshness('openai', 'gpt-5-codex', 400);
    assert.equal(statusEl.textContent, 'Warm (5–10m)');
    checkFreshness('openai', 'gpt-5-codex', 700);
    assert.equal(statusEl.textContent, 'Likely cold');

    // Gemini states
    checkFreshness('gemini', 'gemini-4-neon-high', 30);
    assert.equal(statusEl.textContent, 'Hot (~95%+ hit)');
    checkFreshness(undefined, 'gemini-4-neon-high', 600);
    assert.equal(statusEl.textContent, 'Warm (~60% · implicit)');
    checkFreshness('gemini', 'gemini-4-neon-high', 2000);
    assert.equal(statusEl.textContent, 'Likely cold');

    // Unknown fallback + negative elapsed (clock skew) clamps safely to 0s
    checkFreshness('unknown', 'custom-model', -15);
    assert.equal(statusEl.textContent, 'Active');
    assert.equal(clockEl.textContent, '00:00 ago');
    checkFreshness('unknown', 'custom-model', 400);
    assert.equal(statusEl.textContent, 'Idle');
  } finally {
    app.destroy();
  }
});

test('Story 1.1 unreadable-log vs waiting/empty rendering and parallel-batch tooltip details', () => {
  const { app, dom } = setupApp();
  try {
    const emptyCard = dom.document.getElementById('empty-state');
    const emptyIcon = emptyCard.querySelector('.empty-icon');
    const emptyHeading = dom.document.getElementById('empty-heading');
    const emptySub = dom.document.getElementById('empty-sub');
    const badge = dom.document.getElementById('model-badge');
    const dashboard = dom.document.getElementById('dashboard');

    app.render({ hasData: false, reason: 'unreadable', errorCode: 'EACCES', conversationId: 'conv-1' });
    assert.equal(dashboard.classList.contains('hidden'), true);
    assert.equal(emptyCard.classList.contains('hidden'), false);
    assert.equal(emptyCard.classList.contains('is-error'), true);
    assert.equal(emptyIcon.textContent, '⚠');
    assert.equal(emptyHeading.textContent, 'Could not read conversation log');
    assert.equal(badge.textContent, 'Read error');
    assert.ok(emptySub.textContent.includes('(EACCES)'));

    app.render({ hasData: false, reason: 'unreadable', conversationId: 'conv-1' });
    assert.equal(emptyCard.classList.contains('is-error'), true);
    assert.equal(emptySub.textContent.includes('()'), false);
    assert.ok(emptySub.textContent.includes('cannot read it.'));

    app.render({ hasData: false, reason: 'no_conversation', conversationId: null });
    assert.equal(emptyCard.classList.contains('is-error'), false);
    assert.equal(emptyIcon.textContent, '◎');
    assert.equal(badge.textContent, 'Idle');
    assert.equal(emptyHeading.textContent, 'No conversation selected');

    app.render({ hasData: false, reason: 'waiting_for_transcript', conversationId: 'conv-1' });
    assert.equal(emptyCard.classList.contains('is-error'), false);
    assert.equal(emptyIcon.textContent, '◎');
    assert.equal(badge.textContent, 'Idle');
    assert.equal(emptyHeading.textContent, 'Waiting for first turn');

    // Render rich parallel-batch step and verify tooltips + distinct payload indices
    const richSnap = makeSnapshot({
      steps: [
        makeStep(1),
        makeStep(2, {
          delta: 18_000,
          compacted: true,
          modelSwitched: true,
          prevModelLabel: 'Gemini 4',
          mediaCount: 2,
          mediaTypes: ['image/png', 'application/pdf'],
          toolsCount: 5,
          tools: ['read_file', 'grep_search', 'run_command'],
          toolReturnsCount: 3,
          incomingBytes: 32_768,
          heavyReturns: [
            { tool: 'batch_tool_a', bytes: 20_480, ambiguous: true, candidates: ['read_file', 'grep_search'] },
            { tool: 'batch_tool_b', bytes: 12_288, ambiguous: false },
          ],
        }),
      ],
      subagents: {
        count: 8,
        truncated: true,
        totalInput: 45_000,
        output: 1200,
        steps: 9,
        cacheHitPct: 75.5,
        items: Array.from({ length: 7 }, (_, i) => ({
          id: `sub-${i}`,
          role: `Helper ${i + 1}`,
          steps: i === 6 ? 0 : 2,
          totalInput: 6000,
          cacheHitPct: 80,
          modelLabel: 'Claude Sonnet',
        })),
      },
    });
    app.render(richSnap);

    assert.equal(emptyCard.classList.contains('hidden'), true);
    assert.equal(emptyCard.classList.contains('is-error'), false);
    assert.equal(dashboard.classList.contains('hidden'), false);

    const payloadChips = dom.document.querySelectorAll('.sig-chip.payload[data-turn="2"]');
    assert.equal(payloadChips.length, 2);
    assert.equal(payloadChips[0].dataset.ttIdx, '0');
    assert.equal(payloadChips[1].dataset.ttIdx, '1');

    const tip = dom.document.getElementById('cm-tooltip');
    dispatchPointer(payloadChips[1], 'pointerover', { clientX: 190, clientY: 500 });
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('Candidate actions: read_file, grep_search'));
    assert.ok(tip.innerHTML.includes('batch_tool_a'));
    assert.ok(tip.innerHTML.includes('batch_tool_b'));

    const bar2 = dom.document.querySelector('.bar-col[data-turn="2"]');
    dispatchPointer(bar2, 'pointerover', { clientX: 52, clientY: 380 });
    assert.ok(tip.innerHTML.includes('batch_tool_a (20 KB): read_file, grep_search; batch_tool_b (12 KB)'));

    const toolsMore = dom.document.querySelector('[data-tt="tools-more"][data-turn="2"]');
    dispatchPointer(toolsMore, 'pointerover', { clientX: 230, clientY: 510 });
    assert.ok(tip.innerHTML.includes('Step #2 Tools'));
    assert.ok(tip.innerHTML.includes('(+2 more)'));

    const subWrap = dom.document.getElementById('stat-subagents-wrap');
    dispatchPointer(subWrap, 'pointerover', { clientX: 290, clientY: 300 });
    assert.ok(tip.innerHTML.includes('Subagents (8+)'));
    assert.ok(tip.innerHTML.includes('+1 more subagent'));
    assert.ok(tip.innerHTML.includes('Stopped at 8 helper cap'));
  } finally {
    app.destroy();
  }
});

test('hovering static and dynamic triggers preserves DOM identity, refreshes tooltip in place without .hidden flicker, and re-clamps', () => {
  let tooltipWidth = 180;
  let tooltipHeight = 80;
  const { app, clock, dom } = setupApp({
    width: 320,
    height: 480,
    measureRect: (el) => {
      if (el.id === 'cm-tooltip') {
        if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
        return { left: 0, top: 0, width: tooltipWidth, height: tooltipHeight };
      }
      if (el.id === 'ctx-limit') return { left: 220, top: 70, width: 85, height: 18 };
      if (el.classList.contains('bar-col')) {
        const turn = Number(el.dataset.turn || 1);
        return { left: 20 + turn * 20, top: 280, width: 12, height: 96 };
      }
      return { left: 40, top: 180, width: 60, height: 16 };
    },
  });

  try {
    const tip = dom.document.getElementById('cm-tooltip');
    const flicker = trackHiddenFlicker(tip);

    // 1. Static trigger: #ctx-limit near right edge + tooltip grows on update
    const snap1 = makeSnapshot({
      avgStepDelta: 0,
      steps: [
        makeStep(1, { totalContext: 20_000, cacheReadTokens: 10_000, freshTokens: 10_000 }),
        makeStep(2, { totalContext: 40_000, cacheReadTokens: 32_000, freshTokens: 8_000, mediaCount: 1, heavyReturns: [{ tool: 'read_file', bytes: 8192 }], delta: 20_000 }),
      ],
      subagents: { count: 1, totalInput: 5_000, output: 100, steps: 1, cacheHitPct: 50, items: [{ id: 's1', role: 'Helper', steps: 1, totalInput: 5000, cacheHitPct: 50 }] },
    });
    app.render(snap1);

    const ctxLimit = dom.document.getElementById('ctx-limit');
    dispatchPointer(ctxLimit, 'pointerover', { clientX: 295, clientY: 80 });
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('160,000'));
    assert.equal(tip.style.left, '132px'); // 320 - 180 - 8 = 132

    flicker.reset();
    tooltipWidth = 240; // Tooltip grows wider on refresh
    tooltipHeight = 140;
    const snap2 = makeSnapshot({
      avgStepDelta: 15_000,
      steps: [
        ...snap1.steps,
        makeStep(3, { totalContext: 60_000, cacheReadTokens: 48_000, freshTokens: 12_000, delta: 20_000 }),
      ],
      subagents: { count: 2, totalInput: 9_000, output: 200, steps: 2, cacheHitPct: 60, items: [{ id: 's1', role: 'Helper', steps: 2, totalInput: 9000, cacheHitPct: 60 }] },
    });
    app.render(snap2);

    assert.equal(flicker.hiddenAdds, 0, 'tooltip must never flicker .hidden on same-conv update');
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('140,000'));
    assert.ok(tip.innerHTML.includes('15,000/step'));
    assert.equal(tip.style.left, '72px'); // Re-clamped: 320 - 240 - 8 = 72

    // Resize also re-clamps open tooltip inside viewport
    dom.window.innerWidth = 270;
    dom.window.dispatchEvent(new dom.DomEvent('resize'));
    clock.flushAnimationFrames();
    assert.equal(tip.style.left, '22px'); // 270 - 240 - 8 = 22
    dom.window.innerWidth = 320;

    // 2. Static split bars & summary wraps update figures without flicker
    for (const [id, expectedText] of [
      ['split-cached', '60,000'],
      ['sess-split-fresh', '45,000'],
      ['stat-media-wrap', '2 media'],
      ['stat-subagents-wrap', 'Subagents (3)'],
    ]) {
      const el = dom.document.getElementById(id);
      dispatchPointer(el, 'pointerover', { clientX: 120, clientY: 200 });
      assert.equal(tip.classList.contains('hidden'), false);
      flicker.reset();
      app.render(makeSnapshot({
        steps: [
          ...snap2.steps,
          makeStep(4, { totalContext: 75_000, cacheReadTokens: 60_000, freshTokens: 15_000, mediaCount: 1, delta: 15_000 }),
        ],
        subagents: { count: 3, totalInput: 12_000, output: 300, steps: 3, cacheHitPct: 65, items: [{ id: 's1', role: 'Helper', steps: 3, totalInput: 12000, cacheHitPct: 65 }] },
      }));
      assert.equal(flicker.hiddenAdds, 0);
      assert.equal(tip.classList.contains('hidden'), false);
      assert.ok(tip.innerHTML.includes(expectedText), `expected ${expectedText} for #${id}, got ${tip.innerHTML}`);
    }

    // 3. Dynamic .bar-col + .bar-linked + step row/chips preserve identity across append & prepend
    const bar2Before = dom.document.querySelector('.bar-col[data-turn="2"]');
    const row2Before = dom.document.querySelector('.step-row[data-turn="2"]');
    const hit2Before = dom.document.querySelector('.hit-badge[data-turn="2"]');
    const media2Before = dom.document.querySelector('.sig-chip.media[data-turn="2"]');
    const payload2Before = dom.document.querySelector('.sig-chip.payload[data-turn="2"][data-tt-idx="0"]');

    // Link bar #2 (via hovering step row #2) and highlight row #2 (via clicking bar #2),
    // then verify reconciliation preserves both transient UI classes across render().
    dispatchPointer(row2Before, 'pointerover', { clientX: 50, clientY: 300 });
    assert.equal(bar2Before.classList.contains('bar-linked'), true);
    bar2Before.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(row2Before.classList.contains('step-highlight'), true);

    app.render(makeSnapshot({
      steps: [
        snap2.steps[0],
        makeStep(2, { totalContext: 44_000, cacheReadTokens: 35_000, freshTokens: 9_000, mediaCount: 3, heavyReturns: [{ tool: 'read_file', bytes: 16384 }], delta: 24_000 }),
        snap2.steps[2],
        makeStep(4, { totalContext: 75_000, cacheReadTokens: 60_000, freshTokens: 15_000, mediaCount: 1, delta: 15_000 }),
        makeStep(5, { totalContext: 85_000, cacheReadTokens: 70_000, freshTokens: 15_000, delta: 10_000 }),
      ],
    }));

    assert.equal(dom.document.querySelector('.bar-col[data-turn="2"]'), bar2Before);
    assert.equal(dom.document.querySelector('.step-row[data-turn="2"]'), row2Before);
    assert.equal(dom.document.querySelector('.hit-badge[data-turn="2"]'), hit2Before);
    assert.equal(dom.document.querySelector('.sig-chip.media[data-turn="2"]'), media2Before);
    assert.equal(dom.document.querySelector('.sig-chip.payload[data-turn="2"][data-tt-idx="0"]'), payload2Before);
    assert.equal(bar2Before.classList.contains('bar-linked'), true);
    assert.equal(row2Before.classList.contains('step-highlight'), true);

    // Hover bar #2 then update step #2 and append step #5b (step #6)
    dispatchPointer(bar2Before, 'pointerover', { clientX: 60, clientY: 300 });
    assert.ok(tip.innerHTML.includes('44,000'));
    flicker.reset();
    app.render(makeSnapshot({
      steps: [
        snap2.steps[0],
        makeStep(2, { totalContext: 46_000, cacheReadTokens: 36_000, freshTokens: 10_000, mediaCount: 3, heavyReturns: [{ tool: 'read_file', bytes: 16384 }], delta: 24_000 }),
        snap2.steps[2],
        makeStep(4, { totalContext: 75_000, cacheReadTokens: 60_000, freshTokens: 15_000, mediaCount: 1, delta: 15_000 }),
        makeStep(5, { totalContext: 85_000, cacheReadTokens: 70_000, freshTokens: 15_000, delta: 10_000 }),
        makeStep(6, { totalContext: 90_000, cacheReadTokens: 74_000, freshTokens: 16_000, delta: 5_000 }),
      ],
    }));
    assert.equal(flicker.hiddenAdds, 0);
    assert.equal(dom.document.querySelector('.bar-col[data-turn="2"]'), bar2Before);
    assert.ok(tip.innerHTML.includes('46,000'));

    // Hover step signal chip across prepend of step #7
    dispatchPointer(payload2Before, 'pointerover', { clientX: 120, clientY: 400 });
    flicker.reset();
    app.render(makeSnapshot({
      steps: [
        snap2.steps[0],
        makeStep(2, { totalContext: 46_000, cacheReadTokens: 36_000, freshTokens: 10_000, mediaCount: 3, heavyReturns: [{ tool: 'read_file', bytes: 24576 }], delta: 24_000 }),
        snap2.steps[2],
        makeStep(4, { totalContext: 75_000, cacheReadTokens: 60_000, freshTokens: 15_000, mediaCount: 1, delta: 15_000 }),
        makeStep(5, { totalContext: 85_000, cacheReadTokens: 70_000, freshTokens: 15_000, delta: 10_000 }),
        makeStep(6, { totalContext: 90_000, cacheReadTokens: 74_000, freshTokens: 16_000, delta: 5_000 }),
        makeStep(7, { totalContext: 96_000, cacheReadTokens: 79_000, freshTokens: 17_000, delta: 6_000 }),
      ],
    }));
    assert.equal(flicker.hiddenAdds, 0);
    assert.equal(dom.document.querySelector('.sig-chip.payload[data-turn="2"][data-tt-idx="0"]'), payload2Before);
    assert.ok(tip.innerHTML.includes('24 KB'));

    // Hover .hit-badge[data-turn="2"] across prepend of step #8
    dispatchPointer(hit2Before, 'pointerover', { clientX: 295, clientY: 480 });
    flicker.reset();
    app.render(makeSnapshot({
      steps: [
        snap2.steps[0],
        makeStep(2, { totalContext: 50_000, cacheReadTokens: 45_000, freshTokens: 5_000, cacheHitPct: 90.0, mediaCount: 3, heavyReturns: [{ tool: 'read_file', bytes: 24576 }], delta: 24_000 }),
        snap2.steps[2],
        makeStep(4, { totalContext: 75_000, cacheReadTokens: 60_000, freshTokens: 15_000, mediaCount: 1, delta: 15_000 }),
        makeStep(5, { totalContext: 85_000, cacheReadTokens: 70_000, freshTokens: 15_000, delta: 10_000 }),
        makeStep(6, { totalContext: 90_000, cacheReadTokens: 74_000, freshTokens: 16_000, delta: 5_000 }),
        makeStep(7, { totalContext: 96_000, cacheReadTokens: 79_000, freshTokens: 17_000, delta: 6_000 }),
        makeStep(8, { totalContext: 102_000, cacheReadTokens: 84_000, freshTokens: 18_000, delta: 6_000 }),
      ],
    }));
    assert.equal(flicker.hiddenAdds, 0);
    assert.equal(dom.document.querySelector('.hit-badge[data-turn="2"]'), hit2Before);
    assert.ok(tip.innerHTML.includes('90.0%'));
  } finally {
    app.destroy();
  }
});

test('dom-harness enforces realistic focus loss on detach or moved-node insertBefore', () => {
  const dom = createMonitorDom();
  const wrap = dom.document.getElementById('chart-wrap');
  const a = dom.document.createElement('div');
  a.setAttribute('tabindex', '0');
  const b = dom.document.createElement('div');
  b.setAttribute('tabindex', '0');
  wrap.appendChild(a);
  wrap.appendChild(b);

  a.focus();
  assert.equal(dom.document.activeElement, a);

  // Inserting a NEW node before `a` keeps focus on `a`
  const c = dom.document.createElement('div');
  wrap.insertBefore(c, a);
  assert.equal(dom.document.activeElement, a);

  // Moving an EXISTING focused node `a` via insertBefore drops focus to body
  wrap.insertBefore(a, b);
  assert.equal(dom.document.activeElement, dom.document.body);

  // Detaching a focused node drops focus to body
  b.focus();
  assert.equal(dom.document.activeElement, b);
  b.remove();
  assert.equal(dom.document.activeElement, dom.document.body);
});

test('keyboard focus stays on chart bars, step badges, #steps-toggle, and static triggers across live updates and async poll() cycles', async () => {
  let barShiftX = 0;
  let pollCount = 0;
  let nextSnapshot = null;

  const { app, clock, dom } = setupApp({
    width: 360,
    height: 600,
    autoStart: true,
    fetch: async (url) => {
      pollCount++;
      if (pollCount === 2) {
        return { ok: true, status: 200, async json() { return { unchanged: true, etag: 'e1' }; } };
      }
      return { ok: true, status: 200, async json() { return nextSnapshot; } };
    },
    measureRect: (el) => {
      if (el.id === 'cm-tooltip') {
        if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
        return { left: 0, top: 0, width: 160, height: 80 };
      }
      if (el.classList.contains('bar-col')) {
        const turn = Number(el.dataset.turn || 1);
        return { left: 120 + turn * 10 - barShiftX, top: 300, width: 10, height: 96 };
      }
      if (el.id === 'ctx-limit') return { left: 100, top: 80, width: 80, height: 18 };
      return { left: 60, top: 420, width: 60, height: 20 };
    },
  });

  try {
    // Poll 1: initial 40 steps
    const steps40 = Array.from({ length: 40 }, (_, i) =>
      makeStep(i + 1, {
        mediaCount: i === 4 ? 1 : 0,
        heavyReturns: i === 4 ? [{ tool: 'read_file', bytes: 10_240 }] : [],
        delta: 10_000,
      })
    );
    nextSnapshot = { ...makeSnapshot({ steps: steps40 }), etag: 'e1' };
    await clock.flushMicrotasks();

    const tip = dom.document.getElementById('cm-tooltip');
    const flicker = trackHiddenFlicker(tip);

    // Focus bar #5 -> tooltip opens anchored to bar #5
    const bar5 = dom.document.querySelector('.bar-col[data-turn="5"]');
    bar5.focus();
    assert.equal(dom.document.activeElement, bar5);
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('Step #5'));
    const initialLeft = Number.parseInt(tip.style.left, 10);

    // Poll 2: unchanged: true -> keeps focus and tooltip
    await clock.advanceTime(1200);
    assert.equal(dom.document.activeElement, bar5);
    assert.equal(tip.classList.contains('hidden'), false);

    // Poll 3: step 41 arrives (evicting bar #1, shifting bar #5 left!)
    barShiftX = 30;
    const steps41 = [
      ...steps40.slice(0, 4),
      makeStep(5, { totalContext: 55_555, mediaCount: 1, heavyReturns: [{ tool: 'read_file', bytes: 10_240 }], delta: 10_000 }),
      ...steps40.slice(5),
      makeStep(41),
    ];
    nextSnapshot = { ...makeSnapshot({ steps: steps41 }), etag: 'e2' };
    flicker.reset();
    await clock.advanceTime(1200);

    assert.equal(flicker.hiddenAdds, 0);
    assert.equal(dom.document.activeElement, bar5);
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('55,555'));
    assert.equal(Number.parseInt(tip.style.left, 10), initialLeft - 30);

    // Focus step badge (.hit-badge on step 35) and prepend step 42
    const hit35 = dom.document.querySelector('.hit-badge[data-turn="35"]');
    hit35.focus();
    assert.equal(dom.document.activeElement, hit35);
    assert.ok(tip.innerHTML.includes('Step #35 Cache Hit'));

    nextSnapshot = {
      ...makeSnapshot({
        steps: [...steps41, makeStep(42)],
      }),
      etag: 'e3',
    };
    flicker.reset();
    await clock.advanceTime(1200);
    assert.equal(flicker.hiddenAdds, 0);
    assert.equal(dom.document.activeElement, hit35);
    assert.equal(tip.classList.contains('hidden'), false);

    // Focus #steps-toggle across live update
    const toggleBtn = dom.document.getElementById('steps-toggle');
    assert.equal(toggleBtn.classList.contains('hidden'), false);
    toggleBtn.focus();
    assert.equal(dom.document.activeElement, toggleBtn);
    nextSnapshot = {
      ...makeSnapshot({ steps: [...steps41, makeStep(42), makeStep(43)] }),
      etag: 'e4',
    };
    await clock.advanceTime(1200);
    assert.equal(dom.document.activeElement, toggleBtn);

    // Focus static #ctx-limit across live update
    const ctxLimit = dom.document.getElementById('ctx-limit');
    ctxLimit.focus();
    assert.equal(dom.document.activeElement, ctxLimit);
    assert.equal(tip.classList.contains('hidden'), false);
    nextSnapshot = {
      ...makeSnapshot({ steps: [...steps41, makeStep(42), makeStep(43), makeStep(44)] }),
      etag: 'e5',
    };
    await clock.advanceTime(1200);
    assert.equal(dom.document.activeElement, ctxLimit);
    assert.equal(tip.classList.contains('hidden'), false);
  } finally {
    app.destroy();
  }

  // Zero leaked timers after destroy()
  assert.deepEqual(clock.pendingTimers(), { timeouts: 0, intervals: 0, rafs: 0 });
});

test('focus retained after Escape dismissal stays closed across live refreshes', () => {
  const { app, dom } = setupApp();
  try {
    app.render(makeSnapshot({ steps: [makeStep(1), makeStep(2)] }));
    const tip = dom.document.getElementById('cm-tooltip');
    const bar2 = dom.document.querySelector('.bar-col[data-turn="2"]');

    bar2.focus();
    assert.equal(dom.document.activeElement, bar2);
    assert.equal(tip.classList.contains('hidden'), false);

    // Press Escape -> closes tooltip while retaining focus on bar2
    dispatchKey(bar2, 'Escape');
    assert.equal(tip.classList.contains('hidden'), true);
    assert.equal(dom.document.activeElement, bar2);

    // Live refresh arrives -> focus stays on bar2 and tooltip stays closed
    app.render(makeSnapshot({ steps: [makeStep(1), makeStep(2), makeStep(3)] }));
    assert.equal(dom.document.activeElement, bar2);
    assert.equal(tip.classList.contains('hidden'), true);

    // Even if a DOM move causes insertBefore to blur bar2, restoringFocus restores it
    // with preventScroll: true without reopening an Escape-dismissed tooltip
    bar2._lastFocusOptions = null;
    app.render(makeSnapshot({ steps: [makeStep(2), makeStep(1), makeStep(3)] }));
    assert.equal(dom.document.activeElement, bar2);
    assert.equal(bar2._lastFocusOptions?.preventScroll, true);
    assert.equal(tip.classList.contains('hidden'), true);
  } finally {
    app.destroy();
  }
});

test('dismissal paths and evicted hovered/focused items close tooltip cleanly without breaking focus tooltips', () => {
  const { app, dom } = setupApp();
  try {
    const tip = dom.document.getElementById('cm-tooltip');
    const steps20 = Array.from({ length: 20 }, (_, i) =>
      makeStep(i + 1, {
        mediaCount: i === 19 ? 1 : 0,
        heavyReturns: i === 19
          ? [
              { tool: 'read_file', bytes: 8192 },
              { tool: 'grep_search', bytes: 6144 },
            ]
          : [],
        delta: 10_000,
      })
    );
    app.render(makeSnapshot({ steps: steps20 }));

    // 1. pointerout to non-trigger / null closes pointer tooltip; moving into child does not
    const bar2 = dom.document.querySelector('.bar-col[data-turn="2"]');
    const bar2Stack = bar2.querySelector('.bar-stack');
    dispatchPointer(bar2, 'pointerover', { clientX: 52, clientY: 380 });
    assert.equal(tip.classList.contains('hidden'), false);

    dispatchPointer(bar2, 'pointerout', { relatedTarget: bar2Stack });
    assert.equal(tip.classList.contains('hidden'), false);

    dispatchPointer(bar2, 'pointerout', { relatedTarget: null });
    assert.equal(tip.classList.contains('hidden'), true);

    // 2. pointermove updates coordinates inside trigger and closes off trigger
    dispatchPointer(bar2, 'pointerover', { clientX: 52, clientY: 380 });
    dispatchPointer(bar2, 'pointermove', { clientX: 80, clientY: 390 });
    assert.equal(tip.classList.contains('hidden'), false);
    dispatchPointer(dom.document.body, 'pointermove', { clientX: 10, clientY: 10 });
    assert.equal(tip.classList.contains('hidden'), true);

    // 3. Unrelated pointerout and pointermove do NOT close focus-triggered tooltip
    const hit20 = dom.document.querySelector('.hit-badge[data-turn="20"]');
    hit20.focus();
    assert.equal(tip.classList.contains('hidden'), false);
    dispatchPointer(bar2, 'pointerout', { relatedTarget: null });
    dispatchPointer(dom.document.body, 'pointermove', { clientX: 12, clientY: 12 });
    assert.equal(tip.classList.contains('hidden'), false);

    // 4. Scroll event (non-bubbling on #steps-list) closes tooltip via window capture
    dispatchScroll(dom.document.getElementById('steps-list'));
    assert.equal(tip.classList.contains('hidden'), true);

    // 5. Eviction: summary wrap hidden -> closes tooltip
    const mediaWrap = dom.document.getElementById('stat-media-wrap');
    dispatchPointer(mediaWrap, 'pointerover', { clientX: 190, clientY: 300 });
    assert.equal(tip.classList.contains('hidden'), false);
    app.render(makeSnapshot({ steps: steps20.map((s) => ({ ...s, mediaCount: 0 })) }));
    assert.equal(mediaWrap.classList.contains('hidden'), true);
    assert.equal(tip.classList.contains('hidden'), true);

    // 6. Eviction: second payload chip removed -> closes tooltip
    const payload1 = dom.document.querySelector('.sig-chip.payload[data-turn="20"][data-tt-idx="1"]');
    dispatchPointer(payload1, 'pointerover', { clientX: 190, clientY: 510 });
    assert.equal(tip.classList.contains('hidden'), false);
    app.render(makeSnapshot({
      steps: steps20.map((s, i) => (i === 19 ? { ...s, heavyReturns: [{ tool: 'read_file', bytes: 8192 }] } : s)),
    }));
    assert.equal(tip.classList.contains('hidden'), true);

    // 7. Eviction: bar #1 scrolls past 40-bar window -> closes tooltip
    const steps40 = Array.from({ length: 40 }, (_, i) => makeStep(i + 1));
    app.render(makeSnapshot({ steps: steps40 }));
    const bar1 = dom.document.querySelector('.bar-col[data-turn="1"]');
    dispatchPointer(bar1, 'pointerover', { clientX: 36, clientY: 380 });
    assert.equal(tip.classList.contains('hidden'), false);
    app.render(makeSnapshot({ steps: [...steps40, makeStep(41)] }));
    assert.equal(dom.document.querySelector('.bar-col[data-turn="1"]'), null);
    assert.equal(tip.classList.contains('hidden'), true);

    // 8. Eviction: step #22 scrolls past 20-row limit -> closes tooltip
    const hit22 = dom.document.querySelector('.hit-badge[data-turn="22"]');
    dispatchPointer(hit22, 'pointerover', { clientX: 300, clientY: 480 });
    assert.equal(tip.classList.contains('hidden'), false);
    app.render(makeSnapshot({ steps: [...steps40, makeStep(41), makeStep(42)] }));
    assert.equal(dom.document.querySelector('.step-row[data-turn="22"]'), null);
    assert.equal(tip.classList.contains('hidden'), true);

    // 9. Eviction: collapsing #steps-toggle while hovering step #1 closes tooltip
    const toggleBtn = dom.document.getElementById('steps-toggle');
    toggleBtn.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    const hit1 = dom.document.querySelector('.hit-badge[data-turn="1"]');
    assert.ok(hit1);
    dispatchPointer(hit1, 'pointerover', { clientX: 300, clientY: 480 });
    assert.equal(tip.classList.contains('hidden'), false);
    toggleBtn.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(dom.document.querySelector('.step-row[data-turn="1"]'), null);
    assert.equal(tip.classList.contains('hidden'), true);

    // 10. Focus on #steps-toggle blurs when steps drop <= 20 and button hides
    toggleBtn.focus();
    assert.equal(dom.document.activeElement, toggleBtn);
    app.render(makeSnapshot({ steps: steps20 }));
    assert.equal(toggleBtn.classList.contains('hidden'), true);
    assert.equal(dom.document.activeElement, dom.document.body);
  } finally {
    app.destroy();
  }
});

test('conversation switch and empty/error transitions close tooltips, clear highlights, reset dynamic lists, and prevent focus carryover', async () => {
  let currentConv = 'conv-aaaa-1111-2222-333333333333';
  const payloads = {
    'conv-aaaa-1111-2222-333333333333': {
      ...makeSnapshot({
        conversationId: 'conv-aaaa-1111-2222-333333333333',
        title: 'Conv A',
        steps: Array.from({ length: 22 }, (_, i) => makeStep(i + 1)),
      }),
      etag: 'etag-a',
    },
    'conv-bbbb-1111-2222-333333333333': {
      ...makeSnapshot({
        conversationId: 'conv-bbbb-1111-2222-333333333333',
        title: 'Conv B',
        steps: Array.from({ length: 22 }, (_, i) => makeStep(i + 1)),
      }),
      etag: 'etag-b',
    },
  };

  const { app, clock, dom } = setupApp({
    autoStart: true,
    sidecar: { conversationId: currentConv },
    fetch: async () => ({
      ok: true,
      status: 200,
      async json() {
        return payloads[currentConv];
      },
    }),
  });

  try {
    await clock.flushMicrotasks(10);

    const tip = dom.document.getElementById('cm-tooltip');
    const toggleBtn = dom.document.getElementById('steps-toggle');
    toggleBtn.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(toggleBtn.textContent, 'Show 20');

    const bar1A = dom.document.querySelector('.bar-col[data-turn="1"]');
    const row1A = dom.document.querySelector('.step-row[data-turn="1"]');
    bar1A.focus();
    bar1A.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    dispatchPointer(row1A, 'pointerover', { clientX: 40, clientY: 400 });
    assert.equal(bar1A.classList.contains('bar-linked'), true);
    assert.equal(row1A.classList.contains('step-highlight'), true);
    assert.equal(dom.document.activeElement, bar1A);
    assert.equal(tip.classList.contains('hidden'), false);

    // Switch conversation via poll()
    currentConv = 'conv-bbbb-1111-2222-333333333333';
    dom.window.sidecar.conversationId = currentConv;
    await clock.advanceTime(1200);

    const bar1B = dom.document.querySelector('.bar-col[data-turn="1"]');
    assert.notEqual(bar1B, bar1A);
    assert.equal(tip.classList.contains('hidden'), true);
    assert.equal(dom.document.activeElement, dom.document.body);
    assert.equal(dom.document.querySelectorAll('.bar-col.bar-linked').length, 0);
    assert.equal(dom.document.querySelectorAll('.step-row.step-highlight').length, 0);
    assert.equal(toggleBtn.textContent, 'Show all (22)');

    // Also verify direct render() switch without sidecar.conversationId change
    bar1B.focus();
    assert.equal(tip.classList.contains('hidden'), false);
    app.render(makeSnapshot({ conversationId: 'conv-cccc-1111-2222-333333333333', title: 'Conv C', steps: [makeStep(1)] }));
    assert.equal(tip.classList.contains('hidden'), true);
    assert.equal(dom.document.activeElement, dom.document.body);

    // Empty/error transition closes tooltip and recovers cleanly when hasData: true returns
    const ctxLimit = dom.document.getElementById('ctx-limit');
    ctxLimit.focus();
    assert.equal(tip.classList.contains('hidden'), false);

    app.render({ hasData: false, reason: 'unreadable', errorCode: 'EACCES', conversationId: 'conv-cccc-1111-2222-333333333333' });
    assert.equal(tip.classList.contains('hidden'), true);
    assert.equal(dom.document.activeElement, dom.document.body);

    app.render(makeSnapshot({ conversationId: 'conv-cccc-1111-2222-333333333333', title: 'Conv C', steps: [makeStep(1)] }));
    assert.equal(dom.document.getElementById('dashboard').classList.contains('hidden'), false);
    assert.equal(tip.classList.contains('hidden'), true);
  } finally {
    app.destroy();
  }
});

test('browser auto-boot, theme sync, conv-id copy, backoff/reconnecting, and late fetch guard on destroy()', async () => {
  const clock = createFakeClock();
  const dom = createMonitorDom();
  let bgColor = 'rgb(20, 22, 26)';
  let clipboardText = '';
  dom.window.navigator.clipboard = {
    async writeText(text) {
      clipboardText = text;
    },
  };
  dom.window.sidecar = { conversationId: 'abcd1234-5678-90ef-1111-222233334444' };
  dom.window.getComputedStyle = () => ({ color: bgColor });

  let resolveSlowFetch;
  let fetchMode = 'ok';
  const fetchFn = async () => {
    if (fetchMode === 'fail') throw new Error('ECONNREFUSED');
    if (fetchMode === 'hang') {
      return new Promise((resolve) => {
        resolveSlowFetch = resolve;
      });
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return makeSnapshot({ conversationId: 'abcd1234-5678-90ef-1111-222233334444' });
      },
    };
  };

  // Test browser auto-boot (disableAutoBoot: false)
  const { api } = loadMonitorAppModule({
    window: dom.window,
    document: dom.document,
    disableAutoBoot: false,
    globals: {
      fetch: fetchFn,
      MutationObserver: dom.MutationObserver,
      getComputedStyle: dom.window.getComputedStyle,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      requestAnimationFrame: clock.requestAnimationFrame,
      cancelAnimationFrame: clock.cancelAnimationFrame,
      console: { warn() {}, error() {}, log() {} },
    },
  });

  await clock.flushMicrotasks();
  assert.equal(dom.document.documentElement.dataset.theme, 'dark');
  assert.equal(dom.document.getElementById('dashboard').classList.contains('hidden'), false);

  // Theme updates via MutationObserver when host style attribute changes
  bgColor = 'rgb(247, 247, 248)';
  dom.document.documentElement.setAttribute('style', '--background: #f7f7f8');
  assert.equal(dom.document.documentElement.dataset.theme, 'light');

  // Copy conversation ID button
  const convBtn = dom.document.getElementById('conv-id');
  convBtn.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
  await clock.flushMicrotasks();
  assert.equal(clipboardText, 'abcd1234-5678-90ef-1111-222233334444');
  assert.equal(convBtn.textContent, 'Copied');
  await clock.advanceTime(1200);
  assert.equal(convBtn.textContent, 'abcd1234');

  // Also test controlled instance with error backoff + destroy during in-flight fetch
  const dom2 = createMonitorDom();
  const clock2 = createFakeClock();
  const { api: api2 } = loadMonitorAppModule({
    window: dom2.window,
    document: dom2.document,
    disableAutoBoot: true,
    globals: { fetch: fetchFn, MutationObserver: dom2.MutationObserver },
  });
  fetchMode = 'fail';
  const app2 = api2.createMonitorApp({
    window: dom2.window,
    document: dom2.document,
    fetch: fetchFn,
    MutationObserver: dom2.MutationObserver,
    setTimeout: clock2.setTimeout,
    clearTimeout: clock2.clearTimeout,
    setInterval: clock2.setInterval,
    clearInterval: clock2.clearInterval,
    requestAnimationFrame: clock2.requestAnimationFrame,
    cancelAnimationFrame: clock2.cancelAnimationFrame,
    now: clock2.now,
    console: { warn() {}, error() {}, log() {} },
  });

  await clock2.flushMicrotasks();
  await clock2.advanceTime(1200);
  assert.equal(dom2.document.getElementById('live-text').textContent, 'Reconnecting');

  // Start a hanging fetch, destroy app2, then resolve late fetch -> no timers or DOM updates
  fetchMode = 'hang';
  await clock2.advanceTime(1800);
  app2.destroy();
  assert.deepEqual(clock2.pendingTimers(), { timeouts: 0, intervals: 0, rafs: 0 });
  resolveSlowFetch({
    ok: true,
    status: 200,
    async json() {
      return makeSnapshot({ title: 'Should Not Render' });
    },
  });
  await clock2.flushMicrotasks();
  assert.notEqual(dom2.document.getElementById('conv-title').textContent, 'Should Not Render');
  assert.deepEqual(clock2.pendingTimers(), { timeouts: 0, intervals: 0, rafs: 0 });
  assert.ok(typeof api.createMonitorApp === 'function');
});


test('chart-guides module formats tokens, resolves thresholds with C3 safety, and falls back safely on empty steps', () => {
  const { app, chartGuides, dom } = setupApp();
  try {
    assert.ok(chartGuides);
    assert.equal(chartGuides.fmtGuideTokens(0), '0');
    assert.equal(chartGuides.fmtGuideTokens(999), '999');
    assert.equal(chartGuides.fmtGuideTokens(1_500), '1.50k');
    assert.equal(chartGuides.fmtGuideTokens(2_000), '2k');
    assert.equal(chartGuides.fmtGuideTokens(140_000), '140k');
    assert.equal(chartGuides.fmtGuideTokens(160_000), '160k');
    assert.equal(chartGuides.fmtGuideTokens(187_500), '187.5k');
    assert.equal(chartGuides.fmtGuideTokens(240_000), '240k');
    assert.equal(chartGuides.fmtGuideTokens(320_000), '320k');
    assert.equal(chartGuides.fmtGuideTokens(1_000_000), '1.00M');
    assert.equal(chartGuides.fmtGuideTokens(NaN), '0');
    assert.equal(chartGuides.fmtGuideTokens(-50), '0');

    // Absent compactionGuide -> starter_default on 1M window, starter_capped on 200k window, starter_default on missing window
    assert.deepEqual({ ...chartGuides.resolveGuideThresholds({ contextWindow: 1_000_000 }) }, {
      compactAt: null,
      sampleCount: 0,
      heavyAt: 160_000,
      heavyBasis: 'starter_default',
      scanState: 'ready',
      contextWindow: 1_000_000,
    });
    assert.deepEqual({ ...chartGuides.resolveGuideThresholds({ contextWindow: 200_000 }) }, {
      compactAt: null,
      sampleCount: 0,
      heavyAt: 140_000,
      heavyBasis: 'starter_capped',
      scanState: 'ready',
      contextWindow: 200_000,
    });
    assert.deepEqual({ ...chartGuides.resolveGuideThresholds(null) }, {
      compactAt: null,
      sampleCount: 0,
      heavyAt: 160_000,
      heavyBasis: 'starter_default',
      scanState: 'ready',
      contextWindow: 0,
    });

    // C3: sampleCount === 0 must never expose compactAt even if observedCompactTokens is set
    const c3Guard = chartGuides.resolveGuideThresholds({
      contextWindow: 200_000,
      compactionGuide: {
        observedCompactTokens: 180_000,
        sampleCount: 0,
        heavyAt: 135_000,
        heavyBasis: 'learned',
        scanState: 'ready',
      },
    });
    assert.equal(c3Guard.compactAt, null);
    assert.equal(c3Guard.sampleCount, 0);
    assert.equal(c3Guard.heavyAt, 140_000);
    assert.equal(c3Guard.heavyBasis, 'starter_capped');

    // Empty steps fallback -> maxBar = 1, includeGuides = false
    const emptyLayout = chartGuides.computeChartLayout([], undefined);
    assert.equal(emptyLayout.maxBar, 1);
    assert.equal(emptyLayout.includeGuides, false);
    assert.equal(emptyLayout.heavyAt, 160_000);
    assert.equal(emptyLayout.compactAt, null);

    // Tooltip guards
    assert.equal(chartGuides.buildGuideTooltipHtml('guide-heavy', null), '');
    assert.equal(chartGuides.buildGuideTooltipHtml('guide-heavy', { hasData: false }), '');
    assert.equal(chartGuides.buildGuideTooltipHtml('unknown', { hasData: true }), '');
    assert.equal(
      chartGuides.buildGuideTooltipHtml('guide-compact', {
        hasData: true,
        compactionGuide: { observedCompactTokens: null, sampleCount: 0, heavyAt: 160_000, heavyBasis: 'starter_default', scanState: 'ready' },
      }),
      ''
    );

    // Rendering empty chart clears guide lines and strip text
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(1, { totalContext: 260_000 })],
      compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, heavyBasis: 'learned', scanState: 'ready' },
    }));
    assert.equal(dom.document.getElementById('guide-line-heavy').classList.contains('hidden'), false);
    app.renderChart([]);
    assert.equal(dom.document.getElementById('guide-line-heavy').classList.contains('hidden'), true);
    assert.equal(dom.document.getElementById('guide-line-compact').classList.contains('hidden'), true);
    assert.equal(dom.document.getElementById('guide-key-heavy').classList.contains('hidden'), true);
    assert.equal(dom.document.getElementById('chart-advice').textContent, '');
  } finally {
    app.destroy();
  }
});

test('Phase 2 renders all seven chart scenarios verbatim while preserving Phase 1 chrome and bar interaction', () => {
  const { app, dom } = setupApp();
  try {
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');
    const heavyLine = doc.getElementById('guide-line-heavy');
    const heavyPill = doc.getElementById('guide-pill-heavy');
    const compactLine = doc.getElementById('guide-line-compact');
    const compactPill = doc.getElementById('guide-pill-compact');
    const keyHeavy = doc.getElementById('guide-key-heavy');
    const keyHeavyText = doc.getElementById('guide-key-heavy-text');
    const keyCompact = doc.getElementById('guide-key-compact');
    const keyCompactText = doc.getElementById('guide-key-compact-text');
    const unlearnedSpan = doc.getElementById('guide-key-unlearned');
    const advice = doc.getElementById('chart-advice');

    // Scenario 1: Zoomed (< 52%)
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(5, { totalContext: 68_400 }), makeStep(6, { totalContext: 91_700 })],
      compactionGuide: {
        observedCompactTokens: 320_000,
        sampleCount: 3,
        heavyAt: 240_000,
        heavyBasis: 'learned',
        scanState: 'ready',
      },
    }));
    assert.equal(doc.getElementById('chart-y-max').textContent, '120.0k');
    assert.equal(doc.getElementById('chart-y-mid').textContent, '60.0k');
    assert.equal(heavyLine.classList.contains('hidden'), true);
    assert.equal(compactLine.classList.contains('hidden'), true);
    assert.equal(keyHeavy.classList.contains('hidden'), false);
    assert.equal(keyHeavyText.textContent, 'Getting heavy: 240k');
    assert.equal(keyCompact.classList.contains('hidden'), false);
    assert.equal(keyCompactText.textContent, 'Auto-compact (observed): ~320k');
    assert.equal(unlearnedSpan.classList.contains('hidden'), true);
    assert.equal(
      advice.textContent,
      'Chart is zoomed to recent replies; guide lines appear as your chat approaches 240k.'
    );
    // Phase 1 chart header & bar legend preserved
    const chartCardHtml = doc.querySelector('.chart-card').innerHTML;
    assert.ok(chartCardHtml.includes('Context &amp; Cache Trend'));
    assert.ok(chartCardHtml.includes('Cached'));
    assert.ok(chartCardHtml.includes('Fresh (Uncached)'));
    assert.ok(doc.body.innerHTML.includes('Active Context'));
    assert.ok(doc.body.innerHTML.includes('Last Step Cache'));
    assert.ok(doc.body.innerHTML.includes('Session Cache'));
    assert.ok(doc.body.innerHTML.includes('Cache Window'));
    assert.ok(doc.body.innerHTML.includes('Recent Model Steps'));

    // Scenario 2: Guides Active (>= 52%, N = 3)
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [
        makeStep(17, { totalContext: 158_000 }),
        makeStep(23, { totalContext: 253_200 }),
        makeStep(24, { totalContext: 268_000 }),
      ],
      compactionGuide: {
        observedCompactTokens: 320_000,
        sampleCount: 3,
        heavyAt: 240_000,
        heavyBasis: 'learned',
        scanState: 'ready',
      },
    }));
    assert.equal(doc.getElementById('chart-y-max').textContent, '400.0k');
    assert.equal(heavyLine.classList.contains('hidden'), false);
    assert.equal(heavyLine.style.bottom, '60.0%');
    assert.equal(heavyPill.textContent, 'Getting heavy · 240k');
    assert.equal(heavyPill.getAttribute('aria-label'), 'Getting heavy guide at 240k tokens');
    assert.equal(heavyPill.style.top, 'auto');
    assert.equal(heavyPill.style.bottom, '4px');

    assert.equal(compactLine.classList.contains('hidden'), false);
    assert.equal(compactLine.style.bottom, '80.0%');
    assert.equal(compactPill.textContent, 'Auto-compact · ~320k');
    assert.equal(compactPill.getAttribute('aria-label'), 'Observed auto-compact guide around 320k tokens');
    assert.equal(compactPill.style.top, 'auto');
    assert.equal(compactPill.style.bottom, '4px');
    assert.equal(
      advice.textContent,
      'Getting heavy · good time to /compact (same task) or start a fresh chat (new topic).'
    );

    // Heavy & compact tooltips match EXPERIENCE.md verbatim
    dispatchPointer(heavyPill, 'pointerover', { clientX: 240, clientY: 390 });
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('<span>Getting heavy</span><span>240k</span>'));
    assert.ok(tip.innerHTML.includes('75% of observed auto-compact'));
    assert.ok(tip.innerHTML.includes(`~${(320_000).toLocaleString()}`));
    assert.ok(tip.innerHTML.includes('Good time to run /compact to keep this task going, or start a fresh chat for a new topic.'));

    dispatchPointer(compactPill, 'pointerover', { clientX: 240, clientY: 365 });
    assert.ok(tip.innerHTML.includes('<span>Auto-compact (observed)</span><span>~320k</span>'));
    assert.ok(tip.innerHTML.includes('Median of 3 chats'));
    assert.ok(tip.innerHTML.includes((320_000).toLocaleString()));
    assert.ok(tip.innerHTML.includes('Median context size just before automatic compaction fired on this model on your machine (excludes /compact, model switches, and helper checkpoints).'));

    // Bars stay hoverable & clickable behind #chart-guides
    const bar23 = doc.querySelector('.bar-col[data-turn="23"]');
    dispatchPointer(bar23, 'pointerover', { clientX: 120, clientY: 400 });
    assert.ok(tip.innerHTML.includes('Step #23'));
    bar23.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(doc.querySelector('.step-row[data-turn="23"]').classList.contains('step-highlight'), true);

    // Scenario 3: Unlearned (0 obs, starter_capped on 200k window) + C4 top progress bar anchor
    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(10, { totalContext: 109_600 }), makeStep(11, { totalContext: 118_000 })],
      compactionGuide: {
        observedCompactTokens: null,
        sampleCount: 0,
        heavyAt: 140_000,
        heavyBasis: 'starter_capped',
        scanState: 'ready',
      },
    }));
    assert.equal(heavyLine.classList.contains('hidden'), false);
    assert.equal(heavyPill.textContent, 'Getting heavy · 140k');
    assert.equal(compactLine.classList.contains('hidden'), true);
    assert.equal(keyCompact.classList.contains('hidden'), true);
    assert.equal(unlearnedSpan.classList.contains('hidden'), false);
    assert.equal(unlearnedSpan.textContent, 'No observed auto-compact yet on this model');
    // Top bar stays anchored to contextWindow (59.0%), never to 140k (C4)
    assert.equal(doc.getElementById('ctx-pct').textContent, '59.0%');
    assert.equal(doc.getElementById('ctx-bar').style.width, '59%');

    dispatchPointer(keyHeavy, 'pointerover', { clientX: 40, clientY: 495 });
    assert.ok(tip.innerHTML.includes('Starter (160k capped at 70% of 200k)'));
    assert.equal(tip.innerHTML.includes('Observed auto-compact'), false);

    // Starter default tooltip on 1M window
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(1, { totalContext: 100_000 })],
      compactionGuide: {
        observedCompactTokens: null,
        sampleCount: 0,
        heavyAt: 160_000,
        heavyBasis: 'starter_default',
        scanState: 'ready',
      },
    }));
    dispatchPointer(keyHeavy, 'pointerover', { clientX: 40, clientY: 495 });
    assert.ok(tip.innerHTML.includes('Starter default (160k)'));

    // Scenario 4: Single Obs (1 chat) -> refines to Median of 2 chats
    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(17, { totalContext: 210_000 })],
      compactionGuide: {
        observedCompactTokens: 250_000,
        sampleCount: 1,
        heavyAt: 187_500,
        heavyBasis: 'learned',
        scanState: 'ready',
      },
    }));
    assert.equal(heavyPill.textContent, 'Getting heavy · 187.5k');
    assert.equal(compactPill.textContent, 'Auto-compact · ~250k');
    dispatchPointer(compactPill, 'pointerover', { clientX: 240, clientY: 365 });
    assert.ok(tip.innerHTML.includes('1 observed chat'));
    assert.ok(tip.innerHTML.includes('Refines as more chats compact.'));

    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(17, { totalContext: 210_000 })],
      compactionGuide: {
        observedCompactTokens: 250_000,
        sampleCount: 2,
        heavyAt: 187_500,
        heavyBasis: 'learned',
        scanState: 'ready',
      },
    }));
    assert.ok(tip.innerHTML.includes('Median of 2 chats'));

    // Scenario 5: Close Lines / Tall Spike (480k spike -> 600k scaleMax -> 40.0% vs 53.3% -> heavy flips down)
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(22, { totalContext: 312_000 }), makeStep(23, { totalContext: 480_000 })],
      compactionGuide: {
        observedCompactTokens: 320_000,
        sampleCount: 4,
        heavyAt: 240_000,
        heavyBasis: 'learned',
        scanState: 'ready',
      },
    }));
    assert.equal(doc.getElementById('chart-y-max').textContent, '600.0k');
    const bar23Stack = doc.querySelector('.bar-col[data-turn="23"] .bar-stack');
    assert.equal(bar23Stack.style.height, '80.00%');
    assert.equal(heavyPill.style.top, '3px');
    assert.equal(heavyPill.style.bottom, 'auto');
    assert.equal(compactPill.style.top, 'auto');
    assert.equal(compactPill.style.bottom, '4px');

    // Scenario 6: Post-Compact Drop (< 52% on latest bar, pre-compaction bar still in 40-bar window)
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [
        makeStep(26, { totalContext: 322_000 }),
        makeStep(27, { totalContext: 84_200, compacted: true, delta: -237_800 }),
        makeStep(28, { totalContext: 91_400 }),
      ],
      compactionGuide: {
        observedCompactTokens: 320_000,
        sampleCount: 3,
        heavyAt: 240_000,
        heavyBasis: 'learned',
        scanState: 'ready',
      },
    }));
    assert.equal(heavyLine.classList.contains('hidden'), false);
    assert.equal(compactLine.classList.contains('hidden'), false);

    // Scenario 7: Cold Startup Scan ('scanning' -> 'ready' and 'error' fallback)
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(11, { totalContext: 112_000 })],
      compactionGuide: {
        observedCompactTokens: null,
        sampleCount: 0,
        heavyAt: 160_000,
        heavyBasis: 'starter_default',
        scanState: 'scanning',
      },
    }));
    assert.equal(heavyLine.classList.contains('hidden'), false);
    assert.equal(heavyPill.textContent, 'Getting heavy · 160k');
    assert.equal(compactLine.classList.contains('hidden'), true);
    assert.equal(unlearnedSpan.classList.contains('hidden'), false);
    assert.equal(unlearnedSpan.textContent, 'Checking chat history…');

    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(11, { totalContext: 112_000 })],
      compactionGuide: {
        observedCompactTokens: null,
        sampleCount: 0,
        heavyAt: 160_000,
        heavyBasis: 'starter_default',
        scanState: 'error',
      },
    }));
    assert.equal(unlearnedSpan.textContent, 'No observed auto-compact yet on this model');
  } finally {
    app.destroy();
  }
});

test('guide pill layout prevents overlap and keeps [0, 118]px plot-bounds clearance across top-edge, tight, and low-clamp pairs', () => {
  const { app, chartGuides, dom } = setupApp();
  const PLOT_H = 118;
  const PILL_H = 18;

  function pillBoxPx(linePct, pillEl) {
    const lineFromTop = PLOT_H * (1 - linePct / 100);
    if (pillEl.style.top !== 'auto') {
      const topOffset = Number.parseFloat(pillEl.style.top);
      const top = lineFromTop + topOffset;
      return { top, bottom: top + PILL_H };
    }
    const bottomOffset = Number.parseFloat(pillEl.style.bottom);
    const bottom = lineFromTop - bottomOffset;
    return { top: bottom - PILL_H, bottom };
  }

  function assertSafeGeometry(compactAt, heavyAt, maxBar, label, { checkBounds = true } = {}) {
    const thresholds = { compactAt, sampleCount: 3, heavyAt, heavyBasis: 'learned', scanState: 'ready', contextWindow: 1_000_000 };
    const layout = chartGuides.computeChartLayout([makeStep(1, { totalContext: maxBar })], thresholds);
    chartGuides.renderChartGuides(dom.document, layout, thresholds);
    const heavyPill = dom.document.getElementById('guide-pill-heavy');
    const compactPill = dom.document.getElementById('guide-pill-compact');
    const hb = pillBoxPx(layout.heavyPct, heavyPill);
    const cb = pillBoxPx(layout.compactPct, compactPill);

    if (checkBounds) {
      assert.ok(hb.top >= 0 && hb.bottom <= PLOT_H, `${label} heavy pill out of bounds: [${hb.top}, ${hb.bottom}]`);
      assert.ok(cb.top >= 0 && cb.bottom <= PLOT_H, `${label} compact pill out of bounds: [${cb.top}, ${cb.bottom}]`);
    } else {
      assert.ok(hb.bottom <= PLOT_H && cb.bottom <= PLOT_H, `${label} pill clipped bottom: heavy=${hb.bottom}, compact=${cb.bottom}`);
    }
    const nonOverlapping = hb.bottom <= cb.top || cb.bottom <= hb.top;
    assert.ok(nonOverlapping, `${label} pills overlap: heavy=[${hb.top}, ${hb.bottom}] compact=[${cb.top}, ${cb.bottom}]`);
    return { layout, hb, cb };
  }

  try {
    // 1. topEdgeLayout: compactPct = 89%, heavyPct = 66.75% -> both flip down without opposing overlap
    const topEdge = assertSafeGeometry(89_000, 66_750, 89_000, 'topEdgeLayout');
    assert.equal(topEdge.layout.compactPct, 89);
    assert.equal(topEdge.layout.heavyPct, 66.75);
    assert.equal(topEdge.layout.compactFlipDown, true);
    assert.equal(topEdge.layout.heavyFlipDown, true);

    // 2. Tight top-edge pair: compactPct = 89%, heavyPct = 80% -> heavyTopPx adds clearance (14px)
    const tightTop = assertSafeGeometry(89_000, 80_000, 89_000, 'tightTopEdge');
    assert.equal(tightTop.layout.compactFlipDown, true);
    assert.equal(tightTop.layout.heavyFlipDown, true);
    assert.equal(tightTop.layout.heavyTopPx, 14);
    assert.equal(dom.document.getElementById('guide-pill-heavy').style.top, '14px');

    // 3. lowClampLayout: both clamp to 6% -> heavy stays above (bottom: 4px), compact rises to bottom: 25px
    const lowClamp = assertSafeGeometry(3_000, 2_250, 500_000, 'lowClampLayout');
    assert.equal(lowClamp.layout.heavyPct, 6);
    assert.equal(lowClamp.layout.compactPct, 6);
    assert.equal(lowClamp.layout.heavyFlipDown, false);
    assert.equal(lowClamp.layout.compactFlipDown, false);
    assert.equal(lowClamp.layout.compactBottomPx, 25);
    assert.equal(dom.document.getElementById('guide-pill-heavy').style.bottom, '4px');
    assert.equal(dom.document.getElementById('guide-pill-compact').style.bottom, '25px');

    // 4. Exhaustive synthetic grid across 6%..94%
    for (let compact = 6_000; compact <= 94_000; compact += 4_000) {
      for (const heavy of [Math.round(compact * 0.75), Math.max(6_000, compact - 8_000), compact]) {
        const withinStrictPlot = compact <= 81_000 || compact >= 86_000;
        assertSafeGeometry(compact, heavy, 89_000, `grid(${compact}, ${heavy})`, {
          checkBounds: withinStrictPlot,
        });
      }
    }
  } finally {
    app.destroy();
  }
});

test('distinct guide IDs keep focus & tooltip steady across live polls, dismiss cleanly on learned->unlearned switch, and preserve chart during Reconnecting', async () => {
  let pollCount = 0;
  let mode = 'scanning';
  const { app, clock, dom } = setupApp({
    autoStart: true,
    fetch: async () => {
      pollCount++;
      if (mode === 'fail') throw new Error('ECONNREFUSED');
      if (mode === 'scanning') {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ...makeSnapshot({
                contextWindow: 1_000_000,
                steps: [makeStep(11, { totalContext: 112_000 })],
                compactionGuide: {
                  observedCompactTokens: null,
                  sampleCount: 0,
                  heavyAt: 160_000,
                  heavyBasis: 'starter_default',
                  scanState: 'scanning',
                },
              }),
              etag: 'scan-1',
            };
          },
        };
      }
      if (mode === 'learned') {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ...makeSnapshot({
                contextWindow: 1_000_000,
                steps: [makeStep(11, { totalContext: 112_000 }), makeStep(12, { totalContext: 132_000 })],
                compactionGuide: {
                  observedCompactTokens: 320_000,
                  sampleCount: 3,
                  heavyAt: 240_000,
                  heavyBasis: 'learned',
                  scanState: 'ready',
                },
              }),
              etag: `learned-${pollCount}`,
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ...makeSnapshot({
              contextWindow: 200_000,
              steps: [
                makeStep(11, { totalContext: 112_000 }),
                makeStep(12, { totalContext: 132_000 }),
                makeStep(13, { totalContext: 135_000, model: 'new-model', modelLabel: 'New Model' }),
              ],
              compactionGuide: {
                observedCompactTokens: null,
                sampleCount: 0,
                heavyAt: 140_000,
                heavyBasis: 'starter_capped',
                scanState: 'ready',
              },
            }),
            etag: 'unlearned-1',
          };
        },
      };
    },
  });

  try {
    await clock.flushMicrotasks();
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');
    const flicker = trackHiddenFlicker(tip);
    const keyHeavy = doc.getElementById('guide-key-heavy');
    const keyCompact = doc.getElementById('guide-key-compact');
    const pillHeavy = doc.getElementById('guide-pill-heavy');

    // Focus #guide-key-heavy during cold scan -> shares data-tt="guide-heavy" with #guide-pill-heavy
    keyHeavy.focus();
    assert.equal(doc.activeElement, keyHeavy);
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('Starter default (160k)'));

    // Scan finishes -> focus MUST stay on #guide-key-heavy (never jump up to #guide-pill-heavy)
    mode = 'learned';
    flicker.reset();
    await clock.advanceTime(1200);
    assert.equal(flicker.hiddenAdds, 0);
    assert.equal(doc.activeElement, keyHeavy);
    assert.notEqual(doc.activeElement, pillHeavy);
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('75% of observed auto-compact'));

    // Focus #guide-key-compact, then switch active model to unlearned -> hides & dismisses tooltip cleanly
    keyCompact.focus();
    assert.equal(doc.activeElement, keyCompact);
    assert.ok(tip.innerHTML.includes('Median of 3 chats'));

    mode = 'unlearned';
    await clock.advanceTime(1200);
    assert.equal(keyCompact.classList.contains('hidden'), true);
    assert.equal(doc.getElementById('guide-line-compact').classList.contains('hidden'), true);
    assert.equal(tip.classList.contains('hidden'), true);
    assert.equal(doc.activeElement, doc.body);

    // Also test pointer hover dismissal on #guide-pill-compact when learned -> unlearned occurs
    mode = 'learned';
    await clock.advanceTime(1200);
    const pillCompact = doc.getElementById('guide-pill-compact');
    dispatchPointer(pillCompact, 'pointerover', { clientX: 250, clientY: 365 });
    assert.equal(tip.classList.contains('hidden'), false);
    mode = 'unlearned';
    await clock.advanceTime(1200);
    assert.equal(tip.classList.contains('hidden'), true);

    // Reconnecting keeps last valid bars & guide lines intact calmly
    mode = 'fail';
    await clock.advanceTime(1200);
    await clock.advanceTime(1200);
    await clock.advanceTime(1800);
    await clock.advanceTime(2700);
    assert.equal(doc.getElementById('live-text').textContent, 'Reconnecting');
    assert.equal(doc.getElementById('guide-line-heavy').classList.contains('hidden'), false);
    assert.equal(doc.querySelectorAll('.bar-col').length, 3);
  } finally {
    app.destroy();
  }
});

test('lifecycle hardenings: sparse/unreadable subagents, pre-measure tooltip reset, post-render ETag/health commit, mid-flight rejection re-poll, and post-switch render errors', async () => {
  // 1. Subagents sparse fields + unreadable helper errorCode/notice + positionTooltip pre-measure reset
  let capturedResetAtMeasure = null;
  let tooltipWidth = 220;
  const { app, dom } = setupApp({
    width: 320,
    height: 480,
    measureRect: (el) => {
      if (el.id === 'cm-tooltip') {
        if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
        capturedResetAtMeasure = { left: el.style.left, top: el.style.top };
        return { left: 0, top: 0, width: tooltipWidth, height: 90 };
      }
      if (el.id === 'stat-subagents-wrap') return { left: 220, top: 300, width: 90, height: 16 };
      if (el.id === 'ctx-limit') return { left: 20, top: 90, width: 90, height: 18 };
      return { left: 10, top: 10, width: 40, height: 20 };
    },
  });

  try {
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');
    const subWrap = doc.getElementById('stat-subagents-wrap');

    // Missing & non-array sub.items + missing numeric fields
    app.render(makeSnapshot({
      subagents: { count: 2 },
    }));
    dispatchPointer(subWrap, 'pointerover', { clientX: 295, clientY: 300 });
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('Subagents (2)'));
    assert.ok(tip.innerHTML.includes('0 in'));

    app.render(makeSnapshot({
      subagents: { count: 1, items: 'not-an-array', totalInput: 1200, cacheHitPct: 50, steps: 1, output: 40 },
    }));
    assert.ok(tip.innerHTML.includes('Subagents (1)'));

    // Unreadable helper item displays errorCode + excluded-totals notice
    app.render(makeSnapshot({
      subagents: {
        count: 2,
        totalInput: 5000,
        cacheHitPct: 80,
        steps: 3,
        output: 200,
        items: [
          { id: 'helper-1', role: 'Researcher', steps: 3, totalInput: 5000, cacheHitPct: 80 },
          { id: 'helper-2', role: 'Blocked Helper', unreadable: true, errorCode: 'EACCES', steps: 0 },
        ],
      },
    }));
    assert.ok(tip.innerHTML.includes('Blocked Helper'));
    assert.ok(tip.innerHTML.includes('Unreadable (EACCES)'));
    assert.ok(tip.innerHTML.includes('excluded from subagent totals'));

    // Unreadable helper without errorCode falls back cleanly
    app.render(makeSnapshot({
      subagents: {
        count: 1,
        items: [{ id: 'helper-3', unreadable: true, steps: 0 }],
      },
    }));
    assert.ok(tip.innerHTML.includes('Unreadable'));
    assert.ok(tip.innerHTML.includes('excluded from subagent totals'));

    // Pre-measurement left/top reset when tooltip moves from right edge to wide left tooltip
    tip.style.left = '250px';
    tip.style.top = '400px';
    tooltipWidth = 240;
    capturedResetAtMeasure = null;
    dispatchPointer(doc.getElementById('ctx-limit'), 'pointerover', { clientX: 40, clientY: 95 });
    assert.deepEqual(capturedResetAtMeasure, { left: '0px', top: '0px' });
    assert.equal(tip.style.left, '8px');

    // Same-conversation hasData: true -> malformed throw rolls back DOM & state to prevLastSnap
    const healthyConv = makeSnapshot({
      conversationId: 'conv-rollback-1111-1111-111111111111',
      title: 'Healthy Session',
      modelLabel: 'Claude Sonnet 4.5',
      contextWindow: 200_000,
      steps: [makeStep(1, { totalContext: 20_000 })],
    });
    app.render(healthyConv);
    assert.throws(
      () => {
        app.render({
          hasData: true,
          conversationId: 'conv-rollback-1111-1111-111111111111',
          title: 'Corrupt Session',
          modelLabel: 'Corrupt Model',
          contextWindow: 200_000,
          currentContext: 99_000,
          fillPct: 49.5,
          latest: null, // throws midway after overwriting title/badge/hero fields
        });
      },
      (err) => err?.name === 'TypeError'
    );
    assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), false);
    assert.equal(doc.getElementById('empty-state').classList.contains('hidden'), true);
    assert.equal(doc.getElementById('conv-title').textContent, 'Healthy Session');
    assert.equal(doc.getElementById('conv-id').textContent, 'conv-rol');
    assert.equal(doc.getElementById('model-badge').textContent, 'Claude Sonnet 4.5');
    assert.equal(doc.getElementById('ctx-current').textContent, '20.0k');
    assert.equal(doc.getElementById('ctx-pct').textContent, '10.0%');

    // Same-conversation hasData: false -> malformed hasData: true throw restores #empty-state and re-hides #dashboard
    app.render({
      hasData: false,
      reason: 'unreadable',
      errorCode: 'EACCES',
      title: 'Waiting Log',
      conversationId: 'conv-rollback-1111-1111-111111111111',
    });
    assert.throws(
      () => {
        app.render({
          hasData: true,
          conversationId: 'conv-rollback-1111-1111-111111111111',
          title: 'Corrupt After Empty',
          modelLabel: 'Corrupt Model',
          contextWindow: 200_000,
          currentContext: 50_000,
          fillPct: 25,
          latest: null,
        });
      },
      (err) => err?.name === 'TypeError'
    );
    assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), true);
    assert.equal(doc.getElementById('empty-state').classList.contains('hidden'), false);
    assert.equal(doc.getElementById('empty-state').classList.contains('is-error'), true);
    assert.equal(doc.getElementById('empty-heading').textContent, 'Could not read conversation log');
    assert.equal(doc.getElementById('conv-title').textContent, 'Waiting Log');
    assert.equal(doc.getElementById('model-badge').textContent, 'Read error');

    // Direct render() switch to broken snapshot re-hides #dashboard instead of leaving half-populated state
    app.render(healthyConv);
    assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), false);
    assert.throws(
      () => {
        app.render({
          hasData: true,
          conversationId: 'conv-broken-switch',
          contextWindow: 200_000,
          currentContext: 10_000,
          fillPct: 5,
          latest: null, // throws midway after unhiding #dashboard
        });
      },
      (err) => err?.name === 'TypeError'
    );
    assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), true);
  } finally {
    app.destroy();
  }

  // 2. Polling lifecycle hardenings:
  // (a) render error does not commit etag or reset consecutiveErrors/lastOk
  // (b) poll()-initiated switch hides #dashboard immediately and re-hides on render failure
  // (c) mid-flight fetch rejection after getConvId() change immediately re-polls without error increment
  const seenUrls = [];
  let fetchHandler = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { ...makeSnapshot({ conversationId: 'conv-1111-1111-1111-111111111111' }), etag: 'e-good-1' };
    },
  });
  const { app: appPoll, clock, dom: domPoll } = setupApp({
    autoStart: true,
    sidecar: { conversationId: 'conv-1111-1111-1111-111111111111' },
    fetch: async (url) => {
      seenUrls.push(url);
      return fetchHandler(url);
    },
  });

  try {
    const doc = domPoll.document;
    // Poll 1: valid conv-1
    await clock.flushMicrotasks();
    assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), false);

    // Polls 2..5: same conv fails to render (malformed latest) -> etag stays 'e-good-1',
    // lastOk is NOT updated and consecutiveErrors climbs past STALE_AFTER_MS -> Reconnecting
    fetchHandler = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          hasData: true,
          conversationId: 'conv-1111-1111-1111-111111111111',
          contextWindow: 200_000,
          currentContext: 10_000,
          fillPct: 5,
          latest: null,
          etag: 'e-bad-render',
        };
      },
    });
    await clock.advanceTime(1200); // t=1200, err=1
    assert.ok(seenUrls[seenUrls.length - 1].includes('etag=e-good-1'));
    await clock.advanceTime(1200); // t=2400, err=2, next delay 1800
    assert.ok(seenUrls[seenUrls.length - 1].includes('etag=e-good-1'));
    assert.equal(seenUrls[seenUrls.length - 1].includes('e-bad-render'), false);
    await clock.advanceTime(1800); // t=4200, err=3, next delay 2700
    await clock.advanceTime(2700); // t=6900 (> 4800ms STALE_AFTER_MS), err=4, next delay 4050
    assert.equal(doc.getElementById('live-text').textContent, 'Reconnecting');

    // Recover conv-1 -> resets errors and becomes Live again
    fetchHandler = async () => ({
      ok: true,
      status: 200,
      async json() {
        return { ...makeSnapshot({ conversationId: 'conv-1111-1111-1111-111111111111' }), etag: 'e-good-2' };
      },
    });
    await clock.advanceTime(4050);
    assert.equal(doc.getElementById('live-text').textContent, 'Live');

    // Poll switch conv-1 -> conv-2: #dashboard hides immediately before fetch finishes,
    // and stays hidden if conv-2 render throws
    let resolveConv2;
    domPoll.window.sidecar.conversationId = 'conv-2222-2222-2222-222222222222';
    fetchHandler = () => new Promise((resolve) => { resolveConv2 = resolve; });
    await clock.advanceTime(1200);
    assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), true);

    resolveConv2({
      ok: true,
      status: 200,
      async json() {
        return {
          hasData: true,
          conversationId: 'conv-2222-2222-2222-222222222222',
          contextWindow: 200_000,
          currentContext: 10_000,
          fillPct: 5,
          latest: null,
          etag: 'e-conv2-bad',
        };
      },
    });
    await clock.flushMicrotasks();
    assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), true);

    // Mid-flight fetch rejection after conversation switch -> immediate re-poll without error increment
    let rejectStale;
    let conv3FetchCount = 0;
    fetchHandler = (url) => {
      if (url.includes('conv-2222')) {
        return new Promise((_, reject) => { rejectStale = reject; });
      }
      conv3FetchCount++;
      return Promise.resolve({
        ok: true,
        status: 200,
        async json() {
          return { ...makeSnapshot({ conversationId: 'conv-3333-3333-3333-333333333333' }), etag: 'e-conv3' };
        },
      });
    };
    await clock.advanceTime(1200);
    assert.equal(typeof rejectStale, 'function');

    // Switch conversation BEFORE the in-flight conv-2 request rejects
    domPoll.window.sidecar.conversationId = 'conv-3333-3333-3333-333333333333';
    rejectStale(new Error('Aborted stale request'));
    await clock.flushMicrotasks(12);
    assert.equal(conv3FetchCount, 1, 'must immediately re-poll new conversation on stale rejection');
    assert.equal(doc.getElementById('live-text').textContent, 'Live');
    assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), false);
  } finally {
    appPoll.destroy();
  }
});

test('dom-harness event bubbling & drop-focus fidelity and CSS/HTML Phase 2 contracts hold', () => {
  const { app, dom } = setupApp();
  try {
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');

    // 1. Detached elements never bubble events to document
    const detached = doc.createElement('div');
    let docHeard = false;
    const listener = () => { docHeard = true; };
    doc.addEventListener('focusout', listener);
    detached.dispatchEvent(new dom.DomEvent('focusout', { bubbles: true }));
    assert.equal(docHeard, false);

    // 2. _dropFocusToBody dispatches bubbling focusout + non-bubbling blur; removing focused node outside reconcilingDom closes focus tooltip
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(1, { totalContext: 260_000 })],
      compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, heavyBasis: 'learned', scanState: 'ready' },
    }));
    const bar1 = doc.querySelector('.bar-col[data-turn="1"]');
    let focusoutCount = 0;
    let blurCount = 0;
    doc.addEventListener('focusout', () => { focusoutCount++; });
    bar1.addEventListener('blur', () => { blurCount++; });
    bar1.focus();
    assert.equal(tip.classList.contains('hidden'), false);
    bar1.remove();
    assert.equal(focusoutCount, 1);
    assert.equal(blurCount, 1);
    assert.equal(doc.activeElement, doc.body);
    assert.equal(tip.classList.contains('hidden'), true);
    doc.removeEventListener('focusout', listener);

    // 3. Mutated DOM properties reconcile back to honest values on next render
    const pillHeavy = doc.getElementById('guide-pill-heavy');
    const keyHeavyText = doc.getElementById('guide-key-heavy-text');
    pillHeavy.textContent = 'Stale Mutated Text';
    pillHeavy.style.top = '99px';
    keyHeavyText.textContent = 'Wrong Label';
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(1, { totalContext: 260_000 })],
      compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, heavyBasis: 'learned', scanState: 'ready' },
    }));
    assert.equal(pillHeavy.textContent, 'Getting heavy · 240k');
    assert.equal(pillHeavy.style.top, 'auto');
    assert.equal(keyHeavyText.textContent, 'Getting heavy: 240k');

    // 4. CSS & HTML contract assertions (DESIGN.md tokens, z-index, 118px height, :focus-visible, reduced-motion, <330px rules)
    const css = readFileSync(join(MONITOR_DIR, 'styles.css'), 'utf8');
    const html = readFileSync(join(MONITOR_DIR, 'index.html'), 'utf8');

    for (const token of [
      '--cm-guide-heavy: #c26905',
      '--cm-guide-heavy-text: #854106',
      '--cm-guide-heavy-bg: #fef6e7',
      '--cm-guide-heavy-border: #c26905',
      '--cm-guide-compact: #d94848',
      '--cm-guide-compact-text: #b22222',
      '--cm-guide-compact-bg: #fdf0ef',
      '--cm-focus-ring: #1d4ed8',
      '--cm-guide-heavy: #f59e0b',
      '--cm-guide-heavy-text: #fbbf24',
      '--cm-guide-heavy-bg: #2d2312',
      '--cm-guide-heavy-border: #d97706',
      '--cm-guide-compact: #fb716c',
      '--cm-guide-compact-text: #ff8a85',
      '--cm-guide-compact-bg: #311d1e',
      '--cm-focus-ring: #60a5fa',
    ]) {
      assert.ok(css.includes(token), `missing DESIGN.md CSS token: ${token}`);
    }
    assert.match(css, /\.chart-plot\s*\{[^}]*height:\s*118px/);
    assert.match(css, /\.chart-grid\s*\{[^}]*z-index:\s*0/);
    assert.match(css, /\.chart-wrap\s*\{[^}]*z-index:\s*1/);
    assert.match(css, /\.bar-markers\s*\{[^}]*z-index:\s*2/);
    assert.match(css, /\.chart-guides\s*\{[^}]*z-index:\s*3[^}]*pointer-events:\s*none/);
    assert.match(css, /\.guide-pill\s*\{[^}]*pointer-events:\s*auto/);
    assert.match(css, /\.guide-pill:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--cm-focus-ring\)/);
    assert.match(css, /\.guide-key:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--cm-focus-ring\)/);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(css, /@container\s+pane\s*\(max-width:\s*329px\)[\s\S]*\.guide-pill\s*\{[\s\S]*font-size:\s*9\.5px/);
    assert.match(css, /@container\s+pane\s*\(max-width:\s*329px\)[\s\S]*\.chart-guide-strip/);

    const cgIdx = html.indexOf('/chart-guides.js?v={{VERSION}}');
    const appIdx = html.indexOf('/app.js?v={{VERSION}}');
    assert.ok(cgIdx !== -1 && appIdx !== -1 && cgIdx < appIdx, 'chart-guides.js must load before app.js');
    assert.ok(html.includes('stroke-dasharray="4 3"'));
    assert.ok(html.includes('stroke-dasharray="2 3"'));
  } finally {
    app.destroy();
  }
});
