import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMonitorDom,
  dispatchPointer,
  loadMonitorAppModule,
} from './dom-harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MONITOR_DIR = dirname(__dirname);

function makeStep(turnNum, overrides = {}) {
  const totalContext = overrides.totalContext ?? 10_000 * turnNum;
  const cacheReadTokens = overrides.cacheReadTokens ?? Math.round(totalContext * 0.8);
  const freshTokens = overrides.freshTokens ?? totalContext - cacheReadTokens;
  const cacheHitPct =
    overrides.cacheHitPct ??
    (totalContext > 0 ? Number(((cacheReadTokens / totalContext) * 100).toFixed(1)) : 0);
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

  return {
    hasData: true,
    pluginVersion: '1.2.0',
    conversationId: 'conv-aaaa-1111-2222-333333333333',
    title: 'Chart Guides Test',
    model: latest.model,
    modelLabel: latest.modelLabel,
    modelFamily: 'claude',
    contextWindow,
    currentContext,
    remainingTokens: Math.max(0, contextWindow - currentContext),
    fillPct: Number(((currentContext / contextWindow) * 100).toFixed(1)),
    avgStepDelta: 10_000,
    estStepsLeft: 18,
    compactions: steps.filter((s) => s.compacted).length,
    userTurns: 1,
    modelSteps: steps.length,
    subagents: null,
    ...overrides,
    latest,
    steps,
    totals: {
      cacheRead: totalCache,
      freshInput: totalFresh,
      output: totalOutput,
      sessionCacheHitPct: totalInput > 0 ? Number(((totalCache / totalInput) * 100).toFixed(1)) : 0,
      warmCacheHitPct: steps.length > 1 ? 82.4 : null,
      mediaItems: 0,
      mediaSteps: 0,
      toolCalls: 0,
      toolReturns: 0,
    },
  };
}

function setupGuides(options = {}) {
  const dom = createMonitorDom({
    width: options.width ?? 360,
    height: options.height ?? 640,
    measureRect: (el) => {
      if (el.id === 'cm-tooltip') {
        if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
        const rows = (el.innerHTML.match(/tt-row|tt-note/g) || []).length;
        return { left: 0, top: 0, width: 220, height: 50 + rows * 18 };
      }
      if (el.id === 'guide-pill-heavy') return { left: 220, top: 390, width: 120, height: 18 };
      if (el.id === 'guide-pill-compact') return { left: 210, top: 365, width: 130, height: 18 };
      if (el.id === 'guide-key-heavy') return { left: 20, top: 495, width: 130, height: 18 };
      if (el.id === 'guide-key-compact') return { left: 160, top: 495, width: 180, height: 18 };
      return { left: 20, top: 20, width: 60, height: 20 };
    },
  });

  const { api, chartGuides, uiUtils } = loadMonitorAppModule({
    window: dom.window,
    document: dom.document,
    disableAutoBoot: true,
    globals: {
      MutationObserver: dom.MutationObserver,
    },
  });

  const app = api.createMonitorApp({
    window: dom.window,
    document: dom.document,
    getComputedStyle: () => ({ color: 'rgb(247, 247, 248)' }),
    MutationObserver: dom.MutationObserver,
    autoStart: false,
    console: { warn() {}, error() {}, log() {} },
  });

  return { app, chartGuides, uiUtils, dom };
}

