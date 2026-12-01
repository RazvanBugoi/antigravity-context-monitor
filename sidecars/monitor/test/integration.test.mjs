import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NO_CACHE, createMonitorService } from '../service.mjs';
import {
  createFakeClock,
  createMonitorDom,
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
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 20_000, cache_read_tokens: 140_000, output_tokens: 120, created_at: '2026-12-01T09:59:50Z' },
    ]);

    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => 'Integration Chat',
    });

    // Verify page + static routes (/ui-utils.js, /chart-guides.js, /calm-summary.js)
    const page = svc.handlePage();
    assert.ok(page.body.includes(`/ui-utils.js?v=${svc.pluginVersion}`));
    assert.ok(page.body.includes(`/chart-guides.js?v=${svc.pluginVersion}`));
    assert.ok(page.body.includes(`/calm-summary.js?v=${svc.pluginVersion}`));
    for (const [route, marker] of [
      ['/ui-utils.js', '__ContextMonitorUiUtils'],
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

      // 1. Initial poll -> 'scanning', subagents: null handled safely, zoomed? (160k heavyAt, 160k bar >= 52%!)
      await clock.flushMicrotasks();
      assert.equal(forwardedRequests.length, 1);
      assert.equal(forwardedRequests[0].conversationId, activeId);
      assert.equal(forwardedRequests[0].etag, '');
      assert.equal(doc.getElementById('dashboard').classList.contains('hidden'), false);
      assert.equal(doc.getElementById('stat-helpers-wrap').classList.contains('hidden'), true);
      assert.equal(doc.getElementById('guide-key-unlearned').textContent, 'Checking chat history…');
      assert.equal(doc.getElementById('guide-pill-heavy').textContent, 'Getting heavy · 160k');

      // Focus #guide-key-heavy across startup scan completion
      const keyHeavy = doc.getElementById('guide-key-heavy');
      keyHeavy.focus();
      assert.equal(doc.activeElement, keyHeavy);
      assert.ok(tip.innerHTML.includes('Starter default (160k)'));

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
