import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createFakeClock,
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
    manualCompact: Boolean(overrides.manualCompact),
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
  const { totals: totalsOverrides, subagents = null, ...restOverrides } = overrides;

  return {
    hasData: true,
    pluginVersion: '1.2.0',
    conversationId: 'conv-calm-1111-2222-333333333333',
    title: 'Calm Summary Test',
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

function setupSummary(options = {}) {
  const clock = createFakeClock(options.startMs ?? Date.parse('2026-12-01T10:05:00Z'));
  const dom = createMonitorDom({
    width: options.width ?? 360,
    height: options.height ?? 640,
    measureRect: (el) => {
      if (el.id === 'cm-tooltip') {
        if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
        const rows = (el.innerHTML.match(/tt-row|tt-note/g) || []).length;
        return { left: 0, top: 0, width: 220, height: 50 + rows * 18 };
      }
      if (el.id === 'ctx-limit') return { left: 100, top: 90, width: 120, height: 18 };
      if (el.id === 'fast-memory-trigger') return { left: 20, top: 180, width: 140, height: 22 };
      if (el.id === 'stat-media-wrap') return { left: 180, top: 230, width: 70, height: 16 };
      if (el.id === 'stat-helpers-wrap') return { left: 250, top: 230, width: 90, height: 16 };
      return { left: 20, top: 20, width: 60, height: 20 };
    },
  });

  const { api, uiUtils, calmSummary } = loadMonitorAppModule({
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
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    now: clock.now,
    autoStart: false,
    console: { warn() {}, error() {}, log() {} },
  });

  return { app, api, uiUtils, calmSummary, clock, dom };
}

test('ui-utils exports unified formatting, escaping, and scale utilities', () => {
  const { app, uiUtils } = setupSummary();
  try {
    assert.equal(uiUtils.fmtGuideTokens(0), '0');
    assert.equal(uiUtils.fmtGuideTokens(999), '999');
    assert.equal(uiUtils.fmtGuideTokens(1500), '1.50k');
    assert.equal(uiUtils.fmtGuideTokens(2000), '2k');
    assert.equal(uiUtils.fmtGuideTokens(12_340), '12.3k');
    assert.equal(uiUtils.fmtGuideTokens(1_250_000), '1.25M');
    assert.equal(uiUtils.fmtGuideTokens(NaN), '0');
    assert.equal(uiUtils.fmtGuideTokens(-50), '0');

    assert.equal(uiUtils.fmtExact(12345.6), (12346).toLocaleString());
    assert.equal(uiUtils.fmtExact(null), '0');

    assert.equal(uiUtils.fmtSignedTokens(0), '0');
    assert.equal(uiUtils.fmtSignedTokens(2500), '+2.50k');
    assert.equal(uiUtils.fmtSignedTokens(-2500), '-2.50k');
    assert.equal(uiUtils.fmtSignedExact(0), '0');
    assert.equal(uiUtils.fmtSignedExact(-42), '-42');

    assert.equal(uiUtils.fmtBytes(-10), '0 B');
    assert.equal(uiUtils.fmtBytes(512), '512 B');
    assert.equal(uiUtils.fmtBytes(1536), '1.5 KB');
    assert.equal(uiUtils.fmtBytes(15 * 1024), '15 KB');
    assert.equal(uiUtils.fmtBytes(2.5 * 1024 * 1024), '2.5 MB');

    assert.equal(uiUtils.fmtDuration(-5), '00:00');
    assert.equal(uiUtils.fmtDuration(65), '01:05');
    assert.equal(uiUtils.fmtDuration(3665), '1h 01m');
    assert.equal(uiUtils.fmtClock('invalid'), '');
    assert.ok(uiUtils.fmtClock('2026-12-01T09:05:00Z').length > 0);

    assert.equal(uiUtils.esc(`<a href="x" data-x='y'>&`), '&lt;a href=&quot;x&quot; data-x=&#39;y&#39;&gt;&amp;');
    assert.equal(uiUtils.esc(null), '');

    assert.equal(uiUtils.niceScaleMax(0), 1);
    assert.equal(uiUtils.niceScaleMax(230), 250);
    assert.equal(uiUtils.niceScaleMax(900), 1000);
  } finally {
    app.destroy();
  }
});

test('unified summary card renders Chat space, C4 full-window anchor, status tiers, and footer helpers', () => {
  const { app, calmSummary, dom } = setupSummary();
  try {
    const doc = dom.document;
    const statusPill = doc.getElementById('ctx-status-pill');
    const ctxBar = doc.getElementById('ctx-bar');

    // < 45% without learned heads-up (even past starter 160k) -> Plenty of room
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(1, { totalContext: 200_000, delta: 10_000 })],
      compactionGuide: { observedCompactTokens: null, sampleCount: 0, heavyAt: 160_000, heavyBasis: 'starter_default', scanState: 'ready' },
    }));
    assert.equal(statusPill.textContent, 'Plenty of room');
    assert.equal(statusPill.className, 'status-pill ok');
    assert.equal(ctxBar.style.width, '20%');
    assert.equal(ctxBar.className, 'bar-fill');

    // < 45% with learned heavyAt crossed -> Getting close to compact + warn bar while width stays anchored to 1.00M (C4)
    app.render(makeSnapshot({
      contextWindow: 1_000_000,
      steps: [makeStep(1, { totalContext: 268_000, delta: 14_800 })],
      compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, heavyBasis: 'learned', scanState: 'ready' },
      estStepsLeft: 1,
      compactions: 1,
      userTurns: 1,
      modelSteps: 1,
      subagents: { count: 1, totalInput: 5_400, output: 120, steps: 2, cacheHitPct: 80, items: [] },
    }));
    assert.equal(doc.getElementById('ctx-current').textContent, '268k');
    assert.equal(doc.getElementById('ctx-limit').textContent, '/ 1.00M full window');
    assert.equal(doc.getElementById('space-delta').textContent, '+14.8k added');
    assert.equal(statusPill.textContent, 'Getting close to compact');
    assert.equal(statusPill.className, 'status-pill warn');
    assert.equal(ctxBar.style.width, '26.8%');
    assert.equal(ctxBar.className, 'bar-fill warn');
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('732k left before full window'));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('~1 reply'));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('1 compact'));
    assert.equal(doc.getElementById('ctx-window-pct').textContent, '26.8% of window');
    assert.equal(doc.getElementById('stat-turns').textContent, '1 turn · 1 reply');
    assert.equal(doc.getElementById('stat-output').textContent, '250 output');
    assert.equal(doc.getElementById('stat-helpers-wrap').textContent, '1 helper · 5.40k');

    // Negative sub.count is guarded in both footer wrap and helpers tooltip
    const negSnap = makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(1, { totalContext: 50_000 })],
      subagents: { count: -1, totalInput: 5_000, output: 100, steps: 1, cacheHitPct: 50, items: [] },
    });
    app.render(negSnap);
    assert.equal(doc.getElementById('stat-helpers-wrap').classList.contains('hidden'), true);
    assert.equal(doc.getElementById('stat-helpers-wrap').textContent, '');
    assert.equal(calmSummary.buildHelpersTooltip(negSnap), '');

    // >= 80% overrides hasLearnedHeadsUp -> Nearly full
    assert.deepEqual({ ...calmSummary.resolveCtxStatus(82, true) }, { label: 'Nearly full', cls: 'error' });
    assert.deepEqual({ ...calmSummary.resolveCtxStatus(26.8, true) }, { label: 'Getting close to compact', cls: 'warn' });

    // 45%..69.9% -> Past halfway (bar turns warn at >= 60%)
    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(1, { totalContext: 120_000, delta: -4_000 })],
      estStepsLeft: 501,
      compactions: 2,
      userTurns: 3,
      modelSteps: 4,
    }));
    assert.equal(statusPill.textContent, 'Past halfway');
    assert.equal(statusPill.className, 'status-pill ok');
    assert.equal(ctxBar.className, 'bar-fill warn');
    assert.equal(doc.getElementById('space-delta').textContent, '-4k');
    assert.equal(doc.getElementById('ctx-headroom').textContent.includes('~501'), false);
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('2 compacts'));
    assert.equal(doc.getElementById('stat-turns').textContent, '3 turns · 4 replies');

    // 70%..79.9% -> Getting full
    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(1, { totalContext: 144_000, delta: 0 })],
      estStepsLeft: 0,
    }));
    assert.equal(statusPill.textContent, 'Getting full');
    assert.equal(statusPill.className, 'status-pill warn');
    assert.equal(doc.getElementById('space-delta').textContent, 'No change');
    assert.equal(doc.getElementById('ctx-headroom').textContent.includes('~0'), false);

    // >= 80% -> Nearly full (error red) + compacted delta (shrinking vs non-shrinking)
    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [makeStep(1, { totalContext: 164_000, compacted: true, delta: -80_000 })],
    }));
    assert.equal(statusPill.textContent, 'Nearly full');
    assert.equal(statusPill.className, 'status-pill error');
    assert.equal(ctxBar.className, 'bar-fill error');
    assert.equal(doc.getElementById('space-delta').textContent, 'Shrank by 80k');
    assert.deepEqual(
      { ...calmSummary.formatStepDelta({ turnNum: 2, compacted: true, delta: -80_000 }) },
      { text: 'Shrank after compact', cls: 'step-delta compact' }
    );

    // Compacted with delta >= 0 avoids contradictory "Shrank" copy
    app.render(makeSnapshot({
      contextWindow: 200_000,
      steps: [
        makeStep(1, { totalContext: 10_000 }),
        makeStep(2, { totalContext: 15_000, compacted: true, delta: 5_000 }),
      ],
    }));
    assert.equal(doc.getElementById('space-delta').textContent, 'Compacted');
    assert.deepEqual(
      { ...calmSummary.formatStepDelta({ turnNum: 2, compacted: true, delta: 5_000 }) },
      { text: 'Compacted', cls: 'step-delta compact' }
    );
    assert.deepEqual(
      { ...calmSummary.formatStepDelta({ turnNum: 2, compacted: true, delta: 0 }) },
      { text: 'Compacted', cls: 'step-delta compact' }
    );
  } finally {
    app.destroy();
  }
});

