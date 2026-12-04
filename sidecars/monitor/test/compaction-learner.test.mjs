import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeCompactionGuide,
  computeMedian,
  createCompactionLearner,
  isBrowserCheckpointRecord,
  isCompactionCheckpointRecord,
  isGenuineAutoCompaction,
  isManualCompactInput,
  normalizeCompactionModelKey,
  scanTranscriptForCompactions,
} from '../compaction-learner.mjs';

const CAN_TEST_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0;

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'cm-learner-test-'));
}

function writeTranscript(appData, convId, records, mtimeMs = null) {
  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, 'transcript.jsonl');
  writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  if (mtimeMs !== null) {
    const t = new Date(mtimeMs);
    utimesSync(filePath, t, t);
  }
  return filePath;
}

test('computeMedian and computeCompactionGuide handle odd/even medians, starter caps, and freezing', () => {
  assert.equal(computeMedian([]), null);
  assert.equal(computeMedian(['invalid']), null);
  assert.equal(computeMedian([250_000]), 250_000);
  assert.equal(computeMedian([345_000, 310_000, 320_000]), 320_000);
  assert.equal(computeMedian([300_000, 320_001]), 310_001);

  const capped200k = computeCompactionGuide({
    observedCompactTokens: null,
    sampleCount: 0,
    contextWindow: 200_000,
    scanState: 'scanning',
  });
  assert.equal(Object.isFrozen(capped200k), true);
  assert.deepEqual(capped200k, {
    observedCompactTokens: null,
    sampleCount: 0,
    heavyAt: 140_000,
    heavyBasis: 'starter_capped',
    scanState: 'scanning',
  });

  const starter512k = computeCompactionGuide({
    observedCompactTokens: null,
    sampleCount: 0,
    contextWindow: 512_000,
    scanState: 'ready',
  });
  assert.deepEqual(starter512k, {
    observedCompactTokens: null,
    sampleCount: 0,
    heavyAt: 358_400,
    heavyBasis: 'starter_capped',
    scanState: 'ready',
  });

  const starter1M = computeCompactionGuide({
    observedCompactTokens: null,
    sampleCount: 0,
    contextWindow: 1_000_000,
    scanState: 'ready',
  });
  assert.deepEqual(starter1M, {
    observedCompactTokens: null,
    sampleCount: 0,
    heavyAt: 360_000,
    heavyBasis: 'starter_default',
    scanState: 'ready',
  });

  const missingWin = computeCompactionGuide({
    observedCompactTokens: null,
    sampleCount: 0,
    contextWindow: 0,
    scanState: 'error',
  });
  assert.deepEqual(missingWin, {
    observedCompactTokens: null,
    sampleCount: 0,
    heavyAt: 360_000,
    heavyBasis: 'starter_default',
    scanState: 'error',
  });

  const learned = computeCompactionGuide({
    observedCompactTokens: 320_000,
    sampleCount: 3,
    contextWindow: 1_000_000,
    scanState: 'ready',
  });
  assert.equal(Object.isFrozen(learned), true);
  assert.deepEqual(learned, {
    observedCompactTokens: 320_000,
    sampleCount: 3,
    heavyAt: 240_000,
    heavyBasis: 'learned',
    scanState: 'ready',
  });
});

