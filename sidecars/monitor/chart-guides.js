(() => {
  const DEFAULT_HEAVY_AT = 160_000;
  const MAX_CHART_STEPS = 40;
  const REVEAL_RATIO = 0.52;
  const HEADROOM_FACTOR = 1.12;
  const LEARNED_HEAVY_RATIO = 0.75;
  const STARTER_CAP_RATIO = 0.7;

  function fmtGuideTokens(n) {
    const raw = Number(n);
    const v = Number.isFinite(raw) ? Math.max(0, raw) : 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 10_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(2).replace(/\.00$/, '')}k`;
    return String(Math.round(v));
  }

  function fmtExact(n) {
    const v = Number(n);
    return Number.isFinite(v) ? Math.round(v).toLocaleString() : '0';
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function niceScaleMax(rawMax) {
    const v = Math.max(1, Number(rawMax) || 1);
    const exp = Math.pow(10, Math.floor(Math.log10(v)));
    const frac = v / exp;
    let nice;
    if (frac <= 1) nice = 1;
    else if (frac <= 1.2) nice = 1.2;
    else if (frac <= 1.5) nice = 1.5;
    else if (frac <= 2) nice = 2;
    else if (frac <= 2.5) nice = 2.5;
    else if (frac <= 3) nice = 3;
    else if (frac <= 4) nice = 4;
    else if (frac <= 5) nice = 5;
    else if (frac <= 6) nice = 6;
    else if (frac <= 8) nice = 8;
    else nice = 10;
    return nice * exp;
  }

  function resolveGuideThresholds(snap) {
    const guide = snap?.compactionGuide;
    const rawWindow = Number(snap?.contextWindow);
    const contextWindow = Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : 0;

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

    let heavyAt;
    let heavyBasis;

    if (compactAt != null) {
      const rawHeavy = Number(guide?.heavyAt);
      heavyAt = Number.isFinite(rawHeavy) && rawHeavy > 0
        ? Math.round(rawHeavy)
        : Math.round(compactAt * LEARNED_HEAVY_RATIO);
      heavyBasis =
        guide?.heavyBasis === 'learned' ||
        guide?.heavyBasis === 'starter_capped' ||
        guide?.heavyBasis === 'starter_default'
          ? guide.heavyBasis
          : 'learned';
    } else {
      const starterCap = contextWindow > 0 ? Math.round(contextWindow * STARTER_CAP_RATIO) : DEFAULT_HEAVY_AT;
      const defaultHeavy = Math.min(DEFAULT_HEAVY_AT, starterCap);
      const defaultBasis =
        contextWindow > 0 && starterCap < DEFAULT_HEAVY_AT ? 'starter_capped' : 'starter_default';
      const rawHeavy = Number(guide?.heavyAt);
      heavyAt =
        Number.isFinite(rawHeavy) && rawHeavy > 0 && guide?.heavyBasis !== 'learned'
          ? Math.round(rawHeavy)
          : defaultHeavy;
      heavyBasis =
        guide?.heavyBasis === 'starter_capped' || guide?.heavyBasis === 'starter_default'
          ? guide.heavyBasis
          : defaultBasis;
    }

    return {
      compactAt,
      sampleCount,
      heavyAt,
      heavyBasis,
      scanState,
      contextWindow,
    };
  }

  function computeChartLayout(steps, thresholds) {
    const resolved =
      thresholds &&
      typeof thresholds.heavyAt === 'number' &&
      Number.isFinite(thresholds.heavyAt) &&
      thresholds.heavyAt > 0
        ? thresholds
        : resolveGuideThresholds(thresholds);

    const heavyAt = resolved.heavyAt;
    const validSample =
      resolved.sampleCount === undefined ||
      (Number.isFinite(Number(resolved.sampleCount)) && Number(resolved.sampleCount) >= 1);
    const rawCompact = Number(resolved.compactAt);
    const compactAt =
      validSample && resolved.compactAt != null && Number.isFinite(rawCompact) && rawCompact > 0
        ? rawCompact
        : null;

    const chartSteps = Array.isArray(steps) ? steps.slice(-MAX_CHART_STEPS) : [];
    const maxBar = chartSteps.length > 0
      ? Math.max(...chartSteps.map((s) => Number(s?.totalContext) || 0), 1)
      : 1;
    const includeGuides = maxBar >= heavyAt * REVEAL_RATIO;
    const rawMax = includeGuides
      ? Math.max(maxBar, compactAt ?? 0, heavyAt) * HEADROOM_FACTOR
      : maxBar * HEADROOM_FACTOR;
    const scaleMax = niceScaleMax(rawMax);
    const clampPct = (v) => Math.min(94, Math.max(6, (v / scaleMax) * 100));
    const heavyPct = includeGuides ? clampPct(heavyAt) : null;
    const compactPct = includeGuides && compactAt != null ? clampPct(compactAt) : null;

    const compactFlipDown = compactPct != null && compactPct >= 86;
    const heavyNeedsDown =
      heavyPct != null &&
      (heavyPct >= 86 ||
        (compactPct != null &&
          (compactFlipDown
            ? compactPct - heavyPct < 38
            : Math.abs(compactPct - heavyPct) < 16)));
    const heavyFlipDown = heavyNeedsDown && heavyPct >= 18;
    const heavyTopPx = heavyFlipDown
      ? compactFlipDown && compactPct != null
        ? Math.max(3, Math.ceil(24 - (compactPct - heavyPct) * 1.18))
        : 3
      : null;
    const compactBottomPx =
      compactPct != null && !compactFlipDown
        ? !heavyFlipDown && heavyPct != null && Math.abs(compactPct - heavyPct) < 16
          ? Math.max(4, Math.ceil(25 - (compactPct - heavyPct) * 1.18))
          : 4
        : null;

    return {
      chartSteps,
      maxBar,
      includeGuides,
      scaleMax,
      heavyAt,
      compactAt,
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
    const resolved =
      thresholds && typeof thresholds.heavyAt === 'number'
        ? thresholds
        : resolveGuideThresholds(thresholds);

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

    const heavyAt = layout?.heavyAt ?? resolved.heavyAt;
    const compactAt =
      resolved.sampleCount >= 1 && resolved.compactAt != null
        ? resolved.compactAt
        : layout?.compactAt ?? null;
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
    if (snap && snap.hasData === false && !thresholds) return '';
    const resolved =
      thresholds && typeof thresholds.heavyAt === 'number'
        ? thresholds
        : resolveGuideThresholds(snap);
    const contextWindow = Number(resolved.contextWindow ?? snap?.contextWindow) || 0;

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
      if (compactAt == null) return '';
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
