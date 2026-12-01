(() => {
  const POLL_MS = 1200;
  const STALE_AFTER_MS = POLL_MS * 4;
  const MAX_BACKOFF_MS = 5000;

  function fmtTokens(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 10_000) return `${(v / 1_000).toFixed(1)}k`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(2)}k`;
    return String(Math.round(v));
  }

  function fmtExact(n) {
    return Math.round(Number(n) || 0).toLocaleString();
  }

  function fmtSignedTokens(d) {
    if (!d) return '0';
    return `${d > 0 ? '+' : '-'}${fmtTokens(Math.abs(d))}`;
  }

  function fmtSignedExact(d) {
    if (!d) return '0';
    return `${d > 0 ? '+' : '-'}${fmtExact(Math.abs(d))}`;
  }

  function fmtDelta(d, compacted) {
    if (compacted) return `Compacted (${fmtTokens(Math.abs(d))})`;
    if (!d) return 'No change';
    return `${d > 0 ? '+' : '-'}${fmtTokens(Math.abs(d))} this step`;
  }

  function fmtBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 10 * 1024) return `${Math.round(b / 1024)} KB`;
    if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${Math.round(b)} B`;
  }

  function fmtClock(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function fmtDuration(sec) {
    const s = Math.max(0, Math.floor(sec));
    if (s >= 3600) {
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      return `${h}h ${String(m).padStart(2, '0')}m`;
    }
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function cacheTier(pct) {
    if (pct >= 70) return 'good';
    if (pct >= 30) return 'mid';
    return 'cold';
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

  const helpers = {
    fmtTokens,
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
      env.chartGuides ?? win.__ContextMonitorChartGuides ?? globalThis.__ContextMonitorChartGuides ?? null;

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
    let wasHidden = isHidden();
    let lastOk = 0;
    let consecutiveErrors = 0;
    let lastErr = '';
    let tooltipEl = null;
    let activeTip = null;
    let restoringFocus = false;
    let reconcilingDom = false;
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
      const hasCoords = typeof clientX === 'number' && typeof clientY === 'number';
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

      x = Math.max(margin, Math.min(vw - rect.width - margin, x));
      y = Math.max(margin, Math.min(vh - rect.height - margin, y));
      el.style.left = `${Math.round(x)}px`;
      el.style.top = `${Math.round(y)}px`;
    }

    function buildCtxLimitTooltip() {
      if (!lastSnap?.hasData) return '';
      const rows = [
        `<div class="tt-head"><span>Context Window</span><span>${fmtExact(lastSnap.contextWindow)}</span></div>`,
        `<div class="tt-row"><span class="tt-k">Model</span><span class="tt-v">${esc(lastSnap.modelLabel || lastSnap.model || 'Unknown')}</span></div>`,
        `<div class="tt-row"><span class="tt-k">Remaining</span><span class="tt-v">${fmtExact(lastSnap.remainingTokens)}</span></div>`,
      ];
      if (lastSnap.avgStepDelta) {
        rows.push(`<div class="tt-row"><span class="tt-k">Recent avg +Δ</span><span class="tt-v">${fmtExact(lastSnap.avgStepDelta)}/step</span></div>`);
      }
      rows.push(
        '<div class="tt-note">Window size is inferred from the active model ID (transcripts do not emit model max_tokens).</div>'
      );
      return rows.join('');
    }

    function buildSplitTooltip(scope, segment) {
      if (!lastSnap?.hasData) return '';
      const isLast = scope === 'last';
      const cached = isLast ? lastSnap.latest.cacheReadTokens : lastSnap.totals.cacheRead;
      const fresh = isLast ? lastSnap.latest.freshTokens : lastSnap.totals.freshInput;
      const total = cached + fresh;
      const isCached = segment === 'cached';
      const val = isCached ? cached : fresh;
      const pct = total > 0 ? ((val / total) * 100).toFixed(1) : '0.0';
      const title = isLast ? 'Last Step Cache' : 'Session Cache';
      const segLabel = isCached ? 'Cached (Cache Hit)' : 'Fresh (Uncached)';
      const dotCls = isCached ? 'cached' : 'fresh';
      const otherLabel = isCached ? 'Fresh (Uncached)' : 'Cached';
      const otherVal = isCached ? fresh : cached;

      return `<div class="tt-head"><span>${title}</span><span>${pct}%</span></div>
        <div class="tt-row"><span class="tt-k"><span class="sub-dot ${dotCls}"></span>${segLabel}</span><span class="tt-v">${fmtExact(val)}</span></div>
        <div class="tt-row"><span class="tt-k">${otherLabel}</span><span class="tt-v">${fmtExact(otherVal)}</span></div>
        <div class="tt-row"><span class="tt-k">Total input</span><span class="tt-v">${fmtExact(total)}</span></div>`;
    }

    function buildStepChartTooltip(s) {
      const freshPct = s.totalContext > 0 ? (100 - s.cacheHitPct).toFixed(1) : '0.0';
      const clock = fmtClock(s.createdAt);
      const compactNote = s.compacted ? ' · Compacted' : '';
      let extra = '';
      if (s.modelLabel) {
        const sw = s.modelSwitched && s.prevModelLabel ? ` (from ${s.prevModelLabel})` : '';
        extra += `<div class="tt-note">Model: ${esc(s.modelLabel)}${esc(sw)}</div>`;
      }
      if (s.toolsCount > 0) {
        const more = s.toolsCount > s.tools.length ? ` (+${s.toolsCount - s.tools.length})` : '';
        extra += `<div class="tt-note">Tools (${s.toolsCount}): ${esc(s.tools.join(', '))}${more}</div>`;
      }
      if (s.toolReturnsCount > 0 || s.mediaCount > 0) {
        const parts = [];
        if (s.toolReturnsCount > 0) parts.push(`${s.toolReturnsCount} tool return${s.toolReturnsCount === 1 ? '' : 's'}`);
        if (s.mediaCount > 0) {
          const types = s.mediaTypes?.length ? ` (${s.mediaTypes.join(', ')})` : '';
          parts.push(`${s.mediaCount} media${types}`);
        }
        extra += `<div class="tt-note">Incoming before step: ${esc(parts.join(' · '))}</div>`;
      }
      if (s.heavyReturns?.length > 0) {
        const sep = s.heavyReturns.some((p) => p.ambiguous) ? '; ' : ', ';
        const list = s.heavyReturns
          .map((p) => {
            const base = `${p.tool} (${fmtBytes(p.bytes)})`;
            if (p.ambiguous && Array.isArray(p.candidates) && p.candidates.length > 0) {
              return `${base}: ${p.candidates.join(', ')}`;
            }
            return base;
          })
          .join(sep);
        extra += `<div class="tt-note">Top payloads: ${esc(list)}</div>`;
      }
      return `<div class="tt-head"><span>Step #${s.turnNum}${compactNote}</span><span class="muted">${esc(clock)}</span></div>
        <div class="tt-row"><span class="tt-k">Total context</span><span class="tt-v">${fmtExact(s.totalContext)}</span></div>
        <div class="tt-row"><span class="tt-k"><span class="sub-dot cached"></span>Cached</span><span class="tt-v">${fmtExact(s.cacheReadTokens)} (${s.cacheHitPct.toFixed(1)}%)</span></div>
        <div class="tt-row"><span class="tt-k"><span class="sub-dot fresh"></span>Fresh (Uncached)</span><span class="tt-v">${fmtExact(s.freshTokens)} (${freshPct}%)</span></div>
        <div class="tt-row"><span class="tt-k">Step Δ</span><span class="tt-v">${fmtSignedExact(s.delta)}</span></div>
        <div class="tt-row"><span class="tt-k">Output</span><span class="tt-v">${fmtExact(s.outputTokens)}</span></div>${extra}`;
    }

    function buildHitBadgeTooltip(s) {
      const freshPct = s.totalContext > 0 ? (100 - s.cacheHitPct).toFixed(1) : '0.0';
      return `<div class="tt-head"><span>Step #${s.turnNum} Cache Hit</span><span>${s.cacheHitPct.toFixed(1)}%</span></div>
        <div class="tt-row"><span class="tt-k"><span class="sub-dot cached"></span>Cached read</span><span class="tt-v">${fmtExact(s.cacheReadTokens)}</span></div>
        <div class="tt-row"><span class="tt-k"><span class="sub-dot fresh"></span>Fresh (Uncached)</span><span class="tt-v">${fmtExact(s.freshTokens)} (${freshPct}%)</span></div>
        <div class="tt-row"><span class="tt-k">Total input</span><span class="tt-v">${fmtExact(s.totalContext)}</span></div>
        <div class="tt-note">Percentage of this step's prompt input served from cache.</div>`;
    }

    function buildMediaTooltip(s) {
      const types = s.mediaTypes?.length ? s.mediaTypes.join(', ') : 'multimodal attachment';
      return `<div class="tt-head"><span>Step #${s.turnNum} Media</span><span>${s.mediaCount} item${s.mediaCount === 1 ? '' : 's'}</span></div>
        <div class="tt-row"><span class="tt-k">Types</span><span class="tt-v">${esc(types)}</span></div>
        <div class="tt-row"><span class="tt-k">Step Δ (all inputs)</span><span class="tt-v">${fmtSignedExact(s.delta)}</span></div>
        <div class="tt-note">Antigravity transcripts log aggregate input/cache/output tokens only (no separate tool or image token split). Use Step Δ to gauge image &amp; tool impact.</div>`;
    }

    function buildPayloadTooltip(s) {
      if (!s?.heavyReturns?.length) return '';
      const rows = s.heavyReturns
        .map((p) => {
          let html = `<div class="tt-row"><span class="tt-k">${esc(p.tool)}</span><span class="tt-v">${fmtBytes(p.bytes)}</span></div>`;
          if (p.ambiguous && Array.isArray(p.candidates) && p.candidates.length > 0) {
            html += `<div class="tt-note" style="border:0;margin-top:1px;padding-top:0">Candidate actions: ${esc(p.candidates.join(', '))}</div>`;
          }
          return html;
        })
        .join('');
      return `<div class="tt-head"><span>Step #${s.turnNum} Heavy Payloads</span><span>${fmtBytes(s.incomingBytes)}</span></div>
        ${rows}
        <div class="tt-note">Raw text size of tool returns received right before this step (4 KB text ≈ 1k tokens).</div>`;
    }

    function buildMediaSummaryTooltip() {
      if (!lastSnap?.totals) return '';
      return `<div class="tt-head"><span>Multimodal &amp; Tool Signals</span><span>${lastSnap.totals.mediaItems} media</span></div>
        <div class="tt-row"><span class="tt-k">Steps with media</span><span class="tt-v">${lastSnap.totals.mediaSteps}</span></div>
        <div class="tt-row"><span class="tt-k">Tool calls / returns</span><span class="tt-v">${lastSnap.totals.toolCalls} / ${lastSnap.totals.toolReturns}</span></div>
        <div class="tt-note">Antigravity transcripts do not expose separate tool_tokens or multimodal_tokens counters — check Step Δ on media-tagged steps to spot visual token spikes.</div>`;
    }

    function buildSubagentsTooltip() {
      const sub = lastSnap?.subagents;
      if (!sub || !sub.count) return '';
      const allItems = Array.isArray(sub.items) ? sub.items : [];
      const items = allItems.slice(0, 6);
      const totalInput = Number(sub.totalInput) || 0;
      const cacheHitPct = Number(sub.cacheHitPct) || 0;
      const steps = Number(sub.steps) || 0;
      const output = Number(sub.output) || 0;
      const hasUnreadable = allItems.some((it) => Boolean(it?.unreadable));

      const listHtml = items
        .map((it) => {
          if (!it || typeof it !== 'object') return '';
          const label = it.role ? String(it.role) : it.id ? String(it.id).slice(0, 8) : 'Helper';
          const itSteps = Number(it.steps) || 0;
          const itInput = Number(it.totalInput) || 0;
          const itHit = Number(it.cacheHitPct) || 0;
          let right;
          if (it.unreadable) {
            right = it.errorCode ? `Unreadable (${it.errorCode})` : 'Unreadable';
          } else if (itSteps > 0) {
            right = `${fmtTokens(itInput)} · ${itHit.toFixed(0)}%`;
          } else {
            right = it.modelLabel || 'Pending';
          }
          return `<div class="tt-row"><span class="tt-k">${esc(label)}</span><span class="tt-v">${esc(right)}</span></div>`;
        })
        .join('');
      const listHeader = listHtml
        ? '<div class="tt-note" style="margin-bottom:3px">Child transcripts in this session:</div>'
        : '';
      const more = allItems.length > items.length
        ? `<div class="tt-note">+${allItems.length - items.length} more subagent${allItems.length - items.length === 1 ? '' : 's'}</div>`
        : '';
      const unreadableNote = hasUnreadable
        ? '<div class="tt-note">Unreadable helper transcripts are excluded from subagent totals.</div>'
        : '';
      const truncNote = sub.truncated
        ? `<div class="tt-note">Stopped at ${sub.count} helper cap to keep polling fast.</div>`
        : '';
      return `<div class="tt-head"><span>Subagents (${sub.count}${sub.truncated ? '+' : ''})</span><span>${fmtTokens(totalInput)} in</span></div>
        <div class="tt-row"><span class="tt-k">Combined cache hit</span><span class="tt-v">${cacheHitPct.toFixed(1)}%</span></div>
        <div class="tt-row"><span class="tt-k">Steps / Output</span><span class="tt-v">${steps} / ${fmtTokens(output)}</span></div>
        ${listHeader}${listHtml}${more}${unreadableNote}${truncNote}`;
    }

    function buildTooltipHtml(target) {
      const key = target.dataset?.tt;
      if (!key) return '';
      if (key === 'guide-heavy' || key === 'guide-compact') {
        if (!lastSnap?.hasData || !chartGuides?.buildGuideTooltipHtml) return '';
        const thresholds = chartGuides.resolveGuideThresholds(lastSnap);
        return chartGuides.buildGuideTooltipHtml(key, lastSnap, thresholds);
      }
      if (key === 'ctx-limit') return buildCtxLimitTooltip();
      if (key === 'last-cached') return buildSplitTooltip('last', 'cached');
      if (key === 'last-fresh') return buildSplitTooltip('last', 'fresh');
      if (key === 'sess-cached') return buildSplitTooltip('sess', 'cached');
      if (key === 'sess-fresh') return buildSplitTooltip('sess', 'fresh');
      if (key === 'media-summary') return buildMediaSummaryTooltip();
      if (key === 'subagents') return buildSubagentsTooltip();
      if (key === 'bar') {
        const s = stepByTurn.get(Number(target.dataset.turn));
        return s ? buildStepChartTooltip(s) : '';
      }
      if (key === 'hit') {
        const s = stepByTurn.get(Number(target.dataset.turn));
        return s ? buildHitBadgeTooltip(s) : '';
      }
      if (key === 'media') {
        const s = stepByTurn.get(Number(target.dataset.turn));
        return s ? buildMediaTooltip(s) : '';
      }
      if (key === 'payload') {
        const s = stepByTurn.get(Number(target.dataset.turn));
        return s ? buildPayloadTooltip(s) : '';
      }
      if (key === 'tools-more') {
        const s = stepByTurn.get(Number(target.dataset.turn));
        if (!s) return '';
        return `<div class="tt-head"><span>Step #${s.turnNum} Tools</span><span>${s.toolsCount}</span></div>
          <div class="tt-note" style="border:0;margin:0;padding:0">${esc(s.tools.join(', '))}${s.toolsCount > s.tools.length ? ` (+${s.toolsCount - s.tools.length} more)` : ''}</div>`;
      }
      return '';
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
      const pos = typeof clientX === 'number' && typeof clientY === 'number'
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
      if (!target) {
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
      if (typeof e.clientX === 'number' && typeof e.clientY === 'number') {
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
      if (e.key === 'Escape' && activeTip) hideTooltip();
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

    function resetConversationState() {
      hideTooltip();
      setLinkedBar(null);
      clearStepHighlights();
      blurDashboardFocus();
      clearDynamicLists();
      $('dashboard')?.classList.add('hidden');
      lastSnap = null;
      stepByTurn.clear();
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
      let row = doc.querySelector(`.step-row[data-turn="${turnNum}"]`);
      if (!row && !showAllSteps && lastSnap.steps.length > 20) {
        showAllSteps = true;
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
      row.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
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
      const statusEl = $('timer-status');
      const clockEl = $('timer-clock');
      const barEl = $('timer-bar');
      if (!statusEl || !clockEl || !barEl) return;
      if (!lastSnap?.latest?.createdAt) {
        statusEl.textContent = '—';
        statusEl.className = 'timer-status';
        clockEl.textContent = '—';
        barEl.style.width = '0%';
        return;
      }

      const elapsedSec = Math.max(0, (now() - new Date(lastSnap.latest.createdAt).getTime()) / 1000);
      const modelStr = String(lastSnap.model || '').toLowerCase();
      const family =
        lastSnap.modelFamily ||
        (modelStr.includes('claude') ? 'claude' : modelStr.includes('gemini') ? 'gemini' : 'unknown');

      if (family === 'claude') {
        // Claude has a strict 5-minute prompt-cache TTL.
        const ttl = 300;
        const left = Math.max(0, ttl - elapsedSec);
        if (left > 0) {
          const pct = (left / ttl) * 100;
          const cls = left > 60 ? 'hot' : 'warm';
          statusEl.textContent = left > 60 ? 'Hot (5m TTL)' : 'Expiring soon';
          statusEl.className = `timer-status ${cls}`;
          clockEl.textContent = `${fmtDuration(left)} left`;
          barEl.style.width = `${pct.toFixed(1)}%`;
          barEl.className = `timer-fill ${cls === 'warm' ? 'warm' : ''}`;
        } else {
          statusEl.textContent = 'Expired · Cold';
          statusEl.className = 'timer-status';
          clockEl.textContent = `${fmtDuration(elapsedSec)} ago`;
          barEl.style.width = '0%';
          barEl.className = 'timer-fill cold';
        }
        return;
      }

      if (family === 'openai') {
        clockEl.textContent = `${fmtDuration(elapsedSec)} ago`;
        if (elapsedSec < 300) {
          const pct = 100 - (elapsedSec / 300) * 30;
          statusEl.textContent = 'Hot (~5m window)';
          statusEl.className = 'timer-status hot';
          barEl.style.width = `${pct.toFixed(1)}%`;
          barEl.className = 'timer-fill';
        } else if (elapsedSec < 600) {
          const pct = Math.max(8, 70 - ((elapsedSec - 300) / 300) * 62);
          statusEl.textContent = 'Warm (5–10m)';
          statusEl.className = 'timer-status warm';
          barEl.style.width = `${pct.toFixed(1)}%`;
          barEl.className = 'timer-fill warm';
        } else {
          statusEl.textContent = 'Likely cold';
          statusEl.className = 'timer-status';
          barEl.style.width = '0%';
          barEl.className = 'timer-fill cold';
        }
        return;
      }

      if (family === 'gemini') {
        // Gemini uses implicit caching (empirical: 0-2m ~95%+ hot, 2-30m ~60% warm, 30m+ likely cold).
        clockEl.textContent = `${fmtDuration(elapsedSec)} ago`;
        if (elapsedSec < 120) {
          const pct = 100 - (elapsedSec / 120) * 20;
          statusEl.textContent = 'Hot (~95%+ hit)';
          statusEl.className = 'timer-status hot';
          barEl.style.width = `${pct.toFixed(1)}%`;
          barEl.className = 'timer-fill';
        } else if (elapsedSec < 1800) {
          const pct = Math.max(6, 80 - ((elapsedSec - 120) / (1800 - 120)) * 74);
          statusEl.textContent = 'Warm (~60% · implicit)';
          statusEl.className = 'timer-status warm';
          barEl.style.width = `${pct.toFixed(1)}%`;
          barEl.className = 'timer-fill warm';
        } else {
          statusEl.textContent = 'Likely cold';
          statusEl.className = 'timer-status';
          barEl.style.width = '0%';
          barEl.className = 'timer-fill cold';
        }
        return;
      }

      // Generic fallback for unknown model families.
      clockEl.textContent = `${fmtDuration(elapsedSec)} ago`;
      if (elapsedSec < 300) {
        statusEl.textContent = 'Active';
        statusEl.className = 'timer-status hot';
        barEl.style.width = '75%';
        barEl.className = 'timer-fill';
      } else {
        statusEl.textContent = 'Idle';
        statusEl.className = 'timer-status';
        barEl.style.width = '0%';
        barEl.className = 'timer-fill cold';
      }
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
      const cachedEl = doc.createElement('div');
      cachedEl.className = 'seg-cached';
      const freshEl = doc.createElement('div');
      freshEl.className = 'seg-fresh';

      stackEl.appendChild(cachedEl);
      stackEl.appendChild(freshEl);
      col.appendChild(stackEl);

      barParts.set(col, {
        markersEl,
        compactedDot,
        switchDot,
        stackEl,
        cachedEl,
        freshEl,
      });
      return col;
    }

    function updateBarNode(col, s, scaleMax) {
      const parts = barParts.get(col);
      const totalH = Math.max(3, Math.min(100, (s.totalContext / scaleMax) * 100));
      const cachedShare = s.totalContext > 0 ? (s.cacheReadTokens / s.totalContext) * 100 : 0;
      const freshShare = 100 - cachedShare;

      col.classList.toggle('compacted-bar', Boolean(s.compacted));
      col.classList.toggle('switch-bar', Boolean(s.modelSwitched));
      const turnStr = String(s.turnNum);
      if (col.dataset.turn !== turnStr) col.dataset.turn = turnStr;
      const label = `Step ${s.turnNum}: ${fmtExact(s.totalContext)} tokens, ${s.cacheHitPct}% cache hit`;
      if (col.getAttribute('aria-label') !== label) col.setAttribute('aria-label', label);

      const { markersEl, compactedDot, switchDot, stackEl, cachedEl, freshEl } = parts;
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
      cachedEl.style.height = `${cachedShare.toFixed(2)}%`;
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
      const scaleMax = layout
        ? layout.scaleMax
        : niceScaleMax(Math.max(...chartSteps.map((s) => s.totalContext), 1));
      yMaxEl.textContent = fmtTokens(scaleMax);
      yMidEl.textContent = fmtTokens(scaleMax / 2);

      reconcileChildren(
        wrap,
        chartSteps,
        (s) => String(s.turnNum),
        createBarNode,
        (node, s) => updateBarNode(node, s, scaleMax)
      );

      const first = chartSteps[0].turnNum;
      const last = chartSteps[chartSteps.length - 1].turnNum;
      const leftText = `Step #${first}`;
      const rightText = first === last ? 'click bar to jump' : `Step #${last}`;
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

    function buildStepChips(s) {
      const chips = [];
      if (s.compacted) {
        chips.push({ key: 'compacted', cls: 'sig-chip compacted', text: 'Compacted' });
      }
      if (s.modelSwitched) {
        chips.push({
          key: 'switch',
          cls: 'sig-chip switch',
          text: `⇄ ${s.modelLabel}`,
          title: `Switched from ${s.prevModelLabel}`,
        });
      }
      if (s.mediaCount > 0) {
        const label = s.mediaCount === 1 ? '1 media' : `${s.mediaCount} media`;
        chips.push({
          key: 'media',
          cls: 'sig-chip media',
          text: `🖼 ${label}`,
          tt: 'media',
          turn: String(s.turnNum),
        });
      }
      if (s.heavyReturns?.length > 0 && s.delta >= 5_000) {
        const top = s.heavyReturns.slice(0, 2);
        for (let idx = 0; idx < top.length; idx++) {
          const p = top[idx];
          chips.push({
            key: `payload-${idx}`,
            cls: 'sig-chip payload',
            text: `📦 ${p.tool} ${fmtBytes(p.bytes)}`,
            tt: 'payload',
            turn: String(s.turnNum),
            ttIdx: String(idx),
          });
        }
      }
      if (s.toolReturnsCount > 0) {
        const label = s.toolReturnsCount === 1 ? '1 return' : `${s.toolReturnsCount} returns`;
        chips.push({ key: 'returns', cls: 'sig-chip returns', text: `↳ ${label}` });
      }
      if (s.toolsCount > 0) {
        const shown = s.tools.slice(0, 3);
        for (let idx = 0; idx < shown.length; idx++) {
          chips.push({
            key: `tool-${idx}`,
            cls: 'sig-chip',
            text: shown[idx],
            title: shown[idx],
          });
        }
        const extra = s.toolsCount - shown.length;
        if (extra > 0) {
          chips.push({
            key: 'tools-more',
            cls: 'sig-chip',
            text: `+${extra} more`,
            tt: 'tools-more',
            turn: String(s.turnNum),
          });
        }
      }
      return chips;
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
      clockEl.className = 'muted small';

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

      const totalText = fmtTokens(s.totalContext);
      if (parts.totalEl.textContent !== totalText) parts.totalEl.textContent = totalText;

      const deltaStr = s.turnNum > 1 ? `(${fmtSignedTokens(s.delta)})` : '';
      if (deltaStr) {
        let deltaCls = 'step-delta';
        if (s.compacted) deltaCls += ' delta-compact';
        else if (s.delta >= 50_000) deltaCls += ' delta-danger';
        else if (s.delta >= 20_000) deltaCls += ' delta-warn';
        if (parts.deltaEl.className !== deltaCls) parts.deltaEl.className = deltaCls;
        if (parts.deltaEl.textContent !== deltaStr) parts.deltaEl.textContent = deltaStr;
        if (parts.deltaEl.parentNode !== parts.headLeft) {
          parts.headLeft.insertBefore(parts.deltaEl, parts.clockEl);
        }
      } else if (parts.deltaEl.parentNode === parts.headLeft) {
        parts.deltaEl.remove();
      }

      const clockText = fmtClock(s.createdAt);
      if (parts.clockEl.textContent !== clockText) parts.clockEl.textContent = clockText;

      const hitCls = cacheTier(s.cacheHitPct);
      const fullHitCls = `hit-badge ${hitCls}`;
      if (parts.hitEl.className !== fullHitCls) parts.hitEl.className = fullHitCls;
      if (parts.hitEl.dataset.turn !== turnStr) parts.hitEl.dataset.turn = turnStr;
      const hitText = `${s.cacheHitPct.toFixed(1)}%`;
      if (parts.hitEl.textContent !== hitText) parts.hitEl.textContent = hitText;

      const cachedText = `${fmtTokens(s.cacheReadTokens)} cached`;
      const freshText = `· ${fmtTokens(s.freshTokens)} fresh`;
      const outText = `· ${fmtTokens(s.outputTokens)} out`;
      if (parts.cachedEl.textContent !== cachedText) parts.cachedEl.textContent = cachedText;
      if (parts.freshEl.textContent !== freshText) parts.freshEl.textContent = freshText;
      if (parts.outEl.textContent !== outText) parts.outEl.textContent = outText;

      const chips = buildStepChips(s);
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
      const safeSteps = Array.isArray(steps) ? steps : [];
      const reversed = [...safeSteps].reverse();
      const totalCount = lastSnap?.modelSteps || safeSteps.length;
      const limit = showAllSteps ? reversed.length : 20;
      const recent = reversed.slice(0, limit);

      $('steps-count').textContent = `Showing ${recent.length} of ${totalCount} · Cache Hit %`;
      if (reversed.length > 20) {
        toggleBtn.classList.remove('hidden');
        toggleBtn.textContent = showAllSteps ? 'Show 20' : `Show all (${reversed.length})`;
      } else {
        toggleBtn.classList.add('hidden');
      }

      reconcileChildren(
        list,
        recent,
        (s) => String(s.turnNum),
        createStepRowNode,
        updateStepRowNode
      );
    }

    function renderSplitSub(el, cachedTok, freshTok) {
      el.innerHTML = `<span class="sub-pair"><span class="sub-dot cached"></span>${fmtTokens(cachedTok)} cached</span><span class="sub-pair"><span class="sub-dot fresh"></span>${fmtTokens(freshTok)} fresh</span>`;
    }

    function applySnapshotRender(snap, nextConvId, convSwitched) {
      const prevFocusDesc = !convSwitched && snap.hasData ? captureFocusDesc() : null;

      lastSnap = snap;
      stepByTurn.clear();
      if (Array.isArray(snap.steps)) {
        for (const s of snap.steps) stepByTurn.set(s.turnNum, s);
      }

      if (snap.pluginVersion) {
        $('plugin-version').textContent = `Context Monitor v${snap.pluginVersion}`;
      }

      const convId = snap.conversationId || getConvId();
      $('conv-title').textContent = snap.title || 'Current Conversation';
      const convBtn = $('conv-id');
      if (convBtn && !convBtn.classList.contains('copied')) {
        convBtn.textContent = convId ? convId.slice(0, 8) : '';
      }

      const emptyCard = $('empty-state');
      const emptyIcon = emptyCard?.querySelector('.empty-icon');

      if (!snap.hasData) {
        $('dashboard').classList.add('hidden');
        emptyCard.classList.remove('hidden');
        hideTooltip();
        setLinkedBar(null);
        clearStepHighlights();
        blurDashboardFocus();
        if (!nextConvId) {
          renderedConvId = '';
          clearDynamicLists();
        } else {
          renderedConvId = nextConvId;
        }
        if (snap.reason === 'unreadable') {
          emptyCard.classList.add('is-error');
          $('model-badge').textContent = 'Read error';
          if (emptyIcon) emptyIcon.textContent = '⚠';
          $('empty-heading').textContent = 'Could not read conversation log';
          const codeHint = snap.errorCode ? ` (${snap.errorCode})` : '';
          $('empty-sub').textContent = `The conversation transcript exists on disk, but Context Monitor cannot read it${codeHint}. Check file permissions and readings will resume automatically once it is readable.`;
        } else if (snap.reason === 'no_conversation') {
          emptyCard.classList.remove('is-error');
          $('model-badge').textContent = 'Idle';
          if (emptyIcon) emptyIcon.textContent = '◎';
          $('empty-heading').textContent = 'No conversation selected';
          $('empty-sub').textContent = 'Open any conversation and this panel will automatically track its live context and cache hit rate.';
        } else {
          emptyCard.classList.remove('is-error');
          $('model-badge').textContent = 'Idle';
          if (emptyIcon) emptyIcon.textContent = '◎';
          $('empty-heading').textContent = 'Waiting for first turn';
          $('empty-sub').textContent = 'Context size and prompt-cache hits will appear here automatically as soon as the model responds in this conversation.';
        }
        return;
      }

      renderedConvId = nextConvId;
      emptyCard.classList.remove('is-error');
      emptyCard.classList.add('hidden');
      $('dashboard').classList.remove('hidden');

      $('model-badge').textContent = snap.modelLabel || snap.model || 'Model';

      // Context usage hero
      const fill = Math.min(100, Math.max(0, Number(snap.fillPct) || 0));
      $('ctx-current').textContent = fmtTokens(snap.currentContext);
      $('ctx-limit').textContent = `/ ${fmtTokens(snap.contextWindow)} tokens`;

      const pctEl = $('ctx-pct');
      pctEl.textContent = `${fill.toFixed(1)}%`;
      pctEl.className = `pct-pill ${fill >= 80 ? 'danger' : fill >= 60 ? 'warn' : ''}`;

      const barEl = $('ctx-bar');
      barEl.style.width = `${Math.max(fill, 1)}%`;
      barEl.className = `bar-fill ${fill >= 80 ? 'danger' : fill >= 60 ? 'warn' : ''}`;

      const latest = snap.latest;
      const deltaEl = $('delta-chip');
      deltaEl.textContent = fmtDelta(latest.delta, latest.compacted);
      deltaEl.className = `delta-chip ${latest.compacted ? 'compacted' : ''}`;

      $('ctx-breakdown').textContent = `${fmtTokens(latest.cacheReadTokens)} cached + ${fmtTokens(latest.freshTokens)} fresh`;
      const headroomParts = [];
      if (typeof snap.remainingTokens === 'number') {
        let hr = `${fmtTokens(snap.remainingTokens)} left`;
        if (snap.estStepsLeft != null && snap.estStepsLeft > 0 && snap.estStepsLeft <= 500) {
          hr += ` · ~${snap.estStepsLeft} steps`;
        }
        headroomParts.push(hr);
      }
      $('headroom-badge').textContent = headroomParts.join('');
      $('compactions-badge').textContent = snap.compactions > 0
        ? `${snap.compactions} compaction${snap.compactions === 1 ? '' : 's'}`
        : '';

      // Last step cache card
      const lastHit = latest.cacheHitPct;
      $('last-cache-pct').textContent = `${lastHit.toFixed(1)}%`;
      const tagEl = $('cache-state-tag');
      const tier = cacheTier(lastHit);
      if (tier === 'good') {
        tagEl.textContent = 'Warm hit';
        tagEl.className = 'mini-tag';
      } else if (tier === 'mid') {
        tagEl.textContent = 'Partial';
        tagEl.className = 'mini-tag warn';
      } else {
        tagEl.textContent = 'Cold';
        tagEl.className = 'mini-tag cold';
      }
      const splitCachedEl = $('split-cached');
      const splitFreshEl = $('split-fresh');
      splitCachedEl.style.width = `${lastHit}%`;
      splitFreshEl.style.width = `${100 - lastHit}%`;
      splitCachedEl.classList.toggle('has-val', latest.cacheReadTokens > 0);
      splitFreshEl.classList.toggle('has-val', latest.freshTokens > 0);
      renderSplitSub($('last-cache-sub'), latest.cacheReadTokens, latest.freshTokens);

      // Session cache card
      const sessHit = snap.totals.sessionCacheHitPct;
      $('session-cache-pct').textContent = `${sessHit.toFixed(1)}%`;
      $('warm-tag').textContent = snap.totals.warmCacheHitPct !== null
        ? `Warm ${snap.totals.warmCacheHitPct.toFixed(0)}%`
        : 'Turn 1';
      const sessCachedEl = $('sess-split-cached');
      const sessFreshEl = $('sess-split-fresh');
      sessCachedEl.style.width = `${sessHit}%`;
      sessFreshEl.style.width = `${100 - sessHit}%`;
      sessCachedEl.classList.toggle('has-val', snap.totals.cacheRead > 0);
      sessFreshEl.classList.toggle('has-val', snap.totals.freshInput > 0);
      renderSplitSub($('session-cache-sub'), snap.totals.cacheRead, snap.totals.freshInput);

      // Summary strip
      renderFreshness();
      $('stat-turns').textContent = `${snap.userTurns} / ${snap.modelSteps}`;
      $('stat-output').textContent = `${fmtTokens(snap.totals.output)} tok`;

      const mediaWrap = $('stat-media-wrap');
      if ((snap.totals.mediaItems || 0) > 0) {
        mediaWrap.classList.remove('hidden');
        $('stat-media').textContent = String(snap.totals.mediaItems);
      } else {
        mediaWrap.classList.add('hidden');
      }

      const subWrap = $('stat-subagents-wrap');
      if (snap.subagents?.count > 0) {
        subWrap.classList.remove('hidden');
        $('stat-subagents').textContent = `${snap.subagents.count}${snap.subagents.truncated ? '+' : ''} (${fmtTokens(snap.subagents.totalInput)})`;
      } else {
        subWrap.classList.add('hidden');
      }

      reconcilingDom = true;
      try {
        renderChart(snap.steps, snap);
        renderSteps(snap.steps);
      } finally {
        reconcilingDom = false;
      }

      restoreFocusIfNeeded(prevFocusDesc);
      syncActiveTooltip();
    }

    function render(snap) {
      if (destroyed) return;
      const prevConvId = renderedConvId;
      const nextConvId = snap?.conversationId || getConvId() || '';
      const convSwitched = Boolean(prevConvId && nextConvId !== prevConvId);
      const prevLastSnap = lastSnap;

      if (convSwitched) {
        showAllSteps = false;
        resetConversationState();
      }

      try {
        applySnapshotRender(snap, nextConvId, convSwitched);
      } catch (err) {
        if (convSwitched || !prevLastSnap) {
          resetConversationState();
        } else {
          try {
            applySnapshotRender(prevLastSnap, prevConvId, false);
          } catch {
            resetConversationState();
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
        showAllSteps = false;
        clearT(copyTimer);
        copyTimer = 0;
        if (convChanged) {
          resetConversationState();
          renderedConvId = convId;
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
        return;
      }
      const resolved = resolveVisibleTipTarget();
      if (resolved) {
        const pos = activeTip.trigger === 'pointer' ? activeTip.pos : null;
        positionTooltip(pos?.x, pos?.y, resolved);
      }
    }

    function onResize() {
      caf(resizeRaf);
      resizeRaf = raf(onResizeFrame);
    }

    const convBtnEl = $('conv-id');
    const chartWrapEl = $('chart-wrap');
    const stepsToggleEl = $('steps-toggle');

    convBtnEl?.addEventListener('click', copyConvId);
    doc.addEventListener('pointerover', onPointerOver);
    doc.addEventListener('pointermove', onPointerMove);
    doc.addEventListener('pointerout', onPointerOut);
    doc.addEventListener('focusin', onFocusIn);
    doc.addEventListener('focusout', onFocusOut);
    doc.addEventListener('keydown', onKeyDown);
    win.addEventListener('scroll', hideTooltip, true);
    chartWrapEl?.addEventListener('click', onChartClick);
    chartWrapEl?.addEventListener('keydown', onChartKeyDown);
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
      win.removeEventListener('scroll', hideTooltip, true);
      chartWrapEl?.removeEventListener('click', onChartClick);
      chartWrapEl?.removeEventListener('keydown', onChartKeyDown);
      stepsToggleEl?.removeEventListener('click', onStepsToggleClick);
      doc.removeEventListener('visibilitychange', wakeIfVisible);
      win.removeEventListener('focus', wakeIfVisible);
      win.removeEventListener('resize', onResize);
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
