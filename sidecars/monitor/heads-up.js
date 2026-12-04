(() => {
  const ui = globalThis.__ContextMonitorUiUtils || {};
  const { fmtGuideTokens, esc } = ui;

  function setTextIfChanged(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setHtmlIfChanged(el, html) {
    if (el && el.innerHTML !== html) el.innerHTML = html;
  }

  function isLearnedHeadsUpActive(snap) {
    const guide = snap?.compactionGuide;
    if (!snap?.hasData || !guide || typeof guide !== 'object') return false;
    if (
      snap.pendingCompaction &&
      typeof snap.pendingCompaction === 'object' &&
      !Array.isArray(snap.pendingCompaction)
    ) {
      return false;
    }
    const sampleCount = Number(guide.sampleCount);
    const observed = Number(guide.observedCompactTokens);
    const heavyAt = Number(guide.heavyAt);
    const currentContext = Number(snap.currentContext);
    return Boolean(
      Number.isFinite(sampleCount) &&
        sampleCount >= 1 &&
        guide.observedCompactTokens != null &&
        Number.isFinite(observed) &&
        observed > 0 &&
        Number.isFinite(heavyAt) &&
        heavyAt > 0 &&
        Number.isFinite(currentContext) &&
        currentContext >= heavyAt
    );
  }

  function resolveHeadsUpState(snap) {
    if (!isLearnedHeadsUpActive(snap)) {
      return {
        active: false,
        heading: '',
        bodyHtml: '',
        bodyText: '',
        sampleCount: 0,
        observedCompactTokens: null,
        heavyAt: null,
      };
    }
    const guide = snap.compactionGuide;
    const sampleCount = Math.floor(Number(guide.sampleCount));
    const observedCompactTokens = Math.round(Number(guide.observedCompactTokens));
    const heavyAt = Math.round(Number(guide.heavyAt));
    const approx = fmtGuideTokens(observedCompactTokens);
    const phrase =
      sampleCount === 1
        ? `Auto-compact happened around ~${approx} on this model before.`
        : `Auto-compact usually happens around ~${approx} on this model.`;
    const heading = 'Getting close to auto-compact';
    const bodyHtml = `${esc(phrase)} Run <code>/compact</code> to keep going on this task, or start a fresh chat for a new topic.`;
    const bodyText = `${phrase} Run /compact to keep going on this task, or start a fresh chat for a new topic.`;
    return {
      active: true,
      heading,
      bodyHtml,
      bodyText,
      sampleCount,
      observedCompactTokens,
      heavyAt,
    };
  }

  function renderHeadsUpBanner(doc, snap) {
    if (!doc) return false;
    const banner = doc.getElementById('heads-up-banner');
    const headingEl = doc.getElementById('heads-up-heading');
    const copyEl = doc.getElementById('heads-up-copy');
    const state = resolveHeadsUpState(snap);
    if (!state.active) {
      banner?.classList.add('hidden');
      setTextIfChanged(copyEl, '');
      return false;
    }
    setTextIfChanged(headingEl, state.heading);
    setHtmlIfChanged(copyEl, state.bodyHtml);
    banner?.classList.remove('hidden');
    return true;
  }

  function clearHeadsUpBanner(doc) {
    if (!doc) return;
    doc.getElementById('heads-up-banner')?.classList.add('hidden');
    setTextIfChanged(doc.getElementById('heads-up-copy'), '');
  }

  globalThis.__ContextMonitorHeadsUp = {
    isLearnedHeadsUpActive,
    resolveHeadsUpState,
    renderHeadsUpBanner,
    clearHeadsUpBanner,
  };
})();
