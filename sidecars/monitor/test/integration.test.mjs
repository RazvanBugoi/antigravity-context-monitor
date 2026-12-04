import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { NO_CACHE, createMonitorService } from '../service.mjs';
import { computeCrc32 } from '../updater.mjs';
import {
  createFakeClock,
  createMonitorDom,
  dispatchKey,
  dispatchPointer,
  loadMonitorAppModule,
} from './dom-harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MONITOR_DIR = dirname(__dirname);
const CAN_TEST_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0;

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'cm-int-test-'));
}

function writeTranscript(appData, convId, records) {
  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, 'transcript.jsonl');
  writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return filePath;
}

function createServiceHarness(svc, options = {}) {
  const clock = createFakeClock(options.startMs ?? Date.parse('2026-12-01T10:00:00Z'));
  const dom = createMonitorDom({
    width: options.width ?? 360,
    height: options.height ?? 640,
    measureRect: (el) => {
      if (el.id === 'cm-tooltip') {
        if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
        const rows = (el.innerHTML.match(/tt-row|tt-note/g) || []).length;
        return { left: 0, top: 0, width: 220, height: 50 + rows * 18 };
      }
      if (el.id === 'guide-key-heavy') return { left: 16, top: 490, width: 140, height: 18 };
      if (el.id === 'guide-pill-heavy') return { left: 200, top: 390, width: 130, height: 18 };
      if (el.id === 'guide-pill-compact') return { left: 190, top: 365, width: 140, height: 18 };
      if (el.id === 'stat-helpers-wrap') return { left: 220, top: 300, width: 100, height: 16 };
      return { left: 20, top: 20, width: 60, height: 20 };
    },
  });

  if (options.conversationId) {
    dom.window.sidecar = { conversationId: options.conversationId };
  }

  const forwardedRequests = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url, 'http://127.0.0.1');
    const query = {
      conversationId: parsed.searchParams.get('conversationId') || '',
      etag: parsed.searchParams.get('etag') || '',
    };
    forwardedRequests.push(query);
    const payload = svc.handleContext(query);
    return {
      ok: true,
      status: 200,
      async json() {
        return payload;
      },
    };
  };

  const { api } = loadMonitorAppModule({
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
    getComputedStyle: () => ({ color: 'rgb(247, 247, 248)' }),
    MutationObserver: dom.MutationObserver,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    now: clock.now,
    autoStart: options.autoStart ?? false,
    console: { warn() {}, error() {}, log() {} },
  });

  return { app, clock, dom, forwardedRequests };
}

