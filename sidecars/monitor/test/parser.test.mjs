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
import { join } from 'node:path';
import {
  aggregateSubagents,
  discoverDiskHelpers,
  formatModelName,
  inferContextWindow,
  inferModelMeta,
  parseTranscriptIncremental,
} from '../parser.mjs';

const CAN_TEST_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0;

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'cm-test-'));
}

test('inferModelMeta and inferContextWindow handle known model families accurately', () => {
  assert.deepEqual(inferModelMeta('claude-sonnet-4-5'), {
    contextWindow: 200_000,
    family: 'claude',
    inferred: true,
  });
  assert.deepEqual(inferModelMeta('claude-opus-4-1m'), {
    contextWindow: 1_000_000,
    family: 'claude',
    inferred: true,
  });
  assert.deepEqual(inferModelMeta('gemini-4-neon-high'), {
    contextWindow: 1_000_000,
    family: 'gemini',
    inferred: true,
  });
  assert.deepEqual(inferModelMeta('gpt-5-codex'), {
    contextWindow: 400_000,
    family: 'openai',
    inferred: true,
  });
  assert.deepEqual(inferModelMeta('gpt-4.1'), {
    contextWindow: 1_000_000,
    family: 'openai',
    inferred: true,
  });
  assert.deepEqual(inferModelMeta('o3-pro'), {
    contextWindow: 200_000,
    family: 'openai',
    inferred: true,
  });
  assert.deepEqual(inferModelMeta('o4-mini'), {
    contextWindow: 200_000,
    family: 'openai',
    inferred: true,
  });
  assert.deepEqual(inferModelMeta('gpt-4o'), {
    contextWindow: 128_000,
    family: 'openai',
    inferred: true,
  });
  assert.deepEqual(inferModelMeta(''), {
    contextWindow: 1_000_000,
    family: 'unknown',
    inferred: true,
  });
  assert.equal(inferContextWindow('o3'), 200_000);
});

test('formatModelName formats model IDs cleanly', () => {
  assert.equal(formatModelName('gemini-4-neon-high'), 'Gemini 4 Neon High');
  assert.equal(formatModelName('gpt-5.1-xhigh'), 'Gpt 5.1 X-High');
  assert.equal(formatModelName(''), 'Unknown model');
});

