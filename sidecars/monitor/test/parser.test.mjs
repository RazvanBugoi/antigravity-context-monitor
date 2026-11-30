import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync, writeFileSync, rmSync, mkdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  aggregateSubagents,
  formatModelName,
  inferContextWindow,
  inferModelMeta,
  parseTranscriptIncremental,
} from '../parser.mjs';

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

test('detects mid-conversation model switches and attributes heavy tool returns in sorted order', () => {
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
    assert.equal(snap.steps[1].heavyReturns.length, 2);
    assert.deepEqual(snap.steps[1].heavyReturns, [
      { tool: 'run_command', bytes: 12_000 },
      { tool: 'read_file', bytes: 4096 },
    ]);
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
    assert.equal(agg.summary.items[0].role, 'PR Code Reviewer');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