test('integration: static routes, forwarded conversationId/etag, subagents: null, cold scan -> learned -> live 0->1 promotion', async () => {
  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    const peerA = 'aaaa0000-0000-0000-0000-000000000001';
    const peerB = 'aaaa0000-0000-0000-0000-000000000002';
    const activeId = 'aaaa0000-0000-0000-0000-000000000003';

    // Archived peers establish learned auto-compact for gemini-4-neon-high at 320k (median of 300k & 340k)
    writeTranscript(appData, peerA, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 300_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T08:00:00Z' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 80_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T08:01:00Z' },
    ]);
    writeTranscript(appData, peerB, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 340_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T08:02:00Z' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 75_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T08:03:00Z' },
    ]);

    const activePath = writeTranscript(appData, activeId, [
      { type: 'USER_INPUT', text: 'Analyze rate limiter' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 20_000, cache_read_tokens: 180_000, output_tokens: 120, created_at: '2026-12-01T09:59:50Z' },
    ]);

    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => 'Integration Chat',
    });

    // Verify page + static routes (/ui-utils.js, /heads-up.js, /change-note.js, /chart-guides.js, /calm-summary.js)
    const page = svc.handlePage();
    assert.ok(page.body.includes(`/ui-utils.js?v=${svc.pluginVersion}`));
    assert.ok(page.body.includes(`/heads-up.js?v=${svc.pluginVersion}`));
    assert.ok(page.body.includes(`/change-note.js?v=${svc.pluginVersion}`));
    assert.ok(page.body.includes(`/chart-guides.js?v=${svc.pluginVersion}`));
    assert.ok(page.body.includes(`/calm-summary.js?v=${svc.pluginVersion}`));
    for (const [route, marker] of [
      ['/ui-utils.js', '__ContextMonitorUiUtils'],
      ['/heads-up.js', '__ContextMonitorHeadsUp'],
      ['/change-note.js', '__ContextMonitorChangeNote'],
      ['/chart-guides.js', '__ContextMonitorChartGuides'],
      ['/calm-summary.js', '__ContextMonitorCalmSummary'],
    ]) {
      const staticRes = svc.handleStatic(route);
      assert.ok(staticRes, `missing static route ${route}`);
      assert.equal(staticRes.contentType, 'application/javascript; charset=utf-8');
      assert.deepEqual(staticRes.headers, NO_CACHE);
      assert.ok(staticRes.body.includes(marker));
    }

    const { app, clock, dom, forwardedRequests } = createServiceHarness(svc, {
      conversationId: activeId,
      autoStart: true,
    });

    try {
      const doc = dom.document;
      const tip = doc.getElementById('cm-tooltip');

      // 1. Initial poll -> 'scanning', subagents: null handled safely, 200k >= 52% of 358.4k starter_capped
      await clock.flushMicrotasks();
      assert.equal(forwardedRequests.length, 1);
      assert.equal(forwardedRequests[0].conversationId, activeId);
      assert.equal(forwardedRequests[0].etag, '');
      assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), false);
      assert.equal(doc.getElementById('stat-helpers-wrap').classList.contains('hidden'), true);
      assert.equal(doc.getElementById('guide-key-unlearned').textContent, 'Checking chat history…');
      assert.equal(doc.getElementById('guide-pill-heavy').textContent, 'Getting heavy · 358.4k');

      // Focus #guide-key-heavy across startup scan completion
      const keyHeavy = doc.getElementById('guide-key-heavy');
      keyHeavy.focus();
      assert.equal(doc.activeElement, keyHeavy);
      assert.ok(tip.innerHTML.includes('Starter (70% of 512k window)'));

      // 2. Startup scan completes -> second poll forwards poll1's etag and gets learned compactionGuide (240k / ~320k)
      await svc.whenScanReady();
      await clock.advanceTime(1200);
      assert.equal(forwardedRequests.length, 2);
      assert.equal(forwardedRequests[1].conversationId, activeId);
      assert.ok(forwardedRequests[1].etag.length > 0);
      assert.equal(doc.activeElement, keyHeavy);
      assert.equal(doc.getElementById('guide-pill-heavy').textContent, 'Getting heavy · 240k');
      assert.equal(doc.getElementById('guide-pill-compact').textContent, 'Auto-compact · ~320k');
      assert.ok(tip.innerHTML.includes('75% of observed auto-compact'));

      // 3. Steady-state poll forwards new etag and receives unchanged: true (focus & tooltip stay open)
      await clock.advanceTime(1200);
      assert.equal(forwardedRequests.length, 3);
      assert.notEqual(forwardedRequests[2].etag, forwardedRequests[1].etag);
      assert.equal(doc.activeElement, keyHeavy);
      assert.equal(tip.classList.contains('hidden'), false);

      // 4. Mid-chat model switch to unlearned claude-sonnet-4-5 -> starter_capped 140k, coral hides,
      // then live auto-compaction promotes 0 -> 1 in place
      appendFileSync(
        activePath,
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'claude-sonnet-4-5',
          input_tokens: 172_000,
          cache_read_tokens: 0,
          output_tokens: 80,
          created_at: '2026-12-01T10:00:05Z',
        }) + '\n'
      );
      await clock.advanceTime(1200);
      assert.equal(doc.getElementById('guide-pill-heavy').textContent, 'Getting heavy · 140k');
      assert.equal(doc.getElementById('guide-line-compact').classList.contains('hidden'), true);
      assert.equal(doc.getElementById('guide-key-unlearned').textContent, 'No observed auto-compact yet on this model');

      appendFileSync(
        activePath,
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'claude-sonnet-4-5',
          input_tokens: 42_000,
          cache_read_tokens: 0,
          output_tokens: 60,
          created_at: '2026-12-01T10:00:07Z',
        }) + '\n'
      );
      await clock.advanceTime(1200);
      assert.equal(doc.getElementById('guide-line-compact').classList.contains('hidden'), false);
      assert.equal(doc.getElementById('guide-pill-compact').textContent, 'Auto-compact · ~172k');
      assert.equal(doc.getElementById('guide-pill-heavy').textContent, 'Getting heavy · 129k');
      dispatchPointer(doc.getElementById('guide-pill-compact'), 'pointerover', { clientX: 220, clientY: 365 });
      assert.ok(tip.innerHTML.includes('1 observed chat'));
    } finally {
      app.destroy();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('integration: all 16 functional Phase 3 states (17 EXPERIENCE.md rows) via service -> poll', async () => {
  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    const peerGemini1 = 'cccc0000-0000-0000-0000-000000000001';
    const peerGemini2 = 'cccc0000-0000-0000-0000-000000000002';
    const peerSingle = 'cccc0000-0000-0000-0000-000000000003';
    const peerHighFull = 'cccc0000-0000-0000-0000-000000000004';
    const emptyChatId = 'cccc0000-0000-0000-0000-000000000010';
    const mainChatId = 'cccc0000-0000-0000-0000-000000000011';
    const singleChatId = 'cccc0000-0000-0000-0000-000000000012';
    const scanChatId = 'cccc0000-0000-0000-0000-000000000013';

    // 2+ chat learned model: gemini-3-1-pro-high (~320k median, heavyAt 240k)
    writeTranscript(appData, peerGemini1, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 300_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T07:00:00Z' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 80_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T07:01:00Z' },
    ]);
    writeTranscript(appData, peerGemini2, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 340_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T07:02:00Z' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 82_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T07:03:00Z' },
    ]);
    // 1-chat learned model: claude-sonnet-4-learned (~212k, heavyAt 159k -> 84.8% on 250k scale)
    writeTranscript(appData, peerSingle, [
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-learned', input_tokens: 212_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T07:04:00Z' },
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-learned', input_tokens: 60_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T07:05:00Z' },
    ]);
    // Learned model for >=80% full-window check: claude-haiku-4-5 (200k window, observed 180k, heavyAt 135k)
    writeTranscript(appData, peerHighFull, [
      { type: 'PLANNER_RESPONSE', model: 'claude-haiku-4-5', input_tokens: 180_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T07:06:00Z' },
      { type: 'PLANNER_RESPONSE', model: 'claude-haiku-4-5', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 50, created_at: '2026-12-01T07:07:00Z' },
    ]);

    // Empty chat (0 steps)
    writeFileSync(
      (() => {
        const d = join(appData, 'brain', emptyChatId, '.system_generated', 'logs');
        mkdirSync(d, { recursive: true });
        return join(d, 'transcript.jsonl');
      })(),
      ''
    );

    // Cold startup scan chat starting at 250k (>= 240k once scan finishes)
    writeTranscript(appData, scanChatId, [
      { type: 'USER_INPUT', text: 'Refactor' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 250_000, cache_read_tokens: 0, output_tokens: 100, created_at: '2026-12-01T09:59:45Z' },
    ]);

    // Single-observation 84.8% flip chat
    writeTranscript(appData, singleChatId, [
      { type: 'USER_INPUT', text: 'Check 84.8% flip' },
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-learned', input_tokens: 20_000, cache_read_tokens: 155_000, output_tokens: 100, created_at: '2026-12-01T09:59:30Z' },
    ]);

    // Main journey chat starting at Turn 1
    const mainPath = writeTranscript(appData, mainChatId, [
      { type: 'USER_INPUT', text: 'Start task' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 120, created_at: '2026-12-01T09:59:50Z' },
    ]);

    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => 'Phase 3 Matrix',
    });

    const clock = createFakeClock(Date.parse('2026-12-01T10:00:00Z'));
    const dom = createMonitorDom({
      width: 360,
      height: 640,
      measureRect: (el) => {
        if (el.id === 'cm-tooltip') {
          if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
          const rows = (el.innerHTML.match(/tt-row|tt-note/g) || []).length;
          return { left: 0, top: 0, width: 220, height: 50 + rows * 18 };
        }
        if (el.id === 'fast-memory-trigger') return { left: 20, top: 200, width: 140, height: 22 };
        if (el.id === 'guide-pill-compact') return { left: 190, top: 365, width: 140, height: 18 };
        return { left: 20, top: 20, width: 80, height: 20 };
      },
    });
    let failNetwork = false;
    const fetchImpl = async (url) => {
      if (failNetwork) throw new Error('ECONNREFUSED');
      const parsed = new URL(url, 'http://127.0.0.1');
      const payload = svc.handleContext({
        conversationId: parsed.searchParams.get('conversationId') || '',
        etag: parsed.searchParams.get('etag') || '',
      });
      return { ok: true, status: 200, async json() { return payload; } };
    };
    const { api } = loadMonitorAppModule({
      window: dom.window,
      document: dom.document,
      disableAutoBoot: true,
      globals: { fetch: fetchImpl, MutationObserver: dom.MutationObserver },
    });
    const app = api.createMonitorApp({
      window: dom.window,
      document: dom.document,
      fetch: fetchImpl,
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
      const tip = doc.getElementById('cm-tooltip');
      const banner = doc.getElementById('heads-up-banner');
      const noteEl = doc.getElementById('change-note');

      // State 2: No conversation selected
      await clock.flushMicrotasks();
      assert.equal(doc.getElementById('empty-state').classList.contains('hidden'), false);
      assert.equal(doc.getElementById('empty-heading').textContent, 'No conversation selected');
      assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), true);

      // State 1: Cold startup scan -> hidden heads-up banner while scanning, then reveals in place without stealing focus
      dom.window.sidecar = { conversationId: scanChatId };
      await clock.advanceTime(1200);
      assert.equal(banner.classList.contains('hidden'), true);
      assert.equal(doc.getElementById('guide-key-unlearned').textContent, 'Checking chat history…');
      const fastMemBtn = doc.getElementById('fast-memory-trigger');
      fastMemBtn.focus();
      assert.equal(doc.activeElement, fastMemBtn);
      assert.equal(tip.classList.contains('hidden'), false);

      await svc.whenScanReady();
      await clock.advanceTime(1200);
      assert.equal(banner.classList.contains('hidden'), false);
      assert.ok(doc.getElementById('heads-up-copy').textContent.includes('usually happens around ~320k'));
      assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Getting close to compact');
      assert.equal(doc.activeElement, fastMemBtn);
      assert.equal(tip.classList.contains('hidden'), false);
      dispatchKey(fastMemBtn, 'Escape');

      // State 3: Brand-new empty chat
      dom.window.sidecar.conversationId = emptyChatId;
      await clock.advanceTime(1200);
      assert.equal(doc.getElementById('empty-heading').textContent, 'Waiting for first reply');
      assert.equal(doc.getElementById('empty-state').classList.contains('is-error'), false);

      // State 8 (1 chat) & State 10 (84.8% >= 81.5% downward pill flip)
      dom.window.sidecar.conversationId = singleChatId;
      await clock.advanceTime(1200);
      assert.equal(banner.classList.contains('hidden'), false);
      assert.ok(doc.getElementById('heads-up-copy').textContent.includes('happened around ~212k on this model before.'));
      assert.equal(doc.getElementById('guide-pill-compact').style.top, '3px');
      assert.equal(doc.getElementById('guide-pill-compact').style.bottom, 'auto');

      // State 5: First reply (Turn 1) -> First reply, #change-note hidden
      dom.window.sidecar.conversationId = mainChatId;
      await clock.advanceTime(1200);
      assert.equal(doc.getElementById('memory-status-pill').textContent, 'First reply');
      assert.equal(noteEl.classList.contains('hidden'), true);
      assert.equal(banner.classList.contains('hidden'), true);

      // State 6: Normal steady turn -> #change-note hidden
      appendFileSync(mainPath, JSON.stringify({
        type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 6_000, cache_read_tokens: 40_000, output_tokens: 100, created_at: '2026-12-01T10:00:10Z',
      }) + '\n');
      await clock.advanceTime(1200);
      assert.equal(noteEl.classList.contains('hidden'), true);
      assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Plenty of room');

      // State 7 (Priority 4 parallel batch) + State 14 (live update while inspecting)
      fastMemBtn.focus();
      const beforeTipHtml = tip.innerHTML;
      appendFileSync(mainPath, [
        { type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', tool_calls: [
          { name: 'read_file' }, { name: 'read_file' }, { name: 'run_command' },
        ], input_tokens: 6_000, cache_read_tokens: 40_000, output_tokens: 80, created_at: '2026-12-01T10:00:20Z' },
        { type: 'GENERIC', source: 'TOOL', content: 'a'.repeat(30_000) },
        { type: 'GENERIC', source: 'TOOL', content: 'b'.repeat(30_000) },
        { type: 'GENERIC', source: 'TOOL', content: 'c'.repeat(30_000) },
        { type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 46_000, cache_read_tokens: 46_000, output_tokens: 120, created_at: '2026-12-01T10:00:25Z' },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n');
      await clock.advanceTime(1200);
      assert.equal(doc.activeElement, fastMemBtn);
      assert.equal(tip.classList.contains('hidden'), false);
      assert.notEqual(tip.innerHTML, beforeTipHtml);
      assert.equal(noteEl.classList.contains('hidden'), false);
      assert.equal(doc.getElementById('change-note-title').textContent, 'Why it changed: Finished 3 parallel actions with large output');
      dispatchKey(fastMemBtn, 'Escape');

      // Auto-hide #change-note on next steady reply
      appendFileSync(mainPath, JSON.stringify({
        type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 4_000, cache_read_tokens: 92_000, output_tokens: 90, created_at: '2026-12-01T10:00:35Z',
      }) + '\n');
      await clock.advanceTime(1200);
      assert.equal(noteEl.classList.contains('hidden'), true);

      // State 8 (2+ chats) -> climb >= 240k on gemini-3-1-pro-high (268k / 512k = 52.3%)
      appendFileSync(mainPath, JSON.stringify({
        type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 172_000, cache_read_tokens: 96_000, output_tokens: 100, created_at: '2026-12-01T10:00:45Z',
      }) + '\n');
      await clock.advanceTime(1200);
      assert.equal(banner.classList.contains('hidden'), false);
      assert.ok(doc.getElementById('heads-up-copy').textContent.includes('usually happens around ~320k'));
      assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Getting close to compact');
      assert.equal(doc.getElementById('ctx-bar').style.width, '52.3%');
      assert.equal(doc.getElementById('ctx-bar').className, 'bar-fill warn');

      // CHECKPOINT completed before next reply -> immediate pendingCompaction change note
      appendFileSync(mainPath, JSON.stringify({
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        content: '# Resuming from a compaction\nSummary body',
        input_tokens: 268_000,
        cache_read_tokens: 0,
        output_tokens: 5_200,
        created_at: '2026-12-01T10:00:50Z',
      }) + '\n');
      await clock.advanceTime(1200);
      assert.equal(doc.getElementById('change-note-title').textContent, 'Why it changed: Auto-compact finished');
      assert.ok(doc.getElementById('change-note-body').textContent.includes('~5.20k checkpoint'));

      // State 11: Post-compaction recovery -> drops below 240k, clears banner, swaps #change-note
      appendFileSync(mainPath, JSON.stringify({
        type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 12_000, cache_read_tokens: 72_200, output_tokens: 100, created_at: '2026-12-01T10:00:55Z',
      }) + '\n');
      await clock.advanceTime(1200);
      assert.equal(banner.classList.contains('hidden'), true);
      assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Plenty of room');
      assert.equal(doc.getElementById('change-note-title').textContent, 'Why it changed: Chat auto-compacted earlier steps');

      // State 7 (manual /compact)
      appendFileSync(mainPath, [
        { type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 160_000, cache_read_tokens: 80_000, output_tokens: 100, created_at: '2026-12-01T10:01:05Z' },
        { type: 'USER_INPUT', text: '/compact' },
        { type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 10_000, cache_read_tokens: 60_000, output_tokens: 90, created_at: '2026-12-01T10:01:10Z' },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n');
      await clock.advanceTime(1200);
      assert.equal(doc.getElementById('change-note-title').textContent, 'Why it changed: You ran /compact to shorten earlier steps');

      // State 7 (Priority 3 pause past window)
      appendFileSync(mainPath, JSON.stringify({
        type: 'PLANNER_RESPONSE', model: 'gemini-3-1-pro-high', input_tokens: 90_000, cache_read_tokens: 10_000, output_tokens: 90, created_at: '2026-12-01T10:36:10Z',
      }) + '\n');
      await clock.advanceTime(1200);
      assert.equal(doc.getElementById('change-note-title').textContent, 'Why it changed: Fast memory cooled off after a pause');

      // State 12: High full-window usage (>= 80%) on learned claude-haiku-4-5 (164k / 200k = 82.0%)
      appendFileSync(mainPath, JSON.stringify({
        type: 'PLANNER_RESPONSE', model: 'claude-haiku-4-5', input_tokens: 20_000, cache_read_tokens: 144_000, output_tokens: 90, created_at: '2026-12-01T10:36:20Z',
      }) + '\n');
      await clock.advanceTime(1200);
      assert.equal(doc.getElementById('ctx-status-pill').textContent, 'Nearly full');
      assert.equal(doc.getElementById('ctx-bar').className, 'bar-fill error');
      assert.equal(banner.classList.contains('hidden'), false);

      // State 9 & State 13: Mid-chat switch from learned -> unlearned past starter heavyAt (148k > 140k) while inspecting #guide-pill-compact
      dispatchPointer(doc.getElementById('guide-pill-compact'), 'pointerover', { clientX: 210, clientY: 365 });
      assert.equal(tip.classList.contains('hidden'), false);
      appendFileSync(mainPath, JSON.stringify({
        type: 'PLANNER_RESPONSE', model: 'claude-opus-4-new', input_tokens: 138_000, cache_read_tokens: 10_000, output_tokens: 90, created_at: '2026-12-01T10:36:30Z',
      }) + '\n');
      await clock.advanceTime(1200);
      assert.equal(banner.classList.contains('hidden'), true);
      assert.equal(doc.getElementById('guide-line-compact').classList.contains('hidden'), true);
      assert.equal(doc.getElementById('guide-pill-heavy').textContent, 'Getting heavy · 140k');
      assert.equal(doc.getElementById('change-note-title').textContent, 'Why it changed: Switched to Claude Opus 4 New');
      assert.equal(tip.classList.contains('hidden'), true);
      assert.ok(doc.getElementById('memory-status-pill').textContent.startsWith('Warm ·'));

      // State 16: Collapsed Recent replies + bar click auto-expands honoring prefers-reduced-motion
      const repliesToggle = doc.getElementById('replies-toggle');
      repliesToggle.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
      assert.equal(doc.getElementById('steps-body').classList.contains('hidden'), true);
      dom.window.matchMedia = () => ({ matches: true });
      doc.querySelector('.bar-col[data-turn="1"]').dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
      assert.equal(doc.getElementById('steps-body').classList.contains('hidden'), false);
      assert.equal(repliesToggle.textContent, 'Hide');
      assert.equal(doc.querySelector('.step-row[data-turn="1"]').classList.contains('step-highlight'), true);

      // State 15: Reconnecting / stale sidecar preserves dashboard readings
      failNetwork = true;
      await clock.advanceTime(1200);
      await clock.advanceTime(1200);
      await clock.advanceTime(1800);
      await clock.advanceTime(2700);
      assert.equal(doc.getElementById('live-text').textContent, 'Reconnecting');
      assert.equal(doc.getElementById('live-pill').classList.contains('stale'), true);
      assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), false);
    } finally {
      app.destroy();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('integration: 300px, 360px, and 440px responsive widths in light & dark themes clamp tooltips with zero overflow', () => {
  for (const width of [300, 360, 440]) {
    for (const [theme, bg] of [['light', 'rgb(247, 247, 248)'], ['dark', 'rgb(19, 21, 25)']]) {
      const dom = createMonitorDom({
        width,
        height: 640,
        measureRect: (el) => {
          if (el.id === 'cm-tooltip') {
            if (el.classList.contains('hidden')) return { left: 0, top: 0, width: 0, height: 0 };
            return { left: 0, top: 0, width: 220, height: 110 };
          }
          if (el.id === 'ctx-limit') return { left: width - 110, top: 90, width: 100, height: 18 };
          return { left: 16, top: 20, width: 80, height: 20 };
        },
      });
      const clock = createFakeClock();
      const { api } = loadMonitorAppModule({
        window: dom.window,
        document: dom.document,
        disableAutoBoot: true,
        globals: { MutationObserver: dom.MutationObserver },
      });
      const app = api.createMonitorApp({
        window: dom.window,
        document: dom.document,
        getComputedStyle: () => ({ color: bg }),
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
      try {
        const doc = dom.document;
        assert.equal(doc.documentElement.dataset.theme, theme);
        app.render({
          hasData: true,
          conversationId: 'resp-1111-1111-1111-111111111111',
          title: 'Responsive Theme Check',
          model: 'gemini-3-1-pro-high',
          modelLabel: 'Gemini 3.1 Pro High',
          modelFamily: 'gemini',
          contextWindow: 1_000_000,
          currentContext: 268_000,
          remainingTokens: 732_000,
          fillPct: 26.8,
          userTurns: 4,
          modelSteps: 2,
          compactions: 0,
          compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, heavyBasis: 'learned', scanState: 'ready' },
          latest: { turnNum: 2, createdAt: '2026-12-01T09:59:50Z', totalContext: 268_000, cacheReadTokens: 200_000, freshTokens: 68_000, outputTokens: 200, cacheHitPct: 74.6, delta: 24_000 },
          steps: [
            { turnNum: 1, createdAt: '2026-12-01T09:59:00Z', totalContext: 244_000, cacheReadTokens: 200_000, freshTokens: 44_000, outputTokens: 150, cacheHitPct: 82, delta: 244_000 },
            { turnNum: 2, createdAt: '2026-12-01T09:59:50Z', totalContext: 268_000, cacheReadTokens: 200_000, freshTokens: 68_000, outputTokens: 200, cacheHitPct: 74.6, delta: 24_000 },
          ],
          totals: { cacheRead: 400_000, freshInput: 112_000, output: 350, sessionCacheHitPct: 78.1, warmCacheHitPct: 74.6, mediaItems: 0, mediaSteps: 0, toolCalls: 0, toolReturns: 0 },
        });
        assert.equal(doc.getElementById('heads-up-banner').classList.contains('hidden'), false);
        assert.equal(doc.getElementById('change-note').classList.contains('hidden'), false);
        dispatchPointer(doc.getElementById('ctx-limit'), 'pointerover', { clientX: width - 10, clientY: 95 });
        const tip = doc.getElementById('cm-tooltip');
        const leftPx = parseInt(tip.style.left, 10);
        assert.ok(leftPx >= 8 && leftPx + 220 <= width - 8, `tooltip overflow at ${width}px (${theme}): left=${leftPx}`);
      } finally {
        app.destroy();
      }
    }
  }
});

test('integration: unreadable->recovered main transcript clears ETag and unreadable helper shows errorCode notice via service -> poll', async () => {
  const dir = makeTempDir();
  const protectedPaths = [];
  try {
    const appData = join(dir, 'antigravity');
    const rootId = 'bbbb0000-0000-0000-0000-000000000001';
    const badHelperId = 'bbbb0000-0000-0000-0000-000000000002';

    const rootPath = writeTranscript(appData, rootId, [
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 15_000, cache_read_tokens: 80_000, output_tokens: 100, created_at: '2026-12-01T10:00:00Z' },
    ]);

    // Register a disk helper whose transcript.jsonl is an unreadable directory (EISDIR)
    const subDir = join(appData, 'brain', rootId, '.system_generated', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, `${badHelperId}.json`), JSON.stringify({ conversationId: badHelperId, role: 'Locked Worker' }));
    mkdirSync(join(appData, 'brain', badHelperId, '.system_generated', 'logs', 'transcript.jsonl'), { recursive: true });

    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => 'Recovery Test',
    });
    await svc.whenScanReady();

    const { app, clock, dom, forwardedRequests } = createServiceHarness(svc, {
      conversationId: rootId,
      autoStart: true,
    });

    try {
      const doc = dom.document;
      const tip = doc.getElementById('cm-tooltip');

      // 1. Initial poll renders dashboard + unreadable helper notice
      await clock.flushMicrotasks();
      assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), false);
      const helpersWrap = doc.getElementById('stat-helpers-wrap');
      assert.equal(helpersWrap.classList.contains('hidden'), false);
      dispatchPointer(helpersWrap, 'pointerover', { clientX: 250, clientY: 300 });
      assert.ok(tip.innerHTML.includes('Locked Worker'));
      assert.ok(tip.innerHTML.includes('Unreadable (EISDIR)'));
      assert.ok(tip.innerHTML.includes('excluded from helper totals'));

      // 2. Make main transcript unreadable (chmod 000 if non-root POSIX, plus EISDIR fallback)
      const backupPath = `${rootPath}.bak`;
      if (CAN_TEST_CHMOD) {
        chmodSync(rootPath, 0o000);
        protectedPaths.push([rootPath, 0o644]);
      } else {
        renameSync(rootPath, backupPath);
        mkdirSync(rootPath, { recursive: true });
      }

      await clock.advanceTime(1200);
      // Poll sent previous ETag, got reason: 'unreadable' (no etag), so app cleared etag to ''
      assert.ok(forwardedRequests[1].etag.length > 0);
      assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), true);
      assert.equal(doc.getElementById('empty-state').classList.contains('is-error'), true);
      assert.equal(doc.getElementById('empty-heading').textContent, 'Could not read conversation log');
      assert.equal(doc.getElementById('empty-error-detail').classList.contains('hidden'), false);
      assert.equal(doc.getElementById('empty-error-detail').textContent, CAN_TEST_CHMOD ? 'EACCES' : 'EISDIR');

      // 3. Restore main transcript -> next poll sends empty etag (cleared!) and recovers cleanly
      if (CAN_TEST_CHMOD) {
        chmodSync(rootPath, 0o644);
      } else {
        rmSync(rootPath, { recursive: true, force: true });
        renameSync(backupPath, rootPath);
      }

      await clock.advanceTime(1200);
      assert.equal(forwardedRequests[2].etag, '', 'unreadable response must clear client etag so recovery succeeds');
      assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), false);
      assert.equal(doc.getElementById('empty-state').classList.contains('hidden'), true);
    } finally {
      app.destroy();
    }
  } finally {
    for (const [p, mode] of protectedPaths) {
      try {
        chmodSync(p, mode);
      } catch {
        // Ignore cleanup errors.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildIntegrationZip(version) {
  const files = [
    ['context-monitor/plugin.json', JSON.stringify({ name: 'context-monitor', version }, null, 2)],
    ['context-monitor/README.md', `# Context Monitor v${version}\n`],
    ['context-monitor/sidecars/monitor/package.json', JSON.stringify({ name: 'context_monitor', version, type: 'module' })],
    ['context-monitor/sidecars/monitor/main.mjs', `// main v${version}\n`],
    ['context-monitor/sidecars/monitor/service.mjs', `// service v${version}\n`],
    ['context-monitor/sidecars/monitor/index.html', `<!doctype html><title>v${version}</title>\n`],
  ];
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(content, 'utf8');
    const comp = deflateRawSync(raw);
    const crc = computeCrc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    centralParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const zipBuf = Buffer.concat([...localParts, cdBuf, eocd]);
  const shaHex = createHash('sha256').update(zipBuf).digest('hex');
  return { zipBuf, shaText: `${shaHex}  context-monitor.zip\n` };
}

test('integration: end-to-end release updater via service -> app UI (UPD-01, UPD-03, UPD-04, UPD-06)', async () => {
  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    const pluginRoot = join(dir, 'plugin');
    const stateDir = join(dir, 'sidecar_data');
    const convId = 'dddd0000-0000-0000-0000-000000000001';
    mkdirSync(join(appData, 'brain'), { recursive: true });
    mkdirSync(join(pluginRoot, 'sidecars', 'monitor'), { recursive: true });
    writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'context-monitor', version: '1.3.0' }));
    writeFileSync(join(pluginRoot, 'README.md'), '# v1.3.0\n');
    writeFileSync(join(pluginRoot, 'sidecars', 'monitor', 'package.json'), JSON.stringify({ name: 'context_monitor', version: '1.3.0' }));
    writeFileSync(join(pluginRoot, 'sidecars', 'monitor', 'main.mjs'), '// v1.3.0\n');
    writeFileSync(join(pluginRoot, 'sidecars', 'monitor', 'service.mjs'), '// v1.3.0\n');
    writeFileSync(join(pluginRoot, 'sidecars', 'monitor', 'index.html'), '<!doctype html>\n');

    const { zipBuf, shaText } = buildIntegrationZip('1.4.0');
    let serveTampered = false;
    let simulatedRestartedVersion = null;
    const exitCodes = [];
    const reloads = [];

    const clock = createFakeClock(Date.parse('2026-12-04T10:00:00Z'));
    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      pluginRoot,
      pluginVersion: '1.3.0',
      updaterStateDir: stateDir,
      appDataDirs: [appData],
      getTitle: () => 'Updater E2E Chat',
      autoStartUpdater: false,
      updateExitFn: (code) => {
        exitCodes.push(code);
        simulatedRestartedVersion = '1.4.0';
      },
      updateExitDelayMs: 200,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
      updateFetch: async (url) => {
        if (url.includes('/releases/latest')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            async json() {
              return {
                tag_name: 'v1.4.0',
                draft: false,
                prerelease: false,
                html_url: 'https://github.com/RazvanBugoi/antigravity-context-monitor/releases/tag/v1.4.0',
                body: '- Verified one-click update',
                assets: [
                  {
                    name: 'context-monitor.zip',
                    browser_download_url:
                      'https://github.com/RazvanBugoi/antigravity-context-monitor/releases/download/v1.4.0/context-monitor.zip',
                  },
                  {
                    name: 'context-monitor.zip.sha256',
                    browser_download_url:
                      'https://github.com/RazvanBugoi/antigravity-context-monitor/releases/download/v1.4.0/context-monitor.zip.sha256',
                  },
                ],
              };
            },
          };
        }
        if (url.endsWith('.zip')) {
          const buf = serveTampered ? Buffer.from('bad-zip') : zipBuf;
          return {
            ok: true,
            status: 200,
            headers: { get: () => String(buf.length) },
            async arrayBuffer() {
              return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
            },
          };
        }
        if (url.endsWith('.sha256')) {
          const buf = Buffer.from(shaText, 'utf8');
          return {
            ok: true,
            status: 200,
            headers: { get: () => String(buf.length) },
            async arrayBuffer() {
              return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
            },
          };
        }
        return { ok: false, status: 404, headers: { get: () => null } };
      },
    });

    await svc.whenScanReady();
    await svc.updater.checkNow();

    const dom = createMonitorDom({
      width: 360,
      height: 640,
      measureRect: (el) => {
        if (el.id === 'update-pill') return { left: 230, top: 12, width: 64, height: 22 };
        if (el.id === 'update-popover') {
          return el.classList.contains('hidden')
            ? { left: 0, top: 0, width: 0, height: 0 }
            : { left: 0, top: 0, width: 296, height: 180 };
        }
        return { left: 20, top: 20, width: 60, height: 20 };
      },
    });
    dom.window.sidecar = { conversationId: convId };

    const fetchBridge = async (url, init = {}) => {
      const parsed = new URL(url, 'http://127.0.0.1');
      if (parsed.pathname === '/api/update/apply' && init.method === 'POST') {
        const res = svc.handleUpdateApply();
        return { ok: true, status: 200, async json() { return res; } };
      }
      if (parsed.pathname === '/api/update/dismiss' && init.method === 'POST') {
        const body = init.body ? JSON.parse(init.body) : { version: parsed.searchParams.get('version') };
        const res = svc.handleUpdateDismiss(body);
        return { ok: true, status: 200, async json() { return res; } };
      }
      const query = {
        conversationId: parsed.searchParams.get('conversationId') || '',
        etag: parsed.searchParams.get('etag') || '',
      };
      const payload = simulatedRestartedVersion
        ? {
            conversationId: convId,
            pluginVersion: simulatedRestartedVersion,
            hasData: false,
            reason: 'waiting_for_transcript',
            compactionGuide: null,
            update: { state: 'idle', currentVersion: simulatedRestartedVersion, latestVersion: null },
            etag: `${simulatedRestartedVersion}|${convId}|empty`,
          }
        : svc.handleContext(query);
      return { ok: true, status: 200, async json() { return payload; } };
    };

    const { api } = loadMonitorAppModule({
      window: dom.window,
      document: dom.document,
      disableAutoBoot: true,
      globals: { fetch: fetchBridge, MutationObserver: dom.MutationObserver },
    });

    const app = api.createMonitorApp({
      window: dom.window,
      document: dom.document,
      fetch: fetchBridge,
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
      onReload: (ver) => reloads.push(ver),
      console: { warn() {}, error() {}, log() {} },
    });

    try {
      const doc = dom.document;
      const pill = doc.getElementById('update-pill');
      const pop = doc.getElementById('update-popover');

      // 1. UPD-01: Update pill appears even while chat is waiting for first reply
      await clock.flushMicrotasks();
      assert.equal(doc.getElementById('empty-state').classList.contains('hidden'), false);
      assert.equal(pill.classList.contains('hidden'), false);

      // 2. UPD-04: Tampered download fails SHA-256, leaves pluginRoot untouched, shows Try again + fallback command
      serveTampered = true;
      pill.dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
      pop.querySelector('[data-upd-action="apply"]').dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
      await clock.flushMicrotasks(12);
      await svc.updater.whenApplySettled();
      await clock.flushMicrotasks(12);
      await clock.advanceTime(1200);
      assert.equal(pop.classList.contains('hidden'), false, 'popover stays open after clicking apply');
      assert.equal(doc.getElementById('update-pill-text').textContent, 'Update failed');
      assert.ok(pop.innerHTML.includes('SHA-256'));
      assert.ok(pop.querySelector('[data-upd-action="apply"]').textContent.includes('Try again'));
      assert.ok(pop.querySelector('[data-upd-action="copy-cmd"]'));
      assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.3.0');

      // 3. UPD-03: Retry with valid ZIP -> installs v1.4.0 on disk -> triggers exitFn(0) -> next poll reloads UI
      serveTampered = false;
      pop.querySelector('[data-upd-action="apply"]').dispatchEvent(new dom.DomEvent('click', { bubbles: true }));
      await clock.flushMicrotasks(12);
      await svc.updater.whenApplySettled();
      await clock.flushMicrotasks(12);
      await clock.advanceTime(200); // fires exitFn(0) -> simulatedRestartedVersion = '1.4.0'
      assert.deepEqual(exitCodes, [0]);
      assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.4.0');

      await clock.advanceTime(1200); // poll observes pluginVersion '1.4.0' -> reloads pane!
      assert.deepEqual(reloads, ['1.4.0']);
    } finally {
      app.destroy();
      svc.destroy();
    }
    assert.deepEqual(clock.pendingTimers(), { timeouts: 0, intervals: 0, rafs: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