test('parseTranscriptIncremental computes totals, warm cache, compaction, media, and headroom', () => {
  const dir = makeTempDir();
  try {
    const p = join(dir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        media: [{ mime_type: 'image/png' }],
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-11-30T10:00:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 20_000,
        cache_read_tokens: 0,
        output_tokens: 400,
        tool_calls: [{ name: 'read_file' }],
      }),
      JSON.stringify({
        type: 'GENERIC',
        source: 'MODEL',
        content: 'x'.repeat(2048),
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 3,
        created_at: '2026-11-30T10:00:10Z',
        model: 'gemini-4-neon-high',
        input_tokens: 5_000,
        cache_read_tokens: 25_000,
        output_tokens: 500,
        tool_calls: [{ name: 'run_command' }],
      }),
      // Compaction event (>15k -> <72% of 30k = <21.6k)
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 4,
        created_at: '2026-11-30T10:00:20Z',
        model: 'gemini-4-neon-high',
        input_tokens: 4_000,
        cache_read_tokens: 8_000,
        output_tokens: 200,
      }),
    ];
    writeFileSync(p, lines.join('\n') + '\n');

    const snap = parseTranscriptIncremental(p);
    assert.equal(snap.hasData, true);
    assert.equal(snap.userTurns, 1);
    assert.equal(snap.modelSteps, 3);
    assert.equal(snap.compactions, 1);
    assert.equal(snap.currentContext, 12_000);
    assert.equal(snap.remainingTokens, 988_000);
    assert.equal(snap.modelFamily, 'gemini');
    assert.equal(snap.totals.mediaItems, 1);
    assert.equal(snap.totals.mediaSteps, 1);
    assert.equal(snap.totals.toolCalls, 2);
    assert.equal(snap.totals.toolReturns, 1);
    // Warm cache (steps 2 & 3): fresh = 9000, cached = 33000 -> 33000/42000 = 78.6%
    assert.equal(snap.totals.warmCacheHitPct, 78.6);
    // avgStepDelta uses non-compacted positive deltas after turn 1 -> step 2 delta = +10000
    assert.equal(snap.avgStepDelta, 10_000);
    assert.equal(snap.estStepsLeft, 98);
    assert.equal(snap.steps[1].heavyReturns[0].tool, 'read_file');
    assert.equal(snap.steps[1].heavyReturns[0].bytes, 2048);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('detects mid-conversation model switches and groups opaque parallel heavy returns honestly', () => {
  const dir = makeTempDir();
  try {
    const p = join(dir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 10_000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: 'small_tool' }, { name: 'read_file' }, { name: 'run_command' }],
      }),
      JSON.stringify({ type: 'GENERIC', source: 'TOOL', content: 'tiny' }), // < 1024 bytes, filtered
      JSON.stringify({ type: 'GENERIC', source: 'TOOL', content: 'b'.repeat(4096) }),
      JSON.stringify({ type: 'GENERIC', source: 'TOOL', content: 'c'.repeat(12_000) }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 5_000,
        cache_read_tokens: 20_000,
        output_tokens: 300,
      }),
    ];
    writeFileSync(p, lines.join('\n') + '\n');

    const snap = parseTranscriptIncremental(p);
    assert.equal(snap.modelSwitches, 1);
    assert.equal(snap.steps[0].modelSwitched, false);
    assert.equal(snap.steps[1].modelSwitched, true);
    assert.equal(snap.steps[1].prevModelLabel, 'Gemini 4 Neon High');
    assert.equal(snap.steps[1].modelLabel, 'Gemini 4 Hydrogen High');
    assert.deepEqual(snap.steps[1].heavyReturns, [
      {
        tool: 'From 3 parallel actions',
        bytes: 16_096,
        ambiguous: true,
        parallelCount: 3,
        candidates: ['small_tool', 'read_file', 'run_command'],
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('attributes unambiguous payloads by single/same tool, explicit field, and stripped/unwrapped signatures even out of order', () => {
  const dir = makeTempDir();
  try {
    const p = join(dir, 'transcript.jsonl');
    const lines = [
      // Step 1: Multiple calls sharing 1 tool name -> exact credit
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 5_000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [{ name: 'read_file' }, { name: 'read_file' }],
      }),
      JSON.stringify({ type: 'GENERIC', source: 'MODEL', content: 'opaque'.repeat(300) }),
      // Step 2: Parallel distinct tools with out-of-order signature, truncation wrapper, explicit tool_name, and one opaque unmatched return
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 10_000,
        cache_read_tokens: 5_000,
        output_tokens: 200,
        tool_calls: [
          { name: 'custom_tool' },
          { name: 'run_command' },
          { name: 'read_file' },
          { name: 'search_web' },
          { name: 'send_message' },
        ],
      }),
      // Arrives 1st: search_web signature after Created At / Completed At
      JSON.stringify({
        type: 'GENERIC',
        source: 'MODEL',
        content:
          'Created At: 2026-12-01T00:00:00Z\nCompleted At: 2026-12-01T00:00:01Z\nThe search for "cache" returned the following summary:\n' +
          's'.repeat(2048),
      }),
      // Arrives 2nd: truncated read_file preview signature
      JSON.stringify({
        type: 'GENERIC',
        source: 'MODEL',
        content:
          "Created At: 2026-12-01T00:00:00Z\nCompleted At: 2026-12-01T00:00:01Z\nThe tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/out.txt.\n\nHere is a preview with the middle of the output truncated:\nCreated At: 2026-12-01T00:00:00Z\nCompleted At: 2026-12-01T00:00:01Z\nShowing lines 1-20 of 200\n" +
          'f'.repeat(5000),
      }),
      // Arrives 3rd: explicit tool_name on custom_tool
      JSON.stringify({
        type: 'GENERIC',
        source: 'MODEL',
        tool_name: 'custom_tool',
        content: 'c'.repeat(3000),
      }),
      // Arrives 4th: "OK" padded or opaque return -> never guesses send_message
      JSON.stringify({
        type: 'GENERIC',
        source: 'MODEL',
        content: 'OK\n' + 'u'.repeat(1500),
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 15_000,
        cache_read_tokens: 10_000,
        output_tokens: 150,
        tool_calls: [{ name: 'alpha_tool' }, { name: 'beta_tool' }],
      }),
      // Step 3 return starts with Showing lines..., but read_file was NOT called -> must not guess read_file
      JSON.stringify({
        type: 'GENERIC',
        source: 'MODEL',
        content: 'Showing lines 1-5 of 5\n' + 'z'.repeat(2000),
      }),
      // USER_INPUT between parallel GENERIC returns and next PLANNER_RESPONSE must not drop ambiguous batch info
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-01T00:00:02Z',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 17_000,
        cache_read_tokens: 12_000,
        output_tokens: 100,
      }),
    ];
    writeFileSync(p, lines.join('\n') + '\n');

    const snap = parseTranscriptIncremental(p);
    assert.equal(snap.steps[1].heavyReturns.length, 1);
    assert.deepEqual(snap.steps[1].heavyReturns[0], {
      tool: 'read_file',
      bytes: 1800,
    });

    assert.equal(snap.steps[2].heavyReturns.length, 3);
    assert.equal(snap.steps[2].heavyReturns[0].tool, 'read_file');
    assert.equal(snap.steps[2].heavyReturns[1].tool, 'custom_tool');
    assert.equal(snap.steps[2].heavyReturns[2].tool, 'search_web');
    // Fourth heavy item ("OK\n...") was grouped into parallel batch (truncated by slice(0, 3) when 3 larger exact items exist, so verify with another step or test below)

    assert.equal(snap.steps[3].heavyReturns.length, 1);
    assert.deepEqual(snap.steps[3].heavyReturns[0], {
      tool: 'From 2 parallel actions',
      bytes: 2023,
      ambiguous: true,
      parallelCount: 2,
      candidates: ['alpha_tool', 'beta_tool'],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incremental parsing handles cache hits, partial UTF-8 appends, truncation, and inode replacement', () => {
  const dir = makeTempDir();
  try {
    const p = join(dir, 'transcript.jsonl');
    const cache = new Map();

    const line1 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'claude-sonnet-4-5',
      input_tokens: 1_000,
      cache_read_tokens: 0,
      output_tokens: 50,
    });
    writeFileSync(p, line1 + '\n');

    const snap1 = parseTranscriptIncremental(p, cache);
    assert.equal(snap1.modelSteps, 1);
    assert.equal(snap1.currentContext, 1_000);

    // Cache hit when stat unchanged
    const snapHit = parseTranscriptIncremental(p, cache);
    assert.equal(snapHit.sig, snap1.sig);
    assert.equal(snapHit.modelSteps, 1);

    // Split a multi-byte UTF-8 JSON line mid-emoji across two appends
    const line2Buf = Buffer.from(
      JSON.stringify({
        type: 'GENERIC',
        source: 'TOOL',
        content: '🚀'.repeat(400),
      }) +
        '\n' +
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'claude-sonnet-4-5',
          input_tokens: 500,
          cache_read_tokens: 2_000,
          output_tokens: 100,
        }) +
        '\n',
      'utf8'
    );
    const splitAt = 55; // splits right inside a 4-byte emoji
    appendFileSync(p, line2Buf.subarray(0, splitAt));
    const snapPartial = parseTranscriptIncremental(p, cache);
    assert.equal(snapPartial.modelSteps, 1); // partial line not yet emitted

    appendFileSync(p, line2Buf.subarray(splitAt));
    const snapAppended = parseTranscriptIncremental(p, cache);
    assert.equal(snapAppended.modelSteps, 2);
    assert.equal(snapAppended.currentContext, 2_500);
    assert.equal(snapAppended.totals.toolReturns, 1);

    // Truncation resets cleanly
    writeFileSync(
      p,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 300,
        cache_read_tokens: 0,
        output_tokens: 20,
      }) + '\n'
    );
    const snapTrunc = parseTranscriptIncremental(p, cache);
    assert.equal(snapTrunc.modelSteps, 1);
    assert.equal(snapTrunc.currentContext, 300);

    // Replacing file in-place (new inode via rename) resets cleanly for the same path
    const tmpFile = join(dir, 'replacement.jsonl');
    writeFileSync(
      tmpFile,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 9_000,
        cache_read_tokens: 1_000,
        output_tokens: 80,
      }) + '\n'
    );
    renameSync(tmpFile, p);
    const snapNew = parseTranscriptIncremental(p, cache);
    assert.equal(snapNew.modelSteps, 1);
    assert.equal(snapNew.currentContext, 10_000);

    // Missing file deletes stale cache entry
    rmSync(p);
    assert.equal(parseTranscriptIncremental(p, cache), null);
    assert.equal(cache.has(p), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('distinguishes readable empty files from unreadable files (EISDIR and chmod 000) with cache eviction and recovery', () => {
  const dir = makeTempDir();
  const protectedPaths = [];
  try {
    // 1. Readable empty transcript (0 bytes and USER_INPUT/CHECKPOINT only)
    const emptyPath = join(dir, 'empty.jsonl');
    writeFileSync(emptyPath, '');
    const emptySnap = parseTranscriptIncremental(emptyPath);
    assert.equal(emptySnap.hasData, false);
    assert.equal(emptySnap.unreadable, undefined);
    assert.equal(emptySnap.modelSteps, 0);

    // 2. Directory at transcript.jsonl path (EISDIR, portable across root/Windows)
    const dirAtFile = join(dir, 'dir-transcript.jsonl');
    mkdirSync(dirAtFile);
    const dirCache = new Map();
    const dirSnap = parseTranscriptIncremental(dirAtFile, dirCache);
    assert.equal(dirSnap.hasData, false);
    assert.equal(dirSnap.unreadable, true);
    assert.equal(dirSnap.errorCode, 'EISDIR');
    assert.equal(dirCache.has(dirAtFile), false);

    // 3. Cached readable file becomes chmod 0o000 -> detects EACCES, evicts cache, recovers when chmod 0o644
    if (CAN_TEST_CHMOD) {
      const p = join(dir, 'perm.jsonl');
      writeFileSync(
        p,
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 2_000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }) + '\n'
      );
      const cache = new Map();
      const okSnap = parseTranscriptIncremental(p, cache);
      assert.equal(okSnap.hasData, true);
      assert.equal(cache.has(p), true);

      chmodSync(p, 0o000);
      protectedPaths.push([p, 0o644]);
      const blockedSnap = parseTranscriptIncremental(p, cache);
      assert.equal(blockedSnap.hasData, false);
      assert.equal(blockedSnap.unreadable, true);
      assert.equal(blockedSnap.errorCode, 'EACCES');
      assert.equal(cache.has(p), false);

      chmodSync(p, 0o644);
      const recoveredSnap = parseTranscriptIncremental(p, cache);
      assert.equal(recoveredSnap.hasData, true);
      assert.equal(recoveredSnap.currentContext, 2_000);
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

test('ignores CHECKPOINT, SYSTEM_MESSAGE, and ERROR_MESSAGE entries with token fields', () => {
  const dir = makeTempDir();
  try {
    const p = join(dir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-01T00:00:00Z',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        model: 'claude-sonnet-4-5',
        input_tokens: 30_000,
        cache_read_tokens: 0,
        output_tokens: 200,
      }),
      // Real Antigravity compaction checkpoint carrying summarization tokens
      JSON.stringify({
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        step_index: 2,
        input_tokens: 50_000,
        cache_read_tokens: 200_000,
        output_tokens: 4_000,
        content: '# Resuming from a compaction',
      }),
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        input_tokens: 999,
        output_tokens: 999,
        content: 'Reminder: work efficiently.',
      }),
      JSON.stringify({
        type: 'ERROR_MESSAGE',
        source: 'SYSTEM',
        content: 'Transient error',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 4,
        model: 'claude-sonnet-4-5',
        input_tokens: 2_000,
        cache_read_tokens: 10_000,
        output_tokens: 150,
      }),
    ];
    writeFileSync(p, lines.join('\n') + '\n');

    const snap = parseTranscriptIncremental(p);
    assert.equal(snap.modelSteps, 2);
    assert.equal(snap.steps[0].turnNum, 1);
    assert.equal(snap.steps[1].turnNum, 2);
    // Compaction checked against step 1 (30,000 -> 12,000 < 72%), not checkpoint (250,000)
    assert.equal(snap.compactions, 1);
    assert.equal(snap.steps[1].compacted, true);
    assert.equal(snap.steps[1].delta, -18_000);
    assert.equal(snap.totals.freshInput, 32_000);
    assert.equal(snap.totals.cacheRead, 10_000);
    assert.equal(snap.totals.output, 350);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('detects and aggregates subagent transcripts from invoke_subagent records', () => {
  const dir = makeTempDir();
  try {
    const parentId = '11111111-1111-1111-1111-111111111111';
    const childId = '22222222-2222-2222-2222-222222222222';
    const parentDir = join(dir, parentId, '.system_generated', 'logs');
    const childDir = join(dir, childId, '.system_generated', 'logs');
    mkdirSync(parentDir, { recursive: true });
    mkdirSync(childDir, { recursive: true });

    const parentPath = join(parentDir, 'transcript.jsonl');
    const childPath = join(childDir, 'transcript.jsonl');

    writeFileSync(
      parentPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 5_000,
          cache_read_tokens: 0,
          output_tokens: 100,
          tool_calls: [
            {
              name: 'invoke_subagent',
              args: { Role: '"PR Code Reviewer"', TypeName: '"research"' },
            },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          source: 'MODEL',
          content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}`,
        }),
      ].join('\n') + '\n'
    );

    writeFileSync(
      childPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 2_000,
        cache_read_tokens: 8_000,
        output_tokens: 250,
      }) + '\n'
    );

    const cache = new Map();
    const parentSnap = parseTranscriptIncremental(parentPath, cache);
    assert.deepEqual(parentSnap.subagentEntries, [{ id: childId, role: 'PR Code Reviewer' }]);

    const findFn = (id) => join(dir, id, '.system_generated', 'logs', 'transcript.jsonl');
    const agg = aggregateSubagents(parentSnap.subagentEntries, parentId, findFn, cache);
    assert.ok(agg.sigPart.includes(childId));
    assert.equal(agg.summary.count, 1);
    assert.equal(agg.summary.totalInput, 10_000);
    assert.equal(agg.summary.cacheHitPct, 80);
    assert.equal(agg.summary.output, 250);
    assert.equal(agg.summary.steps, 1);
    assert.equal(agg.summary.truncated, false);
    assert.equal(agg.summary.items[0].role, 'PR Code Reviewer');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('aggregates nested subagents, manage_subagents, swarm workers, and .system_generated disk helpers', () => {
  const dir = makeTempDir();
  try {
    const rootId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const childId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const grandId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const workerId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const diskWorkerId = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const fakeUuidInFile = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

    const writeTranscript = (convId, records) => {
      const logs = join(dir, convId, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      const file = join(logs, 'transcript.jsonl');
      writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      return file;
    };

    // Root spawns child via manage_subagents, reads a file containing fake UUID & "Created the following subagent:" (must ignore!)
    const rootPath = writeTranscript(rootId, [
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 1_000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [{ name: 'manage_subagents' }, { name: 'read_file' }],
      },
      {
        type: 'GENERIC',
        source: 'MODEL',
        content:
          'Created At: 2026-12-01T00:00:00Z\nCompleted At: 2026-12-01T00:00:01Z\nYou have 1 active subagent(s):\n' +
          JSON.stringify([{ role: 'Lead Researcher', conversationId: childId }]),
      },
      {
        type: 'GENERIC',
        source: 'MODEL',
        content:
          `Showing lines 1-20 of 50\nCreated the following subagent:\n{"conversationId": "${fakeUuidInFile}"}`,
      },
    ]);

    // Child spawns grandchild via invoke_subagent AND swarm worker via swarm_status
    writeTranscript(childId, [
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 1_000,
        cache_read_tokens: 4_000,
        output_tokens: 100,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Deep Analyst' } }, { name: 'swarm_status' }],
      },
      {
        type: 'GENERIC',
        source: 'MODEL',
        content: `Created At: 2026-12-01T00:00:00Z\nCreated the following subagent:\n{"conversationId": "${grandId}"}`,
      },
      {
        type: 'GENERIC',
        source: 'MODEL',
        content: JSON.stringify({
          workers: [{ name: 'Swarm Tester', workerConversationId: workerId }],
        }),
      },
    ]);

    // Grandchild has a disk helper under .system_generated/workers/roster.json
    writeTranscript(grandId, [
      {
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 500,
        cache_read_tokens: 1_500,
        output_tokens: 50,
      },
    ]);
    const grandWorkersDir = join(dir, grandId, '.system_generated', 'workers');
    mkdirSync(grandWorkersDir, { recursive: true });
    writeFileSync(
      join(grandWorkersDir, 'roster.json'),
      JSON.stringify([{ conversationId: diskWorkerId, role: 'Disk Worker' }])
    );
    writeFileSync(join(grandWorkersDir, 'broken.json'), '{not-valid-json');

    // Disk worker & swarm worker transcripts (one unreadable EISDIR!)
    writeTranscript(workerId, [
      {
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-5',
        input_tokens: 2_000,
        cache_read_tokens: 0,
        output_tokens: 80,
      },
    ]);
    const unreadableLogs = join(dir, diskWorkerId, '.system_generated', 'logs');
    mkdirSync(join(unreadableLogs, 'transcript.jsonl'), { recursive: true }); // EISDIR

    // Also test discoverDiskHelpers directly with .system_generated/subagents/<id>.json
    const rootSubDir = join(dir, rootId, '.system_generated', 'subagents');
    mkdirSync(rootSubDir, { recursive: true });
    writeFileSync(
      join(rootSubDir, `${childId}.json`),
      JSON.stringify({
        conversationId: childId,
        subagentDescriptor: { role: 'Lead Researcher', typeName: 'research' },
      })
    );
    assert.deepEqual(discoverDiskHelpers(join(dir, rootId)), [
      { id: childId, role: 'Lead Researcher' },
    ]);

    const cache = new Map();
    const rootSnap = parseTranscriptIncremental(rootPath, cache);
    assert.equal(
      rootSnap.subagentEntries.some((e) => e.id === fakeUuidInFile),
      false
    );

    const findFn = (id) => join(dir, id, '.system_generated', 'logs', 'transcript.jsonl');
    const agg = aggregateSubagents(rootSnap.subagentEntries, rootId, findFn, cache, {
      discoverHelpers: (id) => discoverDiskHelpers(join(dir, id)),
    });

    assert.equal(agg.summary.count, 4);
    assert.equal(agg.summary.steps, 3);
    assert.equal(agg.summary.totalInput, 9_000);
    assert.equal(agg.summary.cacheRead, 5_500);
    assert.equal(agg.summary.freshInput, 3_500);
    assert.equal(agg.summary.output, 230);
    assert.equal(agg.summary.truncated, false);
    const byId = Object.fromEntries(agg.summary.items.map((it) => [it.id, it]));
    assert.equal(byId[childId].role, 'Lead Researcher');
    assert.equal(byId[grandId].role, 'Deep Analyst');
    assert.equal(byId[workerId].role, 'Swarm Tester');
    assert.equal(byId[diskWorkerId].modelLabel, 'Unreadable');
    assert.equal(byId[diskWorkerId].unreadable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('enforces visited-set cycle/diamond guards and maxHelpers cap without double-counting or loops', () => {
  const dir = makeTempDir();
  try {
    const rootId = '10000000-0000-0000-0000-000000000001';
    const aId = '10000000-0000-0000-0000-000000000002';
    const bId = '10000000-0000-0000-0000-000000000003';
    const cId = '10000000-0000-0000-0000-000000000004';

    const writeHelper = (id, tokens, childIds) => {
      const logs = join(dir, id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      const lines = [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: tokens,
          cache_read_tokens: 0,
          output_tokens: 10,
          tool_calls: childIds.map(() => ({ name: 'invoke_subagent', args: {} })),
        }),
        ...childIds.map((cid) =>
          JSON.stringify({
            type: 'GENERIC',
            source: 'MODEL',
            content: `Created the following subagent:\n{"conversationId": "${cid}"}`,
          })
        ),
      ];
      writeFileSync(join(logs, 'transcript.jsonl'), lines.join('\n') + '\n');
    };

    // Cycles: A -> [Root, A, B, C], B -> [A, C], C -> [B]
    writeHelper(aId, 1_000, [rootId, aId, bId, cId]);
    writeHelper(bId, 2_000, [aId, cId]);
    writeHelper(cId, 3_000, [bId]);

    const findFn = (id) => join(dir, id, '.system_generated', 'logs', 'transcript.jsonl');
    const cache = new Map();

    // Diamond + cycles with maxHelpers = 3 should NOT set truncated=true (only 3 unique helpers)
    const aggNoTrunc = aggregateSubagents(
      [{ id: aId, role: '' }, { id: aId, role: 'Agent A' }, { id: rootId, role: 'Self' }],
      rootId,
      findFn,
      cache,
      { maxHelpers: 3 }
    );
    assert.equal(aggNoTrunc.summary.count, 3);
    assert.equal(aggNoTrunc.summary.totalInput, 6_000);
    assert.equal(aggNoTrunc.summary.truncated, false);
    assert.equal(aggNoTrunc.summary.items[0].role, 'Agent A');

    // Cap test: maxHelpers = 2 stops after 2 helpers and sets truncated = true
    const aggCapped = aggregateSubagents(
      [{ id: aId, role: 'A' }, { id: bId, role: 'B' }, { id: cId, role: 'C' }],
      rootId,
      findFn,
      cache,
      { maxHelpers: 2 }
    );
    assert.equal(aggCapped.summary.count, 2);
    assert.equal(aggCapped.summary.totalInput, 3_000);
    assert.equal(aggCapped.summary.truncated, true);
    assert.ok(aggCapped.sigPart.includes('truncated'));

    // Default cap of 64 helpers
    const manyEntries = Array.from({ length: 66 }, (_, idx) => ({
      id: `20000000-0000-0000-0000-${String(idx + 1).padStart(12, '0')}`,
      role: `Worker ${idx + 1}`,
    }));
    const aggDefaultCap = aggregateSubagents(manyEntries, rootId, () => null, cache);
    assert.equal(aggDefaultCap.summary.count, 64);
    assert.equal(aggDefaultCap.summary.truncated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
