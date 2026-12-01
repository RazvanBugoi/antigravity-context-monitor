(() => {
  const POLL_MS = 1200;
  const STALE_AFTER_MS = POLL_MS * 4;
  const MAX_BACKOFF_MS = 5000;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);

  const isHidden = () =>
    document.hidden || window.innerWidth === 0 || window.innerHeight === 0;

  let activeConv = '';
  let etag = '';
  let lastSnap = null;
  let pollTimer = 0;
  let pollInFlight = false;
  let wasHidden = isHidden();
  let lastOk = 0;
  let consecutiveErrors = 0;
  let lastErr = '';
  let tooltipEl = null;
  let activeTipTarget = null;
  let showAllSteps = false;
  let copyTimer = 0;
  let highlightTimer = 0;
  const stepByTurn = new Map();

  const getConvId = () => window.sidecar?.conversationId || params.get('conversationId') || '';

  // Sync light/dark data-theme from host CSS variables (same pattern as native sidecars).
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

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
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(id);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      const ta = document.createElement('textarea');
      ta.value = id;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      document.body.appendChild(ta);
      ta.select();
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
    }
    if (!ok) return;
    clearTimeout(copyTimer);
    btn.textContent = 'Copied';
    btn.classList.add('copied');
    copyTimer = setTimeout(restoreConvIdLabel, 1200);
  }

  $('conv-id')?.addEventListener('click', copyConvId);

  // Shared floating tooltip with viewport clamping
  function getTooltipEl() {
    if (!tooltipEl) tooltipEl = $('cm-tooltip');
    return tooltipEl;
  }

  function hideTooltip() {
    const el = getTooltipEl();
    if (el) el.classList.add('hidden');
    activeTipTarget = null;
  }

  function positionTooltip(clientX, clientY, anchorEl) {
    const el = getTooltipEl();
    if (!el || el.classList.contains('hidden')) return;
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = el.getBoundingClientRect();

    let x;
    let y;
    if (typeof clientX === 'number' && typeof clientY === 'number') {
      x = clientX - rect.width / 2;
      y = clientY - rect.height - 12;
      if (y < margin) y = clientY + 14;
    } else if (anchorEl) {
      const ar = anchorEl.getBoundingClientRect();
      x = ar.left + ar.width / 2 - rect.width / 2;
      y = ar.top - rect.height - 8;
      if (y < margin) y = ar.bottom + 8;
    } else {
      return;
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
    const items = (sub.items || []).slice(0, 6);
    const listHtml = items
      .map((it) => {
        const label = it.role ? `${it.role}` : it.id.slice(0, 8);
        const right = it.steps > 0
          ? `${fmtTokens(it.totalInput)} · ${it.cacheHitPct.toFixed(0)}%`
          : it.modelLabel || 'Pending';
        return `<div class="tt-row"><span class="tt-k">${esc(label)}</span><span class="tt-v">${esc(right)}</span></div>`;
      })
      .join('');
    const more = sub.items.length > items.length
      ? `<div class="tt-note">+${sub.items.length - items.length} more subagent${sub.items.length - items.length === 1 ? '' : 's'}</div>`
      : '';
    const truncNote = sub.truncated
      ? `<div class="tt-note">Stopped at ${sub.count} helper cap to keep polling fast.</div>`
      : '';
    return `<div class="tt-head"><span>Subagents (${sub.count}${sub.truncated ? '+' : ''})</span><span>${fmtTokens(sub.totalInput)} in</span></div>
      <div class="tt-row"><span class="tt-k">Combined cache hit</span><span class="tt-v">${sub.cacheHitPct.toFixed(1)}%</span></div>
      <div class="tt-row"><span class="tt-k">Steps / Output</span><span class="tt-v">${sub.steps} / ${fmtTokens(sub.output)}</span></div>
      <div class="tt-note" style="margin-bottom:3px">Child transcripts in this session:</div>
      ${listHtml}${more}${truncNote}`;
  }

  function buildTooltipHtml(target) {
    const key = target.dataset.tt;
    if (!key) return '';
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

  function showTooltipFor(target, clientX, clientY) {
    const html = buildTooltipHtml(target);
    if (!html) {
      hideTooltip();
      return;
    }
    const el = getTooltipEl();
    if (!el) return;
    activeTipTarget = target;
    el.innerHTML = html;
    el.classList.remove('hidden');
    positionTooltip(clientX, clientY, target);
  }

  document.addEventListener('pointerover', (e) => {
    const stepRow = e.target?.closest?.('.step-row[data-turn]');
    if (stepRow) {
      setLinkedBar(Number(stepRow.dataset.turn));
    } else if (!e.target?.closest?.('.steps-list')) {
      setLinkedBar(null);
    }

    const target = e.target?.closest?.('[data-tt]');
    if (!target) {
      if (activeTipTarget) hideTooltip();
      return;
    }
    showTooltipFor(target, e.clientX, e.clientY);
  });

  document.addEventListener('pointermove', (e) => {
    if (!activeTipTarget) return;
    if (!activeTipTarget.contains(e.target)) {
      const next = e.target?.closest?.('[data-tt]');
      if (next) {
        showTooltipFor(next, e.clientX, e.clientY);
      } else {
        hideTooltip();
      }
      return;
    }
    positionTooltip(e.clientX, e.clientY, activeTipTarget);
  });

  document.addEventListener('pointerout', (e) => {
    const outRow = e.target?.closest?.('.step-row[data-turn]');
    if (outRow && !e.relatedTarget?.closest?.(`.step-row[data-turn="${outRow.dataset.turn}"]`)) {
      const nextRow = e.relatedTarget?.closest?.('.step-row[data-turn]');
      setLinkedBar(nextRow ? Number(nextRow.dataset.turn) : null);
    }

    if (!activeTipTarget) return;
    const related = e.relatedTarget?.closest?.('[data-tt]');
    if (!related) hideTooltip();
  });

  document.addEventListener('focusin', (e) => {
    const target = e.target?.closest?.('[data-tt]');
    if (target) showTooltipFor(target, undefined, undefined);
  });

  document.addEventListener('focusout', (e) => {
    if (activeTipTarget && e.target?.closest?.('[data-tt]') === activeTipTarget) {
      hideTooltip();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeTipTarget) hideTooltip();
  });

  window.addEventListener('scroll', hideTooltip, true);

  // Chart <-> Step linking
  function setLinkedBar(turnNum) {
    document.querySelectorAll('.bar-col.bar-linked').forEach((el) => el.classList.remove('bar-linked'));
    if (turnNum == null) return;
    const bar = document.querySelector(`.bar-col[data-turn="${turnNum}"]`);
    if (bar) bar.classList.add('bar-linked');
  }

  function jumpToStep(turnNum) {
    if (!lastSnap?.steps?.length) return;
    let row = document.querySelector(`.step-row[data-turn="${turnNum}"]`);
    if (!row && !showAllSteps && lastSnap.steps.length > 20) {
      showAllSteps = true;
      renderSteps(lastSnap.steps);
      row = document.querySelector(`.step-row[data-turn="${turnNum}"]`);
    }
    if (!row) return;
    document.querySelectorAll('.step-row.step-highlight').forEach((el) => el.classList.remove('step-highlight'));
    row.classList.add('step-highlight');
    row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      row.classList.remove('step-highlight');
    }, 1600);
  }

  $('chart-wrap')?.addEventListener('click', (e) => {
    const bar = e.target?.closest?.('.bar-col[data-turn]');
    if (bar) jumpToStep(Number(bar.dataset.turn));
  });

  $('chart-wrap')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const bar = e.target?.closest?.('.bar-col[data-turn]');
    if (!bar) return;
    e.preventDefault();
    jumpToStep(Number(bar.dataset.turn));
  });

  $('steps-toggle')?.addEventListener('click', () => {
    if (!lastSnap?.steps?.length) return;
    showAllSteps = !showAllSteps;
    renderSteps(lastSnap.steps);
  });

  function renderFreshness() {
    const statusEl = $('timer-status');
    const clockEl = $('timer-clock');
    const barEl = $('timer-bar');
    if (!lastSnap?.latest?.createdAt) {
      statusEl.textContent = '—';
      statusEl.className = 'timer-status';
      clockEl.textContent = '—';
      barEl.style.width = '0%';
      return;
    }

    const elapsedSec = Math.max(0, (Date.now() - new Date(lastSnap.latest.createdAt).getTime()) / 1000);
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

  function renderChart(steps) {
    const wrap = $('chart-wrap');
    const yMaxEl = $('chart-y-max');
    const yMidEl = $('chart-y-mid');
    const xAxisEl = $('chart-axis-x');
    const chartSteps = Array.isArray(steps) ? steps.slice(-40) : [];
    if (!chartSteps.length) {
      wrap.innerHTML = '';
      yMaxEl.textContent = '0';
      yMidEl.textContent = '0';
      xAxisEl.innerHTML = '';
      return;
    }
    const rawMax = Math.max(...chartSteps.map((s) => s.totalContext), 1);
    const scaleMax = niceScaleMax(rawMax);
    yMaxEl.textContent = fmtTokens(scaleMax);
    yMidEl.textContent = fmtTokens(scaleMax / 2);

    wrap.innerHTML = chartSteps.map((s) => {
      const totalH = Math.max(3, Math.min(100, (s.totalContext / scaleMax) * 100));
      const cachedShare = s.totalContext > 0 ? (s.cacheReadTokens / s.totalContext) * 100 : 0;
      const freshShare = 100 - cachedShare;
      const cls = [
        'bar-col',
        s.compacted ? 'compacted-bar' : '',
        s.modelSwitched ? 'switch-bar' : '',
      ].filter(Boolean).join(' ');
      const markers = [];
      if (s.compacted) markers.push('<span class="bar-marker compacted-dot" aria-hidden="true"></span>');
      if (s.modelSwitched) markers.push('<span class="bar-marker switch-dot" aria-hidden="true"></span>');
      const markerHtml = markers.length ? `<div class="bar-markers">${markers.join('')}</div>` : '';
      return `<div class="${cls}" tabindex="0" data-tt="bar" data-turn="${s.turnNum}" aria-label="Step ${s.turnNum}: ${fmtExact(s.totalContext)} tokens, ${s.cacheHitPct}% cache hit">
        ${markerHtml}
        <div class="bar-stack" style="height:${totalH.toFixed(2)}%">
          <div class="seg-cached" style="height:${cachedShare.toFixed(2)}%"></div>
          <div class="seg-fresh" style="height:${freshShare.toFixed(2)}%"></div>
        </div>
      </div>`;
    }).join('');

    const first = chartSteps[0].turnNum;
    const last = chartSteps[chartSteps.length - 1].turnNum;
    xAxisEl.innerHTML = first === last
      ? `<span>Step #${first}</span><span>click bar to jump</span>`
      : `<span>Step #${first}</span><span>Step #${last}</span>`;
  }

  function renderSteps(steps) {
    const list = $('steps-list');
    const toggleBtn = $('steps-toggle');
    const reversed = [...steps].reverse();
    const totalCount = lastSnap?.modelSteps || steps.length;
    const limit = showAllSteps ? reversed.length : 20;
    const recent = reversed.slice(0, limit);

    $('steps-count').textContent = `Showing ${recent.length} of ${totalCount} · Cache Hit %`;
    if (reversed.length > 20) {
      toggleBtn.classList.remove('hidden');
      toggleBtn.textContent = showAllSteps ? 'Show 20' : `Show all (${reversed.length})`;
    } else {
      toggleBtn.classList.add('hidden');
    }

    list.innerHTML = recent.map((s) => {
      const hitCls = cacheTier(s.cacheHitPct);
      const deltaStr = s.turnNum > 1 ? `(${fmtSignedTokens(s.delta)})` : '';
      let deltaCls = 'step-delta';
      if (s.compacted) deltaCls += ' delta-compact';
      else if (s.delta >= 50_000) deltaCls += ' delta-danger';
      else if (s.delta >= 20_000) deltaCls += ' delta-warn';

      const chips = [];

      if (s.compacted) {
        chips.push('<span class="sig-chip compacted">Compacted</span>');
      }
      if (s.modelSwitched) {
        chips.push(`<span class="sig-chip switch" title="Switched from ${esc(s.prevModelLabel)}">⇄ ${esc(s.modelLabel)}</span>`);
      }
      if (s.mediaCount > 0) {
        const label = s.mediaCount === 1 ? '1 media' : `${s.mediaCount} media`;
        chips.push(`<span class="sig-chip media" tabindex="0" data-tt="media" data-turn="${s.turnNum}">🖼 ${label}</span>`);
      }
      if (s.heavyReturns?.length > 0 && s.delta >= 5_000) {
        for (const p of s.heavyReturns.slice(0, 2)) {
          chips.push(`<span class="sig-chip payload" tabindex="0" data-tt="payload" data-turn="${s.turnNum}">📦 ${esc(p.tool)} ${esc(fmtBytes(p.bytes))}</span>`);
        }
      }
      if (s.toolReturnsCount > 0) {
        const label = s.toolReturnsCount === 1 ? '1 return' : `${s.toolReturnsCount} returns`;
        chips.push(`<span class="sig-chip returns">↳ ${label}</span>`);
      }
      if (s.toolsCount > 0) {
        const shown = s.tools.slice(0, 3);
        for (const t of shown) {
          chips.push(`<span class="sig-chip" title="${esc(t)}">${esc(t)}</span>`);
        }
        const extra = s.toolsCount - shown.length;
        if (extra > 0) {
          chips.push(`<span class="sig-chip" tabindex="0" data-tt="tools-more" data-turn="${s.turnNum}">+${extra} more</span>`);
        }
      }

      const signalsHtml = chips.length ? `<div class="step-signals">${chips.join('')}</div>` : '';

      return `<div class="step-row" data-turn="${s.turnNum}">
        <div class="step-head">
          <div class="step-head-left">
            <span class="step-num">#${s.turnNum}</span>
            <span class="step-total">${fmtTokens(s.totalContext)}</span>
            ${deltaStr ? `<span class="${deltaCls}">${esc(deltaStr)}</span>` : ''}
            <span class="muted small">${fmtClock(s.createdAt)}</span>
          </div>
          <span class="hit-badge ${hitCls}" tabindex="0" data-tt="hit" data-turn="${s.turnNum}">${s.cacheHitPct.toFixed(1)}%</span>
        </div>
        <div class="step-metrics">
          <span>${fmtTokens(s.cacheReadTokens)} cached</span>
          <span>· ${fmtTokens(s.freshTokens)} fresh</span>
          <span>· ${fmtTokens(s.outputTokens)} out</span>
        </div>
        ${signalsHtml}
      </div>`;
    }).join('');
  }

  function renderSplitSub(el, cachedTok, freshTok) {
    el.innerHTML = `<span class="sub-pair"><span class="sub-dot cached"></span>${fmtTokens(cachedTok)} cached</span><span class="sub-pair"><span class="sub-dot fresh"></span>${fmtTokens(freshTok)} fresh</span>`;
  }

  function render(snap) {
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

    renderChart(snap.steps);
    renderSteps(snap.steps);
    if (activeTipTarget && !activeTipTarget.isConnected) hideTooltip();
  }

  function setLive(ok, detail = '') {
    const pill = $('live-pill');
    const text = $('live-text');
    pill.classList.toggle('stale', !ok);
    const label = ok ? 'Live' : 'Reconnecting';
    if (text.textContent !== label) text.textContent = label;
    pill.title = ok
      ? 'Updates automatically'
      : `Lost contact with Context Monitor${detail ? ` (${detail})` : ''}; retrying`;
  }

  async function poll() {
    clearTimeout(pollTimer);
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
      activeConv = convId;
      etag = '';
      showAllSteps = false;
      clearTimeout(copyTimer);
      restoreConvIdLabel();
    }

    let data = null;
    try {
      const qs = new URLSearchParams();
      if (convId) qs.set('conversationId', convId);
      if (etag) qs.set('etag', etag);

      const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
      const res = await f(`/api/context?${qs.toString()}`, { method: 'GET' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();

      lastOk = Date.now();
      consecutiveErrors = 0;
      lastErr = '';
    } catch (err) {
      consecutiveErrors += 1;
      lastErr = err?.message || String(err || 'network error');
      console.warn('[context-monitor] poll failed:', err);
    }

    if (data) {
      try {
        if (!data.unchanged) {
          etag = data.etag || '';
          render(data);
        } else {
          renderFreshness();
        }
      } catch (err) {
        consecutiveErrors += 1;
        lastErr = `render: ${err?.message || String(err)}`;
        console.error('[context-monitor] render failed:', err);
      }
    }

    pollInFlight = false;
    if (isHidden()) {
      wasHidden = true;
      return;
    }

    const isStale =
      consecutiveErrors >= 2 && (lastOk === 0 || Date.now() - lastOk > STALE_AFTER_MS);
    setLive(!isStale, lastErr);

    const delay =
      consecutiveErrors > 1
        ? Math.min(Math.round(POLL_MS * Math.pow(1.5, consecutiveErrors - 1)), MAX_BACKOFF_MS)
        : POLL_MS;
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, delay);
  }

  function wakeIfVisible() {
    if (isHidden()) {
      wasHidden = true;
      return;
    }
    if (!wasHidden) return;
    wasHidden = false;
    consecutiveErrors = 0;
    poll();
  }

  let resizeRaf = 0;
  document.addEventListener('visibilitychange', wakeIfVisible);
  window.addEventListener('focus', wakeIfVisible);
  window.addEventListener('resize', () => {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(wakeIfVisible);
  });

  setInterval(() => {
    if (!isHidden()) renderFreshness();
  }, 1000);

  poll();
})();
