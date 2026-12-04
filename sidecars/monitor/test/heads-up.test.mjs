import test from 'node:test';
import assert from 'node:assert/strict';
import { createMonitorDom, loadMonitorAppModule } from './dom-harness.mjs';

function setupHeadsUp() {
  const dom = createMonitorDom();
  const { headsUp } = loadMonitorAppModule({
    window: dom.window,
    document: dom.document,
    disableAutoBoot: true,
  });
  return { dom, headsUp };
}

test('heads-up enforces C3 learned-only gating across null, scanning, unlearned, and below-heavyAt states', () => {
  const { headsUp } = setupHeadsUp();

  const inactiveCases = [
    null,
    undefined,
    { hasData: false, currentContext: 300_000, compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000 } },
    { hasData: true, currentContext: 268_000, compactionGuide: null },
    { hasData: true, currentContext: 250_000, compactionGuide: { observedCompactTokens: null, sampleCount: 0, heavyAt: 160_000, scanState: 'scanning' } },
    { hasData: true, currentContext: 148_000, compactionGuide: { observedCompactTokens: null, sampleCount: 0, heavyAt: 140_000, scanState: 'ready' } },
    { hasData: true, currentContext: 250_000, compactionGuide: { observedCompactTokens: 0, sampleCount: 1, heavyAt: 160_000, scanState: 'ready' } },
    { hasData: true, currentContext: 250_000, compactionGuide: { observedCompactTokens: 320_000, sampleCount: 2, heavyAt: 0, scanState: 'ready' } },
    { hasData: true, currentContext: 239_999, compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, scanState: 'ready' } },
    { hasData: true, currentContext: NaN, compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, scanState: 'ready' } },
    {
      hasData: true,
      currentContext: 300_000,
      pendingCompaction: { preTokens: 300_000, summaryTokens: 5_000, manualCompact: false },
      compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, scanState: 'ready' },
    },
  ];

  for (const snap of inactiveCases) {
    assert.equal(headsUp.isLearnedHeadsUpActive(snap), false);
    assert.equal(headsUp.resolveHeadsUpState(snap).active, false);
  }

  // Array pendingCompaction is treated as inactive so heads-up remains active
  assert.equal(
    headsUp.isLearnedHeadsUpActive({
      hasData: true,
      currentContext: 300_000,
      pendingCompaction: [],
      compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000, scanState: 'ready' },
    }),
    true
  );
});

test('heads-up differentiates 1-chat vs 2+-chat honest copy and renders/clears without stealing focus', () => {
  const { dom, headsUp } = setupHeadsUp();
  const doc = dom.document;
  const banner = doc.getElementById('heads-up-banner');
  const headingEl = doc.getElementById('heads-up-heading');
  const copyEl = doc.getElementById('heads-up-copy');
  const trigger = doc.getElementById('fast-memory-trigger');

  // Focus a sibling trigger before banner reveals
  trigger.focus();
  assert.equal(doc.activeElement, trigger);
  assert.equal(banner.classList.contains('hidden'), true);

  // 1 observed chat at exact heavyAt boundary -> "happened around ~<compact> on this model before."
  const singleShown = headsUp.renderHeadsUpBanner(doc, {
    hasData: true,
    currentContext: 159_000,
    compactionGuide: {
      observedCompactTokens: 212_000,
      sampleCount: 1,
      heavyAt: 159_000,
      heavyBasis: 'learned',
      scanState: 'ready',
    },
  });
  assert.equal(singleShown, true);
  assert.equal(banner.classList.contains('hidden'), false);
  assert.equal(banner.getAttribute('role'), 'status');
  assert.equal(headingEl.textContent, 'Getting close to auto-compact');
  assert.equal(
    copyEl.textContent,
    'Auto-compact happened around ~212k on this model before. Run /compact to keep going on this task, or start a fresh chat for a new topic.'
  );
  assert.ok(copyEl.innerHTML.includes('<code>/compact</code>'));
  assert.equal(doc.activeElement, trigger);

  // 2+ observed chats -> "usually happens around ~<compact> on this model."
  const multiShown = headsUp.renderHeadsUpBanner(doc, {
    hasData: true,
    currentContext: 268_000,
    compactionGuide: {
      observedCompactTokens: 320_000,
      sampleCount: 3,
      heavyAt: 240_000,
      heavyBasis: 'learned',
      scanState: 'ready',
    },
  });
  assert.equal(multiShown, true);
  assert.equal(
    copyEl.textContent,
    'Auto-compact usually happens around ~320k on this model. Run /compact to keep going on this task, or start a fresh chat for a new topic.'
  );

  // Drop below heavyAt -> clears automatically
  const clearedByDrop = headsUp.renderHeadsUpBanner(doc, {
    hasData: true,
    currentContext: 84_200,
    compactionGuide: {
      observedCompactTokens: 320_000,
      sampleCount: 3,
      heavyAt: 240_000,
      heavyBasis: 'learned',
      scanState: 'ready',
    },
  });
  assert.equal(clearedByDrop, false);
  assert.equal(banner.classList.contains('hidden'), true);
  assert.equal(copyEl.textContent, '');

  // Explicit clearHeadsUpBanner hides banner
  headsUp.renderHeadsUpBanner(doc, {
    hasData: true,
    currentContext: 268_000,
    compactionGuide: { observedCompactTokens: 320_000, sampleCount: 3, heavyAt: 240_000 },
  });
  assert.equal(banner.classList.contains('hidden'), false);
  headsUp.clearHeadsUpBanner(doc);
  assert.equal(banner.classList.contains('hidden'), true);
  assert.equal(copyEl.textContent, '');
});