test('Fast memory renders Turn 1, missing createdAt, Claude/OpenAI/Gemini/unknown warmth & sloped bars, and reuse lines', () => {
  const { app, clock, dom } = setupSummary({ startMs: Date.parse('2026-12-01T10:05:00Z') });
  try {
    const doc = dom.document;
    const pillEl = doc.getElementById('memory-status-pill');
    const clockEl = doc.getElementById('memory-clock');
    const barEl = doc.getElementById('memory-bar');
    const reuseEl = doc.getElementById('memory-reuse-line');

    // Missing createdAt
    app.renderFreshness();
    assert.equal(pillEl.textContent, '—');
    assert.equal(clockEl.textContent, '—');
    assert.equal(barEl.style.width, '0%');

    const baseIso = '2026-12-01T10:00:00Z';
    const check = (family, model, elapsedSec, stepOverrides = {}, snapOverrides = {}) => {
      clock.setTime(Date.parse(baseIso) + elapsedSec * 1000);
      app.render(makeSnapshot({
        model,
        modelFamily: family,
        modelSteps: snapOverrides.modelSteps ?? 2,
        steps: [makeStep(1, { createdAt: baseIso, model, ...stepOverrides })],
        ...snapOverrides,
      }));
    };

    // Turn 1 with 0 cacheReadTokens -> First reply
    check('claude', 'claude-sonnet-4-5', 10, { cacheReadTokens: 0, cacheHitPct: 0 }, { modelSteps: 1 });
    assert.equal(pillEl.textContent, 'First reply');
    assert.equal(pillEl.className, 'status-pill cold');
    assert.equal(clockEl.textContent, '00:10 ago');
    assert.equal(barEl.style.width, '0%');
    assert.equal(reuseEl.textContent, 'Starting fresh · memory warms up on reply 2');

    // Claude: Warm (>60s left), Cooling down (<=60s left), Cooled off
    check('claude', 'claude-sonnet-4-5', 30, { cacheHitPct: 85 });
    assert.equal(pillEl.textContent, 'Warm · 04:30 left');
    assert.equal(pillEl.className, 'status-pill ok');
    assert.equal(clockEl.textContent, '00:30 ago');
    assert.equal(barEl.style.width, '90.0%');
    assert.equal(reuseEl.textContent, 'Reusing 85% of memory');

    check(undefined, 'claude-opus-4', 260, { cacheHitPct: 45 });
    assert.equal(pillEl.textContent, 'Cooling down · 00:40 left');
    assert.equal(pillEl.className, 'status-pill warn');
    assert.equal(barEl.className, 'memory-fill warn');
    assert.equal(reuseEl.textContent, 'Reusing 45% · partially fresh');

    check('claude', 'claude-sonnet-4-5', 310, { cacheHitPct: 10 });
    assert.equal(pillEl.textContent, 'Cooled off');
    assert.equal(pillEl.className, 'status-pill cold');
    assert.equal(clockEl.textContent, '05:10 ago');
    assert.equal(barEl.style.width, '0%');
    assert.equal(reuseEl.textContent, 'Reused 10% · rebuilding fresh');

    // OpenAI: Warm (<300s), Cooling down sloped (300..599s), Cooled off (>=600s)
    check('openai', 'gpt-5-codex', 60);
    assert.equal(pillEl.textContent, 'Warm');
    assert.equal(barEl.style.width, '94.0%');
    check('openai', 'gpt-5-codex', 450);
    assert.equal(pillEl.textContent, 'Cooling down');
    assert.equal(barEl.style.width, '39.0%');
    check('openai', 'gpt-5-codex', 700);
    assert.equal(pillEl.textContent, 'Cooled off');
    assert.equal(barEl.style.width, '0%');

    // Gemini: Warm (<300s), Cooling down sloped (300..1799s), Cooled off (>=1800s)
    check('gemini', 'gemini-3-pro', 150);
    assert.equal(pillEl.textContent, 'Warm');
    assert.equal(barEl.style.width, '90.0%');
    check('gemini', 'gemini-3-pro', 299);
    assert.equal(pillEl.textContent, 'Warm');
    assert.equal(pillEl.className, 'status-pill ok');
    check('gemini', 'gemini-3-pro', 300);
    assert.equal(pillEl.textContent, 'Cooling down');
    assert.equal(pillEl.className, 'status-pill warn');
    check(undefined, 'gemini-3-pro', 1050);
    assert.equal(pillEl.textContent, 'Cooling down');
    assert.equal(barEl.style.width, '43.0%');
    check('gemini', 'gemini-3-pro', 1799);
    assert.equal(pillEl.textContent, 'Cooling down');
    assert.equal(pillEl.className, 'status-pill warn');
    check('gemini', 'gemini-3-pro', 1800);
    assert.equal(pillEl.textContent, 'Cooled off');
    assert.equal(pillEl.className, 'status-pill cold');
    assert.equal(barEl.style.width, '0%');
    check('gemini', 'gemini-3-pro', 2000);
    assert.equal(pillEl.textContent, 'Cooled off');
    assert.equal(barEl.style.width, '0%');

    // Generic / unknown + negative elapsed clamp
    check('unknown', 'custom-model', -15);
    assert.equal(pillEl.textContent, 'Warm');
    assert.equal(clockEl.textContent, '00:00 ago');
    assert.equal(barEl.style.width, '75%');
    check('unknown', 'custom-model', 400);
    assert.equal(pillEl.textContent, 'Cooled off');
    assert.equal(barEl.style.width, '0%');
  } finally {
    app.destroy();
  }
});

