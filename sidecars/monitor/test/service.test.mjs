import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NO_CACHE,
  createMonitorService,
  findAppDataDirs,
  locateTranscript,
  readPluginVersion,
} from '../service.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MONITOR_DIR = dirname(__dirname);
const CAN_TEST_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0;

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'cm-svc-test-'));
}

test('readPluginVersion and static/page handlers interpolate version and enforce no-store caching', () => {
  const version = readPluginVersion(MONITOR_DIR);
  assert.equal(version, '1.2.0');

  const svc = createMonitorService({
    baseDir: MONITOR_DIR,
    appDataDirs: [],
    getTitle: () => '',
  });

  const page = svc.handlePage();
  assert.equal(page.contentType, 'text/html; charset=utf-8');
  assert.deepEqual(page.headers, NO_CACHE);
  assert.ok(page.body.includes(`/styles.css?v=${version}`));
  assert.ok(page.body.includes(`/app.js?v=${version}`));
  assert.equal(page.body.includes('{{VERSION}}'), false);

  const css = svc.handleStatic('/styles.css');
  assert.equal(css.contentType, 'text/css; charset=utf-8');
  assert.deepEqual(css.headers, NO_CACHE);
  assert.ok(css.body.includes('.empty-card.is-error'));

  const js = svc.handleStatic('/app.js');
  assert.equal(js.contentType, 'application/javascript; charset=utf-8');
  assert.deepEqual(js.headers, NO_CACHE);
  assert.ok(js.body.includes('Could not read conversation log'));

  assert.equal(svc.handleStatic('/unknown.js'), null);
  assert.equal(svc.handleStatic('/__proto__'), null);
});

