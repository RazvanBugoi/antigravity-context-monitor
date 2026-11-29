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

  function fmtDelta(d, compacted) {
    if (compacted) return `Compacted (${fmtTokens(d)})`;
    if (!d) return 'No change';
    return `${d > 0 ? '+' : '-'}${fmtTokens(Math.abs(d))} this step`;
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
    const isClaude = String(lastSnap.model || '').toLowerCase().includes('claude');

    if (isClaude) {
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

    // Gemini uses implicit caching (empirical: 0-2m ~95%+ hot, 2-30m ~60% warm, 30m+ likely cold).
    clockEl.textContent = `${fmtDuration(elapsedSec)} ago`;
    if (elapsedSec < 120) {
      const pct = 100 - (elapsedSec / 120) * 20; // 100% -> 80%
      statusEl.textContent = 'Hot (~95%+ hit)';
      statusEl.className = 'timer-status hot';
      barEl.style.width = `${pct.toFixed(1)}%`;
      barEl.className = 'timer-fill';
    } else if (elapsedSec < 1800) {
      const pct = Math.max(6, 80 - ((elapsedSec - 120) / (1800 - 120)) * 74); // 80% -> 6%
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
  }

  function renderChart(steps) {
    const wrap = $('chart-wrap');
    if (!steps || !steps.length) {
      wrap.innerHTML = '';
      return;
    }
    const maxVal = Math.max(...steps.map((s) => s.totalContext), 1);
    wrap.innerHTML = steps.map((s) => {
      const totalH = Math.max(4, Math.round((s.totalContext / maxVal) * 100));
      const cachedShare = s.totalContext > 0 ? (s.cacheReadTokens / s.totalContext) * 100 : 0;
      const freshShare = 100 - cachedShare;
      const tip = `Step #${s.turnNum}: ${fmtTokens(s.totalContext)} total (${fmtTokens(s.cacheReadTokens)} cached, ${fmtTokens(s.freshTokens)} fresh — ${s.cacheHitPct}% hit)`;
      return `<div class="bar-col" title="${esc(tip)}">
        <div class="bar-stack" style="height:${totalH}%">
          <div class="seg-cached" style="height:${cachedShare}%"></div>
          <div class="seg-fresh" style="height:${freshShare}%"></div>
        </div>
      </div>`;
    }).join('');
  }

  function renderSteps(steps) {
    const list = $('steps-list');
    $('steps-count').textContent = `${steps.length} shown`;
    const recent = [...steps].reverse().slice(0, 20);
    list.innerHTML = recent.map((s) => {
      const hitCls = s.cacheHitPct >= 70 ? 'good' : s.cacheHitPct >= 35 ? 'mid' : 'cold';
      const toolText = s.toolsCount ? ` · ${s.tools.join(', ')}` : '';
      const compactTag = s.compacted ? ' · Compacted' : '';
      return `<div class="step-row">
        <span class="step-num">#${s.turnNum}</span>
        <div class="step-mid">
          <div class="step-top">
            <span class="step-total">${fmtTokens(s.totalContext)}</span>
            <span class="muted small">${fmtClock(s.createdAt)}${esc(compactTag)}</span>
          </div>
          <div class="step-sub">${fmtTokens(s.cacheReadTokens)} cached · ${fmtTokens(s.freshTokens)} fresh · ${fmtTokens(s.outputTokens)} out${esc(toolText)}</div>
        </div>
        <span class="hit-badge ${hitCls}">${s.cacheHitPct.toFixed(1)}%</span>
      </div>`;
    }).join('');
  }

  function render(snap) {
    lastSnap = snap;
    const convId = snap.conversationId || getConvId();
    $('conv-title').textContent = snap.title || 'Current Conversation';
    $('conv-id').textContent = convId ? convId.slice(0, 8) : '';

    if (!snap.hasData) {
      $('model-badge').textContent = 'Idle';
      $('dashboard').classList.add('hidden');
      $('empty-state').classList.remove('hidden');
      if (snap.reason === 'no_conversation') {
        $('empty-heading').textContent = 'No conversation selected';
        $('empty-sub').textContent = 'Open any conversation and this panel will automatically track its live context and cache hit rate.';
      } else {
        $('empty-heading').textContent = 'Waiting for first turn';
        $('empty-sub').textContent = 'Context size and prompt-cache hits will appear here automatically as soon as the model responds in this conversation.';
      }
      return;
    }

    $('empty-state').classList.add('hidden');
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
    $('compactions-badge').textContent = snap.compactions > 0
      ? `${snap.compactions} compaction${snap.compactions === 1 ? '' : 's'}`
      : '';

    // Last step cache card
    const lastHit = latest.cacheHitPct;
    $('last-cache-pct').textContent = `${lastHit.toFixed(1)}%`;
    const tagEl = $('cache-state-tag');
    if (lastHit >= 70) {
      tagEl.textContent = 'Warm hit';
      tagEl.className = 'mini-tag';
    } else if (lastHit >= 30) {
      tagEl.textContent = 'Partial';
      tagEl.className = 'mini-tag warn';
    } else {
      tagEl.textContent = 'Cold';
      tagEl.className = 'mini-tag cold';
    }
    $('split-cached').style.width = `${lastHit}%`;
    $('split-fresh').style.width = `${100 - lastHit}%`;
    $('last-cache-sub').textContent = `${fmtTokens(latest.cacheReadTokens)} hit · ${fmtTokens(latest.freshTokens)} fresh`;

    // Session cache card
    const sessHit = snap.totals.sessionCacheHitPct;
    $('session-cache-pct').textContent = `${sessHit.toFixed(1)}%`;
    $('warm-tag').textContent = snap.totals.warmCacheHitPct !== null
      ? `Warm ${snap.totals.warmCacheHitPct.toFixed(0)}%`
      : 'Turn 1';
    $('sess-split-cached').style.width = `${sessHit}%`;
    $('sess-split-fresh').style.width = `${100 - sessHit}%`;
    $('session-cache-sub').textContent = `${fmtTokens(snap.totals.cacheRead)} hit · ${fmtTokens(snap.totals.freshInput)} fresh`;

    // Summary strip
    renderFreshness();
    $('stat-turns').textContent = `${snap.userTurns} / ${snap.modelSteps}`;
    $('stat-output').textContent = `${fmtTokens(snap.totals.output)} tok`;

    renderChart(snap.steps);
    renderSteps(snap.steps);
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
          if (data.etag) etag = data.etag;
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
