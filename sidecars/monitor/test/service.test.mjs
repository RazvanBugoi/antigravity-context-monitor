import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ID_RE,
  NO_CACHE,
  STATIC_ROUTES,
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
  assert.equal(version, '1.4.0');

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

test('handleContext handles invalid/default conversationId, missing transcript, and readable empty chat', async () => {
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
    assert.equal(noConv.compactionGuide, null);

    const badConv = svc.handleContext({ conversationId: 'not-a-uuid' });
    assert.equal(badConv.reason, 'no_conversation');
    assert.equal(badConv.compactionGuide, null);

    // Uses getDefaultConversationId fallback -> missing transcript
    defaultConv = convId;
    const waitingMissing = svc.handleContext({});
    assert.equal(waitingMissing.hasData, false);
    assert.equal(waitingMissing.conversationId, convId);
    assert.equal(waitingMissing.reason, 'waiting_for_transcript');
    assert.equal(waitingMissing.compactionGuide, null);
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
    assert.equal(waitingTurn.compactionGuide, null);
    assert.equal(waitingTurn.compactionEvents, undefined);
    assert.equal(waitingTurn.isBrowserHelper, undefined);
    assert.ok(waitingTurn.etag);
    assert.notEqual(waitingTurn.etag, waitingMissing.etag);

    // Null-safe ETag short-circuits on waiting_for_first_turn across scan completion
    await svc.whenScanReady();
    assert.deepEqual(svc.handleContext({ conversationId: convId, etag: waitingTurn.etag }), {
      unchanged: true,
      etag: waitingTurn.etag,
    });

    // First real reply transitions compactionGuide from null to frozen guide and invalidates ETag
    appendFileSync(
      tPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 10_000,
        cache_read_tokens: 0,
        output_tokens: 50,
      }) + '\n'
    );
    const firstData = svc.handleContext({ conversationId: convId, etag: waitingTurn.etag });
    assert.equal(firstData.hasData, true);
    assert.equal(Object.isFrozen(firstData.compactionGuide), true);
    assert.notEqual(firstData.etag, waitingTurn.etag);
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
    assert.equal(dirRes.compactionGuide, null);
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
      assert.equal(blockedFile.compactionGuide, null);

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
      assert.equal(blockedDir.compactionGuide, null);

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