test('findAppDataDirs resolves ANTIGRAVITY_EXECUTABLE_DATA_DIR and geminiRoot cleanly', () => {
  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    const sidecarData = join(appData, 'sidecar_data', 'context-monitor');
    mkdirSync(join(appData, 'brain'), { recursive: true });
    mkdirSync(sidecarData, { recursive: true });

    assert.deepEqual(findAppDataDirs({ executableDataDir: sidecarData }), [appData]);
    assert.deepEqual(findAppDataDirs({ executableDataDir: '', geminiRoot: dir }), [appData]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handleContext handles invalid/default conversationId, missing transcript, and readable empty chat', () => {
  const dir = makeTempDir();
  try {
    const convId = '11111111-1111-1111-1111-111111111111';
    const appData = join(dir, 'antigravity');
    mkdirSync(join(appData, 'brain'), { recursive: true });

    let defaultConv = '';
    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getDefaultConversationId: () => defaultConv,
      getTitle: () => 'Starter Chat',
    });

    // Missing / invalid conversation ID
    const noConv = svc.handleContext({});
    assert.equal(noConv.hasData, false);
    assert.equal(noConv.conversationId, null);
    assert.equal(noConv.reason, 'no_conversation');

    const badConv = svc.handleContext({ conversationId: 'not-a-uuid' });
    assert.equal(badConv.reason, 'no_conversation');

    // Uses getDefaultConversationId fallback -> missing transcript
    defaultConv = convId;
    const waitingMissing = svc.handleContext({});
    assert.equal(waitingMissing.hasData, false);
    assert.equal(waitingMissing.conversationId, convId);
    assert.equal(waitingMissing.reason, 'waiting_for_transcript');
    assert.equal(waitingMissing.title, 'Starter Chat');
    assert.ok(waitingMissing.etag);

    // Matching ETag short-circuits on missing transcript
    assert.deepEqual(svc.handleContext({ etag: waitingMissing.etag }), {
      unchanged: true,
      etag: waitingMissing.etag,
    });

    // Readable empty transcript (0 bytes or USER_INPUT + CHECKPOINT only) -> waiting_for_first_turn
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const tPath = join(logsDir, 'transcript.jsonl');
    writeFileSync(
      tPath,
      [
        JSON.stringify({ type: 'USER_INPUT' }),
        JSON.stringify({ type: 'CHECKPOINT', source: 'SYSTEM', input_tokens: 500 }),
      ].join('\n') + '\n'
    );

    const waitingTurn = svc.handleContext({ conversationId: convId, etag: waitingMissing.etag });
    assert.equal(waitingTurn.hasData, false);
    assert.equal(waitingTurn.modelSteps, 0);
    assert.equal(waitingTurn.reason, 'waiting_for_first_turn');
    assert.ok(waitingTurn.etag);
    assert.notEqual(waitingTurn.etag, waitingMissing.etag);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handleContext reports unreadable logs/directories honestly (EISDIR + chmod 000) and recovers', () => {
  const dir = makeTempDir();
  const protectedPaths = [];
  try {
    const appData = join(dir, 'antigravity');
    const dirConvId = '22222222-2222-2222-2222-222222222222';
    const permConvId = '33333333-3333-3333-3333-333333333333';

    // 1. Directory at transcript.jsonl -> unreadable (EISDIR)
    mkdirSync(join(appData, 'brain', dirConvId, '.system_generated', 'logs', 'transcript.jsonl'), {
      recursive: true,
    });
    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => 'Broken Log',
    });

    const dirRes = svc.handleContext({ conversationId: dirConvId });
    assert.equal(dirRes.hasData, false);
    assert.equal(dirRes.reason, 'unreadable');
    assert.equal(dirRes.errorCode, 'EISDIR');
    assert.equal(dirRes.etag, undefined);

    // 2. Readable transcript -> cached ETag -> chmod 000 on file -> unreadable -> chmod 644 -> recovers
    if (CAN_TEST_CHMOD) {
      const logsDir = join(appData, 'brain', permConvId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const tPath = join(logsDir, 'transcript.jsonl');
      writeFileSync(
        tPath,
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 4_000,
          cache_read_tokens: 1_000,
          output_tokens: 100,
        }) + '\n'
      );

      const ok1 = svc.handleContext({ conversationId: permConvId });
      assert.equal(ok1.hasData, true);
      assert.equal(ok1.currentContext, 5_000);
      assert.deepEqual(svc.handleContext({ conversationId: permConvId, etag: ok1.etag }), {
        unchanged: true,
        etag: ok1.etag,
      });

      chmodSync(tPath, 0o000);
      protectedPaths.push([tPath, 0o644]);
      const blockedFile = svc.handleContext({ conversationId: permConvId, etag: ok1.etag });
      assert.equal(blockedFile.hasData, false);
      assert.equal(blockedFile.reason, 'unreadable');
      assert.equal(blockedFile.errorCode, 'EACCES');

      chmodSync(tPath, 0o644);
      const recoveredFile = svc.handleContext({ conversationId: permConvId });
      assert.equal(recoveredFile.hasData, true);
      assert.equal(recoveredFile.currentContext, 5_000);

      // 3. chmod 000 on logs/ dir -> locateTranscript reports unreadable instead of masking as missing
      chmodSync(logsDir, 0o000);
      protectedPaths.push([logsDir, 0o755]);
      const located = locateTranscript(permConvId, [appData]);
      assert.equal(located.status, 'unreadable');
      assert.equal(located.errorCode, 'EACCES');

      const blockedDir = svc.handleContext({ conversationId: permConvId, etag: recoveredFile.etag });
      assert.equal(blockedDir.hasData, false);
      assert.equal(blockedDir.reason, 'unreadable');
      assert.equal(blockedDir.errorCode, 'EACCES');

      chmodSync(logsDir, 0o755);
      const recoveredDir = svc.handleContext({ conversationId: permConvId });
      assert.equal(recoveredDir.hasData, true);
      assert.equal(recoveredDir.currentContext, 5_000);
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

test('handleContext aggregates disk helpers, nested subagents, and invalidates ETag on helper updates', () => {
  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    const rootId = '44444444-4444-4444-4444-444444444444';
    const childId = '55555555-5555-5555-5555-555555555555';
    const workerId = '66666666-6666-6666-6666-666666666666';

    const writeConv = (id, records) => {
      const logs = join(appData, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      const file = join(logs, 'transcript.jsonl');
      writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      return file;
    };

    writeConv(rootId, [
      {
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 8_000,
        cache_read_tokens: 0,
        output_tokens: 150,
      },
    ]);
    // Register child on disk in root's .system_generated/subagents/<childId>.json
    const rootSubDir = join(appData, 'brain', rootId, '.system_generated', 'subagents');
    mkdirSync(rootSubDir, { recursive: true });
    writeFileSync(
      join(rootSubDir, `${childId}.json`),
      JSON.stringify({
        conversationId: childId,
        subagentDescriptor: { role: 'Disk Subagent' },
      })
    );

    // Child registers a swarm worker in .system_generated/swarm.json
    writeConv(childId, [
      {
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 2_000,
        cache_read_tokens: 6_000,
        output_tokens: 90,
      },
    ]);
    writeFileSync(
      join(appData, 'brain', childId, '.system_generated', 'swarm.json'),
      JSON.stringify({ workers: [{ name: 'Swarm Worker', workerConversationId: workerId }] })
    );

    const workerPath = writeConv(workerId, [
      {
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 1_000,
        cache_read_tokens: 1_000,
        output_tokens: 40,
      },
    ]);

    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => 'Helper Session',
    });

    const snap1 = svc.handleContext({ conversationId: rootId });
    assert.equal(snap1.hasData, true);
    assert.equal(snap1.subagents.count, 2);
    assert.equal(snap1.subagents.totalInput, 10_000);
    assert.equal(snap1.subagents.steps, 2);
    assert.equal(snap1.subagents.output, 130);

    // Unchanged when polled with same ETag
    assert.deepEqual(svc.handleContext({ conversationId: rootId, etag: snap1.etag }), {
      unchanged: true,
      etag: snap1.etag,
    });

    // Update worker transcript -> ETag invalidates and totals update
    writeFileSync(
      workerPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'claude-sonnet-4-5',
          input_tokens: 1_000,
          cache_read_tokens: 1_000,
          output_tokens: 40,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'claude-sonnet-4-5',
          input_tokens: 500,
          cache_read_tokens: 2_500,
          output_tokens: 60,
        }),
      ].join('\n') + '\n'
    );

    const snap2 = svc.handleContext({ conversationId: rootId, etag: snap1.etag });
    assert.equal(snap2.unchanged, undefined);
    assert.notEqual(snap2.etag, snap1.etag);
    assert.equal(snap2.subagents.steps, 3);
    assert.equal(snap2.subagents.totalInput, 13_000);
    assert.equal(snap2.subagents.output, 190);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