test('isManualCompactInput, isBrowserCheckpointRecord, and isGenuineAutoCompaction classify records strictly', () => {
  assert.equal(isManualCompactInput({ type: 'USER_INPUT', content: '/compact' }), true);
  assert.equal(
    isManualCompactInput({ type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' }),
    true
  );
  assert.equal(
    isManualCompactInput({ type: 'USER_INPUT', content: '<USER_REQUEST>/compact</USER_REQUEST>' }),
    true
  );
  assert.equal(
    isManualCompactInput({ type: 'USER_INPUT', content: '/compact keep focus on tests' }),
    true
  );
  assert.equal(
    isManualCompactInput({
      type: 'USER_INPUT',
      content: '/compact is a [Slash Command] for summarizing context.',
    }),
    true
  );
  assert.equal(isManualCompactInput({ type: 'USER_INPUT', command: '/compact' }), true);
  assert.equal(isManualCompactInput({ type: 'USER_INPUT', slash_command: '/compact' }), true);

  assert.equal(
    isManualCompactInput({ type: 'USER_INPUT', content: 'Please explain /compact behavior' }),
    false
  );
  assert.equal(isManualCompactInput({ type: 'USER_INPUT', content: '/compaction details' }), false);
  assert.equal(isManualCompactInput({ type: 'PLANNER_RESPONSE', content: '/compact' }), false);

  assert.equal(
    isBrowserCheckpointRecord({ type: 'CHECKPOINT', content: '# Browser Session Checkpoint\nState' }),
    true
  );
  assert.equal(
    isBrowserCheckpointRecord({ type: 'CHECKPOINT', content: '# Resuming from a compaction' }),
    false
  );
  assert.equal(
    isBrowserCheckpointRecord({ type: 'PLANNER_RESPONSE', content: 'Browser Session Checkpoint' }),
    false
  );

  assert.equal(
    isGenuineAutoCompaction({
      preTokens: 220_000,
      postTokens: 60_000,
      prevModel: 'Claude-Sonnet-4-5 ',
      model: ' claude-sonnet-4-5',
      modelSwitched: false,
      manualCompact: false,
      browserCheckpoint: false,
    }),
    true
  );
  assert.equal(
    isGenuineAutoCompaction({
      preTokens: 14_000,
      postTokens: 4_000,
      prevModel: 'claude-sonnet-4-5',
      model: 'claude-sonnet-4-5',
    }),
    false
  );
  assert.equal(
    isGenuineAutoCompaction({
      preTokens: 200_000,
      postTokens: 0,
      prevModel: 'claude-sonnet-4-5',
      model: 'claude-sonnet-4-5',
    }),
    false
  );
  assert.equal(
    isGenuineAutoCompaction({
      preTokens: 200_000,
      postTokens: 150_000,
      prevModel: 'claude-sonnet-4-5',
      model: 'claude-sonnet-4-5',
    }),
    false
  );
  assert.equal(
    isGenuineAutoCompaction({
      preTokens: 200_000,
      postTokens: 40_000,
      prevModel: 'claude-sonnet-4-5',
      model: 'gemini-4-neon-high',
      modelSwitched: true,
    }),
    false
  );
  assert.equal(
    isGenuineAutoCompaction({
      preTokens: 200_000,
      postTokens: 40_000,
      prevModel: 'claude-sonnet-4-5',
      model: 'claude-sonnet-4-5',
      manualCompact: true,
    }),
    false
  );
  assert.equal(
    isGenuineAutoCompaction({
      preTokens: 200_000,
      postTokens: 40_000,
      prevModel: 'claude-sonnet-4-5',
      model: 'claude-sonnet-4-5',
      browserCheckpoint: true,
    }),
    false
  );
});

test('scanTranscriptForCompactions chunks UTF-8 cleanly and filters /compact, switches, and browser checkpoints', async () => {
  const dir = makeTempDir();
  try {
    const normalPath = join(dir, 'normal.jsonl');
    const lines = [
      JSON.stringify({ type: 'USER_INPUT', content: '🚀'.repeat(40) + ' start' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 100_000,
        cache_read_tokens: 220_000,
        output_tokens: 200,
      }),
      // Manual /compact -> must be excluded
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 10_000,
        cache_read_tokens: 50_000,
        output_tokens: 100,
      }),
      // Climb again and genuine auto-compact
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 10_000,
        cache_read_tokens: 330_000,
        output_tokens: 150,
      }),
      '{corrupt json line should be skipped silently',
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 5_000,
        cache_read_tokens: 75_000,
        output_tokens: 100,
      }),
      // Mid-chat model switch drop -> must be excluded
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 5_000,
        cache_read_tokens: 15_000,
        output_tokens: 100,
      }),
    ];
    writeFileSync(normalPath, lines.join('\n') + '\n');

    const res = await scanTranscriptForCompactions(normalPath, { chunkBytes: 47 });
    assert.equal(res.isBrowserHelper, false);
    assert.equal(res.events.length, 3);
    assert.equal(res.genuineEvents.length, 1);
    assert.equal(res.genuineEvents[0].preTokens, 340_000);
    assert.equal(res.genuineEvents[0].model, 'gemini-4-neon-high');

    // Transcript with Browser Session Checkpoint anywhere excludes all events in that transcript
    const browserPath = join(dir, 'browser.jsonl');
    writeFileSync(
      browserPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 200_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 30_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
        JSON.stringify({
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          content: '# Browser Session Checkpoint\nSnapshot',
        }),
      ].join('\n') + '\n'
    );
    const browserRes = await scanTranscriptForCompactions(browserPath);
    assert.equal(browserRes.isBrowserHelper, true);
    assert.deepEqual(browserRes.genuineEvents, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createCompactionLearner scans asynchronously read-only, computes per-chat medians, excludes helpers, and skips unreadable peers', async () => {
  const dir = makeTempDir();
  const protectedPaths = [];
  try {
    const appData = join(dir, 'antigravity');
    const c1 = '10000000-0000-0000-0000-000000000001';
    const c2 = '10000000-0000-0000-0000-000000000002';
    const c3 = '10000000-0000-0000-0000-000000000003';
    const helperSub = '20000000-0000-0000-0000-000000000001';
    const helperSwarm = '20000000-0000-0000-0000-000000000002';
    const browserChat = '30000000-0000-0000-0000-000000000001';
    const badFileChat = '40000000-0000-0000-0000-000000000001';
    const badDirChat = '40000000-0000-0000-0000-000000000002';

    // c1: 3 genuine auto-compactions -> collapse to chat median 310_000 (not 3 separate samples!)
    const p1 = writeTranscript(appData, c1, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 300_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 80_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 310_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 90_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 390_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 95_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    const origContent = readFileSync(p1, 'utf8');
    const origMtime = statSync(p1).mtimeMs;

    // c2: 1 genuine auto-compaction at 320_000
    writeTranscript(appData, c2, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 320_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 70_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);

    // c3: 1 genuine auto-compaction at 345_000 -> overall median across [310k, 320k, 345k] = 320k
    writeTranscript(appData, c3, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 345_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 75_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);

    // Registered helper chats must be excluded even if they compacted on a different or same model
    writeTranscript(appData, helperSub, [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 180_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 20_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    writeTranscript(appData, helperSwarm, [
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 170_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 30_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    const c1SubDir = join(appData, 'brain', c1, '.system_generated', 'subagents');
    mkdirSync(c1SubDir, { recursive: true });
    writeFileSync(join(c1SubDir, `${helperSub}.json`), JSON.stringify({ role: 'Sub' }));
    writeFileSync(
      join(appData, 'brain', c1, '.system_generated', 'swarm.json'),
      JSON.stringify({ workers: [{ workerConversationId: helperSwarm, name: 'Swarm' }] })
    );

    // Browser checkpoint chat -> excluded
    writeTranscript(appData, browserChat, [
      { type: 'CHECKPOINT', content: '# Browser Session Checkpoint' },
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 165_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 25_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);

    // Unreadable peer logs (EISDIR and chmod 000) -> skipped silently
    mkdirSync(join(appData, 'brain', badDirChat, '.system_generated', 'logs', 'transcript.jsonl'), {
      recursive: true,
    });
    if (CAN_TEST_CHMOD) {
      const badFile = writeTranscript(appData, badFileChat, [
        { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 180_000, cache_read_tokens: 0, output_tokens: 50 },
        { type: 'PLANNER_RESPONSE', model: 'claude-sonnet-4-5', input_tokens: 30_000, cache_read_tokens: 0, output_tokens: 50 },
      ]);
      chmodSync(badFile, 0o000);
      protectedPaths.push([badFile, 0o644]);
    }

    const learner = createCompactionLearner({ appDataDirs: [appData] });
    // Non-blocking: synchronous initial state is 'scanning'
    assert.equal(learner.getScanState(), 'scanning');
    assert.deepEqual(learner.getGuide('gemini-4-neon-high', 1_000_000), {
      observedCompactTokens: null,
      sampleCount: 0,
      heavyAt: 360_000,
      heavyBasis: 'starter_default',
      scanState: 'scanning',
    });

    await learner.whenReady();
    assert.equal(learner.getScanState(), 'ready');

    // Read-only check: file bytes & mtime untouched
    assert.equal(readFileSync(p1, 'utf8'), origContent);
    assert.equal(statSync(p1).mtimeMs, origMtime);

    // Gemini learned from 3 non-helper chats -> median 320k, heavyAt 240k
    assert.deepEqual(learner.getGuide('gemini-4-neon-high', 1_000_000), {
      observedCompactTokens: 320_000,
      sampleCount: 3,
      heavyAt: 240_000,
      heavyBasis: 'learned',
      scanState: 'ready',
    });

    // Claude had only helper/browser/unreadable chats -> stays unlearned with starter_capped 140k
    assert.deepEqual(learner.getGuide('claude-sonnet-4-5', 200_000), {
      observedCompactTokens: null,
      sampleCount: 0,
      heavyAt: 140_000,
      heavyBasis: 'starter_capped',
      scanState: 'ready',
    });

    // Live promotion: 0 -> 1 on claude-sonnet-4-5, then idempotent re-record, then N -> N+1
    const liveChatA = '50000000-0000-0000-0000-000000000001';
    const liveChatB = '50000000-0000-0000-0000-000000000002';
    const liveEventsA = [
      {
        prevModel: 'claude-sonnet-4-5',
        model: 'claude-sonnet-4-5',
        modelSwitched: false,
        preTokens: 168_000,
        postTokens: 35_000,
        manualCompact: false,
        browserCheckpoint: false,
      },
    ];
    learner.recordLiveTranscript(liveChatA, liveEventsA);
    learner.recordLiveTranscript(liveChatA, liveEventsA); // idempotent
    assert.deepEqual(learner.getGuide('claude-sonnet-4-5', 200_000), {
      observedCompactTokens: 168_000,
      sampleCount: 1,
      heavyAt: 126_000,
      heavyBasis: 'learned',
      scanState: 'ready',
    });

    learner.recordLiveTranscript(liveChatB, [
      {
        prevModel: 'claude-sonnet-4-5',
        model: 'claude-sonnet-4-5',
        modelSwitched: false,
        preTokens: 174_001,
        postTokens: 40_000,
        manualCompact: false,
        browserCheckpoint: false,
      },
    ]);
    assert.deepEqual(learner.getGuide('claude-sonnet-4-5', 200_000), {
      observedCompactTokens: 171_001, // Math.round((168_000 + 174_001) / 2)
      sampleCount: 2,
      heavyAt: 128_251, // Math.round(171_001 * 0.75)
      heavyBasis: 'learned',
      scanState: 'ready',
    });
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

test('createCompactionLearner enforces maxFiles, maxFileBytes, maxTotalBytes, and maxBrainDirs caps', async () => {
  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    const baseTime = Date.now() - 100_000;

    // 1. maxFiles: 3 valid transcripts with distinct mtimes; maxFiles: 2 reads only the 2 newest
    const oldest = '60000000-0000-0000-0000-000000000001';
    const mid = '60000000-0000-0000-0000-000000000002';
    const newest = '60000000-0000-0000-0000-000000000003';
    writeTranscript(
      appData,
      oldest,
      [
        { type: 'PLANNER_RESPONSE', model: 'model-old-only', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 10 },
        { type: 'PLANNER_RESPONSE', model: 'model-old-only', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 10 },
      ],
      baseTime + 1_000
    );
    writeTranscript(
      appData,
      mid,
      [
        { type: 'PLANNER_RESPONSE', model: 'model-cap', input_tokens: 200_000, cache_read_tokens: 0, output_tokens: 10 },
        { type: 'PLANNER_RESPONSE', model: 'model-cap', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 10 },
      ],
      baseTime + 2_000
    );
    writeTranscript(
      appData,
      newest,
      [
        { type: 'PLANNER_RESPONSE', model: 'model-cap', input_tokens: 220_000, cache_read_tokens: 0, output_tokens: 10 },
        { type: 'PLANNER_RESPONSE', model: 'model-cap', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 10 },
      ],
      baseTime + 3_000
    );

    const cappedFilesLearner = createCompactionLearner({
      appDataDirs: [appData],
      maxFiles: 2,
    });
    await cappedFilesLearner.whenReady();
    assert.equal(cappedFilesLearner.getGuide('model-cap', 1_000_000).sampleCount, 2);
    assert.equal(cappedFilesLearner.getGuide('model-old-only', 1_000_000).sampleCount, 0);

    // 2. maxFileBytes skips oversized transcript even when newest
    const oversized = '60000000-0000-0000-0000-000000000004';
    writeTranscript(
      appData,
      oversized,
      [
        { type: 'PLANNER_RESPONSE', model: 'model-oversized', input_tokens: 300_000, cache_read_tokens: 0, output_tokens: 10, padding: 'x'.repeat(2000) },
        { type: 'PLANNER_RESPONSE', model: 'model-oversized', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 10 },
      ],
      baseTime + 4_000
    );
    const maxFileBytesLearner = createCompactionLearner({
      appDataDirs: [appData],
      maxFiles: 10,
      maxFileBytes: 600,
    });
    await maxFileBytesLearner.whenReady();
    assert.equal(maxFileBytesLearner.getGuide('model-oversized', 1_000_000).sampleCount, 0);
    assert.equal(maxFileBytesLearner.getGuide('model-cap', 1_000_000).sampleCount, 2);

    // 3. maxTotalBytes stops reading after byte budget
    const maxTotalLearner = createCompactionLearner({
      appDataDirs: [appData],
      maxFiles: 10,
      maxFileBytes: 1_000,
      maxTotalBytes: 250,
    });
    await maxTotalLearner.whenReady();
    assert.equal(maxTotalLearner.getGuide('model-cap', 1_000_000).sampleCount, 1);

    // 4. maxBrainDirs caps total enumerated brain directories
    let statCount = 0;
    const realStat = (await import('node:fs/promises')).stat;
    const maxBrainLearner = createCompactionLearner({
      appDataDirs: [appData],
      maxBrainDirs: 2,
      fsPromises: {
        stat: async (p) => {
          statCount += 1;
          return realStat(p);
        },
      },
    });
    await maxBrainLearner.whenReady();
    assert.ok(statCount <= 2, `Expected <= 2 brain dirs statted, got ${statCount}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createCompactionLearner transitions to scanState error with starter fallback on fatal scan error', async () => {
  const learner = createCompactionLearner({
    appDataDirs: () => {
      throw new Error('Fatal discovery failure');
    },
  });

  assert.equal(learner.getScanState(), 'scanning');
  await learner.whenReady();
  assert.equal(learner.getScanState(), 'error');
  assert.deepEqual(learner.getGuide('claude-sonnet-4-5', 200_000), {
    observedCompactTokens: null,
    sampleCount: 0,
    heavyAt: 140_000,
    heavyBasis: 'starter_capped',
    scanState: 'error',
  });
});

test('computeMedian rejects non-numeric falsy/collection inputs and computeCompactionGuide validates post-round > 0', () => {
  assert.equal(computeMedian([null, '', false, [], 300_000, 320_000]), 310_000);
  assert.equal(computeMedian([null, undefined, '', '   ', false, true, [], {}, NaN, Infinity]), null);
  assert.equal(computeMedian(['300000', ' 320000 ']), 310_000);
  assert.equal(computeMedian([0]), 0);

  // Sub-0.5 rounds to 0 -> resolves to null / sampleCount 0
  assert.deepEqual(
    computeCompactionGuide({
      observedCompactTokens: 0.4,
      sampleCount: 1,
      contextWindow: 1_000_000,
      scanState: 'ready',
    }),
    {
      observedCompactTokens: null,
      sampleCount: 0,
      heavyAt: 360_000,
      heavyBasis: 'starter_default',
      scanState: 'ready',
    }
  );

  // Falsy, boolean, and array values must never coerce to 0 or 1
  for (const badObserved of [null, undefined, '', '  ', false, true, [], [300_000], {}]) {
    assert.deepEqual(
      computeCompactionGuide({
        observedCompactTokens: badObserved,
        sampleCount: 2,
        contextWindow: 200_000,
        scanState: 'ready',
      }),
      {
        observedCompactTokens: null,
        sampleCount: 0,
        heavyAt: 140_000,
        heavyBasis: 'starter_capped',
        scanState: 'ready',
      }
    );
  }

  assert.deepEqual(
    computeCompactionGuide({
      observedCompactTokens: 300_000,
      sampleCount: true,
      contextWindow: false,
      scanState: 'ready',
    }),
    {
      observedCompactTokens: null,
      sampleCount: 0,
      heavyAt: 360_000,
      heavyBasis: 'starter_default',
      scanState: 'ready',
    }
  );
});

test('normalizeCompactionModelKey pools thinking-effort variants while isolating distinct models and -1m variants', async () => {
  assert.equal(normalizeCompactionModelKey('gemini-4-neon-high'), 'gemini-4-neon');
  assert.equal(normalizeCompactionModelKey('gemini-4-neon-xhigh'), 'gemini-4-neon');
  assert.equal(normalizeCompactionModelKey('gemini-4-neon-medium'), 'gemini-4-neon');
  assert.equal(normalizeCompactionModelKey('gemini-4-hydrogen-tiered-high'), 'gemini-4-hydrogen');
  assert.equal(normalizeCompactionModelKey('gemini-4-neon-1m'), 'gemini-4-neon-1m');
  assert.equal(normalizeCompactionModelKey('gemini-4-neon-high-1m'), 'gemini-4-neon-1m');
  assert.equal(normalizeCompactionModelKey('gemini-4-neon-tiered-high-1m'), 'gemini-4-neon-1m');
  assert.equal(normalizeCompactionModelKey('gemini-4-neon-1m-xhigh'), 'gemini-4-neon-1m');
  assert.equal(normalizeCompactionModelKey('claude-opus-4-6-thinking'), 'claude-opus-4-6-thinking');
  assert.equal(normalizeCompactionModelKey('claude-opus-4-6-high-thinking'), 'claude-opus-4-6-thinking');
  assert.equal(normalizeCompactionModelKey('claude-opus-4-6-high-thinking-1m'), 'claude-opus-4-6-thinking-1m');
  assert.equal(
    isCompactionCheckpointRecord({ type: 'CHECKPOINT', content: '# Resuming from a compaction\nSummary' }),
    true
  );

  // Same-base-model effort change counts as genuine; cross-model switch does not
  assert.equal(
    isGenuineAutoCompaction({
      preTokens: 500_000,
      postTokens: 30_000,
      prevModel: 'gemini-4-neon-high',
      model: 'gemini-4-neon-xhigh',
      modelSwitched: true,
    }),
    true
  );
  assert.equal(
    isGenuineAutoCompaction({
      preTokens: 500_000,
      postTokens: 30_000,
      prevModel: 'gemini-4-neon-high',
      model: 'gemini-4-hydrogen-xhigh',
      modelSwitched: true,
    }),
    false
  );

  const dir = makeTempDir();
  try {
    const appData = join(dir, 'antigravity');
    writeTranscript(appData, '90000000-0000-0000-0000-000000000001', [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 490_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'CHECKPOINT', content: '# Resuming from a compaction\nSummary', input_tokens: 490_000, cache_read_tokens: 0, output_tokens: 5000 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 30_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    writeTranscript(appData, '90000000-0000-0000-0000-000000000002', [
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 510_000, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 32_000, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    const learner = createCompactionLearner({ appDataDirs: [appData] });
    await learner.whenReady();

    // Effort tiers pool together: querying neon-medium sees median 500k from neon-high + neon-xhigh
    assert.deepEqual(learner.getGuide('gemini-4-neon-medium', 512_000), {
      observedCompactTokens: 500_000,
      sampleCount: 2,
      heavyAt: 375_000,
      heavyBasis: 'learned',
      scanState: 'ready',
    });
    // Distinct 1M variant stays unlearned
    assert.equal(learner.getGuide('gemini-4-neon-1m', 1_000_000).sampleCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanTranscriptForCompactions excludes prefix-truncated reads and preserves state across zero-context output-only steps', async () => {
  const dir = makeTempDir();
  try {
    // 1. Full vs prefix-truncated read with trailing Browser Session Checkpoint
    const prefixPath = join(dir, 'prefix.jsonl');
    const firstPart = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 300_000,
        cache_read_tokens: 0,
        output_tokens: 50,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 60_000,
        cache_read_tokens: 0,
        output_tokens: 50,
      }),
    ].join('\n') + '\n';
    const trailingCheckpoint =
      JSON.stringify({
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        content: '# Browser Session Checkpoint\nSnapshot',
      }) + '\n';
    writeFileSync(prefixPath, firstPart + trailingCheckpoint);

    const truncatedRes = await scanTranscriptForCompactions(prefixPath, {
      maxReadBytes: Buffer.byteLength(firstPart, 'utf8'),
    });
    assert.equal(truncatedRes.truncated, true);
    assert.equal(truncatedRes.events.length, 1);
    assert.deepEqual(truncatedRes.genuineEvents, []);

    const fullPath = join(dir, 'full.jsonl');
    writeFileSync(fullPath, firstPart);
    const fullRes = await scanTranscriptForCompactions(fullPath);
    assert.equal(fullRes.truncated, false);
    assert.equal(fullRes.genuineEvents.length, 1);

    // 2. Zero-context output-only steps preserve prevTotalContext and pendingManualCompact
    const outputOnlyAuto = join(dir, 'output-only-auto.jsonl');
    writeFileSync(
      outputOnlyAuto,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 200_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 150,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 40_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
      ].join('\n') + '\n'
    );
    const autoRes = await scanTranscriptForCompactions(outputOnlyAuto);
    assert.equal(autoRes.truncated, false);
    assert.equal(autoRes.genuineEvents.length, 1);
    assert.equal(autoRes.genuineEvents[0].preTokens, 200_000);
    assert.equal(autoRes.genuineEvents[0].postTokens, 40_000);

    const outputOnlyManual = join(dir, 'output-only-manual.jsonl');
    writeFileSync(
      outputOnlyManual,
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
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 150,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 40_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
      ].join('\n') + '\n'
    );
    const manualRes = await scanTranscriptForCompactions(outputOnlyManual);
    assert.equal(manualRes.truncated, false);
    assert.equal(manualRes.events.length, 1);
    assert.equal(manualRes.events[0].manualCompact, true);
    assert.deepEqual(manualRes.genuineEvents, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runStartupScan skips EACCES/EPERM brain roots, ignores prefix-truncated maxTotalBytes files, and errors on EIO', async () => {
  const dir = makeTempDir();
  const protectedPaths = [];
  try {
    const eaccesRoot = join(dir, 'root-eacces');
    const epermRoot = join(dir, 'root-eperm');
    const healthyRoot = join(dir, 'root-healthy');
    const baseTime = Date.now() - 50_000;

    mkdirSync(join(eaccesRoot, 'brain'), { recursive: true });
    mkdirSync(join(epermRoot, 'brain'), { recursive: true });

    const goodId = '70000000-0000-0000-0000-000000000001';
    const truncId = '70000000-0000-0000-0000-000000000002';

    // Newest file is valid and fits inside maxTotalBytes
    const goodPath = writeTranscript(
      healthyRoot,
      goodId,
      [
        { type: 'PLANNER_RESPONSE', model: 'model-good', input_tokens: 240_000, cache_read_tokens: 0, output_tokens: 10 },
        { type: 'PLANNER_RESPONSE', model: 'model-good', input_tokens: 60_000, cache_read_tokens: 0, output_tokens: 10 },
      ],
      baseTime + 2_000
    );
    const goodBytes = statSync(goodPath).size;

    // Older second file has early compaction + trailing browser checkpoint beyond remaining budget
    writeTranscript(
      healthyRoot,
      truncId,
      [
        { type: 'PLANNER_RESPONSE', model: 'model-trunc-only', input_tokens: 300_000, cache_read_tokens: 0, output_tokens: 10 },
        { type: 'PLANNER_RESPONSE', model: 'model-trunc-only', input_tokens: 60_000, cache_read_tokens: 0, output_tokens: 10 },
        { type: 'CHECKPOINT', source: 'SYSTEM', content: '# Browser Session Checkpoint\n' + 'x'.repeat(200) },
      ],
      baseTime + 1_000
    );

    const realReaddir = (await import('node:fs/promises')).readdir;
    const learner = createCompactionLearner({
      appDataDirs: [eaccesRoot, epermRoot, healthyRoot],
      maxTotalBytes: goodBytes + 220, // enough to read goodPath completely, truncates truncId mid-file
      fsPromises: {
        readdir: async (p) => {
          if (p === join(eaccesRoot, 'brain')) {
            throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });
          }
          if (p === join(epermRoot, 'brain')) {
            throw Object.assign(new Error('EPERM: not permitted'), { code: 'EPERM' });
          }
          return realReaddir(p);
        },
      },
    });
    await learner.whenReady();
    assert.equal(learner.getScanState(), 'ready');
    assert.equal(learner.getGuide('model-good', 1_000_000).sampleCount, 1);
    assert.equal(learner.getGuide('model-good', 1_000_000).observedCompactTokens, 240_000);
    // Truncated transcript must NOT enter observations
    assert.equal(learner.getGuide('model-trunc-only', 1_000_000).sampleCount, 0);
    assert.equal(learner.getGuide('model-trunc-only', 1_000_000).observedCompactTokens, null);

    // Real chmod 000 brain/ root + readable sibling root
    if (CAN_TEST_CHMOD) {
      const chmodRoot = join(dir, 'root-chmod');
      const chmodBrain = join(chmodRoot, 'brain');
      mkdirSync(chmodBrain, { recursive: true });
      chmodSync(chmodBrain, 0o000);
      protectedPaths.push([chmodBrain, 0o755]);

      const chmodLearner = createCompactionLearner({
        appDataDirs: [chmodRoot, healthyRoot],
      });
      await chmodLearner.whenReady();
      assert.equal(chmodLearner.getScanState(), 'ready');
      assert.equal(chmodLearner.getGuide('model-good', 1_000_000).sampleCount, 1);
    }

    // Fatal readdir error (EIO) still yields scanState 'error'
    const fatalLearner = createCompactionLearner({
      appDataDirs: [healthyRoot],
      fsPromises: {
        readdir: async () => {
          throw Object.assign(new Error('EIO: input/output error'), { code: 'EIO' });
        },
      },
    });
    await fatalLearner.whenReady();
    assert.equal(fatalLearner.getScanState(), 'error');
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

test('scanTranscriptForCompactions handles checkpoint preTokens, quoted browser headings, bounce-back rejection, and 16 MB default cap', async () => {
  const dir = makeTempDir();
  try {
    // 1. Quoted browser heading in compaction CHECKPOINT + checkpoint preTokens > prevTotalContext + summaryTokens
    const cpPath = join(dir, 'cp-pre-and-quoted.jsonl');
    writeFileSync(
      cpPath,
      [
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 460_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        },
        {
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          input_tokens: 40_000,
          cache_read_tokens: 460_000,
          output_tokens: 5_200,
          content: '# Resuming from a compaction\n\nQuoted:\n# Browser Session Checkpoint',
        },
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 35_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n'
    );
    const cpRes = await scanTranscriptForCompactions(cpPath);
    assert.equal(cpRes.isBrowserHelper, false);
    assert.equal(cpRes.events.length, 1);
    assert.equal(cpRes.genuineEvents.length, 1);
    assert.equal(cpRes.genuineEvents[0].preTokens, 500_000);
    assert.equal(cpRes.genuineEvents[0].postTokens, 35_000);
    assert.equal(cpRes.genuineEvents[0].checkpointConfirmed, true);
    assert.equal(cpRes.genuineEvents[0].summaryTokens, 5_200);

    // 2. Confirmed CHECKPOINT below drop ratio emits event with compacted/checkpointConfirmed,
    //    but isGenuineAutoCompaction still rejects it via isCompactionDrop
    const nonDropPath = join(dir, 'non-drop-cp.jsonl');
    writeFileSync(
      nonDropPath,
      [
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 200_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        },
        {
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          input_tokens: 210_000,
          cache_read_tokens: 0,
          output_tokens: 4_000,
          content: '# Resuming from a compaction\nSmall shrink',
        },
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 185_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n'
    );
    const nonDropRes = await scanTranscriptForCompactions(nonDropPath);
    assert.equal(nonDropRes.events.length, 1);
    assert.equal(nonDropRes.events[0].checkpointConfirmed, true);
    assert.equal(nonDropRes.events[0].preTokens, 210_000);
    assert.deepEqual(nonDropRes.genuineEvents, []);

    // 3. Bounce-back guard: neon-high -> claude-opus-4 (output-only) -> neon-xhigh rejected;
    //    same-family neon-high -> neon-medium (output-only) -> neon-xhigh accepted
    assert.equal(
      isGenuineAutoCompaction({
        preTokens: 480_000,
        postTokens: 35_000,
        prevModel: 'gemini-4-neon-high',
        model: 'gemini-4-neon-xhigh',
        modelSwitched: true,
        interveningModels: ['claude-opus-4'],
      }),
      false
    );
    assert.equal(
      isGenuineAutoCompaction({
        preTokens: 480_000,
        postTokens: 35_000,
        prevModel: 'gemini-4-neon-high',
        model: 'gemini-4-neon-xhigh',
        modelSwitched: true,
        interveningModels: ['gemini-4-neon-medium'],
      }),
      true
    );
    // Same-bucket effort bounce back to identical rawPrev === rawStep (high -> medium -> high) is accepted
    assert.equal(
      isGenuineAutoCompaction({
        preTokens: 480_000,
        postTokens: 35_000,
        prevModel: 'gemini-4-neon-high',
        model: 'gemini-4-neon-high',
        modelSwitched: true,
        interveningModels: ['gemini-4-neon-medium'],
      }),
      true
    );
    // Synthetic modelSwitched: true with rawPrev === rawStep and no interveningModels is rejected
    assert.equal(
      isGenuineAutoCompaction({
        preTokens: 480_000,
        postTokens: 35_000,
        prevModel: 'gemini-4-neon-high',
        model: 'gemini-4-neon-high',
        modelSwitched: true,
      }),
      false
    );

    const sameBucketBouncePath = join(dir, 'same-bucket-bounce.jsonl');
    writeFileSync(
      sameBucketBouncePath,
      [
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 480_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        },
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-medium',
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 80,
        },
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 35_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n'
    );
    const sameBucketRes = await scanTranscriptForCompactions(sameBucketBouncePath);
    assert.equal(sameBucketRes.events.length, 1);
    assert.deepEqual(sameBucketRes.events[0].interveningModels, ['gemini-4-neon-medium']);
    assert.equal(sameBucketRes.genuineEvents.length, 1);
    assert.equal(sameBucketRes.genuineEvents[0].preTokens, 480_000);

    const bouncePath = join(dir, 'bounce-back.jsonl');
    writeFileSync(
      bouncePath,
      [
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 480_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        },
        {
          type: 'PLANNER_RESPONSE',
          model: 'claude-opus-4',
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 80,
        },
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 35_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n'
    );
    const bounceRes = await scanTranscriptForCompactions(bouncePath);
    assert.equal(bounceRes.events.length, 1);
    assert.deepEqual(bounceRes.events[0].interveningModels, ['claude-opus-4']);
    assert.deepEqual(bounceRes.genuineEvents, []);

    // 4. Default maxFileBytes raised to 16 MB: 5 MB virtual file scanned, 17 MB skippedOversized
    const virtualPayload = Buffer.from(
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 490_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 35_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const makeMockFs = (reportedSize) => ({
      open: async () => ({
        stat: async () => ({ isFile: () => true, isDirectory: () => false, size: reportedSize }),
        read: async (buf, offset, length, position) => {
          if (position >= virtualPayload.length) {
            // Return remaining padding as newlines so offset reaches reportedSize cleanly
            const rem = Math.min(length, reportedSize - position);
            if (rem <= 0) return { bytesRead: 0, buffer: buf };
            buf.fill(0x0a, offset, offset + rem);
            return { bytesRead: rem, buffer: buf };
          }
          const copyLen = Math.min(length, virtualPayload.length - position);
          virtualPayload.copy(buf, offset, position, position + copyLen);
          return { bytesRead: copyLen, buffer: buf };
        },
        close: async () => {},
      }),
    });

    const fiveMbRes = await scanTranscriptForCompactions('/virtual/5mb.jsonl', {
      fsPromises: makeMockFs(5 * 1024 * 1024),
    });
    assert.equal(fiveMbRes.skippedOversized, undefined);
    assert.equal(fiveMbRes.truncated, false);
    assert.equal(fiveMbRes.genuineEvents.length, 1);
    assert.equal(fiveMbRes.genuineEvents[0].preTokens, 490_000);

    const seventeenMbRes = await scanTranscriptForCompactions('/virtual/17mb.jsonl', {
      fsPromises: makeMockFs(17 * 1024 * 1024),
    });
    assert.equal(seventeenMbRes.skippedOversized, true);
    assert.deepEqual(seventeenMbRes.genuineEvents, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
