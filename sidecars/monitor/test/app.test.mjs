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
      if (el.id === 'fast-memory-trigger') return { left: 20, top: 200, width: 140, height: 22 };
      if (el.id === 'stat-media-wrap') return { left: 180, top: 300, width: 70, height: 16 };
      if (el.id === 'stat-helpers-wrap') return { left: 260, top: 300, width: 90, height: 16 };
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

    assert.equal(h.fmtDelta(-50_000, true), 'Shrank by 50k');
    assert.equal(h.fmtDelta(0, true), 'Compacted');
    assert.equal(h.fmtDelta(15_000, true), 'Compacted');
    assert.equal(h.fmtDelta(0, false), 'No change');
    assert.equal(h.fmtDelta(4000, false), '+4k added');
    assert.equal(h.fmtDelta(-500, false), '-500');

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

    const statusEl = dom.document.getElementById('memory-status-pill');
    const clockEl = dom.document.getElementById('memory-clock');
    const barEl = dom.document.getElementById('memory-bar');

    // Missing timestamp
    app.renderFreshness();
    assert.equal(statusEl.textContent, '—');
    assert.equal(barEl.style.width, '0%');

    // Claude TTL states: Warm (>60s left), Cooling down (<=60s left), Cooled off (>=300s)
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
    assert.equal(statusEl.textContent, 'Warm · 04:30 left');
    assert.equal(clockEl.textContent, '00:30 ago');
    assert.equal(statusEl.className, 'status-pill ok');

    checkFreshness(undefined, 'claude-opus-4', 260);
    assert.equal(statusEl.textContent, 'Cooling down · 00:40 left');
    assert.equal(statusEl.className, 'status-pill warn');
    assert.equal(barEl.className, 'memory-fill warn');

    checkFreshness('claude', 'claude-sonnet-4-5', 310);
    assert.equal(statusEl.textContent, 'Cooled off');
    assert.equal(clockEl.textContent, '05:10 ago');
    assert.equal(barEl.style.width, '0%');
    assert.equal(barEl.className, 'memory-fill cold');

    // OpenAI states
    checkFreshness('openai', 'gpt-5-codex', 60);
    assert.equal(statusEl.textContent, 'Warm');
    checkFreshness('openai', 'gpt-5-codex', 400);
    assert.equal(statusEl.textContent, 'Cooling down');
    checkFreshness('openai', 'gpt-5-codex', 700);
    assert.equal(statusEl.textContent, 'Cooled off');

    // Gemini states
    checkFreshness('gemini', 'gemini-4-neon-high', 30);
    assert.equal(statusEl.textContent, 'Warm');
    checkFreshness(undefined, 'gemini-4-neon-high', 600);
    assert.equal(statusEl.textContent, 'Cooling down');
    checkFreshness('gemini', 'gemini-4-neon-high', 2000);
    assert.equal(statusEl.textContent, 'Cooled off');

    // Unknown fallback + negative elapsed (clock skew) clamps safely to 0s
    checkFreshness('unknown', 'custom-model', -15);
    assert.equal(statusEl.textContent, 'Warm');
    assert.equal(clockEl.textContent, '00:00 ago');
    checkFreshness('unknown', 'custom-model', 400);
    assert.equal(statusEl.textContent, 'Cooled off');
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
    const emptyErrorDetail = dom.document.getElementById('empty-error-detail');
    const badge = dom.document.getElementById('model-badge');
    const dashboard = dom.document.getElementById('dashboard');

    app.render({ hasData: false, reason: 'unreadable', errorCode: 'EACCES', conversationId: 'conv-1' });
    assert.equal(dashboard.classList.contains('hidden'), true);
    assert.equal(emptyCard.classList.contains('hidden'), false);
    assert.equal(emptyCard.classList.contains('is-error'), true);
    assert.equal(emptyIcon.textContent, '⚠');
    assert.equal(emptyHeading.textContent, 'Could not read conversation log');
    assert.equal(badge.textContent, 'Read error');
    assert.equal(emptyErrorDetail.classList.contains('hidden'), false);
    assert.equal(emptyErrorDetail.textContent, 'EACCES');

    app.render({ hasData: false, reason: 'unreadable', conversationId: 'conv-1' });
    assert.equal(emptyCard.classList.contains('is-error'), true);
    assert.equal(emptyErrorDetail.classList.contains('hidden'), true);
    assert.ok(emptySub.textContent.includes('cannot read it cleanly.'));

    app.render({ hasData: false, reason: 'no_conversation', conversationId: null });
    assert.equal(emptyCard.classList.contains('is-error'), false);
    assert.equal(emptyIcon.textContent, '◎');
    assert.equal(badge.textContent, 'Idle');
    assert.equal(emptyHeading.textContent, 'No conversation selected');

    app.render({ hasData: false, reason: 'waiting_for_transcript', conversationId: 'conv-1' });
    assert.equal(emptyCard.classList.contains('is-error'), false);
    assert.equal(emptyIcon.textContent, '◎');
    assert.equal(badge.textContent, 'Idle');
    assert.equal(emptyHeading.textContent, 'Waiting for first reply');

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
    assert.ok(tip.innerHTML.includes('Reply #2 Actions'));
    assert.ok(tip.innerHTML.includes('(+2 more)'));

    const helpersWrap = dom.document.getElementById('stat-helpers-wrap');
    dispatchPointer(helpersWrap, 'pointerover', { clientX: 290, clientY: 300 });
    assert.ok(tip.innerHTML.includes('Helpers (8+)'));
    assert.ok(tip.innerHTML.includes('+1 more helper'));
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
    assert.ok(tip.innerHTML.includes('15,000/reply'));
    assert.equal(tip.style.left, '72px'); // Re-clamped: 320 - 240 - 8 = 72

    // Resize also re-clamps open tooltip inside viewport
    dom.window.innerWidth = 270;
    dom.window.dispatchEvent(new dom.DomEvent('resize'));
    clock.flushAnimationFrames();
    assert.equal(tip.style.left, '22px'); // 270 - 240 - 8 = 22
    dom.window.innerWidth = 320;

    // 2. Static fast-memory trigger & summary wraps update figures without flicker
    for (const [id, expectedText] of [
      ['fast-memory-trigger', '60,000'],
      ['stat-media-wrap', '2 media'],
      ['stat-helpers-wrap', 'Helpers (3)'],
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
    assert.ok(tip.innerHTML.includes('Reply #5'));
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
    assert.ok(tip.innerHTML.includes('Reply #35 reuse'));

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


test('Recent replies #replies-toggle collapses/expands, keeps focus steady, and bar click/Enter/Space auto-expands honoring prefers-reduced-motion', () => {
  let reducedMotion = false;
  const { app, dom } = setupApp();
  dom.window.matchMedia = (q) => ({
    matches: q.includes('prefers-reduced-motion') ? reducedMotion : false,
  });

  try {
    const doc = dom.document;
    const steps25 = Array.from({ length: 25 }, (_, i) => makeStep(i + 1));
    app.render(makeSnapshot({ steps: steps25 }));

    const repliesMeta = doc.getElementById('replies-meta');
    const repliesToggle = doc.getElementById('replies-toggle');
    const stepsBody = doc.getElementById('steps-body');

    // Open by default
    assert.equal(repliesMeta.textContent, '(25)');
    assert.equal(repliesToggle.textContent, 'Hide');
    assert.equal(repliesToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(stepsBody.classList.contains('hidden'), false);

    // Focus #replies-toggle and collapse -> focus stays on #replies-toggle
    repliesToggle.focus();
    repliesToggle.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(repliesToggle.textContent, 'Show');
    assert.equal(repliesToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(stepsBody.classList.contains('hidden'), true);
    assert.equal(doc.activeElement, repliesToggle);

    // Clicking or pressing Enter/Space on an older bar auto-expands #steps-body AND pages open
    const bar2 = doc.querySelector('.bar-col[data-turn="2"]');
    bar2.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(stepsBody.classList.contains('hidden'), false);
    assert.equal(repliesToggle.textContent, 'Hide');
    assert.equal(repliesToggle.getAttribute('aria-expanded'), 'true');
    const row2 = doc.querySelector('.step-row[data-turn="2"]');
    assert.ok(row2);
    assert.equal(row2.classList.contains('step-highlight'), true);
    assert.deepEqual({ ...row2._scrollIntoViewCalls.at(-1) }, { block: 'nearest', behavior: 'smooth' });

    // Collapse again and press Space on bar #3 with prefers-reduced-motion: reduce -> behavior: 'auto'
    repliesToggle.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(stepsBody.classList.contains('hidden'), true);
    reducedMotion = true;
    const bar3 = doc.querySelector('.bar-col[data-turn="3"]');
    dispatchKey(bar3, ' ');
    assert.equal(stepsBody.classList.contains('hidden'), false);
    const row3 = doc.querySelector('.step-row[data-turn="3"]');
    assert.equal(row3.classList.contains('step-highlight'), true);
    assert.deepEqual({ ...row3._scrollIntoViewCalls.at(-1) }, { block: 'nearest', behavior: 'auto' });

    // Enter on bar #4
    dispatchKey(doc.querySelector('.bar-col[data-turn="4"]'), 'Enter');
    assert.equal(doc.querySelector('.step-row[data-turn="4"]').classList.contains('step-highlight'), true);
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
                steps: [makeStep(11, { totalContext: 200_000 })],
                compactionGuide: {
                  observedCompactTokens: null,
                  sampleCount: 0,
                  heavyAt: 360_000,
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
    assert.equal(keyHeavy.classList.contains('hidden'), false);
    assert.equal(doc.getElementById('guide-line-heavy').classList.contains('hidden'), false);
    keyHeavy.focus();
    assert.equal(doc.activeElement, keyHeavy);
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('Starter default (360k)'));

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
      if (el.id === 'stat-helpers-wrap') return { left: 220, top: 300, width: 90, height: 16 };
      if (el.id === 'ctx-limit') return { left: 20, top: 90, width: 90, height: 18 };
      return { left: 10, top: 10, width: 40, height: 20 };
    },
  });

  try {
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');
    const helpersWrap = doc.getElementById('stat-helpers-wrap');

    // Missing & non-array sub.items + missing numeric fields
    app.render(makeSnapshot({
      subagents: { count: 2 },
    }));
    dispatchPointer(helpersWrap, 'pointerover', { clientX: 295, clientY: 300 });
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('Helpers (2)'));
    assert.ok(tip.innerHTML.includes('0 in'));

    app.render(makeSnapshot({
      subagents: { count: 1, items: 'not-an-array', totalInput: 1200, cacheHitPct: 50, steps: 1, output: 40 },
    }));
    assert.ok(tip.innerHTML.includes('Helpers (1)'));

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
    assert.ok(tip.innerHTML.includes('excluded from helper totals'));

    // Unreadable helper without errorCode falls back cleanly
    app.render(makeSnapshot({
      subagents: {
        count: 1,
        items: [{ id: 'helper-3', unreadable: true, steps: 0 }],
      },
    }));
    assert.ok(tip.innerHTML.includes('Unreadable'));
    assert.ok(tip.innerHTML.includes('excluded from helper totals'));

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
    assert.equal(doc.getElementById('ctx-current').textContent, '20k');
    assert.equal(doc.getElementById('ctx-window-pct').textContent, '10.0% of window');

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

    // 4. Mutated #stat-helpers-wrap (+ suffix toggle), .bar-markers, #chart-axis-x, .step-row, and .step-signals recover in place
    app.render(makeSnapshot({
      steps: [
        makeStep(1, { totalContext: 20_000, compacted: true }),
        makeStep(2, { totalContext: 40_000, modelSwitched: true, prevModelLabel: 'Old', tools: ['read_file'], toolsCount: 1 }),
      ],
      subagents: { count: 1, truncated: true, totalInput: 5_000, output: 100, steps: 1, cacheHitPct: 80, items: [] },
    }));
    const helpersWrap = doc.getElementById('stat-helpers-wrap');
    assert.equal(helpersWrap.textContent, '1+ helpers · 5k');
    app.render(makeSnapshot({
      steps: [
        makeStep(1, { totalContext: 20_000, compacted: true }),
        makeStep(2, { totalContext: 40_000, modelSwitched: true, prevModelLabel: 'Old', tools: ['read_file'], toolsCount: 1 }),
      ],
      subagents: { count: 1, truncated: false, totalInput: 5_000, output: 100, steps: 1, cacheHitPct: 80, items: [] },
    }));
    assert.equal(helpersWrap.textContent, '1 helper · 5k');

    const bar1Mut = doc.querySelector('.bar-col[data-turn="1"]');
    bar1Mut.querySelector('.bar-markers')?.remove();
    const xAxis = doc.getElementById('chart-axis-x');
    xAxis.textContent = 'corrupt-axis';
    const row2 = doc.querySelector('.step-row[data-turn="2"]');
    row2.querySelector('.step-total').textContent = 'CORRUPT';
    row2.querySelector('.hit-badge').textContent = '0%';
    row2.querySelector('.step-signals')?.remove();

    app.render(makeSnapshot({
      steps: [
        makeStep(1, { totalContext: 20_000, compacted: true }),
        makeStep(2, { totalContext: 40_000, modelSwitched: true, prevModelLabel: 'Old', tools: ['read_file'], toolsCount: 1 }),
      ],
    }));
    assert.ok(bar1Mut.querySelector('.bar-markers .compacted-dot'));
    assert.equal(xAxis.children.length, 2);
    assert.equal(xAxis.children[0].textContent, 'Reply #1');
    assert.equal(xAxis.children[1].textContent, 'Reply #2');
    assert.equal(row2.querySelector('.step-total').textContent, '40k');
    assert.equal(row2.querySelector('.hit-badge').textContent, '80% reused');
    assert.ok(row2.querySelector('.step-signals'));
  } finally {
    app.destroy();
  }
});

test('remaining Phase 2 interaction edges: focusout relatedTarget, focusin pointer guard, resolved stale switch, and 0x0 resize', async () => {
  // 1. onFocusOut relatedTarget & onFocusIn pointer-ownership guard
  const { app, clock, dom } = setupApp();
  try {
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');
    app.render(makeSnapshot({
      steps: [
        makeStep(1, { totalContext: 20_000 }),
        makeStep(2, { totalContext: 40_000 }),
      ],
    }));

    const fastMemBtn = doc.getElementById('fast-memory-trigger');
    const fastMemLabel = fastMemBtn.querySelector('.plain-label');
    const ctxLimitBtn = doc.getElementById('ctx-limit');
    fastMemBtn.focus();
    assert.equal(tip.classList.contains('hidden'), false);

    // focusout with relatedTarget inside same trigger keeps tooltip open
    fastMemBtn.dispatchEvent(new dom.DomEvent('focusout', { bubbles: true, relatedTarget: fastMemLabel }));
    assert.equal(tip.classList.contains('hidden'), false);

    // focusout with relatedTarget outside trigger dismisses tooltip
    fastMemBtn.dispatchEvent(new dom.DomEvent('focusout', { bubbles: true, relatedTarget: ctxLimitBtn }));
    assert.equal(tip.classList.contains('hidden'), true);

    // focusin on already-hovered target preserves pointer ownership (pointerout still closes it)
    const bar2 = doc.querySelector('.bar-col[data-turn="2"]');
    dispatchPointer(bar2, 'pointerover', { clientX: 52, clientY: 380 });
    assert.equal(tip.classList.contains('hidden'), false);
    bar2.dispatchEvent(new dom.DomEvent('focusin', { bubbles: true }));
    assert.equal(tip.classList.contains('hidden'), false);
    dispatchPointer(bar2, 'pointerout', { relatedTarget: null });
    assert.equal(tip.classList.contains('hidden'), true);

    // 0x0 resize hides tooltip & sets wasHidden; restoring size wakes poll()
    const ctxLimit = doc.getElementById('ctx-limit');
    ctxLimit.focus();
    assert.equal(tip.classList.contains('hidden'), false);
    dom.window.innerWidth = 0;
    dom.window.innerHeight = 0;
    dom.window.dispatchEvent(new dom.DomEvent('resize'));
    clock.flushAnimationFrames();
    assert.equal(tip.classList.contains('hidden'), true);
  } finally {
    app.destroy();
  }

  // Verify 0x0 resize -> restore wakes poll() on live instance
  let pollCount = 0;
  const { app: appResize, clock: clockResize, dom: domResize } = setupApp({
    autoStart: true,
    sidecar: { conversationId: 'conv-resize-1111-1111-111111111111' },
    fetch: async () => {
      pollCount += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return { ...makeSnapshot({ conversationId: 'conv-resize-1111-1111-111111111111' }), etag: `r-${pollCount}` };
        },
      };
    },
  });
  try {
    await clockResize.flushMicrotasks();
    assert.equal(pollCount, 1);
    domResize.window.innerWidth = 0;
    domResize.window.innerHeight = 0;
    domResize.window.dispatchEvent(new domResize.DomEvent('resize'));
    clockResize.flushAnimationFrames();
    // Advance past poll timer while hidden at 0x0 -> skips fetch
    await clockResize.advanceTime(1200);
    assert.equal(pollCount, 1);
    // Restore non-zero viewport -> resize wakes poll() immediately
    domResize.window.innerWidth = 360;
    domResize.window.innerHeight = 640;
    domResize.window.dispatchEvent(new domResize.DomEvent('resize'));
    clockResize.flushAnimationFrames();
    await clockResize.flushMicrotasks();
    assert.equal(pollCount, 2);
  } finally {
    appResize.destroy();
  }

  // 2. Resolved mid-flight stale conversation fetch is ignored and new conversation polls immediately
  let resolveStaleFetch;
  const fetchedIds = [];
  const { app: appStale, clock: clockStale, dom: domStale } = setupApp({
    autoStart: true,
    sidecar: { conversationId: 'conv-old-1111-1111-111111111111' },
    fetch: (url) => {
      fetchedIds.push(url);
      if (url.includes('conv-old')) {
        return new Promise((resolve) => { resolveStaleFetch = resolve; });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        async json() {
          return {
            ...makeSnapshot({
              conversationId: 'conv-new-2222-2222-222222222222',
              title: 'Fresh New Conv',
            }),
            etag: 'e-new',
          };
        },
      });
    },
  });
  try {
    await clockStale.flushMicrotasks();
    assert.equal(typeof resolveStaleFetch, 'function');
    domStale.window.sidecar.conversationId = 'conv-new-2222-2222-222222222222';
    resolveStaleFetch({
      ok: true,
      status: 200,
      async json() {
        return {
          ...makeSnapshot({
            conversationId: 'conv-old-1111-1111-111111111111',
            title: 'Stale Old Conv',
          }),
          etag: 'e-stale',
        };
      },
    });
    await clockStale.flushMicrotasks(12);
    assert.equal(domStale.document.getElementById('conv-title').textContent, 'Fresh New Conv');
    assert.ok(fetchedIds.some((u) => u.includes('conv-new')));
  } finally {
    appStale.destroy();
  }
});