test('plain-English tooltips render all EXPERIENCE.md triggers and copy cleanly', () => {
  const { app, dom } = setupSummary();
  try {
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');

    app.render(makeSnapshot({
      avgStepDelta: 12_500,
      steps: [
        makeStep(1),
        makeStep(2, {
          delta: -22_000,
          compacted: true,
          manualCompact: true,
          modelSwitched: true,
          prevModelLabel: 'Gemini 3.1 Pro',
          mediaCount: 2,
          mediaTypes: ['image/png', 'image/jpeg'],
          toolsCount: 5,
          tools: ['read_file', 'grep_search', 'run_command'],
          toolReturnsCount: 3,
        }),
        makeStep(3, {
          delta: 22_000,
          incomingBytes: 32_768,
          heavyReturns: [
            { tool: '3 parallel actions', bytes: 20_480, ambiguous: true, candidates: ['read_file', 'grep_search'] },
            { tool: 'run_command', bytes: 12_288, ambiguous: false },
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
        items: [
          { id: 'sub-1', role: 'Helper 1', steps: 2, totalInput: 6000, cacheHitPct: 80 },
          { id: 'sub-2', role: 'Blocked Helper', unreadable: true, errorCode: 'EACCES', steps: 0 },
          ...Array.from({ length: 5 }, (_, i) => ({
            id: `sub-${i + 3}`,
            role: `Helper ${i + 3}`,
            steps: i === 4 ? 0 : 1,
            totalInput: 4000,
            cacheHitPct: 70,
            modelLabel: 'Claude Sonnet',
          })),
        ],
      },
    }));

    // ctx-limit tooltip
    dispatchPointer(doc.getElementById('ctx-limit'), 'pointerover', { clientX: 120, clientY: 95 });
    assert.ok(tip.innerHTML.includes('Full model window'));
    assert.ok(tip.innerHTML.includes('Currently used'));
    assert.ok(tip.innerHTML.includes('Space remaining'));
    assert.ok(tip.innerHTML.includes('Recent pace'));
    assert.ok(tip.innerHTML.includes('+12,500/reply'));

    // fast-memory tooltip
    dispatchPointer(doc.getElementById('fast-memory-trigger'), 'pointerover', { clientX: 60, clientY: 185 });
    assert.ok(tip.innerHTML.includes('Fast memory'));
    assert.ok(tip.innerHTML.includes('This reply reused'));
    assert.ok(tip.innerHTML.includes('Whole chat reused'));
    assert.ok(tip.innerHTML.includes('Since reply 2'));

    // media-summary tooltip
    dispatchPointer(doc.getElementById('stat-media-wrap'), 'pointerover', { clientX: 200, clientY: 235 });
    assert.ok(tip.innerHTML.includes('Images &amp; tool signals'));
    assert.ok(tip.innerHTML.includes('Replies with media'));
    assert.ok(tip.innerHTML.includes('Actions / results'));

    // helpers tooltip (truncated, unreadable, 6-row cap)
    const helpersBtn = doc.getElementById('stat-helpers-wrap');
    assert.equal(helpersBtn.textContent, '8+ helpers · 45k');
    dispatchPointer(helpersBtn, 'pointerover', { clientX: 260, clientY: 235 });
    assert.ok(tip.innerHTML.includes('Helpers (8+)'));
    assert.ok(tip.innerHTML.includes('Combined reuse / replies'));
    assert.ok(tip.innerHTML.includes('Unreadable (EACCES)'));
    assert.ok(tip.innerHTML.includes('+1 more helper'));
    assert.ok(tip.innerHTML.includes('excluded from helper totals'));
    assert.ok(tip.innerHTML.includes('Stopped at 8 helper cap'));

    // Reply row plain-English chips & tooltips
    const row2 = doc.querySelector('.step-row[data-turn="2"]');
    assert.ok(row2.innerHTML.includes('Shrank after compact'));
    assert.ok(row2.innerHTML.includes('Manual /compact'));
    assert.ok(row2.innerHTML.includes('2 images'));
    assert.ok(row2.innerHTML.includes('3 results'));
    assert.ok(row2.textContent.includes('reused ·'));
    assert.ok(row2.textContent.includes('new ·'));
    assert.ok(row2.textContent.includes('reply'));

    dispatchPointer(doc.querySelector('[data-tt="media"][data-turn="2"]'), 'pointerover', { clientX: 50, clientY: 500 });
    assert.ok(tip.innerHTML.includes('Reply #2 Media'));

    dispatchPointer(doc.querySelector('[data-tt="tools-more"][data-turn="2"]'), 'pointerover', { clientX: 220, clientY: 500 });
    assert.ok(tip.innerHTML.includes('Reply #2 Actions'));
    assert.ok(tip.innerHTML.includes('(+2 more)'));

    dispatchPointer(doc.querySelector('[data-tt="payload"][data-turn="3"][data-tt-idx="1"]'), 'pointerover', { clientX: 150, clientY: 500 });
    assert.ok(tip.innerHTML.includes('Reply #3 Large Results'));
    assert.ok(tip.innerHTML.includes('Candidate actions: read_file, grep_search'));
  } finally {
    app.destroy();
  }
});

test('DESIGN.md tokens & responsive @container pane rules hold with zero color-mix() or retired v1.2.0 tokens', () => {
  const css = readFileSync(join(MONITOR_DIR, 'styles.css'), 'utf8');
  const html = readFileSync(join(MONITOR_DIR, 'index.html'), 'utf8');

  // Zero retired tokens or color-mix()
  assert.equal(css.includes('color-mix('), false, 'styles.css must not use color-mix()');
  for (const retired of ['--cm-cached', '--cm-fresh:', '--cm-warn', '--cm-danger', '--cm-track', 'Active Context', 'Last Step Cache', 'Session Cache', 'Cache Window', '5m TTL', 'Recent Model Steps']) {
    assert.equal(css.includes(retired), false, `styles.css contains retired token/copy: ${retired}`);
  }
  for (const retiredHtml of ['Active Context', 'Last Step Cache', 'Session Cache', 'Cache Window', '5m TTL', 'Recent Model Steps', 'stat-subagents-wrap', 'Context &amp; Cache Trend', 'Fresh (Uncached)']) {
    assert.equal(html.includes(retiredHtml), false, `index.html contains retired v1.2.0 copy/ID: ${retiredHtml}`);
  }

  // Host CSS variable fallbacks retained
  for (const hostVar of [
    'var(--background, #f7f7f8)',
    'var(--card, #ffffff)',
    'var(--foreground, #1d1f21)',
    'var(--muted-foreground, #57606a)',
    'var(--border, #d8dde3)',
    'var(--primary, #1d4ed8)',
    'var(--font-family,',
    'var(--editor-font-family,',
    'var(--background, #131519)',
    'var(--card, #1c1e24)',
    'var(--foreground, #e8eaed)',
    'var(--muted-foreground, #9aa3ad)',
    'var(--border, #323640)',
    'var(--primary, #60a5fa)',
  ]) {
    assert.ok(css.includes(hostVar), `missing host CSS variable fallback: ${hostVar}`);
  }

  // DESIGN.md light & dark semantic tokens
  for (const token of [
    '--cm-reused: #248d42',
    '--cm-reused-text: #15692d',
    '--cm-reused-tint: #eaf7ee',
    '--cm-fresh-input: #3174ec',
    '--cm-fresh-input-text: #1d4ed8',
    '--cm-fresh-input-tint: #edf4ff',
    '--cm-guide-heavy: #c26905',
    '--cm-guide-heavy-text: #854106',
    '--cm-guide-heavy-bg: #fef6e7',
    '--cm-guide-compact: #d94848',
    '--cm-guide-compact-text: #b22222',
    '--cm-guide-compact-bg: #fdf0ef',
    '--cm-status-error: #dc2626',
    '--cm-status-error-text: #b91c1c',
    '--cm-status-error-bg: #fef2f2',
    '--cm-reused: #4ade80',
    '--cm-reused-text: #5ce68d',
    '--cm-reused-tint: #182b22',
    '--cm-fresh-input: #60a5fa',
    '--cm-fresh-input-text: #7ab8fc',
    '--cm-fresh-input-tint: #1a2738',
    '--cm-guide-heavy: #f59e0b',
    '--cm-guide-heavy-text: #fbbf24',
    '--cm-guide-heavy-bg: #2d2312',
    '--cm-guide-compact: #fb716c',
    '--cm-guide-compact-text: #ff8a85',
    '--cm-guide-compact-bg: #311d1e',
    '--cm-status-error: #f87171',
    '--cm-status-error-text: #fca5a5',
    '--cm-status-error-bg: #311b1d',
  ]) {
    assert.ok(css.includes(token), `missing DESIGN.md token: ${token}`);
  }

  assert.match(css, /\.empty-card\.is-error\s*\{/);
  assert.match(css, /@container\s+pane\s*\(max-width:\s*329px\)/);
  assert.match(css, /@container\s+pane\s*\(min-width:\s*330px\)\s*and\s*\(max-width:\s*419px\)/);
  assert.match(css, /@container\s+pane\s*\(min-width:\s*420px\)/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});

test('summary card handles >100% single-step window overshoot cleanly with clamped bar and honest copy', () => {
  const { app, calmSummary, dom } = setupSummary();
  try {
    const doc = dom.document;
    const tip = doc.getElementById('cm-tooltip');
    app.render(makeSnapshot({
      model: 'gemini-4-neon-high',
      modelLabel: 'Gemini 4 Neon High',
      modelFamily: 'gemini',
      contextWindow: 512_000,
      currentContext: 592_000,
      remainingTokens: 0,
      fillPct: 115.6,
      compactions: 1,
      steps: [makeStep(1, { totalContext: 592_000, model: 'gemini-4-neon-high' })],
    }));

    assert.equal(doc.getElementById('ctx-bar').style.width, '100%');
    assert.equal(doc.getElementById('ctx-bar').className, 'bar-fill error');
    assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Over window');
    assert.equal(doc.getElementById('ctx-status-pill').className, 'status-pill error');
    assert.equal(doc.getElementById('ctx-window-pct').textContent, '115.6% of window');
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('Over by 80k'));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('auto-compact likely next'));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('1 compact'));

    dispatchPointer(doc.getElementById('ctx-limit'), 'pointerover', { clientX: 120, clientY: 90 });
    assert.equal(tip.classList.contains('hidden'), false);
    assert.ok(tip.innerHTML.includes('Over window by'));
    assert.ok(tip.innerHTML.includes('+80,000'));

    // Exact status boundaries & non-finite guard
    assert.deepEqual({ ...calmSummary.resolveCtxStatus(100) }, { label: 'Nearly full', cls: 'error' });
    assert.deepEqual({ ...calmSummary.resolveCtxStatus(100.1) }, { label: 'Over window', cls: 'error' });
    assert.deepEqual({ ...calmSummary.resolveCtxStatus(Infinity) }, { label: 'Plenty of room', cls: 'ok' });

    // Overshoot + active pendingCompaction switches headroom copy to compacted · updates next reply
    app.render(makeSnapshot({
      model: 'gemini-4-neon-high',
      modelLabel: 'Gemini 4 Neon High',
      modelFamily: 'gemini',
      contextWindow: 512_000,
      currentContext: 592_000,
      remainingTokens: 0,
      fillPct: 115.6,
      pendingCompaction: { preTokens: 592_000, summaryTokens: 5_000, manualCompact: false },
      steps: [makeStep(1, { totalContext: 592_000, model: 'gemini-4-neon-high' })],
    }));
    assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Over window');
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('Over by 80k'));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('compacted · updates next reply'));

    // Array pendingCompaction is treated as inactive
    app.render(makeSnapshot({
      model: 'gemini-4-neon-high',
      modelLabel: 'Gemini 4 Neon High',
      modelFamily: 'gemini',
      contextWindow: 512_000,
      currentContext: 592_000,
      remainingTokens: 0,
      fillPct: 115.6,
      pendingCompaction: [],
      steps: [makeStep(1, { totalContext: 592_000, model: 'gemini-4-neon-high' })],
    }));
    assert.ok(doc.getElementById('ctx-headroom').textContent.includes('auto-compact likely next'));

    // Non-finite fillPct / currentContext / avgStepDelta never leak Infinity or NaN
    const infSnap = makeSnapshot({
      model: 'gemini-4-neon-high',
      contextWindow: 512_000,
      currentContext: Infinity,
      remainingTokens: 0,
      fillPct: Infinity,
      avgStepDelta: Infinity,
      steps: [makeStep(1, { totalContext: 50_000, model: 'gemini-4-neon-high' })],
    });
    app.render(infSnap);
    assert.equal(doc.getElementById('ctx-window-pct').textContent, '0.0% of window');
    assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Plenty of room');
    assert.equal(doc.getElementById('ctx-headroom').textContent.includes('Infinity'), false);
    const ttHtml = calmSummary.buildCtxLimitTooltip(infSnap);
    assert.equal(ttHtml.includes('Infinity'), false);
    assert.equal(ttHtml.includes('NaN'), false);
    assert.equal(ttHtml.includes('Over window by'), false);
    assert.equal(ttHtml.includes('Recent pace'), false);
  } finally {
    app.destroy();
  }
});
