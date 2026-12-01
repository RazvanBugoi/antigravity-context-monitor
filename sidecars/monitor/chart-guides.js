(() => {
  const DEFAULT_HEAVY_AT = 160_000;
  const MAX_CHART_STEPS = 40;
  const REVEAL_RATIO = 0.52;
  const HEADROOM_FACTOR = 1.12;
  const LEARNED_HEAVY_RATIO = 0.75;
  const STARTER_CAP_RATIO = 0.7;

  const ui = globalThis.__ContextMonitorUiUtils || {};
  const { fmtGuideTokens, fmtExact, esc, niceScaleMax } = ui;

  function resolveStarterThresholds(contextWindow) {
    const rawWindow = Number(contextWindow);
    const safeWindow = Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : 0;
    const starterCap = safeWindow > 0 ? Math.round(safeWindow * STARTER_CAP_RATIO) : DEFAULT_HEAVY_AT;
    const heavyAt = Math.min(DEFAULT_HEAVY_AT, starterCap);
    const heavyBasis =
      safeWindow > 0 && starterCap < DEFAULT_HEAVY_AT ? 'starter_capped' : 'starter_default';
    return { heavyAt, heavyBasis, contextWindow: safeWindow };
  }

  function resolveGuideThresholds(snap) {
    if (
      snap &&
      typeof snap === 'object' &&
      !('compactionGuide' in snap) &&
      ('heavyAt' in snap || 'compactAt' in snap || 'sampleCount' in snap || 'heavyBasis' in snap)
    ) {
      const starter = resolveStarterThresholds(snap.contextWindow);
      const rawCount = Number(snap.sampleCount);
      const parsedCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
      const rawCompact = Number(snap.compactAt);
      const compactAt =
        parsedCount >= 1 &&
        snap.compactAt != null &&
        Number.isFinite(rawCompact) &&
        rawCompact > 0
          ? Math.round(rawCompact)
          : null;
      const sampleCount = compactAt != null ? parsedCount : 0;
      const scanState =
        snap.scanState === 'scanning' || snap.scanState === 'ready' || snap.scanState === 'error'
          ? snap.scanState
          : 'ready';
      let heavyAt = starter.heavyAt;
      let heavyBasis = starter.heavyBasis;
      if (compactAt != null) {
        const rawHeavy = Number(snap.heavyAt);
        heavyAt =
          Number.isFinite(rawHeavy) && rawHeavy > 0
            ? Math.round(rawHeavy)
            : Math.round(compactAt * LEARNED_HEAVY_RATIO);
        heavyBasis = 'learned';
      }
      return {
        compactAt,
        sampleCount,
        heavyAt,
        heavyBasis,
        scanState,
        contextWindow: starter.contextWindow,
      };
    }

    const guide = snap?.compactionGuide;
    const starter = resolveStarterThresholds(snap?.contextWindow);

    const rawCount = Number(guide?.sampleCount);
    const parsedCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
    const rawObserved = Number(guide?.observedCompactTokens);
    const compactAt =
      parsedCount >= 1 &&
      guide?.observedCompactTokens != null &&
      Number.isFinite(rawObserved) &&
      rawObserved > 0
        ? Math.round(rawObserved)
        : null;
    const sampleCount = compactAt != null ? parsedCount : 0;

    const scanState =
      guide?.scanState === 'scanning' || guide?.scanState === 'ready' || guide?.scanState === 'error'
        ? guide.scanState
        : 'ready';

    let heavyAt = starter.heavyAt;
    let heavyBasis = starter.heavyBasis;

    if (compactAt != null) {
      const rawHeavy = Number(guide?.heavyAt);
      heavyAt = Number.isFinite(rawHeavy) && rawHeavy > 0
        ? Math.round(rawHeavy)
        : Math.round(compactAt * LEARNED_HEAVY_RATIO);
      heavyBasis = 'learned';
    }

    return {
      compactAt,
      sampleCount,
      heavyAt,
      heavyBasis,
      scanState,
      contextWindow: starter.contextWindow,
    };
  }

  function computeChartLayout(steps, thresholds) {
    const resolved = resolveGuideThresholds(thresholds);

    const heavyAt = resolved.heavyAt;
    const compactAt =
      resolved.sampleCount >= 1 && resolved.compactAt != null ? resolved.compactAt : null;

    const chartSteps = Array.isArray(steps) ? steps.slice(-MAX_CHART_STEPS) : [];
    const maxBar = chartSteps.length > 0
      ? Math.max(
          ...chartSteps.map((s) => {
            const t = Number(s?.totalContext);
            return Number.isFinite(t) && t > 0 ? t : 0;
          }),
          1
        )
      : 1;
    const includeGuides = maxBar >= heavyAt * REVEAL_RATIO;
    const rawMax = includeGuides
      ? Math.max(maxBar, compactAt ?? 0, heavyAt) * HEADROOM_FACTOR
      : maxBar * HEADROOM_FACTOR;
    const scaleMax = niceScaleMax(rawMax);
    const clampPct = (v) => Math.min(94, Math.max(6, (v / scaleMax) * 100));
    const heavyPct = includeGuides ? clampPct(heavyAt) : null;
    const compactPct = includeGuides && compactAt != null ? clampPct(compactAt) : null;

    const gap = compactPct != null && heavyPct != null ? Math.abs(compactPct - heavyPct) : 0;
    const compactFlipDown = compactPct != null && compactPct >= 81.5;
    const heavyNeedsDown =
      heavyPct != null &&
      (heavyPct >= 81.5 ||
        (compactPct != null &&
          (compactFlipDown ? gap < 38 : gap < 16)));
    const heavyFlipDown = heavyNeedsDown && heavyPct >= 18;
    const heavyTopPx = heavyFlipDown
      ? compactFlipDown && compactPct != null
        ? Math.max(3, Math.ceil(24 - gap * 1.18))
        : 3
      : null;
    const compactBottomPx =
      compactPct != null && !compactFlipDown
        ? !heavyFlipDown && heavyPct != null && gap < 16
          ? Math.max(4, Math.ceil(25 - gap * 1.18))
          : 4
        : null;

    return {
      chartSteps,
      maxBar,
      includeGuides,
      scaleMax,
      heavyAt,
      compactAt,
      sampleCount: resolved.sampleCount,
      heavyBasis: resolved.heavyBasis,
      scanState: resolved.scanState,
      contextWindow: resolved.contextWindow,
      heavyPct,
      compactPct,
      heavyFlipDown,
      compactFlipDown,
      heavyTopPx,
      compactBottomPx,
    };
  }

  function setTextIfChanged(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setAttrIfChanged(el, name, value) {
    if (el && el.getAttribute(name) !== value) el.setAttribute(name, value);
  }

  function setStyleIfChanged(el, prop, value) {
    if (el && el.style[prop] !== value) el.style[prop] = value;
  }

  function renderChartGuides(doc, layout, thresholds) {
    if (!doc) return;
    const $ = (id) => doc.getElementById(id);
    const resolved = thresholds
      ? resolveGuideThresholds(thresholds)
      : resolveGuideThresholds(layout);

    const heavyLine = $('guide-line-heavy');
    const heavyPill = $('guide-pill-heavy');
    const compactLine = $('guide-line-compact');
    const compactPill = $('guide-pill-compact');
    const keyHeavy = $('guide-key-heavy');
    const keyHeavyText = $('guide-key-heavy-text');
    const keyCompact = $('guide-key-compact');
    const keyCompactText = $('guide-key-compact-text');
    const unlearnedSpan = $('guide-key-unlearned');
    const adviceEl = $('chart-advice');

    const isLearned = resolved.sampleCount >= 1 && resolved.compactAt != null;
    const heavyAt = isLearned ? (layout?.heavyAt ?? resolved.heavyAt) : resolved.heavyAt;
    const compactAt = isLearned ? resolved.compactAt : null;
    const heavyLabel = fmtGuideTokens(heavyAt);
    const compactLabel = compactAt != null ? fmtGuideTokens(compactAt) : '';

    if (layout?.includeGuides && layout.heavyPct != null) {
      if (heavyLine) {
        setStyleIfChanged(heavyLine, 'bottom', `${layout.heavyPct.toFixed(1)}%`);
        heavyLine.classList.remove('hidden');
      }
      if (heavyPill) {
        setTextIfChanged(heavyPill, `Getting heavy · ${heavyLabel}`);
        setAttrIfChanged(heavyPill, 'aria-label', `Getting heavy guide at ${heavyLabel} tokens`);
        setStyleIfChanged(heavyPill, 'top', layout.heavyFlipDown ? `${layout.heavyTopPx ?? 3}px` : 'auto');
        setStyleIfChanged(heavyPill, 'bottom', layout.heavyFlipDown ? 'auto' : '4px');
      }

      if (layout.compactPct != null && compactAt != null) {
        if (compactLine) {
          setStyleIfChanged(compactLine, 'bottom', `${layout.compactPct.toFixed(1)}%`);
          compactLine.classList.remove('hidden');
        }
        if (compactPill) {
          setTextIfChanged(compactPill, `Auto-compact · ~${compactLabel}`);
          setAttrIfChanged(compactPill, 'aria-label', `Observed auto-compact guide around ${compactLabel} tokens`);
          setStyleIfChanged(compactPill, 'top', layout.compactFlipDown ? '3px' : 'auto');
          setStyleIfChanged(
            compactPill,
            'bottom',
            layout.compactFlipDown ? 'auto' : `${layout.compactBottomPx ?? 4}px`
          );
        }
      } else {
        compactLine?.classList.add('hidden');
      }
    } else {
      heavyLine?.classList.add('hidden');
      compactLine?.classList.add('hidden');
    }

    if (keyHeavy) {
      keyHeavy.classList.remove('hidden');
      setTextIfChanged(keyHeavyText, `Getting heavy: ${heavyLabel}`);
      setAttrIfChanged(keyHeavy, 'aria-label', `Getting heavy threshold ${heavyLabel} tokens`);
    }

    if (compactAt != null) {
      if (keyCompact) {
        setTextIfChanged(keyCompactText, `Auto-compact (observed): ~${compactLabel}`);
        setAttrIfChanged(keyCompact, 'aria-label', `Auto-compact observed around ${compactLabel} tokens`);
        keyCompact.classList.remove('hidden');
      }
      unlearnedSpan?.classList.add('hidden');
    } else {
      keyCompact?.classList.add('hidden');
      if (unlearnedSpan) {
        const msg =
          resolved.scanState === 'scanning'
            ? 'Checking chat history…'
            : 'No observed auto-compact yet on this model';
        setTextIfChanged(unlearnedSpan, msg);
        unlearnedSpan.classList.remove('hidden');
      }
    }

    if (adviceEl) {
      const adviceText = layout?.includeGuides
        ? 'Getting heavy · good time to /compact (same task) or start a fresh chat (new topic).'
        : `Chart is zoomed to recent replies; guide lines appear as your chat approaches ${heavyLabel}.`;
      setTextIfChanged(adviceEl, adviceText);
    }
  }

  function clearChartGuides(doc) {
    if (!doc) return;
    const $ = (id) => doc.getElementById(id);
    $('guide-line-heavy')?.classList.add('hidden');
    $('guide-line-compact')?.classList.add('hidden');
    $('guide-key-heavy')?.classList.add('hidden');
    $('guide-key-compact')?.classList.add('hidden');
    $('guide-key-unlearned')?.classList.add('hidden');
    setTextIfChanged($('guide-pill-heavy'), '');
    setTextIfChanged($('guide-pill-compact'), '');
    setTextIfChanged($('guide-key-heavy-text'), '');
    setTextIfChanged($('guide-key-compact-text'), '');
    setTextIfChanged($('guide-key-unlearned'), '');
    setTextIfChanged($('chart-advice'), '');
  }

  function buildGuideTooltipHtml(ttKey, snap, thresholds) {
    if (!snap && !thresholds) return '';
    if (snap && snap.hasData === false) return '';
    const resolved = thresholds
      ? resolveGuideThresholds(
          thresholds.contextWindow == null && snap?.contextWindow != null
            ? { ...thresholds, contextWindow: snap.contextWindow }
            : thresholds
        )
      : resolveGuideThresholds(snap);
    const contextWindow = resolved.contextWindow || Number(snap?.contextWindow) || 0;

    if (ttKey === 'guide-heavy') {
      const { heavyAt, heavyBasis, compactAt } = resolved;
      let basisLabel = 'Starter default (160k)';
      if (heavyBasis === 'learned') {
        basisLabel = '75% of observed auto-compact';
      } else if (heavyBasis === 'starter_capped' && contextWindow > 0) {
        basisLabel = `Starter (160k capped at 70% of ${fmtGuideTokens(contextWindow)})`;
      }
      const observedRow =
        compactAt != null
          ? `<div class="tt-row"><span class="tt-k">Observed auto-compact</span><span class="tt-v">~${fmtExact(compactAt)}</span></div>`
          : '';
      return `<div class="tt-head"><span>Getting heavy</span><span>${fmtGuideTokens(heavyAt)}</span></div>
        <div class="tt-row"><span class="tt-k">Basis</span><span class="tt-v">${esc(basisLabel)}</span></div>
        ${observedRow}
        <div class="tt-note">Good time to run /compact to keep this task going, or start a fresh chat for a new topic.</div>`;
    }

    if (ttKey === 'guide-compact') {
      const { compactAt, sampleCount } = resolved;
      if (compactAt == null || sampleCount < 1) return '';
      const sampleText = sampleCount === 1 ? '1 observed chat' : `Median of ${sampleCount} chats`;
      const noteText =
        sampleCount === 1
          ? 'Context size just before automatic compaction fired on this model (excludes /compact, model switches, and helper checkpoints). Refines as more chats compact.'
          : 'Median context size just before automatic compaction fired on this model on your machine (excludes /compact, model switches, and helper checkpoints).';
      return `<div class="tt-head"><span>Auto-compact (observed)</span><span>~${fmtGuideTokens(compactAt)}</span></div>
        <div class="tt-row"><span class="tt-k">Local sample</span><span class="tt-v">${esc(sampleText)}</span></div>
        <div class="tt-row"><span class="tt-k">Exact median</span><span class="tt-v">${fmtExact(compactAt)}</span></div>
        <div class="tt-note">${esc(noteText)}</div>`;
    }

    return '';
  }

  globalThis.__ContextMonitorChartGuides = {
    fmtGuideTokens,
    resolveGuideThresholds,
    computeChartLayout,
    renderChartGuides,
    clearChartGuides,
    buildGuideTooltipHtml,
  };
})();