test('Phase 3 lifecycle & defensive guards: post-switch render error consistency, poll lastOk reset, non-finite math/coords, explicit null env, and heads-up/change-note wiring', async () => {
  // 1. Render throw after conv switch keeps #empty-state visible (never stranded hidden) and clears renderedConvId
  const { app, dom } = setupApp();
  try {
    const doc = dom.document;
    const conv1 = makeSnapshot({
      conversationId: 'conv-1111-1111-1111-111111111111',
      title: 'Conv 1',
      contextWindow: 1_000_000,
      steps: [
        makeStep(1, { totalContext: 200_000 }),
        makeStep(2, { totalContext: 268_000, delta: 68_000 }),
      ],
      compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, heavyBasis: 'learned', scanState: 'ready' },
    });
    app.render(conv1);
    assert.equal(doc.getElementById('heads-up-banner').classList.contains('hidden'), false);
    assert.equal(doc.getElementById('change-note').classList.contains('hidden'), false);

    // Switch to broken conv -> throws, hides #dashboard, clears banner/note, and ensures #empty-state is visible
    assert.throws(() => {
      app.render({
        hasData: true,
        conversationId: 'conv-broken-2222-2222-222222222222',
        contextWindow: 200_000,
        currentContext: 10_000,
        fillPct: 5,
        latest: null,
      });
    });
    assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), true);
    assert.equal(doc.getElementById('empty-state').classList.contains('hidden'), false);
    assert.equal(doc.getElementById('heads-up-banner').classList.contains('hidden'), true);
    assert.equal(doc.getElementById('change-note').classList.contains('hidden'), true);

    // Non-finite tooltip coords fall back cleanly to anchorEl without NaNpx
    app.render(conv1);
    const tip = doc.getElementById('cm-tooltip');
    dispatchPointer(doc.getElementById('ctx-limit'), 'pointerover', { clientX: NaN, clientY: Infinity });
    assert.equal(tip.classList.contains('hidden'), false);
    assert.equal(tip.style.left.includes('NaN'), false);
    assert.equal(tip.style.top.includes('NaN'), false);
  } finally {
    app.destroy();
  }

  // 2. Explicit env.chartGuides: null bypasses global __ContextMonitorChartGuides and guards non-finite step totals
  const domNull = createMonitorDom();
  const clockNull = createFakeClock();
  const { api: apiNull, uiUtils: utilsNull, chartGuides: guidesNull } = loadMonitorAppModule({
    window: domNull.window,
    document: domNull.document,
    disableAutoBoot: true,
    globals: { MutationObserver: domNull.MutationObserver },
  });
  assert.equal(utilsNull.niceScaleMax(Infinity), 1);
  assert.equal(utilsNull.niceScaleMax(NaN), 1);
  assert.equal(guidesNull.computeChartLayout([makeStep(1, { totalContext: Infinity })], { contextWindow: 200_000 }).scaleMax, 1.2);
  assert.equal(
    guidesNull.computeChartLayout([makeStep(1, { totalContext: Infinity }), makeStep(2, { totalContext: 100_000 })], { contextWindow: 200_000 }).scaleMax,
    200_000
  );

  const appNullGuides = apiNull.createMonitorApp({
    window: domNull.window,
    document: domNull.document,
    chartGuides: null,
    MutationObserver: domNull.MutationObserver,
    setTimeout: clockNull.setTimeout,
    clearTimeout: clockNull.clearTimeout,
    setInterval: clockNull.setInterval,
    clearInterval: clockNull.clearInterval,
    requestAnimationFrame: clockNull.requestAnimationFrame,
    cancelAnimationFrame: clockNull.cancelAnimationFrame,
    now: clockNull.now,
    autoStart: false,
    console: { warn() {}, error() {}, log() {} },
  });
  try {
    const docNull = domNull.document;
    appNullGuides.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [
        makeStep(1, { totalContext: NaN, cacheReadTokens: NaN }),
        makeStep(2, { totalContext: Infinity, cacheReadTokens: 10_000 }),
      ],
      compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, heavyBasis: 'learned', scanState: 'ready' },
    }));
    // chartGuides: null must NOT fall back to global __ContextMonitorChartGuides
    assert.equal(docNull.getElementById('guide-line-heavy').classList.contains('hidden'), true);
    assert.equal(docNull.getElementById('guide-key-heavy').classList.contains('hidden'), true);
    const bar1 = docNull.querySelector('.bar-col[data-turn="1"]');
    assert.equal(bar1.querySelector('.bar-stack').style.height.includes('NaN'), false);
    assert.equal(bar1.querySelector('.bar-stack').style.height, '3.00%');
  } finally {
    appNullGuides.destroy();
  }

  // 3. poll() resets lastOk & consecutiveErrors on conv switch so 2 failures immediately trigger Reconnecting (< STALE_AFTER_MS)
  let failConv2 = false;
  const { app: appSwitch, clock: clockSwitch, dom: domSwitch } = setupApp({
    autoStart: true,
    sidecar: { conversationId: 'conv-ok-1111-1111-111111111111' },
    fetch: async (url) => {
      if (failConv2 && url.includes('conv-fail')) {
        throw new Error('ECONNREFUSED');
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { ...makeSnapshot({ conversationId: 'conv-ok-1111-1111-111111111111' }), etag: 'ok-1' };
        },
      };
    },
  });
  try {
    const docSwitch = domSwitch.document;
    await clockSwitch.flushMicrotasks();
    assert.equal(docSwitch.getElementById('live-text').textContent, 'Live');

    // Switch immediately after healthy poll (now - prevLastOk == 1200ms < 4800ms STALE_AFTER_MS)
    failConv2 = true;
    domSwitch.window.sidecar.conversationId = 'conv-fail-2222-2222-222222222222';
    await clockSwitch.advanceTime(1200); // err 1
    assert.equal(docSwitch.getElementById('live-text').textContent, 'Live');
    await clockSwitch.advanceTime(1200); // err 2 -> lastOk === 0 so Reconnecting triggers immediately!
    assert.equal(docSwitch.getElementById('live-text').textContent, 'Reconnecting');
  } finally {
    appSwitch.destroy();
  }
});