test('handleContext exposes frozen compactionGuide, invalidates ETag on scan completion, live promotion, and model switch', async () => {
  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    const peerA = '77777777-0000-0000-0000-000000000001';
    const peerB = '77777777-0000-0000-0000-000000000002';
    const activeId = '77777777-0000-0000-0000-000000000003';

    assert.equal(ID_RE.test(activeId), true);

    const writeConv = (id, records) => {
      const logs = join(appData, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      const file = join(logs, 'transcript.jsonl');
      writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      return file;
    };

    // Archived peers establish learned auto-compact for gemini-4-neon-high at 310k (median of 300k & 320k)
    writeConv(peerA, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 300_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 80_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    writeConv(peerB, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 320_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 70_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);

    const activePath = writeConv(activeId, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 90_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);

    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => 'Active Chat',
    });

    // 1. Immediate call returns 'scanning' with starter guide and strips internal fields
    const snapScanning = svc.handleContext({ conversationId: activeId });
    assert.equal(snapScanning.hasData, true);
    assert.equal(snapScanning.compactionEvents, undefined);
    assert.equal(snapScanning.isBrowserHelper, undefined);
    assert.equal(Object.isFrozen(snapScanning.compactionGuide), true);
    assert.deepEqual(snapScanning.compactionGuide, {
      observedCompactTokens: null,
      sampleCount: 0,
      heavyAt: 358_400,
      heavyBasis: 'starter_capped',
      scanState: 'scanning',
    });

    // 2. When background scan finishes, ETag invalidates even though activePath is unchanged
    await svc.whenScanReady();
    const snapReady = svc.handleContext({ conversationId: activeId, etag: snapScanning.etag });
    assert.equal(snapReady.unchanged, undefined);
    assert.notEqual(snapReady.etag, snapScanning.etag);
    assert.deepEqual(snapReady.compactionGuide, {
      observedCompactTokens: 310_000,
      sampleCount: 2,
      heavyAt: 232_500,
      heavyBasis: 'learned',
      scanState: 'ready',
    });

    // Steady state short-circuits
    assert.deepEqual(svc.handleContext({ conversationId: activeId, etag: snapReady.etag }), {
      unchanged: true,
      etag: snapReady.etag,
    });

    // 3. Active model switches to unlearned claude-sonnet-4-5 -> starter_capped 140k, ETag changes
    appendFileSync(
      activePath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 172_000,
        cache_read_tokens: 0,
        output_tokens: 50,
      }) + '\n'
    );
    const snapSwitched = svc.handleContext({ conversationId: activeId, etag: snapReady.etag });
    assert.notEqual(snapSwitched.etag, snapReady.etag);
    assert.deepEqual(snapSwitched.compactionGuide, {
      observedCompactTokens: null,
      sampleCount: 0,
      heavyAt: 140_000,
      heavyBasis: 'starter_capped',
      scanState: 'ready',
    });

    // 4. Live auto-compaction on active chat promotes claude-sonnet-4-5 (0 -> 1) and invalidates ETag
    appendFileSync(
      activePath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 42_000,
        cache_read_tokens: 0,
        output_tokens: 50,
      }) + '\n'
    );
    const snapPromoted = svc.handleContext({ conversationId: activeId, etag: snapSwitched.etag });
    assert.notEqual(snapPromoted.etag, snapSwitched.etag);
    assert.deepEqual(snapPromoted.compactionGuide, {
      observedCompactTokens: 172_000,
      sampleCount: 1,
      heavyAt: 129_000,
      heavyBasis: 'learned',
      scanState: 'ready',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hasBrainDir retains EACCES appData dirs and service reports unreadable empty helper logs dirs, role backfill ETags, and cached helper scans', async () => {
  const dir = makeTempDir();
  const protectedPaths = [];
  try {
    // 1. hasBrainDir EACCES retention on findAppDataDirs + handleContext
    if (CAN_TEST_CHMOD) {
      const restrictedRoot = join(dir, 'restricted-gemini');
      const appDataProtected = join(restrictedRoot, 'antigravity');
      const sidecarData = join(appDataProtected, 'sidecar_data', 'context-monitor');
      const brainDir = join(appDataProtected, 'brain');
      const convId = '88888888-0000-0000-0000-000000000001';
      mkdirSync(sidecarData, { recursive: true });
      mkdirSync(join(brainDir, convId, '.system_generated', 'logs'), { recursive: true });

      chmodSync(brainDir, 0o000);
      protectedPaths.push([brainDir, 0o755]);

      assert.deepEqual(findAppDataDirs({ executableDataDir: sidecarData }), [appDataProtected]);
      assert.deepEqual(findAppDataDirs({ executableDataDir: '', geminiRoot: restrictedRoot }), [
        appDataProtected,
      ]);

      const svcRestricted = createMonitorService({
        baseDir: MONITOR_DIR,
        executableDataDir: sidecarData,
        getTitle: () => 'Protected Brain',
      });
      const restrictedRes = svcRestricted.handleContext({ conversationId: convId });
      assert.equal(restrictedRes.hasData, false);
      assert.equal(restrictedRes.reason, 'unreadable');
      assert.equal(restrictedRes.errorCode, 'EACCES');
      assert.equal(restrictedRes.compactionGuide, null);
      await svcRestricted.whenScanReady();
    }

    // 2. Helper unreadable empty logs/ dir + role backfill ETag invalidation + cached disk helpers
    const appData = join(dir, 'antigravity');
    const rootId = '99999999-0000-0000-0000-000000000001';
    const helperEmptyLogsId = '99999999-0000-0000-0000-000000000002';
    const helperRoleId = '99999999-0000-0000-0000-000000000003';

    const rootLogs = join(appData, 'brain', rootId, '.system_generated', 'logs');
    mkdirSync(rootLogs, { recursive: true });
    writeFileSync(
      join(rootLogs, 'transcript.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 10_000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }) + '\n'
    );

    const rootSubDir = join(appData, 'brain', rootId, '.system_generated', 'subagents');
    mkdirSync(rootSubDir, { recursive: true });
    const roleJsonPath = join(rootSubDir, `${helperRoleId}.json`);
    writeFileSync(roleJsonPath, JSON.stringify({ conversationId: helperRoleId }));

    if (CAN_TEST_CHMOD) {
      writeFileSync(
        join(rootSubDir, `${helperEmptyLogsId}.json`),
        JSON.stringify({ conversationId: helperEmptyLogsId, role: 'Locked Empty Dir' })
      );
      const lockedHelperLogs = join(
        appData,
        'brain',
        helperEmptyLogsId,
        '.system_generated',
        'logs'
      );
      mkdirSync(lockedHelperLogs, { recursive: true });
      // chmod 111 (execute-only, empty logs/ dir) -> must report Unreadable + EACCES, never Pending
      chmodSync(lockedHelperLogs, 0o111);
      protectedPaths.push([lockedHelperLogs, 0o755]);
    }

    let helperReaddirCalls = 0;
    let helperReadFileCalls = 0;
    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => 'Helper Caching & Roles',
      helperFsOps: {
        statSync,
        readdirSync: (p) => {
          helperReaddirCalls += 1;
          return readdirSync(p);
        },
        readFileSync: (p, enc) => {
          helperReadFileCalls += 1;
          return readFileSync(p, enc);
        },
      },
    });
    await svc.whenScanReady();

    // Reset counters after startup scan so we strictly measure handleContext() polling
    helperReaddirCalls = 0;
    helperReadFileCalls = 0;
    const snap1 = svc.handleContext({ conversationId: rootId });
    assert.ok(helperReaddirCalls >= 1);
    assert.ok(helperReadFileCalls >= 1);

    const roleItem1 = snap1.subagents.items.find((it) => it.id === helperRoleId);
    assert.equal(roleItem1.role, '');
    if (CAN_TEST_CHMOD) {
      const lockedItem = snap1.subagents.items.find((it) => it.id === helperEmptyLogsId);
      assert.equal(lockedItem.modelLabel, 'Unreadable');
      assert.equal(lockedItem.unreadable, true);
      assert.equal(lockedItem.errorCode, 'EACCES');
    }

    // Repeated poll on unchanged disk helper dirs must hit mtime cache with zero readdirSync/readFileSync
    helperReaddirCalls = 0;
    helperReadFileCalls = 0;
    const pollCached = svc.handleContext({ conversationId: rootId, etag: snap1.etag });
    assert.deepEqual(pollCached, { unchanged: true, etag: snap1.etag });
    assert.equal(helperReaddirCalls, 0);
    assert.equal(helperReadFileCalls, 0);

    // Late role backfill in helper JSON file updates item.role and invalidates ETag
    writeFileSync(
      roleJsonPath,
      JSON.stringify({ conversationId: helperRoleId, role: 'Backfilled Researcher' })
    );
    const snap2 = svc.handleContext({ conversationId: rootId, etag: snap1.etag });
    assert.equal(snap2.unchanged, undefined);
    assert.notEqual(snap2.etag, snap1.etag);
    const roleItem2 = snap2.subagents.items.find((it) => it.id === helperRoleId);
    assert.equal(roleItem2.role, 'Backfilled Researcher');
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

test('handleContext exposes steps[].manualCompact, forwards maxHelpers cleanly, and keeps 64-helper cache warm', async () => {
  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    const convId = 'aaaaaaaa-2222-2222-2222-000000000001';
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 200_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
        JSON.stringify({ type: 'USER_INPUT', content: '/compact' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 50_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
        JSON.stringify({ type: 'USER_INPUT', content: '/compact' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 60_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 250_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 55_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
      ].join('\n') + '\n'
    );

    // 4 helpers in swarm.json + 64 subagents in another chat to test maxHelpers forwarding & cache size
    const sysDir = join(appData, 'brain', convId, '.system_generated');
    const workerIds = [1, 2, 3, 4].map(
      (n) => `bbbbbbbb-2222-2222-2222-${String(n).padStart(12, '0')}`
    );
    writeFileSync(
      join(sysDir, 'swarm.json'),
      JSON.stringify({
        workers: workerIds.map((id, idx) => ({ workerConversationId: id, name: `W${idx + 1}` })),
      })
    );

    const sharedHelperCache = new Map();
    const svcMax2 = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      diskHelperCache: sharedHelperCache,
      maxHelpers: 2,
      getTitle: () => 'Manual Compact & MaxHelpers',
    });
    const svcMax4 = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      diskHelperCache: sharedHelperCache,
      maxHelpers: 4,
      getTitle: () => 'Manual Compact & MaxHelpers',
    });
    await Promise.all([svcMax2.whenScanReady(), svcMax4.whenScanReady()]);

    const snap2 = svcMax2.handleContext({ conversationId: convId });
    assert.equal(snap2.hasData, true);
    assert.equal(snap2.compactionEvents, undefined);
    assert.equal(snap2.isBrowserHelper, undefined);
    assert.deepEqual(
      snap2.steps.map((s) => s.manualCompact),
      [false, true, false, false, false]
    );
    assert.deepEqual(
      snap2.steps.map((s) => s.compacted),
      [false, true, false, false, true]
    );
    assert.equal(snap2.subagents.count, 2);
    assert.equal(snap2.subagents.truncated, true);

    // Distinct maxHelpers on shared diskHelperCache must NOT serve stale 2-helper slice
    const snap4 = svcMax4.handleContext({ conversationId: convId });
    assert.equal(snap4.subagents.count, 4);
    assert.equal(snap4.subagents.truncated, false);

    // 64 helpers steady polling hits cache with 0 readdirSync and 0 readFileSync calls
    const bigRootId = 'cccccccc-2222-2222-2222-000000000001';
    const bigLogs = join(appData, 'brain', bigRootId, '.system_generated', 'logs');
    const bigSubDir = join(appData, 'brain', bigRootId, '.system_generated', 'subagents');
    mkdirSync(bigLogs, { recursive: true });
    mkdirSync(bigSubDir, { recursive: true });
    writeFileSync(
      join(bigLogs, 'transcript.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 5_000,
        cache_read_tokens: 0,
        output_tokens: 50,
      }) + '\n'
    );
    for (let i = 1; i <= 64; i += 1) {
      const hid = `dddddddd-2222-2222-2222-${String(i).padStart(12, '0')}`;
      writeFileSync(join(bigSubDir, `${hid}.json`), JSON.stringify({ conversationId: hid, role: `R${i}` }));
      mkdirSync(join(appData, 'brain', hid, '.system_generated', 'logs'), { recursive: true });
      for (const sub of ['subagents', 'swarm', 'workers', 'team']) {
        mkdirSync(join(appData, 'brain', hid, '.system_generated', sub), { recursive: true });
      }
    }

    const diskCache64 = new Map();
    let readdirCount = 0;
    let readFileCount = 0;
    const svc64 = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      diskHelperCache: diskCache64,
      getTitle: () => '64 Helpers',
      helperFsOps: {
        statSync,
        readdirSync: (p) => {
          readdirCount += 1;
          return readdirSync(p);
        },
        readFileSync: (p, enc) => {
          readFileCount += 1;
          return readFileSync(p, enc);
        },
      },
    });
    await svc64.whenScanReady();

    readdirCount = 0;
    readFileCount = 0;
    const bigPoll1 = svc64.handleContext({ conversationId: bigRootId });
    assert.equal(bigPoll1.subagents.count, 64);
    assert.ok(diskCache64.size > 256, `Expected > 256 cache entries, got ${diskCache64.size}`);
    assert.ok(readdirCount > 0);
    assert.ok(readFileCount > 0);

    readdirCount = 0;
    readFileCount = 0;
    const bigPoll2 = svc64.handleContext({ conversationId: bigRootId });
    assert.equal(bigPoll2.subagents.count, 64);
    assert.equal(readdirCount, 0);
    assert.equal(readFileCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handleContext covers EACCES sibling brain root, markHelpers eviction, live exclusions, and 0-obs / sampleCount-only ETag invalidations', async () => {
  const dir = makeTempDir();
  const protectedPaths = [];
  try {
    const writeConv = (root, id, records) => {
      const logs = join(root, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      const file = join(logs, 'transcript.jsonl');
      writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      return file;
    };

    // 1. EACCES brain/ dir + readable sibling root -> sibling scans to 'ready' while restricted retains EACCES
    if (CAN_TEST_CHMOD) {
      const restrictedRoot = join(dir, 'restricted-app');
      const siblingRoot = join(dir, 'sibling-app');
      const restrictedBrain = join(restrictedRoot, 'brain');
      const restrictedConv = 'eeeeeeee-0000-0000-0000-000000000001';
      const siblingPeer = 'eeeeeeee-0000-0000-0000-000000000002';
      const siblingActive = 'eeeeeeee-0000-0000-0000-000000000003';

      mkdirSync(join(restrictedBrain, restrictedConv, '.system_generated', 'logs'), { recursive: true });
      chmodSync(restrictedBrain, 0o000);
      protectedPaths.push([restrictedBrain, 0o755]);

      writeConv(siblingRoot, siblingPeer, [
        { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 280_000, cache_read_tokens: 0, output_tokens: 50 },
        { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 60_000, cache_read_tokens: 0, output_tokens: 50 },
      ]);
      writeConv(siblingRoot, siblingActive, [
        { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 50 },
      ]);

      const svcMulti = createMonitorService({
        baseDir: MONITOR_DIR,
        appDataDirs: [restrictedRoot, siblingRoot],
        getTitle: () => 'Multi Root',
      });
      await svcMulti.whenScanReady();

      const sibRes = svcMulti.handleContext({ conversationId: siblingActive });
      assert.equal(sibRes.hasData, true);
      assert.deepEqual(sibRes.compactionGuide, {
        observedCompactTokens: 280_000,
        sampleCount: 1,
        heavyAt: 210_000,
        heavyBasis: 'learned',
        scanState: 'ready',
      });

      const blockedRes = svcMulti.handleContext({ conversationId: restrictedConv });
      assert.equal(blockedRes.hasData, false);
      assert.equal(blockedRes.reason, 'unreadable');
      assert.equal(blockedRes.errorCode, 'EACCES');
      assert.equal(blockedRes.compactionGuide, null);
    }

    // 2. 'scanning' -> 'ready' ETag invalidation with 0 observations + markHelpers eviction + live exclusions
    const appData = join(dir, 'main-app');
    const parentId = 'ffffffff-1111-1111-1111-000000000001';
    const orphanHelperId = 'ffffffff-1111-1111-1111-000000000002';
    const liveBrowserId = 'ffffffff-1111-1111-1111-000000000003';
    const liveSwitchId = 'ffffffff-1111-1111-1111-000000000004';

    // Service A: 0 observations -> verify 'scanning' -> 'ready' still invalidates ETag!
    const zeroObsRoot = join(dir, 'zero-obs-app');
    const zeroChatId = 'ffffffff-2222-2222-2222-000000000001';
    writeConv(zeroObsRoot, zeroChatId, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    const svcZeroObs = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [zeroObsRoot],
      getTitle: () => 'Zero Obs',
    });
    const snapZeroScan = svcZeroObs.handleContext({ conversationId: zeroChatId });
    assert.equal(snapZeroScan.compactionGuide.scanState, 'scanning');
    assert.equal(snapZeroScan.compactionGuide.sampleCount, 0);
    await svcZeroObs.whenScanReady();
    const snapZeroReady = svcZeroObs.handleContext({
      conversationId: zeroChatId,
      etag: snapZeroScan.etag,
    });
    assert.equal(snapZeroReady.unchanged, undefined);
    assert.notEqual(snapZeroReady.etag, snapZeroScan.etag);
    assert.equal(snapZeroReady.compactionGuide.scanState, 'ready');
    assert.equal(snapZeroReady.compactionGuide.sampleCount, 0);

    // Service B: Transcript-only invoke_subagent helper (no .system_generated/*.json) is evicted by markHelpers on parent poll
    writeConv(appData, orphanHelperId, [
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 185_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 45_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    writeConv(appData, parentId, [
      {
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 10_000,
        cache_read_tokens: 0,
        output_tokens: 50,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Orphan Worker' } }],
      },
      {
        type: 'GENERIC',
        source: 'MODEL',
        content: `Created the following subagent:\n{"conversationId":"${orphanHelperId}"}`,
      },
    ]);

    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => 'Eviction & Live Exclusions',
    });
    await svc.whenScanReady();

    // Parent poll discovers orphanHelperId via invoke_subagent and evicts its observation via markHelpers()
    const parentSnap = svc.handleContext({ conversationId: parentId });
    assert.equal(parentSnap.subagents.count, 1);
    assert.equal(parentSnap.compactionGuide.sampleCount, 0);
    assert.equal(parentSnap.compactionGuide.observedCompactTokens, null);

    // Live isBrowserHelper exclusion after an intermediate step
    const browserPath = writeConv(appData, liveBrowserId, [
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 180_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    const live1 = svc.handleContext({ conversationId: liveBrowserId });
    assert.equal(live1.compactionGuide.sampleCount, 1);
    assert.equal(live1.compactionGuide.observedCompactTokens, 180_000);

    // Intermediate normal step keeps sampleCount = 1
    appendFileSync(
      browserPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 50_000,
        cache_read_tokens: 0,
        output_tokens: 50,
      }) + '\n'
    );
    const live2 = svc.handleContext({ conversationId: liveBrowserId, etag: live1.etag });
    assert.equal(live2.compactionGuide.sampleCount, 1);

    // Trailing Browser Session Checkpoint flips isBrowserHelper = true and evicts liveBrowserId
    appendFileSync(
      browserPath,
      JSON.stringify({
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        content: '# Browser Session Checkpoint\nSnapshot',
      }) + '\n'
    );
    const live3 = svc.handleContext({ conversationId: liveBrowserId, etag: live2.etag });
    assert.notEqual(live3.etag, live2.etag);
    assert.equal(live3.isBrowserHelper, undefined);
    assert.equal(live3.compactionGuide.sampleCount, 0);
    assert.equal(live3.compactionGuide.observedCompactTokens, null);

    // Live mid-chat model-switch drop exclusion through parser.mjs -> service.mjs
    writeConv(appData, liveSwitchId, [
      { type: 'PLANNER_RESPONSE', model: 'gpt-5-codex', input_tokens: 220_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    const switchSnap = svc.handleContext({ conversationId: liveSwitchId });
    assert.equal(switchSnap.compactionGuide.sampleCount, 0);
    assert.equal(switchSnap.compactionGuide.observedCompactTokens, null);

    // 3. sampleCount-only ETag invalidation with unchanged median ([300k, 320k] -> add 310k -> median stays 310k, sampleCount 2 -> 3)
    const sampleRoot = join(dir, 'sample-count-app');
    const s1 = '12340000-0000-0000-0000-000000000001';
    const s2 = '12340000-0000-0000-0000-000000000002';
    const chatA = '12340000-0000-0000-0000-000000000003';
    const chatB = '12340000-0000-0000-0000-000000000004';

    writeConv(sampleRoot, s1, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 300_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 60_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    writeConv(sampleRoot, s2, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 320_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 60_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    writeConv(sampleRoot, chatA, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 90_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    const chatBPath = writeConv(sampleRoot, chatB, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 310_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);

    const svcCount = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [sampleRoot],
      getTitle: () => 'Sample Count ETag',
    });
    await svcCount.whenScanReady();

    const snapA1 = svcCount.handleContext({ conversationId: chatA });
    assert.equal(snapA1.compactionGuide.observedCompactTokens, 310_000);
    assert.equal(snapA1.compactionGuide.sampleCount, 2);

    // Chat B compacts at 310k -> median remains 310k, sampleCount bumps 2 -> 3
    appendFileSync(
      chatBPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 60_000,
        cache_read_tokens: 0,
        output_tokens: 50,
      }) + '\n'
    );
    const snapB = svcCount.handleContext({ conversationId: chatB });
    assert.equal(snapB.compactionGuide.observedCompactTokens, 310_000);
    assert.equal(snapB.compactionGuide.sampleCount, 3);

    // Re-poll unchanged chat A with snapA1.etag -> must invalidate ETag and return sampleCount: 3
    const snapA2 = svcCount.handleContext({ conversationId: chatA, etag: snapA1.etag });
    assert.equal(snapA2.unchanged, undefined);
    assert.notEqual(snapA2.etag, snapA1.etag);
    assert.equal(snapA2.compactionGuide.observedCompactTokens, 310_000);
    assert.equal(snapA2.compactionGuide.sampleCount, 3);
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

test('handleContext invalidates ETag for pendingCompaction checkpoints and preserves privacy/precedence', async () => {
  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    const convId = '56780000-0000-0000-0000-000000000001';
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, 'transcript.jsonl');
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        model: 'gemini-4-neon-high',
        input_tokens: 10_000,
        cache_read_tokens: 470_000,
        output_tokens: 200,
      }) + '\n'
    );

    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => 'Pending Compaction ETag',
    });
    await svc.whenScanReady();

    const snap1 = svc.handleContext({ conversationId: convId });
    assert.equal(snap1.pendingCompaction, null);
    assert.equal(snap1.compactionEvents, undefined);
    assert.equal(snap1.isBrowserHelper, undefined);

    // Steady poll returns unchanged: true
    assert.deepEqual(svc.handleContext({ conversationId: convId, etag: snap1.etag }), {
      unchanged: true,
      etag: snap1.etag,
    });

    // Append compaction CHECKPOINT quoting a browser checkpoint heading -> invalidates ETag, exposes pendingCompaction
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        created_at: '2026-12-04T09:10:00Z',
        input_tokens: 5_000,
        cache_read_tokens: 495_000,
        output_tokens: 5_500,
        content: '# Resuming from a compaction\n\nQuoted:\n# Browser Session Checkpoint',
      }) + '\n'
    );
    const snap2 = svc.handleContext({ conversationId: convId, etag: snap1.etag });
    assert.equal(snap2.unchanged, undefined);
    assert.notEqual(snap2.etag, snap1.etag);
    assert.equal(snap2.compactionEvents, undefined);
    assert.equal(snap2.isBrowserHelper, undefined);
    assert.deepEqual(snap2.pendingCompaction, {
      createdAt: '2026-12-04T09:10:00Z',
      preTokens: 500_000,
      summaryTokens: 5_500,
      manualCompact: false,
    });

    // Next PLANNER_RESPONSE invalidates ETag, clears pendingCompaction, and learns 500k (from checkpoint preTokens)
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 3,
        model: 'gemini-4-neon-high',
        input_tokens: 35_000,
        cache_read_tokens: 0,
        output_tokens: 200,
      }) + '\n'
    );
    const snap3 = svc.handleContext({ conversationId: convId, etag: snap2.etag });
    assert.equal(snap3.unchanged, undefined);
    assert.notEqual(snap3.etag, snap2.etag);
    assert.equal(snap3.pendingCompaction, null);
    assert.equal(snap3.compactionEvents, undefined);
    assert.equal(snap3.compactionGuide.sampleCount, 1);
    assert.equal(snap3.compactionGuide.observedCompactTokens, 500_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service exposes STATIC_ROUTES /updater-ui.js, folds update state into ETag across empty/active chats, and handles update API routes', async () => {
  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    const pluginRoot = join(dir, 'plugin');
    const convId = '99999999-9999-9999-9999-999999999999';
    mkdirSync(join(appData, 'brain'), { recursive: true });
    mkdirSync(join(pluginRoot, 'sidecars', 'monitor'), { recursive: true });
    writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'context-monitor', version: '1.3.0' }));

    // Default service leaves updater disabled/inert
    const inertSvc = createMonitorService({
      baseDir: MONITOR_DIR,
      appDataDirs: [appData],
      getTitle: () => '',
    });
    assert.ok(Object.hasOwn(STATIC_ROUTES, '/updater-ui.js'));
    const updaterAsset = inertSvc.handleStatic('/updater-ui.js');
    assert.equal(updaterAsset.contentType, 'application/javascript; charset=utf-8');
    assert.deepEqual(updaterAsset.headers, NO_CACHE);
    assert.ok(updaterAsset.body.includes('__ContextMonitorUpdater'));
    assert.equal(inertSvc.handleContext({ conversationId: convId }).update, null);
    assert.equal(inertSvc.handleUpdateStatus().state, 'idle');
    assert.equal(inertSvc.handleUpdateApply().ok, false);
    assert.equal(inertSvc.handleUpdateDismiss({ version: '1.4.0' }).ok, false);

    // Enabled service attaches update state on no_conversation, waiting_for_transcript, unreadable, and hasData, and invalidates ETag on update changes
    let releaseReady = false;
    const svc = createMonitorService({
      baseDir: MONITOR_DIR,
      pluginRoot,
      pluginVersion: '1.3.0',
      updaterStateDir: join(dir, 'sidecar_data'),
      appDataDirs: [appData],
      getTitle: () => 'Update Chat',
      autoStartUpdater: false,
      updateFetch: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        async json() {
          if (!releaseReady) {
            return { tag_name: 'v1.3.0', draft: false, prerelease: false, assets: [] };
          }
          return {
            tag_name: 'v1.4.0',
            draft: false,
            prerelease: false,
            html_url: 'https://github.com/RazvanBugoi/antigravity-context-monitor/releases/tag/v1.4.0',
            body: 'Calm update',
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
      }),
    });

    try {
      // No conversation still includes update snapshot
      const noConv = svc.handleContext({});
      assert.equal(noConv.reason, 'no_conversation');
      assert.equal(noConv.update.state, 'idle');

      // Empty/waiting chat caches ETag then invalidates when update becomes available
      const wait1 = svc.handleContext({ conversationId: convId });
      assert.equal(wait1.reason, 'waiting_for_transcript');
      assert.equal(wait1.update.state, 'idle');
      assert.deepEqual(svc.handleContext({ conversationId: convId, etag: wait1.etag }), {
        unchanged: true,
        etag: wait1.etag,
      });

      releaseReady = true;
      await svc.updater.checkNow();

      const wait2 = svc.handleContext({ conversationId: convId, etag: wait1.etag });
      assert.equal(wait2.unchanged, undefined);
      assert.notEqual(wait2.etag, wait1.etag);
      assert.equal(wait2.update.state, 'available');
      assert.equal(wait2.update.latestVersion, '1.4.0');

      // Dismissing version invalidates ETag immediately
      const dismissed = svc.handleUpdateDismiss({ version: '1.4.0' });
      assert.equal(dismissed.ok, true);
      assert.equal(dismissed.update.dismissed, true);

      const wait3 = svc.handleContext({ conversationId: convId, etag: wait2.etag });
      assert.equal(wait3.unchanged, undefined);
      assert.notEqual(wait3.etag, wait2.etag);
      assert.equal(wait3.update.dismissed, true);
    } finally {
      svc.destroy();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
