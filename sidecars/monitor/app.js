(() => {
  const POLL_MS = 1200;
  const STALE_AFTER_MS = POLL_MS * 4;
  const MAX_BACKOFF_MS = 5000;

  const sharedUi = globalThis.__ContextMonitorUiUtils || {};
  const {
    fmtGuideTokens,
    fmtExact,
    esc,
    niceScaleMax,
    fmtDuration,
    fmtClock,
    fmtBytes,
    fmtSignedTokens,
    fmtSignedExact,
  } = sharedUi;

  function fmtDelta(d, compacted) {
    const n = Number(d) || 0;
    if (compacted) return n < 0 ? `Shrank by ${fmtGuideTokens(Math.abs(n))}` : 'Compacted';
    if (!n) return 'No change';
    return n > 0 ? `+${fmtGuideTokens(n)} added` : `-${fmtGuideTokens(Math.abs(n))}`;
  }

  function cacheTier(pct) {
    if (pct >= 70) return 'good';
    if (pct >= 30) return 'mid';
    return 'cold';
  }

  const helpers = {
    fmtTokens: fmtGuideTokens,
    fmtGuideTokens,
    fmtExact,
    fmtSignedTokens,
    fmtSignedExact,
    fmtDelta,
    fmtBytes,
    fmtClock,
    fmtDuration,
    esc,
    cacheTier,
    niceScaleMax,
  };

  function createMonitorApp(env = {}) {
    const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
    const doc = env.document ?? win?.document ?? (typeof document !== 'undefined' ? document : undefined);
    if (!win || !doc) {
      throw new Error('createMonitorApp requires window and document');
    }

    const loc = env.location ?? win.location ?? (typeof location !== 'undefined' ? location : { search: '' });
    const nav = env.navigator ?? win.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
    const fetchFn = env.fetch ?? win.fetch?.bind(win) ?? (typeof fetch !== 'undefined' ? fetch : undefined);
    const getStyle = env.getComputedStyle ?? win.getComputedStyle?.bind(win) ?? (typeof getComputedStyle !== 'undefined' ? getComputedStyle : undefined);
    const MutationObs = env.MutationObserver ?? win.MutationObserver ?? (typeof MutationObserver !== 'undefined' ? MutationObserver : undefined);
    const SearchParams = env.URLSearchParams ?? win.URLSearchParams ?? URLSearchParams;
    const setT = env.setTimeout ?? win.setTimeout?.bind(win) ?? setTimeout;
    const clearT = env.clearTimeout ?? win.clearTimeout?.bind(win) ?? clearTimeout;
    const setInt = env.setInterval ?? win.setInterval?.bind(win) ?? setInterval;
    const clearInt = env.clearInterval ?? win.clearInterval?.bind(win) ?? clearInterval;
    const raf = env.requestAnimationFrame ?? win.requestAnimationFrame?.bind(win) ?? ((fn) => setT(fn, 16));
    const caf = env.cancelAnimationFrame ?? win.cancelAnimationFrame?.bind(win) ?? clearT;
    const now = env.now ?? (() => Date.now());
    const log = env.console ?? console;
    const chartGuides =
      'chartGuides' in env
        ? env.chartGuides
        : win.__ContextMonitorChartGuides ?? globalThis.__ContextMonitorChartGuides ?? null;
    const calmSummary =
      'calmSummary' in env
        ? env.calmSummary
        : win.__ContextMonitorCalmSummary ?? globalThis.__ContextMonitorCalmSummary ?? null;
    const headsUp =
      'headsUp' in env
        ? env.headsUp
        : win.__ContextMonitorHeadsUp ?? globalThis.__ContextMonitorHeadsUp ?? null;
    const changeNote =
      'changeNote' in env
        ? env.changeNote
        : win.__ContextMonitorChangeNote ?? globalThis.__ContextMonitorChangeNote ?? null;
    const updaterMod =
      'updaterUi' in env
        ? env.updaterUi
        : win.__ContextMonitorUpdater ?? globalThis.__ContextMonitorUpdater ?? null;

    const $ = (id) => doc.getElementById(id);
    const params = new SearchParams(loc?.search || '');

    const isHidden = () =>
      Boolean(doc.hidden || win.innerWidth === 0 || win.innerHeight === 0);

    let destroyed = false;
    let activeConv = '';
    let renderedConvId = '';
    let etag = '';
    let lastSnap = null;
    let pollTimer = 0;
    let pollInFlight = false;
    let repollQueued = false;
    let wasHidden = isHidden();
    let lastOk = 0;
    let consecutiveErrors = 0;
    let lastErr = '';
    let tooltipEl = null;
    let activeTip = null;
    let restoringFocus = false;
    let reconcilingDom = false;
    let repliesOpen = true;
    let showAllSteps = false;
    let copyTimer = 0;
    let highlightTimer = 0;
    let freshnessTimer = 0;
    let resizeRaf = 0;
    let themeObserver = null;

    const stepByTurn = new Map();
    const nodeKeys = new WeakMap();
    const barParts = new WeakMap();
    const rowParts = new WeakMap();

    const getConvId = () => win.sidecar?.conversationId || params.get('conversationId') || '';

    const updaterUi = updaterMod?.createUpdaterUi
      ? updaterMod.createUpdaterUi({
          window: win,
          document: doc,
          navigator: nav,
          location: loc,
          getFetch: () => (win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : fetchFn),
          setTimeout: setT,
          clearTimeout: clearT,
          onOpen: hideTooltip,
          onTriggerPoll: () => {
            if (destroyed) return;
            if (pollInFlight) {
              repollQueued = true;
              return;
            }
            poll();
          },
          onReload: env.onReload,
        })
      : null;

    // Keyed minimal-move DOM reconciliation: removes obsolete children first and only
    // calls insertBefore when a child is out of position, preserving hover and focus.
    function reconcileChildren(parent, items, getKey, createNode, updateNode) {
      if (!parent) return;
      const existing = new Map();
      const children = Array.from(parent.children);
      const desiredKeys = new Set(items.map((it, idx) => getKey(it, idx)));

      for (const child of children) {
        const k = nodeKeys.get(child);
        if (k === undefined || !desiredKeys.has(k) || existing.has(k)) {
          child.remove();
        } else {
          existing.set(k, child);
        }
      }

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const key = getKey(item, i);
        let node = existing.get(key);
        if (!node) {
          node = createNode(item, i);
          nodeKeys.set(node, key);
        }
        updateNode(node, item, i);
        const current = parent.children[i] || null;
        if (current !== node) {
          parent.insertBefore(node, current);
        }
      }
    }

    function isElementVisible(el) {
      if (!el || !el.isConnected) return false;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.classList?.contains('hidden')) return false;
        cur = cur.parentElement;
      }
      return true;
    }

    function describeElement(el) {
      if (!el || el.nodeType !== 1) return null;
      if (el.id) return { id: el.id };
      if (el.dataset?.tt) {
        return {
          tt: el.dataset.tt,
          turn: el.dataset.turn ?? '',
          ttIdx: el.dataset.ttIdx ?? '',
        };
      }
      return null;
    }

    function sameDesc(a, b) {
      if (!a || !b) return false;
      if (a.id || b.id) return a.id === b.id;
      return a.tt === b.tt && a.turn === b.turn && a.ttIdx === b.ttIdx;
    }

    function resolveElement(desc) {
      if (!desc) return null;
      if (desc.id) return $(desc.id);
      if (!desc.tt) return null;
      let selector = `[data-tt="${desc.tt}"]`;
      if (desc.turn !== '') selector += `[data-turn="${desc.turn}"]`;
      if (desc.ttIdx !== '') selector += `[data-tt-idx="${desc.ttIdx}"]`;
      return doc.querySelector(selector);
    }

    // Sync light/dark data-theme from host CSS variables (same pattern as native sidecars).
    function syncTheme() {
      if (!doc.documentElement) return;
      const probe = doc.createElement('span');
      probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
      doc.documentElement.appendChild(probe);
      const c = getStyle ? String(getStyle(probe)?.color || '') : '';
      probe.remove();
      const nums = (c.match(/[\d.]+/g) || []).map(Number);
      if (nums.length < 3) return;
      const scale = c.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      doc.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
    }

    syncTheme();
    if (typeof MutationObs === 'function' && doc.documentElement) {
      themeObserver = new MutationObs(syncTheme);
      themeObserver.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ['style'],
      });
    }

    // Clickable conversation ID copy
    function restoreConvIdLabel() {
      const btn = $('conv-id');
      if (!btn) return;
      const id = lastSnap?.conversationId || getConvId();
      btn.textContent = id ? id.slice(0, 8) : '';
      btn.classList.remove('copied');
    }

    async function copyConvId() {
      const id = lastSnap?.conversationId || getConvId();
      const btn = $('conv-id');
      if (!id || !btn) return;
      let ok = false;
      try {
        if (nav?.clipboard?.writeText) {
          await nav.clipboard.writeText(id);
          ok = true;
        }
      } catch {
        ok = false;
      }
      if (!ok && doc.body) {
        const ta = doc.createElement('textarea');
        ta.value = id;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
        doc.body.appendChild(ta);
        ta.select?.();
        try {
          ok = Boolean(doc.execCommand?.('copy'));
        } catch {
          ok = false;
        }
        ta.remove();
      }
      if (!ok || destroyed) return;
      clearT(copyTimer);
      btn.textContent = 'Copied';
      btn.classList.add('copied');
      copyTimer = setT(() => {
        if (!destroyed) restoreConvIdLabel();
      }, 1200);
    }

    // Shared floating tooltip with viewport clamping
    function getTooltipEl() {
      if (!tooltipEl) tooltipEl = $('cm-tooltip');
      return tooltipEl;
    }

    function hideTooltip() {
      const el = getTooltipEl();
      if (el) el.classList.add('hidden');
      activeTip = null;
    }

    function positionTooltip(clientX, clientY, anchorEl) {
      const el = getTooltipEl();
      if (!el || el.classList.contains('hidden')) return;
      const hasCoords = Number.isFinite(clientX) && Number.isFinite(clientY);
      if (!hasCoords && !anchorEl) return;
      const margin = 8;
      const vw = win.innerWidth;
      const vh = win.innerHeight;
      // Reset prior edge coordinates before measuring so max-width does not wrap against an old left/top.
      el.style.left = '0px';
      el.style.top = '0px';
      const rect = el.getBoundingClientRect();

      let x;
      let y;
      if (hasCoords) {
        x = clientX - rect.width / 2;
        y = clientY - rect.height - 12;
        if (y < margin) y = clientY + 14;
      } else {
        const ar = anchorEl.getBoundingClientRect();
        x = ar.left + ar.width / 2 - rect.width / 2;
        y = ar.top - rect.height - 8;
        if (y < margin) y = ar.bottom + 8;
      }

      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      x = Math.max(margin, Math.min(vw - rect.width - margin, x));
      y = Math.max(margin, Math.min(vh - rect.height - margin, y));
      el.style.left = `${Math.round(x)}px`;
      el.style.top = `${Math.round(y)}px`;
    }

    function buildTooltipHtml(target) {
      const key = target.dataset?.tt;
      if (!key) return '';
      if (key === 'guide-heavy' || key === 'guide-compact') {
        if (!lastSnap?.hasData || !chartGuides?.buildGuideTooltipHtml) return '';
        const thresholds = chartGuides.resolveGuideThresholds(lastSnap);
        return chartGuides.buildGuideTooltipHtml(key, lastSnap, thresholds);
      }
      if (!calmSummary?.buildTooltipHtml) return '';
      const step = target.dataset?.turn != null ? stepByTurn.get(Number(target.dataset.turn)) : undefined;
      return calmSummary.buildTooltipHtml(key, { snap: lastSnap, step, doc });
    }

    function showTooltipFor(target, clientX, clientY, trigger) {
      if (!isElementVisible(target)) {
        hideTooltip();
        return;
      }
      const html = buildTooltipHtml(target);
      if (!html) {
        hideTooltip();
        return;
      }
      const el = getTooltipEl();
      if (!el) return;
      const pos = Number.isFinite(clientX) && Number.isFinite(clientY)
        ? { x: clientX, y: clientY }
        : null;
      activeTip = {
        target,
        desc: describeElement(target),
        trigger: trigger || (pos ? 'pointer' : 'focus'),
        pos,
      };
      if (el.innerHTML !== html) el.innerHTML = html;
      el.classList.remove('hidden');
      positionTooltip(pos?.x, pos?.y, target);
    }

    function resolveVisibleTipTarget() {
      if (!activeTip) return null;
      const resolved = activeTip.target?.isConnected
        ? activeTip.target
        : resolveElement(activeTip.desc);
      if (!resolved || !isElementVisible(resolved)) {
        hideTooltip();
        return null;
      }
      activeTip.target = resolved;
      return resolved;
    }

    function syncActiveTooltip() {
      if (!activeTip) return;
      const tipEl = getTooltipEl();
      if (!tipEl || tipEl.classList.contains('hidden')) {
        activeTip = null;
        return;
      }

      const resolved = resolveVisibleTipTarget();
      if (!resolved) return;

      const html = buildTooltipHtml(resolved);
      if (!html) {
        hideTooltip();
        return;
      }
      if (tipEl.innerHTML !== html) tipEl.innerHTML = html;
      const pos = activeTip.trigger === 'pointer' ? activeTip.pos : null;
      positionTooltip(pos?.x, pos?.y, resolved);
    }

    function toElement(node) {
      if (!node) return null;
      return node.nodeType === 1 ? node : node.parentElement || null;
    }

    function onPointerOver(e) {
      const eventEl = toElement(e.target);
      const stepRow = eventEl?.closest?.('.step-row[data-turn]');
      if (stepRow) {
        setLinkedBar(Number(stepRow.dataset.turn));
      } else if (!eventEl?.closest?.('.steps-list')) {
        setLinkedBar(null);
      }

      const target = eventEl?.closest?.('[data-tt]');
      if (!target || updaterUi?.isOpen?.()) {
        if (activeTip?.trigger === 'pointer') hideTooltip();
        return;
      }
      showTooltipFor(target, e.clientX, e.clientY, 'pointer');
    }

    function onPointerMove(e) {
      if (!activeTip || activeTip.trigger !== 'pointer') return;
      const eventEl = toElement(e.target);
      if (!eventEl || !activeTip.target.contains(eventEl)) {
        const next = eventEl?.closest?.('[data-tt]');
        if (next) {
          showTooltipFor(next, e.clientX, e.clientY, 'pointer');
        } else {
          hideTooltip();
        }
        return;
      }
      if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
        activeTip.pos = { x: e.clientX, y: e.clientY };
      }
      positionTooltip(activeTip.pos?.x, activeTip.pos?.y, activeTip.target);
    }

    function onPointerOut(e) {
      const eventEl = toElement(e.target);
      const relatedEl = toElement(e.relatedTarget);
      const outRow = eventEl?.closest?.('.step-row[data-turn]');
      if (outRow && !relatedEl?.closest?.(`.step-row[data-turn="${outRow.dataset.turn}"]`)) {
        const nextRow = relatedEl?.closest?.('.step-row[data-turn]');
        setLinkedBar(nextRow ? Number(nextRow.dataset.turn) : null);
      }

      if (!activeTip || activeTip.trigger !== 'pointer') return;
      const related = relatedEl?.closest?.('[data-tt]');
      if (!related) hideTooltip();
    }

    function onFocusIn(e) {
      if (restoringFocus) return;
      if (updaterUi?.isOpen?.()) return;
      const eventEl = toElement(e.target);
      const target = eventEl?.closest?.('[data-tt]');
      if (!target) return;
      if (activeTip?.trigger === 'pointer' && activeTip.target === target) return;
      showTooltipFor(target, undefined, undefined, 'focus');
    }

    function onFocusOut(e) {
      if (restoringFocus || reconcilingDom) return;
      if (!activeTip || activeTip.trigger !== 'focus') return;
      const eventEl = toElement(e.target);
      if (eventEl?.closest?.('[data-tt]') !== activeTip.target) return;
      const relatedEl = toElement(e.relatedTarget);
      if (!relatedEl || !activeTip.target.contains(relatedEl)) {
        hideTooltip();
      }
    }

    function onKeyDown(e) {
      if (e.key === 'Escape') {
        if (updaterUi?.isOpen?.()) {
          updaterUi.close(true);
          return;
        }
        if (activeTip) hideTooltip();
      }
    }

    // Chart <-> Step linking
    function setLinkedBar(turnNum) {
      doc.querySelectorAll('.bar-col.bar-linked').forEach((el) => el.classList.remove('bar-linked'));
      if (turnNum == null) return;
      const bar = doc.querySelector(`.bar-col[data-turn="${turnNum}"]`);
      if (bar) bar.classList.add('bar-linked');
    }

    function clearStepHighlights() {
      clearT(highlightTimer);
      highlightTimer = 0;
      doc.querySelectorAll('.step-row.step-highlight').forEach((el) => el.classList.remove('step-highlight'));
    }

    function clearDynamicLists() {
      const wrap = $('chart-wrap');
      const list = $('steps-list');
      const xAxis = $('chart-axis-x');
      if (wrap) reconcileChildren(wrap, [], (s) => String(s.turnNum), createBarNode, () => {});
      if (list) reconcileChildren(list, [], (s) => String(s.turnNum), createStepRowNode, () => {});
      if (xAxis) xAxis.textContent = '';
      chartGuides?.clearChartGuides?.(doc);
    }

    function blurDashboardFocus() {
      const dash = $('dashboard');
      const active = doc.activeElement;
      if (dash && active && active !== doc.body && active !== doc.documentElement && dash.contains(active)) {
        active.blur?.();
      }
    }

    function resetConversationState(ensureEmptyVisible = false) {
      hideTooltip();
      setLinkedBar(null);
      clearStepHighlights();
      blurDashboardFocus();
      clearDynamicLists();
      headsUp?.clearHeadsUpBanner?.(doc);
      changeNote?.clearChangeNote?.(doc);
      $('dashboard')?.classList.add('hidden');
      renderedConvId = '';
      lastSnap = null;
      stepByTurn.clear();
      if (ensureEmptyVisible) {
        const emptyCard = $('empty-state');
        if (emptyCard) {
          emptyCard.classList.remove('is-error');
          emptyCard.classList.remove('hidden');
        }
        const emptyIcon = emptyCard?.querySelector('.empty-icon');
        if (emptyIcon) emptyIcon.textContent = '◎';
        const emptyHeading = $('empty-heading');
        if (emptyHeading) emptyHeading.textContent = 'Waiting for first reply';
        const emptySub = $('empty-sub');
        if (emptySub) {
          emptySub.textContent =
            'Chat space and fast-memory status will appear automatically as soon as the model responds.';
        }
        const emptyDetail = $('empty-error-detail');
        if (emptyDetail) {
          emptyDetail.textContent = '';
          emptyDetail.classList.add('hidden');
        }
      }
    }

    function captureFocusDesc() {
      const active = doc.activeElement;
      if (!active || active === doc.body || active === doc.documentElement) return null;
      return describeElement(active);
    }

    function restoreFocusIfNeeded(desc) {
      if (!desc) return;
      const target = resolveElement(desc);
      if (!target || !isElementVisible(target)) {
        const active = doc.activeElement;
        if (active && active !== doc.body && active !== doc.documentElement) {
          const activeDesc = describeElement(active);
          if (activeDesc && sameDesc(activeDesc, desc)) {
            active.blur?.();
          }
        }
        return;
      }
      if (doc.activeElement !== target) {
        restoringFocus = true;
        try {
          target.focus({ preventScroll: true });
        } finally {
          restoringFocus = false;
        }
      }
    }

    function jumpToStep(turnNum) {
      if (!lastSnap?.steps?.length) return;
      let needRender = false;
      if (!repliesOpen) {
        repliesOpen = true;
        needRender = true;
      }
      let row = doc.querySelector(`.step-row[data-turn="${turnNum}"]`);
      if (!row && !showAllSteps && lastSnap.steps.length > 20) {
        showAllSteps = true;
        needRender = true;
      }
      if (needRender) {
        reconcilingDom = true;
        try {
          renderSteps(lastSnap.steps);
        } finally {
          reconcilingDom = false;
        }
        row = doc.querySelector(`.step-row[data-turn="${turnNum}"]`);
      }
      if (!row) return;
      clearStepHighlights();
      row.classList.add('step-highlight');
      const reducedMotion = Boolean(win.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
      row.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
      highlightTimer = setT(() => {
        if (!destroyed) row.classList.remove('step-highlight');
      }, 1600);
    }

    function onChartClick(e) {
      const bar = toElement(e.target)?.closest?.('.bar-col[data-turn]');
      if (bar) jumpToStep(Number(bar.dataset.turn));
    }

    function onChartKeyDown(e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const bar = toElement(e.target)?.closest?.('.bar-col[data-turn]');
      if (!bar) return;
      e.preventDefault();
      jumpToStep(Number(bar.dataset.turn));
    }

    function onRepliesToggleClick() {
      if (!lastSnap?.steps?.length) return;
      const prevFocusDesc = captureFocusDesc();
      repliesOpen = !repliesOpen;
      reconcilingDom = true;
      try {
        renderSteps(lastSnap.steps);
      } finally {
        reconcilingDom = false;
      }
      restoreFocusIfNeeded(prevFocusDesc);
      syncActiveTooltip();
    }

    function onStepsToggleClick() {
      if (!lastSnap?.steps?.length) return;
      const prevFocusDesc = captureFocusDesc();
      showAllSteps = !showAllSteps;
      reconcilingDom = true;
      try {
        renderSteps(lastSnap.steps);
      } finally {
        reconcilingDom = false;
      }
      restoreFocusIfNeeded(prevFocusDesc);
      syncActiveTooltip();
    }

    function renderFreshness() {
      calmSummary?.renderFreshness?.(doc, lastSnap, now());
    }

    function createBarNode() {
      const col = doc.createElement('div');
      col.className = 'bar-col';
      col.setAttribute('tabindex', '0');
      col.dataset.tt = 'bar';

      const markersEl = doc.createElement('div');
      markersEl.className = 'bar-markers';
      const compactedDot = doc.createElement('span');
      compactedDot.className = 'bar-marker compacted-dot';
      compactedDot.setAttribute('aria-hidden', 'true');
      const switchDot = doc.createElement('span');
      switchDot.className = 'bar-marker switch-dot';
      switchDot.setAttribute('aria-hidden', 'true');

      const stackEl = doc.createElement('div');
      stackEl.className = 'bar-stack';
      const reusedEl = doc.createElement('div');
      reusedEl.className = 'seg-reused';
      const freshEl = doc.createElement('div');
      freshEl.className = 'seg-fresh';

      stackEl.appendChild(reusedEl);
      stackEl.appendChild(freshEl);
      col.appendChild(stackEl);

      barParts.set(col, {
        markersEl,
        compactedDot,
        switchDot,
        stackEl,
        reusedEl,
        freshEl,
      });
      return col;
    }

    function updateBarNode(col, s, scaleMax) {
      const parts = barParts.get(col);
      const rawTotal = Number(s.totalContext);
      const safeTotal = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0;
      const safeScale = Number.isFinite(scaleMax) && scaleMax > 0 ? scaleMax : 1;
      const totalH = Math.max(3, Math.min(100, (safeTotal / safeScale) * 100));
      const rawCached = Number(s.cacheReadTokens);
      const safeCached = Number.isFinite(rawCached) && rawCached > 0 ? rawCached : 0;
      const reusedShare = safeTotal > 0 ? Math.min(100, Math.max(0, (safeCached / safeTotal) * 100)) : 0;
      const freshShare = 100 - reusedShare;

      col.classList.toggle('compacted-bar', Boolean(s.compacted));
      col.classList.toggle('switch-bar', Boolean(s.modelSwitched));
      const turnStr = String(s.turnNum);
      if (col.dataset.turn !== turnStr) col.dataset.turn = turnStr;
      const hitNum = Number(s.cacheHitPct);
      const safeHit = Number.isFinite(hitNum) ? hitNum : 0;
      const label = `Reply ${s.turnNum}: ${fmtExact(safeTotal)} tokens, ${safeHit}% reused`;
      if (col.getAttribute('aria-label') !== label) col.setAttribute('aria-label', label);

      const { markersEl, compactedDot, switchDot, stackEl, reusedEl, freshEl } = parts;
      if (s.compacted || s.modelSwitched) {
        if (markersEl.parentNode !== col) col.insertBefore(markersEl, stackEl);
        if (s.compacted) {
          if (markersEl.firstChild !== compactedDot) {
            markersEl.insertBefore(compactedDot, markersEl.firstChild);
          }
        } else if (compactedDot.parentNode === markersEl) {
          compactedDot.remove();
        }
        if (s.modelSwitched) {
          if (switchDot.parentNode !== markersEl) markersEl.appendChild(switchDot);
        } else if (switchDot.parentNode === markersEl) {
          switchDot.remove();
        }
      } else if (markersEl.parentNode === col) {
        markersEl.remove();
      }

      stackEl.style.height = `${totalH.toFixed(2)}%`;
      reusedEl.style.height = `${reusedShare.toFixed(2)}%`;
      freshEl.style.height = `${freshShare.toFixed(2)}%`;
    }

    function renderChart(steps, snap = lastSnap) {
      const wrap = $('chart-wrap');
      const yMaxEl = $('chart-y-max');
      const yMidEl = $('chart-y-mid');
      const xAxisEl = $('chart-axis-x');
      const chartSteps = Array.isArray(steps) ? steps.slice(-40) : [];
      if (!chartSteps.length) {
        reconcileChildren(wrap, [], (s) => String(s.turnNum), createBarNode, () => {});
        yMaxEl.textContent = '0';
        yMidEl.textContent = '0';
        xAxisEl.textContent = '';
        chartGuides?.clearChartGuides?.(doc);
        return;
      }

      const thresholds = chartGuides?.resolveGuideThresholds?.(snap) || null;
      const layout = chartGuides?.computeChartLayout?.(chartSteps, thresholds) || null;
      const rawFallbackMax = Math.max(
        ...chartSteps.map((s) => {
          const t = Number(s?.totalContext);
          return Number.isFinite(t) && t > 0 ? t : 0;
        }),
        1
      );
      const rawScaleMax = layout ? layout.scaleMax : niceScaleMax(rawFallbackMax);
      const scaleMax = Number.isFinite(rawScaleMax) && rawScaleMax > 0 ? rawScaleMax : 1;
      yMaxEl.textContent = fmtGuideTokens(scaleMax);
      yMidEl.textContent = fmtGuideTokens(scaleMax / 2);

      reconcileChildren(
        wrap,
        chartSteps,
        (s) => String(s.turnNum),
        createBarNode,
        (node, s) => updateBarNode(node, s, scaleMax)
      );

      const first = chartSteps[0].turnNum;
      const last = chartSteps[chartSteps.length - 1].turnNum;
      const leftText = `Reply #${first}`;
      const rightText = first === last ? 'click bar to jump' : `Reply #${last}`;
      if (xAxisEl.children.length !== 2) {
        xAxisEl.textContent = '';
        xAxisEl.appendChild(doc.createElement('span'));
        xAxisEl.appendChild(doc.createElement('span'));
      }
      if (xAxisEl.children[0].textContent !== leftText) xAxisEl.children[0].textContent = leftText;
      if (xAxisEl.children[1].textContent !== rightText) xAxisEl.children[1].textContent = rightText;

      if (chartGuides && layout && thresholds) {
        chartGuides.renderChartGuides(doc, layout, thresholds);
      }
    }

    function createChipNode() {
      return doc.createElement('span');
    }

    function updateChipNode(chipEl, spec) {
      if (chipEl.className !== spec.cls) chipEl.className = spec.cls;
      if (chipEl.textContent !== spec.text) chipEl.textContent = spec.text;
      if (spec.title != null) {
        if (chipEl.getAttribute('title') !== spec.title) chipEl.setAttribute('title', spec.title);
      } else if (chipEl.hasAttribute('title')) {
        chipEl.removeAttribute('title');
      }
      if (spec.tt) {
        if (chipEl.getAttribute('tabindex') !== '0') chipEl.setAttribute('tabindex', '0');
        if (chipEl.dataset.tt !== spec.tt) chipEl.dataset.tt = spec.tt;
        if (chipEl.dataset.turn !== spec.turn) chipEl.dataset.turn = spec.turn;
        if (spec.ttIdx != null) {
          if (chipEl.dataset.ttIdx !== spec.ttIdx) chipEl.dataset.ttIdx = spec.ttIdx;
        } else if ('ttIdx' in chipEl.dataset) {
          delete chipEl.dataset.ttIdx;
        }
      } else {
        if (chipEl.hasAttribute('tabindex')) chipEl.removeAttribute('tabindex');
        if ('tt' in chipEl.dataset) delete chipEl.dataset.tt;
        if ('turn' in chipEl.dataset) delete chipEl.dataset.turn;
        if ('ttIdx' in chipEl.dataset) delete chipEl.dataset.ttIdx;
      }
    }

    function createStepRowNode() {
      const row = doc.createElement('div');
      row.className = 'step-row';

      const head = doc.createElement('div');
      head.className = 'step-head';
      const headLeft = doc.createElement('div');
      headLeft.className = 'step-head-left';

      const numEl = doc.createElement('span');
      numEl.className = 'step-num';
      const totalEl = doc.createElement('span');
      totalEl.className = 'step-total';
      const deltaEl = doc.createElement('span');
      deltaEl.className = 'step-delta';
      const clockEl = doc.createElement('span');
      clockEl.className = 'small muted';

      headLeft.appendChild(numEl);
      headLeft.appendChild(totalEl);
      headLeft.appendChild(clockEl);

      const hitEl = doc.createElement('span');
      hitEl.className = 'hit-badge';
      hitEl.setAttribute('tabindex', '0');
      hitEl.dataset.tt = 'hit';

      head.appendChild(headLeft);
      head.appendChild(hitEl);

      const metrics = doc.createElement('div');
      metrics.className = 'step-metrics';
      const cachedEl = doc.createElement('span');
      const freshEl = doc.createElement('span');
      const outEl = doc.createElement('span');
      metrics.appendChild(cachedEl);
      metrics.appendChild(freshEl);
      metrics.appendChild(outEl);

      const signalsEl = doc.createElement('div');
      signalsEl.className = 'step-signals';

      row.appendChild(head);
      row.appendChild(metrics);

      rowParts.set(row, {
        headLeft,
        numEl,
        totalEl,
        deltaEl,
        clockEl,
        hitEl,
        cachedEl,
        freshEl,
        outEl,
        signalsEl,
      });
      return row;
    }

    function updateStepRowNode(row, s) {
      const parts = rowParts.get(row);
      const turnStr = String(s.turnNum);
      if (row.dataset.turn !== turnStr) row.dataset.turn = turnStr;

      const numText = `#${s.turnNum}`;
      if (parts.numEl.textContent !== numText) parts.numEl.textContent = numText;

      const totalText = fmtGuideTokens(s.totalContext);
      if (parts.totalEl.textContent !== totalText) parts.totalEl.textContent = totalText;

      const deltaInfo = calmSummary?.formatStepDelta
        ? calmSummary.formatStepDelta(s)
        : { text: '', cls: 'step-delta' };
      if (deltaInfo.text) {
        if (parts.deltaEl.className !== deltaInfo.cls) parts.deltaEl.className = deltaInfo.cls;
        if (parts.deltaEl.textContent !== deltaInfo.text) parts.deltaEl.textContent = deltaInfo.text;
        if (parts.deltaEl.parentNode !== parts.headLeft) {
          parts.headLeft.insertBefore(parts.deltaEl, parts.clockEl);
        }
      } else if (parts.deltaEl.parentNode === parts.headLeft) {
        parts.deltaEl.remove();
      }

      const clockText = fmtClock(s.createdAt);
      if (parts.clockEl.textContent !== clockText) parts.clockEl.textContent = clockText;

      const hitInfo = calmSummary?.formatHitBadge
        ? calmSummary.formatHitBadge(s)
        : { text: `${(Number(s.cacheHitPct) || 0).toFixed(0)}% reused`, cls: 'hit-badge cold' };
      if (parts.hitEl.className !== hitInfo.cls) parts.hitEl.className = hitInfo.cls;
      if (parts.hitEl.dataset.turn !== turnStr) parts.hitEl.dataset.turn = turnStr;
      if (parts.hitEl.textContent !== hitInfo.text) parts.hitEl.textContent = hitInfo.text;

      const metricsInfo = calmSummary?.formatStepMetrics
        ? calmSummary.formatStepMetrics(s)
        : {
            reused: `${fmtGuideTokens(s.cacheReadTokens)} reused`,
            fresh: ` · ${fmtGuideTokens(s.freshTokens)} new`,
            out: ` · ${fmtGuideTokens(s.outputTokens)} reply`,
          };
      if (parts.cachedEl.textContent !== metricsInfo.reused) parts.cachedEl.textContent = metricsInfo.reused;
      if (parts.freshEl.textContent !== metricsInfo.fresh) parts.freshEl.textContent = metricsInfo.fresh;
      if (parts.outEl.textContent !== metricsInfo.out) parts.outEl.textContent = metricsInfo.out;

      const chips = calmSummary?.buildStepChips ? calmSummary.buildStepChips(s) : [];
      if (chips.length > 0) {
        if (parts.signalsEl.parentNode !== row) row.appendChild(parts.signalsEl);
        reconcileChildren(parts.signalsEl, chips, (c) => c.key, createChipNode, updateChipNode);
      } else {
        reconcileChildren(parts.signalsEl, [], (c) => c.key, createChipNode, updateChipNode);
        if (parts.signalsEl.parentNode === row) parts.signalsEl.remove();
      }
    }

    function renderSteps(steps) {
      const list = $('steps-list');
      const toggleBtn = $('steps-toggle');
      const repliesMeta = $('replies-meta');
      const repliesToggle = $('replies-toggle');
      const stepsBody = $('steps-body');

      const safeSteps = Array.isArray(steps) ? steps : [];
      const reversed = [...safeSteps].reverse();
      const totalCount = lastSnap?.modelSteps || safeSteps.length;
      const limit = showAllSteps ? reversed.length : 20;
      const recent = reversed.slice(0, limit);

      if (repliesMeta) {
        const metaText = `(${totalCount})`;
        if (repliesMeta.textContent !== metaText) repliesMeta.textContent = metaText;
      }
      if (repliesToggle) {
        const label = repliesOpen ? 'Hide' : 'Show';
        if (repliesToggle.textContent !== label) repliesToggle.textContent = label;
        repliesToggle.setAttribute('aria-expanded', String(repliesOpen));
      }
      stepsBody?.classList.toggle('hidden', !repliesOpen);

      if (toggleBtn) {
        if (reversed.length > 20) {
          toggleBtn.classList.remove('hidden');
          toggleBtn.textContent = showAllSteps ? 'Show 20' : `Show all (${reversed.length})`;
        } else {
          toggleBtn.classList.add('hidden');
        }
      }

      reconcileChildren(
        list,
        recent,
        (s) => String(s.turnNum),
        createStepRowNode,
        updateStepRowNode
      );
    }

    function applySnapshotRender(snap, nextConvId) {
      const prevFocusDesc = snap.hasData ? captureFocusDesc() : null;

      lastSnap = snap;
      stepByTurn.clear();
      if (Array.isArray(snap.steps)) {
        for (const s of snap.steps) stepByTurn.set(s.turnNum, s);
      }

      if (snap.pluginVersion) {
        $('plugin-version').textContent = `Context Monitor v${snap.pluginVersion}`;
      }
      updaterUi?.sync?.(snap.update ?? null, snap.pluginVersion || '');

      const convId = snap.conversationId || getConvId();
      $('conv-title').textContent = snap.title || 'Current Conversation';
      const convBtn = $('conv-id');
      if (convBtn && !convBtn.classList.contains('copied')) {
        convBtn.textContent = convId ? convId.slice(0, 8) : '';
      }

      const emptyCard = $('empty-state');
      const emptyIcon = emptyCard?.querySelector('.empty-icon');
      const emptyDetail = $('empty-error-detail');

      if (!snap.hasData) {
        $('dashboard').classList.add('hidden');
        emptyCard.classList.remove('hidden');
        hideTooltip();
        setLinkedBar(null);
        clearStepHighlights();
        blurDashboardFocus();
        headsUp?.clearHeadsUpBanner?.(doc);
        changeNote?.clearChangeNote?.(doc);
        if (!nextConvId) {
          clearDynamicLists();
        }
        if (snap.reason === 'unreadable') {
          emptyCard.classList.add('is-error');
          $('model-badge').textContent = 'Read error';
          if (emptyIcon) emptyIcon.textContent = '⚠';
          $('empty-heading').textContent = 'Could not read conversation log';
          $('empty-sub').textContent =
            'The local transcript exists on disk, but Context Monitor cannot read it cleanly. Check file permissions and readings will resume automatically once readable.';
          if (emptyDetail) {
            if (snap.errorCode) {
              emptyDetail.textContent = snap.errorCode;
              emptyDetail.classList.remove('hidden');
            } else {
              emptyDetail.textContent = '';
              emptyDetail.classList.add('hidden');
            }
          }
        } else if (snap.reason === 'no_conversation') {
          emptyCard.classList.remove('is-error');
          $('model-badge').textContent = 'Idle';
          if (emptyIcon) emptyIcon.textContent = '◎';
          $('empty-heading').textContent = 'No conversation selected';
          $('empty-sub').textContent =
            'Open any conversation and this panel will track its chat space and fast memory automatically.';
          if (emptyDetail) {
            emptyDetail.textContent = '';
            emptyDetail.classList.add('hidden');
          }
        } else {
          emptyCard.classList.remove('is-error');
          $('model-badge').textContent = 'Idle';
          if (emptyIcon) emptyIcon.textContent = '◎';
          $('empty-heading').textContent = 'Waiting for first reply';
          $('empty-sub').textContent =
            'Chat space and fast-memory status will appear automatically as soon as the model responds.';
          if (emptyDetail) {
            emptyDetail.textContent = '';
            emptyDetail.classList.add('hidden');
          }
        }
        renderedConvId = nextConvId || '';
        return;
      }

      $('model-badge').textContent = snap.modelLabel || snap.model || 'Model';

      const hasLearnedHeadsUp = Boolean(headsUp?.isLearnedHeadsUpActive?.(snap));
      calmSummary?.renderSummaryCard?.(doc, snap, hasLearnedHeadsUp);
      headsUp?.renderHeadsUpBanner?.(doc, snap);
      changeNote?.renderChangeNote?.(doc, snap);
      renderFreshness();

      reconcilingDom = true;
      try {
        renderChart(snap.steps, snap);
        renderSteps(snap.steps);
      } finally {
        reconcilingDom = false;
      }

      emptyCard.classList.remove('is-error');
      emptyCard.classList.add('hidden');
      if (emptyDetail) {
        emptyDetail.textContent = '';
        emptyDetail.classList.add('hidden');
      }
      $('dashboard').classList.remove('hidden');

      restoreFocusIfNeeded(prevFocusDesc);
      syncActiveTooltip();
      renderedConvId = nextConvId;
    }

    function render(snap) {
      if (destroyed) return;
      const prevConvId = renderedConvId;
      const nextConvId = snap?.conversationId || getConvId() || '';
      const convSwitched = Boolean(prevConvId && nextConvId !== prevConvId);
      const prevLastSnap = lastSnap;

      if (convSwitched) {
        repliesOpen = true;
        showAllSteps = false;
        resetConversationState();
      }

      try {
        applySnapshotRender(snap, nextConvId);
      } catch (err) {
        if (convSwitched || !prevLastSnap) {
          resetConversationState(true);
        } else {
          try {
            applySnapshotRender(prevLastSnap, prevConvId);
          } catch {
            resetConversationState(true);
          }
        }
        throw err;
      }
    }

    function setLive(ok, detail = '') {
      const pill = $('live-pill');
      const text = $('live-text');
      if (!pill || !text) return;
      pill.classList.toggle('stale', !ok);
      const label = ok ? 'Live' : 'Reconnecting';
      if (text.textContent !== label) text.textContent = label;
      pill.title = ok
        ? 'Updates automatically'
        : `Lost contact with Context Monitor${detail ? ` (${detail})` : ''}; retrying`;
    }

    async function poll() {
      if (destroyed) return;
      clearT(pollTimer);
      pollTimer = 0;
      if (isHidden()) {
        wasHidden = true;
        return;
      }
      if (pollInFlight) return;
      pollInFlight = true;
      wasHidden = false;

      const convId = getConvId();
      if (convId !== activeConv) {
        const convChanged =
          Boolean(activeConv && convId !== activeConv) ||
          Boolean(renderedConvId && convId !== renderedConvId);
        activeConv = convId;
        etag = '';
        lastOk = 0;
        consecutiveErrors = 0;
        lastErr = '';
        repliesOpen = true;
        showAllSteps = false;
        clearT(copyTimer);
        copyTimer = 0;
        if (convChanged) {
          resetConversationState(true);
        }
        restoreConvIdLabel();
      }

      let data = null;
      let fetchErr = null;
      try {
        const qs = new SearchParams();
        if (convId) qs.set('conversationId', convId);
        if (etag) qs.set('etag', etag);

        const f = win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : fetchFn;
        const res = await f(`/api/context?${qs.toString()}`, { method: 'GET' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        data = await res.json();
        if (!data || typeof data !== 'object') {
          throw new Error('Invalid response payload');
        }
      } catch (err) {
        fetchErr = err;
      }

      if (destroyed) {
        pollInFlight = false;
        return;
      }

      if (getConvId() !== convId) {
        pollInFlight = false;
        poll();
        return;
      }

      if (fetchErr) {
        consecutiveErrors += 1;
        lastErr = fetchErr?.message || String(fetchErr || 'network error');
        updaterUi?.notifyPollError?.();
        log.warn('[context-monitor] poll failed:', fetchErr);
      } else {
        try {
          if (!data.unchanged) {
            render(data);
            etag = data.etag || '';
          } else {
            renderFreshness();
          }
          lastOk = now();
          consecutiveErrors = 0;
          lastErr = '';
        } catch (err) {
          consecutiveErrors += 1;
          lastErr = `render: ${err?.message || String(err)}`;
          log.error('[context-monitor] render failed:', err);
        }
      }

      pollInFlight = false;
      if (destroyed) return;
      if (repollQueued) {
        repollQueued = false;
        poll();
        return;
      }
      if (isHidden()) {
        wasHidden = true;
        return;
      }

      const isStale =
        consecutiveErrors >= 2 && (lastOk === 0 || now() - lastOk > STALE_AFTER_MS);
      setLive(!isStale, lastErr);

      const delay =
        consecutiveErrors > 1
          ? Math.min(Math.round(POLL_MS * Math.pow(1.5, consecutiveErrors - 1)), MAX_BACKOFF_MS)
          : POLL_MS;
      clearT(pollTimer);
      pollTimer = setT(poll, delay);
    }

    function wakeIfVisible() {
      if (destroyed) return;
      if (isHidden()) {
        wasHidden = true;
        return;
      }
      if (!wasHidden) return;
      wasHidden = false;
      consecutiveErrors = 0;
      poll();
    }

    function onResizeFrame() {
      resizeRaf = 0;
      if (destroyed) return;
      wakeIfVisible();
      if (isHidden()) {
        hideTooltip();
        updaterUi?.close?.(false);
        return;
      }
      updaterUi?.reposition?.();
      const resolved = resolveVisibleTipTarget();
      if (resolved) {
        const pos = activeTip.trigger === 'pointer' ? activeTip.pos : null;
        positionTooltip(pos?.x, pos?.y, resolved);
      }
    }

    function onScroll() {
      hideTooltip();
      updaterUi?.reposition?.();
    }

    function onResize() {
      caf(resizeRaf);
      resizeRaf = raf(onResizeFrame);
    }

    const convBtnEl = $('conv-id');
    const chartWrapEl = $('chart-wrap');
    const repliesToggleEl = $('replies-toggle');
    const stepsToggleEl = $('steps-toggle');

    convBtnEl?.addEventListener('click', copyConvId);
    doc.addEventListener('pointerover', onPointerOver);
    doc.addEventListener('pointermove', onPointerMove);
    doc.addEventListener('pointerout', onPointerOut);
    doc.addEventListener('focusin', onFocusIn);
    doc.addEventListener('focusout', onFocusOut);
    doc.addEventListener('keydown', onKeyDown);
    win.addEventListener('scroll', onScroll, true);
    chartWrapEl?.addEventListener('click', onChartClick);
    chartWrapEl?.addEventListener('keydown', onChartKeyDown);
    repliesToggleEl?.addEventListener('click', onRepliesToggleClick);
    stepsToggleEl?.addEventListener('click', onStepsToggleClick);
    doc.addEventListener('visibilitychange', wakeIfVisible);
    win.addEventListener('focus', wakeIfVisible);
    win.addEventListener('resize', onResize);

    if (env.autoStart !== false) {
      freshnessTimer = setInt(() => {
        if (!destroyed && !isHidden()) renderFreshness();
      }, 1000);
      poll();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearT(pollTimer);
      clearT(copyTimer);
      clearT(highlightTimer);
      clearInt(freshnessTimer);
      caf(resizeRaf);
      pollTimer = 0;
      repollQueued = false;
      copyTimer = 0;
      highlightTimer = 0;
      freshnessTimer = 0;
      resizeRaf = 0;
      themeObserver?.disconnect();
      themeObserver = null;

      convBtnEl?.removeEventListener('click', copyConvId);
      doc.removeEventListener('pointerover', onPointerOver);
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerout', onPointerOut);
      doc.removeEventListener('focusin', onFocusIn);
      doc.removeEventListener('focusout', onFocusOut);
      doc.removeEventListener('keydown', onKeyDown);
      win.removeEventListener('scroll', onScroll, true);
      chartWrapEl?.removeEventListener('click', onChartClick);
      chartWrapEl?.removeEventListener('keydown', onChartKeyDown);
      repliesToggleEl?.removeEventListener('click', onRepliesToggleClick);
      stepsToggleEl?.removeEventListener('click', onStepsToggleClick);
      doc.removeEventListener('visibilitychange', wakeIfVisible);
      win.removeEventListener('focus', wakeIfVisible);
      win.removeEventListener('resize', onResize);
      updaterUi?.destroy?.();
      hideTooltip();
    }

    return {
      poll,
      render,
      renderFreshness,
      renderChart,
      renderSteps,
      hideTooltip,
      positionTooltip,
      setLive,
      jumpToStep,
      setLinkedBar,
      syncTheme,
      destroy,
      helpers,
    };
  }

  globalThis.__ContextMonitorApp = { createMonitorApp, helpers };

  const gWin = typeof window !== 'undefined' ? window : undefined;
  const gDoc = typeof document !== 'undefined' ? document : undefined;
  if (gWin && gDoc && !gWin.__CM_DISABLE_AUTO_BOOT__) {
    createMonitorApp();
  }
})();