test('active pendingCompaction suppresses heads-up banner and shows overshoot pending subtitle while array is inactive', () => {
  const { app, dom } = setupApp();
  try {
    const doc = dom.document;
    const baseOver = makeSnapshot({
      model: 'gemini-4-neon-high',
      modelLabel: 'Gemini 4 Neon High',
      modelFamily: 'gemini',
      contextWindow: 512_000,
      currentContext: 540_000,
      remainingTokens: 0,
      fillPct: 105.5,
      compactionGuide: {
        observedCompactTokens: 480_000,
        sampleCount: 3,
        heavyAt: 360_000,
        heavyBasis: 'learned',
        scanState: 'ready',
      },
      steps: [makeStep(1, { totalContext: 540_000, model: 'gemini-4-neon-high' })],
    });

    // Active plain-object pendingCompaction suppresses heads-up banner and updates overshoot headroom copy
    app.render({
      ...baseOver,
      pendingCompaction: { preTokens: 540_000, summaryTokens: 5_200, manualCompact: false },
    });
    assert.equal(doc.getElementById('heads-up-banner').classList.contains('hidden'), true);
    assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Over window');
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('compacted · updates next reply'));
    assert.equal(doc.getElementById('change-note').classList.contains('hidden'), false);

    // Array pendingCompaction is treated as inactive -> heads-up banner stays visible and normal overshoot copy applies
    app.render({
      ...baseOver,
      pendingCompaction: [],
    });
    assert.equal(doc.getElementById('heads-up-banner').classList.contains('hidden'), false);
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('auto-compact likely next'));
    assert.equal(doc.getElementById('change-note').classList.contains('hidden'), true);
  } finally {
    app.destroy();
  }
});