test('chart-guides enforces C3 sampleCount >= 1 and starter-basis guards across all 4 functions', () => {
  const { app, chartGuides, uiUtils, dom } = setupGuides();
  try {
    assert.ok(chartGuides);
    assert.equal(chartGuides.fmtGuideTokens, uiUtils.fmtGuideTokens);

    // 1. resolveGuideThresholds: missing / starter / C3 stale heavyAt guards
    assert.deepEqual({ ...chartGuides.resolveGuideThresholds({ contextWindow: 1_000_000 }) }, {
      compactAt: null,
      sampleCount: 0,
      heavyAt: 360_000,
      heavyBasis: 'starter_default',
      scanState: 'ready',
      contextWindow: 1_000_000,
    });
    assert.deepEqual({ ...chartGuides.resolveGuideThresholds({ contextWindow: 512_000 }) }, {
      compactAt: null,
      sampleCount: 0,
      heavyAt: 358_400,
      heavyBasis: 'starter_capped',
      scanState: 'ready',
      contextWindow: 512_000,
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
      heavyAt: 360_000,
      heavyBasis: 'starter_default',
      scanState: 'ready',
      contextWindow: 0,
    });

    // Stale heavyAt / observedCompactTokens when sampleCount === 0 must ALWAYS enforce starter basis
    const staleStarter = chartGuides.resolveGuideThresholds({
      contextWindow: 200_000,
      compactionGuide: {
        observedCompactTokens: 180_000,
        sampleCount: 0,
        heavyAt: 135_000,
        heavyBasis: 'starter_default',
        scanState: 'ready',
      },
    });
    assert.equal(staleStarter.compactAt, null);
    assert.equal(staleStarter.sampleCount, 0);
    assert.equal(staleStarter.heavyAt, 140_000);
    assert.equal(staleStarter.heavyBasis, 'starter_capped');

    // Pre-resolved thresholds object with sampleCount: 0 and stale heavyAt
    const staleThresholdsLayout = chartGuides.computeChartLayout(
      [makeStep(1, { totalContext: 150_000 })],
      {
        compactAt: 240_000,
        sampleCount: 0,
        heavyAt: 180_000,
        heavyBasis: 'learned',
        contextWindow: 200_000,
      }
    );
    assert.equal(staleThresholdsLayout.compactAt, null);
    assert.equal(staleThresholdsLayout.heavyAt, 140_000);

    // Missing sampleCount in thresholds object must NOT expose compactAt
    const missingSampleLayout = chartGuides.computeChartLayout(
      [makeStep(1, { totalContext: 150_000 })],
      {
        compactAt: 240_000,
        heavyAt: 180_000,
        contextWindow: 1_000_000,
      }
    );
    assert.equal(missingSampleLayout.compactAt, null);
    assert.equal(missingSampleLayout.heavyAt, 360_000);

    // 2. renderChartGuides with stale layout.compactAt but sampleCount === 0 hides compact guide & enforces starter heavyAt
    chartGuides.renderChartGuides(
      dom.document,
      {
        includeGuides: true,
        heavyAt: 180_000,
        compactAt: 240_000,
        heavyPct: 60,
        compactPct: 80,
      },
      {
        compactAt: 240_000,
        sampleCount: 0,
        heavyAt: 180_000,
        contextWindow: 200_000,
      }
    );
    assert.equal(dom.document.getElementById('guide-line-compact').classList.contains('hidden'), true);
    assert.equal(dom.document.getElementById('guide-key-compact').classList.contains('hidden'), true);
    assert.equal(dom.document.getElementById('guide-pill-heavy').textContent, 'Getting heavy · 140k');
    assert.equal(dom.document.getElementById('guide-key-heavy-text').textContent, 'Getting heavy: 140k');

    // 2-arg renderChartGuides(doc, layout) without thresholds preserves learned sampleCount/compactAt from computeChartLayout
    const learnedLayout = chartGuides.computeChartLayout(
      [makeStep(1, { totalContext: 260_000 })],
      {
        contextWindow: 1_000_000,
        compactionGuide: {
          observedCompactTokens: 320_000,
          sampleCount: 3,
          heavyAt: 240_000,
          heavyBasis: 'learned',
          scanState: 'ready',
        },
      }
    );
    chartGuides.renderChartGuides(dom.document, learnedLayout);
    assert.equal(dom.document.getElementById('guide-line-compact').classList.contains('hidden'), false);
    assert.equal(dom.document.getElementById('guide-pill-compact').textContent, 'Auto-compact · ~320k');
    assert.equal(dom.document.getElementById('guide-key-compact').classList.contains('hidden'), false);
    assert.equal(dom.document.getElementById('guide-key-compact-text').textContent, 'Auto-compact (observed): ~320k');

    // 3. Empty steps fallback
    const emptyLayout = chartGuides.computeChartLayout([], undefined);
    assert.equal(emptyLayout.maxBar, 1);
    assert.equal(emptyLayout.includeGuides, false);
    assert.equal(emptyLayout.heavyAt, 360_000);
    assert.equal(emptyLayout.compactAt, null);

    // 4. buildGuideTooltipHtml guards (hasData: false returns '' EVEN when thresholds provided)
    assert.equal(chartGuides.buildGuideTooltipHtml('guide-heavy', null), '');
    assert.equal(chartGuides.buildGuideTooltipHtml('guide-heavy', { hasData: false }), '');
    assert.equal(
      chartGuides.buildGuideTooltipHtml(
        'guide-heavy',
        { hasData: false },
        { heavyAt: 160_000, sampleCount: 0, heavyBasis: 'starter_default', contextWindow: 1_000_000 }
      ),
      ''
    );
    assert.equal(
      chartGuides.buildGuideTooltipHtml(
        'guide-compact',
        { hasData: false },
        { compactAt: 320_000, sampleCount: 3, heavyAt: 240_000, heavyBasis: 'learned', contextWindow: 1_000_000 }
      ),
      ''
    );
    assert.equal(chartGuides.buildGuideTooltipHtml('unknown', { hasData: true }), '');
    assert.equal(
      chartGuides.buildGuideTooltipHtml('guide-compact', {
        hasData: true,
        compactionGuide: {
          observedCompactTokens: null,
          sampleCount: 0,
          heavyAt: 160_000,
          heavyBasis: 'starter_default',
          scanState: 'ready',
        },
      }),
      ''
    );
    // Stale thresholds with sampleCount === 0 returns '' for guide-compact
    assert.equal(
      chartGuides.buildGuideTooltipHtml(
        'guide-compact',
        { hasData: true },
        { compactAt: 200_000, sampleCount: 0, heavyAt: 150_000, heavyBasis: 'learned' }
      ),
      ''
    );
    // Thresholds omitting contextWindow inherits snap.contextWindow for starter_capped calculation
    const cappedFromSnapHtml = chartGuides.buildGuideTooltipHtml(
      'guide-heavy',
      { hasData: true, contextWindow: 200_000 },
      { sampleCount: 0, heavyAt: 140_000, heavyBasis: 'starter_capped' }
    );
    assert.ok(cappedFromSnapHtml.includes('Getting heavy</span><span>140k</span>'));
    assert.ok(cappedFromSnapHtml.includes('Starter (70% of 200k window)'));

    // 5. #guide-key-heavy starts .hidden in index.html, reveals on render, hides on clearChartGuides
    const freshDom = createMonitorDom();
    assert.equal(freshDom.document.getElementById('guide-key-heavy').classList.contains('hidden'), true);

    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(1, { totalContext: 260_000 })],
      compactionGuide: {
        observedCompactTokens: 320_000,
        sampleCount: 3,
        heavyAt: 240_000,
        heavyBasis: 'learned',
        scanState: 'ready',
      },
    }));
    assert.equal(dom.document.getElementById('guide-line-heavy').classList.contains('hidden'), false);
    assert.equal(dom.document.getElementById('guide-key-heavy').classList.contains('hidden'), false);

    app.renderChart([]);
    assert.equal(dom.document.getElementById('guide-line-heavy').classList.contains('hidden'), true);
    assert.equal(dom.document.getElementById('guide-line-compact').classList.contains('hidden'), true);
    assert.equal(dom.document.getElementById('guide-key-heavy').classList.contains('hidden'), true);
    assert.equal(dom.document.getElementById('chart-advice').textContent, '');
  } finally {
    app.destroy();
  }
});

