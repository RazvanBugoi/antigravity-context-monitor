import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFakeClock,
  createMonitorDom,
  dispatchKey,
  dispatchPointer,
  dispatchScroll,
  loadMonitorAppModule,
} from './dom-harness.mjs';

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
      ...(overrides.totals || {}),
    },
    subagents: overrides.subagents ?? { count: 0, totalInput: 0, output: 0, steps: 0, cacheHitPct: 0, items: [] },
    ...overrides,
    steps,
    latest,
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
      ...(overrides.totals || {}),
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
      if (el.classList.contains('bar-col')) {
        const turn = Number(el.dataset.turn || 1);
        return { left: 20 + turn * 16, top: 360, width: 12, height: 96 };
      }
      if (el.dataset.tt === 'hit') return { left: 290, top: 480, width: 48, height: 20 };
      if (el.dataset.tt === 'media') return { left: 30, top: 510, width: 64, height: 18 };
      if (el.dataset.tt === 'payload') {
        const idx = Number(el.dataset.ttIdx || 0);
        return { left: 100 + idx * 90, top: 510, width: 80, height: 18 };
      }
      if (el.dataset.tt === 'tools-more') return { left: 220, top: 510, width: 60, height: 18 };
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

  const { api, context } = loadMonitorAppModule({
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

  return { app, api, clock, dom, context };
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