test('updater UI covers UPD-01, UPD-02, UPD-05, UPD-06, UPD-07: pill, clamped popover, tooltip hide, focus preservation, Escape, 8s fallback, reload on version bump, and clean destroy()', async () => {
  const reloads = [];
  const copiedValues = [];
  let resolveLateApply;
  const requests = [];

  const updateAvailable = {
    state: 'available',
    currentVersion: '1.3.0',
    latestVersion: '1.4.0',
    releaseUrl: 'https://github.com/RazvanBugoi/antigravity-context-monitor/releases/tag/v1.4.0',
    releaseNotes: 'Adds verified one-click updater',
    installMode: 'zip',
    canAutoUpdate: true,
    dismissed: false,
    fallbackCommand: 'curl -fsSL -L https://example/cm.zip',
    error: null,
    checkedAt: '2026-12-04T09:00:00Z',
  };

  let nextSnap = { ...makeSnapshot({ pluginVersion: '1.3.0' }), update: updateAvailable, etag: 'u-1' };

  const clock = createFakeClock();
  const dom = createMonitorDom({
    width: 300, // Narrow <330px pane (UPD-07)
    height: 600,
    measureRect: (el) => {
      if (el.id === 'update-pill') return { left: 195, top: 12, width: 64, height: 22 };
      if (el.id === 'update-popover') {
        if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
        return { left: 0, top: 0, width: 284, height: 180 };
      }
      if (el.id === 'cm-tooltip') {
        if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
        return { left: 0, top: 0, width: 200, height: 60 };
      }
      return { left: 20, top: 20, width: 60, height: 20 };
    },
  });
  dom.window.navigator.clipboard = {
    async writeText(val) {
      copiedValues.push(val);
    },
  };

  const fetchMock = async (url, init = {}) => {
    requests.push({ url, method: init.method || 'GET' });
    if (url.startsWith('/api/update/apply')) {
      return new Promise((resolve) => {
        resolveLateApply = resolve;
      });
    }
    if (url.startsWith('/api/update/dismiss')) {
      nextSnap = {
        ...nextSnap,
        update: { ...updateAvailable, dismissed: true },
        etag: 'u-dismissed',
      };
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, update: nextSnap.update };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return nextSnap;
      },
    };
  };

  const { api } = loadMonitorAppModule({
    window: dom.window,
    document: dom.document,
    disableAutoBoot: true,
    globals: { fetch: fetchMock, MutationObserver: dom.MutationObserver },
  });

  const app = api.createMonitorApp({
    window: dom.window,
    document: dom.document,
    fetch: fetchMock,
    getComputedStyle: () => ({ color: 'rgb(247, 247, 248)' }),
    MutationObserver: dom.MutationObserver,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    now: clock.now,
    autoStart: true,
    onReload: (v) => reloads.push(v),
    console: { warn() {}, error() {}, log() {} },
  });

  try {
    const doc = dom.document;
    const pill = doc.getElementById('update-pill');
    const pop = doc.getElementById('update-popover');
    const tip = doc.getElementById('cm-tooltip');

    await clock.flushMicrotasks();
    // Footer uses updated honest local copy
    assert.ok(doc.querySelector('.cm-footer').textContent.includes('Transcripts stay local'));

    // UPD-01: Pill visible beside Live
    assert.equal(pill.classList.contains('hidden'), false);
    assert.equal(doc.getElementById('update-pill-text').textContent, 'Update');
    assert.equal(doc.getElementById('live-text').textContent, 'Live');

    // Open a tooltip first, then click #update-pill -> hides #cm-tooltip & clamps popover inside 300px viewport
    dispatchPointer(doc.getElementById('ctx-limit'), 'pointerover', { clientX: 80, clientY: 90 });
    assert.equal(tip.classList.contains('hidden'), false);

    pill.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(tip.classList.contains('hidden'), true);
    assert.equal(pop.classList.contains('hidden'), false);
    assert.equal(pill.getAttribute('aria-expanded'), 'true');
    assert.ok(pop.innerHTML.includes('v1.3.0 → v1.4.0'));
    assert.ok(pop.innerHTML.includes('Update to v1.4.0'));

    const popLeft = parseInt(pop.style.left, 10);
    assert.ok(popLeft >= 8 && popLeft + 284 <= 300 - 8, `popover left=${popLeft} must clamp inside 300px pane`);

    // Focus button inside popover -> survives live 1200ms poll without focus loss
    const applyBtn = pop.querySelector('[data-upd-action="apply"]');
    applyBtn.focus();
    assert.equal(doc.activeElement, applyBtn);
    await clock.advanceTime(1200);
    assert.equal(doc.activeElement, applyBtn);

    // Escape closes popover and returns focus to #update-pill
    dispatchKey(doc, 'Escape');
    assert.equal(pop.classList.contains('hidden'), true);
    assert.equal(pill.getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, pill);

    // Re-open and test outside click dismissal
    pill.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(pop.classList.contains('hidden'), false);
    doc.body.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(pop.classList.contains('hidden'), true);

    // UPD-05: git_dirty disables 1-click button and shows copyable command
    nextSnap = {
      ...nextSnap,
      update: {
        ...updateAvailable,
        installMode: 'git_dirty',
        canAutoUpdate: false,
        fallbackCommand: 'git -C "$HOME/.gemini/config/plugins/context-monitor" pull --ff-only',
      },
      etag: 'u-dirty',
    };
    await clock.advanceTime(1200);
    pill.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(pop.querySelector('[data-upd-action="apply"]'), null);
    const copyBtn = pop.querySelector('[data-upd-action="copy-cmd"]');
    assert.ok(copyBtn);
    copyBtn.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    await clock.flushMicrotasks();
    assert.deepEqual(copiedValues, ['git -C "$HOME/.gemini/config/plugins/context-monitor" pull --ff-only']);
    assert.equal(pop.querySelector('[data-upd-action="copy-cmd"]').textContent, 'Copied');
    await clock.advanceTime(1500);
    assert.equal(pop.querySelector('[data-upd-action="copy-cmd"]').textContent, 'Copy command');

    // UPD-03: Restarting -> 8s fallback prompt, then version bump triggers reload
    nextSnap = {
      ...nextSnap,
      update: { ...updateAvailable, state: 'restarting' },
      etag: 'u-restarting',
    };
    await clock.advanceTime(1200);
    assert.equal(doc.getElementById('update-pill-text').textContent, 'Restarting…');
    assert.ok(pop.innerHTML.includes('Restarting Context Monitor'));

    await clock.advanceTime(8000);
    assert.ok(pop.innerHTML.includes('Reload Antigravity'));
    assert.ok(pop.querySelector('[data-upd-action="reload"]'));
    assert.deepEqual(reloads, []);

    // Version changes from 1.3.0 -> 1.4.0 -> triggers automatic reload!
    nextSnap = {
      ...makeSnapshot({ pluginVersion: '1.4.0' }),
      update: { ...updateAvailable, state: 'idle', latestVersion: null },
      etag: 'u-v140',
    };
    await clock.advanceTime(1200);
    assert.deepEqual(reloads, ['1.4.0']);

    // Late fetch after destroy() is ignored and zero timers leak
    nextSnap = { ...makeSnapshot({ pluginVersion: '1.4.0' }), update: updateAvailable, etag: 'u-late' };
    await clock.advanceTime(1200);
    pill.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    pop.querySelector('[data-upd-action="apply"]').dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
  } finally {
    app.destroy();
  }

  assert.deepEqual(clock.pendingTimers(), { timeouts: 0, intervals: 0, rafs: 0 });
  // Resolving late apply fetch after destroy() must not throw or resurrect timers
  if (resolveLateApply) {
    resolveLateApply({
      ok: true,
      status: 200,
      async json() {
        return { ok: true, update: { ...updateAvailable, state: 'restarting' } };
      },
    });
    await clock.flushMicrotasks();
  }
  assert.deepEqual(clock.pendingTimers(), { timeouts: 0, intervals: 0, rafs: 0 });
});