test('chart-guides >= 81.5% pill flip and Math.abs gap clamping guarantee zero [0, 118]px clipping across 6%..94% with zero exemptions', () => {
  const { app, chartGuides, dom } = setupGuides();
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

  function assertSafeGeometry(compactAt, heavyAt, maxBar, label) {
    const thresholds = {
      compactAt,
      sampleCount: 3,
      heavyAt,
      heavyBasis: 'learned',
      scanState: 'ready',
      contextWindow: 1_000_000,
    };
    const layout = chartGuides.computeChartLayout([makeStep(1, { totalContext: maxBar })], thresholds);
    chartGuides.renderChartGuides(dom.document, layout, thresholds);
    const heavyPill = dom.document.getElementById('guide-pill-heavy');
    const compactPill = dom.document.getElementById('guide-pill-compact');
    const hb = pillBoxPx(layout.heavyPct, heavyPill);
    const cb = pillBoxPx(layout.compactPct, compactPill);

    assert.ok(hb.top >= 0 && hb.bottom <= PLOT_H, `${label} heavy pill out of bounds: [${hb.top}, ${hb.bottom}]`);
    assert.ok(cb.top >= 0 && cb.bottom <= PLOT_H, `${label} compact pill out of bounds: [${cb.top}, ${cb.bottom}]`);
    const nonOverlapping = hb.bottom <= cb.top || cb.bottom <= hb.top;
    assert.ok(nonOverlapping, `${label} pills overlap: heavy=[${hb.top}, ${hb.bottom}] compact=[${cb.top}, ${cb.bottom}]`);
    return { layout, hb, cb };
  }

  try {
    // 1. 84.8% single-chat scenario (~212k on 250k scale) flips downward cleanly
    const singleChat = assertSafeGeometry(212_000, 159_000, 175_000, 'singleChat84_8');
    assert.equal(singleChat.layout.scaleMax, 250_000);
    assert.equal(singleChat.layout.compactPct, 84.8);
    assert.equal(singleChat.layout.compactFlipDown, true);
    assert.equal(singleChat.layout.heavyFlipDown, true);

    // 2. Boundary checks at 81.5% and 85.9%
    const edge815 = assertSafeGeometry(81_500, 61_125, 89_000, 'edge81_5');
    assert.equal(edge815.layout.compactFlipDown, true);
    const edge859 = assertSafeGeometry(85_900, 64_425, 89_000, 'edge85_9');
    assert.equal(edge859.layout.compactFlipDown, true);

    // 3. topEdgeLayout: compactPct = 89%, heavyPct = 66.75% -> both flip down without opposing overlap
    const topEdge = assertSafeGeometry(89_000, 66_750, 89_000, 'topEdgeLayout');
    assert.equal(topEdge.layout.compactFlipDown, true);
    assert.equal(topEdge.layout.heavyFlipDown, true);

    // 4. Tight top-edge pair: compactPct = 89%, heavyPct = 80% -> heavyTopPx adds clearance (14px)
    const tightTop = assertSafeGeometry(89_000, 80_000, 89_000, 'tightTopEdge');
    assert.equal(tightTop.layout.heavyTopPx, 14);
    assert.equal(dom.document.getElementById('guide-pill-heavy').style.top, '14px');

    // 5. lowClampLayout: both clamp to 6% -> heavy stays above (bottom: 4px), compact rises to bottom: 25px
    const lowClamp = assertSafeGeometry(3_000, 2_250, 500_000, 'lowClampLayout');
    assert.equal(lowClamp.layout.heavyPct, 6);
    assert.equal(lowClamp.layout.compactPct, 6);
    assert.equal(lowClamp.layout.compactBottomPx, 25);

    // 6. Exhaustive synthetic grid across 6%..94% with ZERO exemptions
    for (let compact = 6_000; compact <= 94_000; compact += 4_000) {
      for (const heavy of [Math.round(compact * 0.75), Math.max(6_000, compact - 8_000), compact]) {
        assertSafeGeometry(compact, heavy, 89_000, `grid(${compact}, ${heavy})`);
      }
    }

    // 7. Synthetic inverted pair (heavy > compact) produces non-negative offsets via Math.abs
    const inverted = chartGuides.computeChartLayout(
      [makeStep(1, { totalContext: 89_000 })],
      { compactAt: 82_000, sampleCount: 3, heavyAt: 86_000, heavyBasis: 'learned', contextWindow: 1_000_000 }
    );
    assert.ok(inverted.heavyTopPx >= 3);
  } finally {
    app.destroy();
  }
});