test('updater UI guards focusin/scroll coordination, stale in-flight poll regression with queued repoll, and closed-popover 8s poll-error restart timeout', async () => {
  const css = readFileSync(join(MONITOR_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.update-pill\.is-busy\s+\.update-dot[\s\S]*@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.update-pill\.is-busy\s+\.update-dot/);

  const updateAvailable = {
    state: 'available',
    currentVersion: '1.3.0',
    latestVersion: '1.4.0',
    releaseUrl: 'https://github.com/RazvanBugoi/antigravity-context-monitor/releases/tag/v1.4.0',
    releaseNotes: '',
    installMode: 'zip',
    canAutoUpdate: true,
    dismissed: false,
    fallbackCommand: 'curl -fsSL -L https://example/cm.zip',
    error: null,
    checkedAt: '2026-12-04T09:00:00Z',
  };

  let pillTop = 12;
  const clock = createFakeClock();
  const dom = createMonitorDom({
    width: 340,
    height: 600,
    measureRect: (el) => {
      if (el.id === 'update-pill') return { left: 210, top: pillTop, width: 64, height: 22 };
      if (el.id === 'update-popover') {
        return el.classList.contains('hidden')
          ? { left: 0, top: 0, width: 0, height: 0 }
          : { left: 0, top: 0, width: 280, height: 150 };
      }
      if (el.id === 'cm-tooltip') {
        return el.classList.contains('hidden')
          ? { left: 0, top: 0, width: 0, height: 0 }
          : { left: 0, top: 0, width: 200, height: 60 };
      }
      return { left: 20, top: 20, width: 60, height: 20 };
    },
  });

  let ctxCallCount = 0;
  let resolveStaleInFlightPoll = null;
  let failContextPolls = false;
  let serverUpdateState = updateAvailable;

  const fetchMock = async (url, init = {}) => {
    if (url.startsWith('/api/update/apply') && init.method === 'POST') {
      serverUpdateState = { ...updateAvailable, state: 'downloading' };
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, update: serverUpdateState };
        },
      };
    }
    ctxCallCount += 1;
    if (failContextPolls) {
      throw new Error('ECONNREFUSED');
    }
    // Second context poll stays in-flight while user triggers apply, then resolves with stale 'available'
    if (ctxCallCount === 2) {
      return new Promise((resolve) => {
        resolveStaleInFlightPoll = resolve;
      });
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ...makeSnapshot({ pluginVersion: '1.3.0' }),
          update: serverUpdateState,
          etag: `etag-${ctxCallCount}-${serverUpdateState.state}`,
        };
      },
    };
  };

  const { api } = loadMonitorAppModule({
    window: dom.window,
    document: dom.document,
    disableAutoBoot: true,
    globals: { fetch: fetchMock, MutationObserver: dom.MutationObserver },
  });

  const app = api.createMonitorApp({
    window: dom.window,
    document: dom.document,
    fetch: fetchMock,
    getComputedStyle: () => ({ color: 'rgb(247, 247, 248)' }),
    MutationObserver: dom.MutationObserver,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    now: clock.now,
    autoStart: true,
    console: { warn() {}, error() {}, log() {} },
  });

  try {
    const doc = dom.document;
    const pill = doc.getElementById('update-pill');
    const pop = doc.getElementById('update-popover');
    const tip = doc.getElementById('cm-tooltip');

    await clock.flushMicrotasks();
    assert.equal(ctxCallCount, 1);

    // 1. Open popover -> focusin on [data-tt] must NOT open #cm-tooltip; scroll repositions popover
    pill.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.equal(pop.classList.contains('hidden'), false);
    assert.equal(pop.style.top, '40px'); // pillTop (12) + height (22) + gap (6)

    doc.getElementById('ctx-limit').focus();
    assert.equal(tip.classList.contains('hidden'), true);

    pillTop = 36;
    dispatchScroll(dom.window);
    assert.equal(pop.style.top, '64px'); // 36 + 22 + 6

    // 2. Advance 1200ms so poll #2 is in-flight, then click Apply while poll #2 is pending
    await clock.advanceTime(1200);
    assert.equal(ctxCallCount, 2);
    assert.equal(typeof resolveStaleInFlightPoll, 'function');

    pop.querySelector('[data-upd-action="apply"]').dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    await clock.flushMicrotasks();
    assert.equal(doc.getElementById('update-pill-text').textContent, 'Downloading…');

    // Now stale poll #2 resolves with pre-apply 'available' state -> UI must NOT regress and queued poll #3 fires!
    serverUpdateState = { ...updateAvailable, state: 'installing' };
    resolveStaleInFlightPoll({
      ok: true,
      status: 200,
      async json() {
        return {
          ...makeSnapshot({ pluginVersion: '1.3.0' }),
          update: updateAvailable,
          etag: 'etag-2-available',
        };
      },
    });
    await clock.flushMicrotasks(12);
    assert.equal(ctxCallCount, 3, 'queued follow-up poll must run immediately after in-flight poll completes');
    assert.equal(doc.getElementById('update-pill-text').textContent, 'Installing…');

    // 3. Close popover, then sidecar exits early (polls fail before UI ever sees state: 'restarting')
    dispatchKey(doc, 'Escape');
    assert.equal(pop.classList.contains('hidden'), true);
    failContextPolls = true;
    await clock.advanceTime(1200); // poll fails -> arms 8s restart fallback timer
    assert.equal(pill.classList.contains('is-busy'), true);

    await clock.advanceTime(8000); // 8s timer fires while popover is closed
    assert.equal(doc.getElementById('update-pill-text').textContent, 'Reload');
    assert.equal(pill.classList.contains('is-busy'), false);

    // Re-opening popover shows calm reload prompt + Reload pane button
    pill.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
    assert.ok(pop.innerHTML.includes('Reload Antigravity'));
    assert.ok(pop.querySelector('[data-upd-action="reload"]'));
  } finally {
    app.destroy();
  }

  assert.deepEqual(clock.pendingTimers(), { timeouts: 0, intervals: 0, rafs: 0 });
});