test('chart renders all 7 scenarios with plain-English How the chat grew labels and guide tooltips', () => {
  const { app, dom } = setupGuides();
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

    // Scenario 1: Zoomed (< 52%) + Y-axis uses fmtGuideTokens (120k / 60k)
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
    assert.equal(doc.getElementById('chart-y-max').textContent, '120k');
    assert.equal(doc.getElementById('chart-y-mid').textContent, '60k');
    assert.equal(doc.getElementById('chart-axis-x').textContent, 'Reply #5Reply #6');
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
    const chartCardHtml = doc.querySelector('.chart-card').innerHTML;
    assert.ok(chartCardHtml.includes('How the chat grew'));
    assert.ok(chartCardHtml.includes('Reused'));
    assert.ok(chartCardHtml.includes('New'));
    assert.equal(chartCardHtml.includes('Context &amp; Cache Trend'), false);
    assert.equal(chartCardHtml.includes('Fresh (Uncached)'), false);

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
    assert.equal(doc.getElementById('chart-y-max').textContent, '400k');
    assert.equal(heavyLine.classList.contains('hidden'), false);
    assert.equal(heavyLine.style.bottom, '60.0%');
    assert.equal(heavyPill.textContent, 'Getting heavy · 240k');
    assert.equal(compactLine.classList.contains('hidden'), false);
    assert.equal(compactLine.style.bottom, '80.0%');
    assert.equal(compactPill.textContent, 'Auto-compact · ~320k');
    assert.equal(
      advice.textContent,
      'Getting heavy · good time to /compact (same task) or start a fresh chat (new topic).'
    );

    dispatchPointer(heavyPill, 'pointerover', { clientX: 240, clientY: 390 });
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('<span>Getting heavy</span><span>240k</span>'));
    assert.ok(tip.innerHTML.includes('75% of observed auto-compact'));

    dispatchPointer(compactPill, 'pointerover', { clientX: 240, clientY: 365 });
    assert.ok(tip.innerHTML.includes('<span>Auto-compact (observed)</span><span>~320k</span>'));
    assert.ok(tip.innerHTML.includes('Median of 3 chats'));

    // Scenario 3: Unlearned (0 obs, starter_capped on 200k window) + C4 full-window anchor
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
    assert.equal(heavyPill.textContent, 'Getting heavy · 140k');
    assert.equal(compactLine.classList.contains('hidden'), true);
    assert.equal(keyCompact.classList.contains('hidden'), true);
    assert.equal(unlearnedSpan.textContent, 'No observed auto-compact yet on this model');
    assert.equal(doc.getElementById('ctx-window-pct').textContent, '59.0% of window');
    assert.equal(doc.getElementById('ctx-bar').style.width, '59%');

    dispatchPointer(keyHeavy, 'pointerover', { clientX: 40, clientY: 495 });
    assert.ok(tip.innerHTML.includes('Starter (70% of 200k window)'));

    // Scenario 4: Single Obs -> 2 Obs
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
    dispatchPointer(compactPill, 'pointerover', { clientX: 240, clientY: 365 });
    assert.ok(tip.innerHTML.includes('1 observed chat'));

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

    // Scenario 5: Close lines / tall spike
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
    assert.equal(doc.getElementById('chart-y-max').textContent, '600k');
    assert.equal(heavyPill.style.top, '3px');

    // Scenario 6: Post-compact drop retains guides in 40-bar window
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [
        makeStep(26, { totalContext: 322_000 }),
        makeStep(27, { totalContext: 84_200, compacted: true, delta: -237_800 }),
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

    // Scenario 7: Cold startup scan ('scanning' -> 'error')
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

test('chart CSS/HTML contracts: script load order, .guide-pill ellipsis, .guide-key left-align, and z-index layers', () => {
  const css = readFileSync(join(MONITOR_DIR, 'styles.css'), 'utf8');
  const html = readFileSync(join(MONITOR_DIR, 'index.html'), 'utf8');

  assert.match(css, /\.chart-plot\s*\{[^}]*height:\s*118px/);
  assert.match(css, /\.chart-grid\s*\{[^}]*z-index:\s*0/);
  assert.match(css, /\.chart-wrap\s*\{[^}]*z-index:\s*1/);
  assert.match(css, /\.bar-markers\s*\{[^}]*z-index:\s*2/);
  assert.match(css, /\.chart-guides\s*\{[^}]*z-index:\s*3[^}]*pointer-events:\s*none/);
  assert.match(css, /\.guide-pill\s*\{[^}]*max-width:\s*calc\(100% - 4px\)[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /\.guide-pill\s*\{[^}]*display:\s*block/);
  assert.match(css, /\.guide-pill\s*\{[^}]*pointer-events:\s*auto/);
  assert.match(css, /\.guide-key\s*\{[^}]*text-align:\s*left/);
  assert.match(css, /\.guide-pill:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--cm-focus-ring\)/);
  assert.match(css, /\.guide-key:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--cm-focus-ring\)/);

  const utilsIdx = html.indexOf('/ui-utils.js?v={{VERSION}}');
  const cgIdx = html.indexOf('/chart-guides.js?v={{VERSION}}');
  const calmIdx = html.indexOf('/calm-summary.js?v={{VERSION}}');
  const appIdx = html.indexOf('/app.js?v={{VERSION}}');
  assert.ok(utilsIdx !== -1 && cgIdx > utilsIdx && calmIdx > utilsIdx && appIdx > cgIdx && appIdx > calmIdx);
  assert.ok(html.includes('stroke-dasharray="4 3"'));
  assert.ok(html.includes('stroke-dasharray="2 3"'));
});
