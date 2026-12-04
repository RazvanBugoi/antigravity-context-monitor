(() => {
  const ui = globalThis.__ContextMonitorUiUtils || {};
  const {
    fmtGuideTokens,
    fmtExact,
    esc,
    fmtDuration,
    fmtClock,
    fmtBytes,
    fmtSignedExact,
  } = ui;

  function setTextIfChanged(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setClassIfChanged(el, cls) {
    if (el && el.className !== cls) el.className = cls;
  }

  function setStyleIfChanged(el, prop, value) {
    if (el && el.style[prop] !== value) el.style[prop] = value;
  }

  function setHtmlIfChanged(el, html) {
    if (el && el.innerHTML !== html) el.innerHTML = html;
  }

  function resolveSpaceDelta(latest) {
    if (!latest) return 'No change';
    const d = Number(latest.delta) || 0;
    if (latest.compacted) return d < 0 ? `Shrank by ${fmtGuideTokens(Math.abs(d))}` : 'Compacted';
    if (d > 0) return `+${fmtGuideTokens(d)} added`;
    if (d < 0) return `-${fmtGuideTokens(Math.abs(d))}`;
    return 'No change';
  }

  function resolveCtxStatus(fillPct, hasLearnedHeadsUp = false) {
    const safeFill = Number.isFinite(Number(fillPct)) ? Number(fillPct) : 0;
    if (safeFill > 100) return { label: 'Over window', cls: 'error' };
    if (safeFill >= 80) return { label: 'Nearly full', cls: 'error' };
    if (hasLearnedHeadsUp) return { label: 'Getting close to compact', cls: 'warn' };
    if (safeFill >= 70) return { label: 'Getting full', cls: 'warn' };
    if (safeFill >= 45) return { label: 'Past halfway', cls: 'ok' };
    return { label: 'Plenty of room', cls: 'ok' };
  }

  function renderSummaryCard(doc, snap, hasLearnedHeadsUpArg) {
    if (!doc || !snap) return;
    const latest = snap.latest;
    if (!latest || typeof latest !== 'object') {
      throw new TypeError('Cannot render summary card without latest step');
    }
    const $ = (id) => doc.getElementById(id);
    const parsedFill = Number(snap.fillPct);
    const rawFill = Number.isFinite(parsedFill) ? Math.max(0, parsedFill) : 0;
    const fill = Math.min(100, rawFill);
    const curNum = Number(snap.currentContext);
    const winNum = Number(snap.contextWindow);
    const overWindow =
      Number.isFinite(curNum) && Number.isFinite(winNum) && winNum > 0 && curNum > winNum;
    const hasPendingCompaction = Boolean(
      snap.pendingCompaction &&
        typeof snap.pendingCompaction === 'object' &&
        !Array.isArray(snap.pendingCompaction)
    );
    const hasLearnedHeadsUp =
      typeof hasLearnedHeadsUpArg === 'boolean'
        ? hasLearnedHeadsUpArg
        : Boolean(globalThis.__ContextMonitorHeadsUp?.isLearnedHeadsUpActive?.(snap));

    setTextIfChanged($('ctx-current'), fmtGuideTokens(snap.currentContext));
    setTextIfChanged($('ctx-limit'), `/ ${fmtGuideTokens(snap.contextWindow)} full window`);
    setTextIfChanged($('space-delta'), resolveSpaceDelta(latest));

    const status = resolveCtxStatus(rawFill, hasLearnedHeadsUp);
    const pillEl = $('ctx-status-pill');
    setTextIfChanged(pillEl, status.label);
    setClassIfChanged(pillEl, `status-pill ${status.cls}`);

    const barEl = $('ctx-bar');
    setStyleIfChanged(barEl, 'width', `${Math.min(100, Math.max(fill, 1))}%`);
    setClassIfChanged(
      barEl,
      `bar-fill${rawFill >= 80 ? ' error' : rawFill >= 60 || hasLearnedHeadsUp ? ' warn' : ''}`
    );

    const headroomEl = $('ctx-headroom');
    if (headroomEl) {
      let headroomHtml = '';
      if (overWindow) {
        const overBy = curNum - winNum;
        const overTail = hasPendingCompaction
          ? 'compacted · updates next reply'
          : 'auto-compact likely next';
        headroomHtml = `<strong>Over by ${esc(fmtGuideTokens(overBy))}</strong> · ${overTail}`;
        const compCount = Number(snap.compactions);
        if (Number.isFinite(compCount) && compCount > 0) {
          const c = Math.round(compCount);
          headroomHtml += ` · ${c} ${c === 1 ? 'compact' : 'compacts'}`;
        }
      } else if (typeof snap.remainingTokens === 'number' && Number.isFinite(snap.remainingTokens)) {
        headroomHtml = `<strong>${esc(fmtGuideTokens(snap.remainingTokens))}</strong> left before full window`;
        const rawEst = snap.estStepsLeft != null ? Number(snap.estStepsLeft) : NaN;
        if (Number.isFinite(rawEst)) {
          const est = Math.round(rawEst);
          if (est >= 1 && est <= 500) {
            headroomHtml += ` · ~${est} ${est === 1 ? 'reply' : 'replies'}`;
          }
        }
        const compCount = Number(snap.compactions);
        if (Number.isFinite(compCount) && compCount > 0) {
          const c = Math.round(compCount);
          headroomHtml += ` · ${c} ${c === 1 ? 'compact' : 'compacts'}`;
        }
      }
      setHtmlIfChanged(headroomEl, headroomHtml);
    }
    setTextIfChanged($('ctx-window-pct'), `${rawFill.toFixed(1)}% of window`);

    const userTurns = Number(snap.userTurns) || 0;
    const modelSteps = Number(snap.modelSteps) || 0;
    setTextIfChanged(
      $('stat-turns'),
      `${userTurns} ${userTurns === 1 ? 'turn' : 'turns'} · ${modelSteps} ${modelSteps === 1 ? 'reply' : 'replies'}`
    );
    setTextIfChanged($('stat-output'), `${fmtGuideTokens(snap.totals?.output || 0)} output`);

    const mediaWrap = $('stat-media-wrap');
    if (mediaWrap) {
      const mediaItems = Number(snap.totals?.mediaItems) || 0;
      if (mediaItems > 0) {
        setTextIfChanged(mediaWrap, `${mediaItems} media`);
        mediaWrap.classList.remove('hidden');
      } else {
        setTextIfChanged(mediaWrap, '');
        mediaWrap.classList.add('hidden');
      }
    }

    const helpersWrap = $('stat-helpers-wrap');
    if (helpersWrap) {
      const sub = snap.subagents;
      const subCount = Math.floor(Number(sub?.count));
      if (Number.isFinite(subCount) && subCount > 0) {
        const suffix = sub.truncated ? '+' : '';
        const noun = subCount === 1 && !sub.truncated ? 'helper' : 'helpers';
        setTextIfChanged(
          helpersWrap,
          `${subCount}${suffix} ${noun} · ${fmtGuideTokens(sub.totalInput)}`
        );
        helpersWrap.classList.remove('hidden');
      } else {
        setTextIfChanged(helpersWrap, '');
        helpersWrap.classList.add('hidden');
      }
    }
  }

  function renderFreshness(doc, snap, nowMs = Date.now()) {
    if (!doc) return;
    const $ = (id) => doc.getElementById(id);
    const pillEl = $('memory-status-pill');
    const clockEl = $('memory-clock');
    const barEl = $('memory-bar');
    const reuseEl = $('memory-reuse-line');
    if (!pillEl || !clockEl || !barEl || !reuseEl) return;

    const createdMs = snap?.latest?.createdAt ? new Date(snap.latest.createdAt).getTime() : NaN;
    if (!Number.isFinite(createdMs)) {
      setTextIfChanged(pillEl, '—');
      setClassIfChanged(pillEl, 'status-pill');
      setTextIfChanged(clockEl, '—');
      setStyleIfChanged(barEl, 'width', '0%');
      setClassIfChanged(barEl, 'memory-fill cold');
      setTextIfChanged(reuseEl, '—');
      return;
    }

    const elapsedSec = Math.max(0, (nowMs - createdMs) / 1000);
    setTextIfChanged(clockEl, `${fmtDuration(elapsedSec)} ago`);

    const cacheRead = Number(snap.latest.cacheReadTokens) || 0;
    if (snap.modelSteps === 1 && cacheRead === 0) {
      setTextIfChanged(pillEl, 'First reply');
      setClassIfChanged(pillEl, 'status-pill cold');
      setStyleIfChanged(barEl, 'width', '0%');
      setClassIfChanged(barEl, 'memory-fill cold');
      setTextIfChanged(reuseEl, 'Starting fresh · memory warms up on reply 2');
      return;
    }

    const modelStr = String(snap.model || '').toLowerCase();
    const family =
      snap.modelFamily ||
      (modelStr.includes('claude') ? 'claude' : modelStr.includes('gemini') ? 'gemini' : 'unknown');

    if (family === 'claude') {
      const ttl = 300;
      const left = Math.max(0, ttl - elapsedSec);
      if (left > 60) {
        setTextIfChanged(pillEl, `Warm · ${fmtDuration(left)} left`);
        setClassIfChanged(pillEl, 'status-pill ok');
        setStyleIfChanged(barEl, 'width', `${((left / ttl) * 100).toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill');
      } else if (left > 0) {
        setTextIfChanged(pillEl, `Cooling down · ${fmtDuration(left)} left`);
        setClassIfChanged(pillEl, 'status-pill warn');
        setStyleIfChanged(barEl, 'width', `${((left / ttl) * 100).toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill warn');
      } else {
        setTextIfChanged(pillEl, 'Cooled off');
        setClassIfChanged(pillEl, 'status-pill cold');
        setStyleIfChanged(barEl, 'width', '0%');
        setClassIfChanged(barEl, 'memory-fill cold');
      }
    } else if (family === 'openai') {
      if (elapsedSec < 300) {
        const pct = 100 - (elapsedSec / 300) * 30;
        setTextIfChanged(pillEl, 'Warm');
        setClassIfChanged(pillEl, 'status-pill ok');
        setStyleIfChanged(barEl, 'width', `${pct.toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill');
      } else if (elapsedSec < 600) {
        const pct = Math.max(8, 70 - ((elapsedSec - 300) / 300) * 62);
        setTextIfChanged(pillEl, 'Cooling down');
        setClassIfChanged(pillEl, 'status-pill warn');
        setStyleIfChanged(barEl, 'width', `${pct.toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill warn');
      } else {
        setTextIfChanged(pillEl, 'Cooled off');
        setClassIfChanged(pillEl, 'status-pill cold');
        setStyleIfChanged(barEl, 'width', '0%');
        setClassIfChanged(barEl, 'memory-fill cold');
      }
    } else if (family === 'gemini') {
      if (elapsedSec < 300) {
        const pct = 100 - (elapsedSec / 300) * 20;
        setTextIfChanged(pillEl, 'Warm');
        setClassIfChanged(pillEl, 'status-pill ok');
        setStyleIfChanged(barEl, 'width', `${pct.toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill');
      } else if (elapsedSec < 1800) {
        const pct = Math.max(6, 80 - ((elapsedSec - 300) / 1500) * 74);
        setTextIfChanged(pillEl, 'Cooling down');
        setClassIfChanged(pillEl, 'status-pill warn');
        setStyleIfChanged(barEl, 'width', `${pct.toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill warn');
      } else {
        setTextIfChanged(pillEl, 'Cooled off');
        setClassIfChanged(pillEl, 'status-pill cold');
        setStyleIfChanged(barEl, 'width', '0%');
        setClassIfChanged(barEl, 'memory-fill cold');
      }
    } else {
      if (elapsedSec < 300) {
        setTextIfChanged(pillEl, 'Warm');
        setClassIfChanged(pillEl, 'status-pill ok');
        setStyleIfChanged(barEl, 'width', '75%');
        setClassIfChanged(barEl, 'memory-fill');
      } else {
        setTextIfChanged(pillEl, 'Cooled off');
        setClassIfChanged(pillEl, 'status-pill cold');
        setStyleIfChanged(barEl, 'width', '0%');
        setClassIfChanged(barEl, 'memory-fill cold');
      }
    }

    const hit = Number(snap.latest.cacheHitPct) || 0;
    const rPct = Math.round(hit);
    if (hit >= 70) {
      setTextIfChanged(reuseEl, `Reusing ${rPct}% of memory`);
    } else if (hit >= 20) {
      setTextIfChanged(reuseEl, `Reusing ${rPct}% · partially fresh`);
    } else {
      setTextIfChanged(reuseEl, `Reused ${rPct}% · rebuilding fresh`);
    }
  }

  function formatStepDelta(s) {
    if (!s || (s.turnNum <= 1 && !s.compacted)) {
      return { text: '', cls: 'step-delta' };
    }
    const d = Number(s.delta) || 0;
    if (s.compacted) {
      return { text: d < 0 ? 'Shrank after compact' : 'Compacted', cls: 'step-delta compact' };
    }
    if (d > 0) {
      return {
        text: `+${fmtGuideTokens(d)} added`,
        cls: d >= 20_000 ? 'step-delta warn' : 'step-delta',
      };
    }
    if (d < 0) {
      return { text: `-${fmtGuideTokens(Math.abs(d))}`, cls: 'step-delta' };
    }
    return { text: 'No change', cls: 'step-delta' };
  }

  function formatHitBadge(s) {
    const hit = Number(s?.cacheHitPct) || 0;
    const tier = hit >= 70 ? 'ok' : hit >= 30 ? 'warn' : 'cold';
    return {
      text: `${hit.toFixed(0)}% reused`,
      cls: `hit-badge ${tier}`,
    };
  }

  function formatStepMetrics(s) {
    return {
      reused: `${fmtGuideTokens(s?.cacheReadTokens)} reused`,
      fresh: ` · ${fmtGuideTokens(s?.freshTokens)} new`,
      out: ` · ${fmtGuideTokens(s?.outputTokens)} reply`,
    };
  }

  function buildStepChips(s) {
    const chips = [];
    if (s.compacted) {
      chips.push({
        key: 'compacted',
        cls: 'sig-chip compacted',
        text: s.manualCompact ? 'Manual /compact' : 'Compacted',
      });
    }
    if (s.modelSwitched) {
      chips.push({
        key: 'switch',
        cls: 'sig-chip switch',
        text: `⇄ ${s.modelLabel}`,
        ...(s.prevModelLabel ? { title: `Switched from ${s.prevModelLabel}` } : {}),
      });
    }
    if (s.mediaCount > 0) {
      const allImages =
        Array.isArray(s.mediaTypes) &&
        s.mediaTypes.length > 0 &&
        s.mediaTypes.every((t) => String(t).startsWith('image/'));
      const noun = allImages
        ? (s.mediaCount === 1 ? 'image' : 'images')
        : 'media';
      chips.push({
        key: 'media',
        cls: 'sig-chip interactive media',
        text: `🖼 ${s.mediaCount} ${noun}`,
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
          cls: 'sig-chip interactive payload',
          text: `📦 ${p.tool} ${fmtBytes(p.bytes)}`,
          tt: 'payload',
          turn: String(s.turnNum),
          ttIdx: String(idx),
        });
      }
    }
    if (s.toolReturnsCount > 0) {
      const label = s.toolReturnsCount === 1 ? '1 result' : `${s.toolReturnsCount} results`;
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
          cls: 'sig-chip interactive',
          text: `+${extra} more`,
          tt: 'tools-more',
          turn: String(s.turnNum),
        });
      }
    }
    return chips;
  }

  function buildCtxLimitTooltip(snap) {
    if (!snap?.hasData) return '';
    const winNum = Number(snap.contextWindow);
    const curNum = Number(snap.currentContext);
    const overWindow =
      Number.isFinite(winNum) && Number.isFinite(curNum) && winNum > 0 && curNum > winNum;
    const rows = [
      `<div class="tt-head"><span>Full model window</span><span>${fmtExact(snap.contextWindow)}</span></div>`,
      `<div class="tt-row"><span class="tt-k">Currently used</span><span class="tt-v">${fmtExact(snap.currentContext)}</span></div>`,
      overWindow
        ? `<div class="tt-row"><span class="tt-k">Over window by</span><span class="tt-v">+${fmtExact(curNum - winNum)}</span></div>`
        : `<div class="tt-row"><span class="tt-k">Space remaining</span><span class="tt-v">${fmtExact(snap.remainingTokens)}</span></div>`,
    ];
    const pace = Number(snap.avgStepDelta);
    if (Number.isFinite(pace) && pace > 0) {
      rows.push(`<div class="tt-row"><span class="tt-k">Recent pace</span><span class="tt-v">+${fmtExact(pace)}/reply</span></div>`);
    }
    rows.push(
      '<div class="tt-note">The top progress bar always stays anchored to the model\'s effective Antigravity window (512k for Gemini models unless 1M is specified).</div>'
    );
    return rows.join('');
  }

  function buildFastMemoryTooltip(snap, doc) {
    if (!snap?.hasData || !snap.latest || !snap.totals) return '';
    const pill = doc?.getElementById('memory-status-pill')?.textContent || '—';
    const clock = doc?.getElementById('memory-clock')?.textContent || '—';
    const l = snap.latest;
    const t = snap.totals;
    const lHit = Number(l.cacheHitPct) || 0;
    const sHit = Number(t.sessionCacheHitPct) || 0;
    const warmRow =
      t.warmCacheHitPct != null
        ? `<div class="tt-row"><span class="tt-k">Since reply 2</span><span class="tt-v">${Number(t.warmCacheHitPct).toFixed(1)}% reused</span></div>`
        : '';

    return `<div class="tt-head"><span>Fast memory</span><span>${esc(pill)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Last reply</span><span class="tt-v">${esc(clock)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">This reply reused</span><span class="tt-v">${fmtExact(l.cacheReadTokens)} (${lHit.toFixed(1)}%)</span></div>` +
      `<div class="tt-row"><span class="tt-k">New this reply</span><span class="tt-v">${fmtExact(l.freshTokens)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Whole chat reused</span><span class="tt-v">${fmtExact(t.cacheRead)} (${sHit.toFixed(1)}%)</span></div>` +
      `<div class="tt-row"><span class="tt-k">Whole chat new</span><span class="tt-v">${fmtExact(t.freshInput)}</span></div>` +
      warmRow +
      '<div class="tt-note">Fast memory stays warm when replies arrive within this model\'s cache window, reducing repeated work.</div>';
  }

  function buildMediaSummaryTooltip(snap) {
    if (!snap?.totals) return '';
    const t = snap.totals;
    return `<div class="tt-head"><span>Images &amp; tool signals</span><span>${t.mediaItems || 0} media</span></div>` +
      `<div class="tt-row"><span class="tt-k">Replies with media</span><span class="tt-v">${t.mediaSteps || 0}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Actions / results</span><span class="tt-v">${t.toolCalls || 0} / ${t.toolReturns || 0}</span></div>` +
      '<div class="tt-note">Local logs do not report separate token counts per image or file—compare reply "+added" sizes to see visual impact.</div>';
  }

  function buildHelpersTooltip(snap) {
    const sub = snap?.subagents;
    const subCount = Math.floor(Number(sub?.count));
    if (!sub || !Number.isFinite(subCount) || subCount <= 0) return '';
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
          right = `${fmtGuideTokens(itInput)} · ${itHit.toFixed(0)}% reused`;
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
      ? `<div class="tt-note">+${allItems.length - items.length} more helper${allItems.length - items.length === 1 ? '' : 's'}</div>`
      : '';
    const unreadableNote = hasUnreadable
      ? '<div class="tt-note">Unreadable helper transcripts are excluded from helper totals.</div>'
      : '';
    const truncNote = sub.truncated
      ? `<div class="tt-note">Stopped at ${subCount} helper cap to keep polling fast.</div>`
      : '';

    return `<div class="tt-head"><span>Helpers (${subCount}${sub.truncated ? '+' : ''})</span><span>${fmtGuideTokens(totalInput)} in</span></div>` +
      `<div class="tt-row"><span class="tt-k">Combined reuse / replies</span><span class="tt-v">${cacheHitPct.toFixed(1)}% · ${steps} ${steps === 1 ? 'reply' : 'replies'} · ${fmtGuideTokens(output)} output</span></div>` +
      listHeader + listHtml + more + unreadableNote + truncNote +
      '<div class="tt-note">Includes nested subagents and swarm workers aggregated once without double-counting.</div>';
  }

  function buildStepChartTooltip(s) {
    if (!s) return '';
    const hit = Number(s.cacheHitPct) || 0;
    const clock = fmtClock(s.createdAt);
    const compactNote = s.compacted ? ' · Compacted' : '';
    let extra = '';
    if (s.modelLabel) {
      const sw = s.modelSwitched && s.prevModelLabel ? ` (from ${s.prevModelLabel})` : '';
      extra += `<div class="tt-note">Model: ${esc(s.modelLabel)}${esc(sw)}</div>`;
    }
    if (s.toolsCount > 0) {
      const more = s.toolsCount > s.tools.length ? ` (+${s.toolsCount - s.tools.length})` : '';
      extra += `<div class="tt-note">Actions (${s.toolsCount}): ${esc(s.tools.join(', '))}${more}</div>`;
    }
    if (s.toolReturnsCount > 0 || s.mediaCount > 0) {
      const parts = [];
      if (s.toolReturnsCount > 0) parts.push(`${s.toolReturnsCount} ${s.toolReturnsCount === 1 ? 'result' : 'results'}`);
      if (s.mediaCount > 0) {
        const types = s.mediaTypes?.length ? ` (${s.mediaTypes.join(', ')})` : '';
        parts.push(`${s.mediaCount} media${types}`);
      }
      extra += `<div class="tt-note">Incoming before reply: ${esc(parts.join(' · '))}</div>`;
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
      extra += `<div class="tt-note">Large results: ${esc(list)}</div>`;
    }
    return `<div class="tt-head"><span>Reply #${s.turnNum}${compactNote}</span><span class="muted">${esc(clock)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Total chat size</span><span class="tt-v">${fmtExact(s.totalContext)}</span></div>` +
      `<div class="tt-row"><span class="tt-k"><span class="sub-dot reused"></span>Reused</span><span class="tt-v">${fmtExact(s.cacheReadTokens)} (${hit.toFixed(1)}%)</span></div>` +
      `<div class="tt-row"><span class="tt-k"><span class="sub-dot fresh"></span>New</span><span class="tt-v">${fmtExact(s.freshTokens)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Change</span><span class="tt-v">${fmtSignedExact(s.delta)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Reply output</span><span class="tt-v">${fmtExact(s.outputTokens)}</span></div>` +
      extra;
  }

  function buildHitBadgeTooltip(s) {
    if (!s) return '';
    const hit = Number(s.cacheHitPct) || 0;
    return `<div class="tt-head"><span>Reply #${s.turnNum} reuse</span><span>${hit.toFixed(1)}%</span></div>` +
      `<div class="tt-row"><span class="tt-k"><span class="sub-dot reused"></span>Reused</span><span class="tt-v">${fmtExact(s.cacheReadTokens)}</span></div>` +
      `<div class="tt-row"><span class="tt-k"><span class="sub-dot fresh"></span>New</span><span class="tt-v">${fmtExact(s.freshTokens)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Total checked</span><span class="tt-v">${fmtExact(s.totalContext)}</span></div>` +
      '<div class="tt-note">Share of this reply served from fast memory.</div>';
  }

  function buildMediaTooltip(s) {
    if (!s) return '';
    const types = s.mediaTypes?.length ? s.mediaTypes.join(', ') : 'multimodal attachment';
    return `<div class="tt-head"><span>Reply #${s.turnNum} Media</span><span>${s.mediaCount} item${s.mediaCount === 1 ? '' : 's'}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Types</span><span class="tt-v">${esc(types)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Change (all inputs)</span><span class="tt-v">${fmtSignedExact(s.delta)}</span></div>` +
      '<div class="tt-note">Local logs do not report separate token counts per image or file—compare reply "+added" sizes to see visual impact.</div>';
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
    return `<div class="tt-head"><span>Reply #${s.turnNum} Large Results</span><span>${fmtBytes(s.incomingBytes)}</span></div>` +
      rows +
      '<div class="tt-note">Raw size of results received right before this reply (4 KB text ≈ 1k tokens).</div>';
  }

  function buildToolsMoreTooltip(s) {
    if (!s) return '';
    return `<div class="tt-head"><span>Reply #${s.turnNum} Actions</span><span>${s.toolsCount}</span></div>` +
      `<div class="tt-note" style="border:0;margin:0;padding:0">${esc((s.tools || []).join(', '))}${s.toolsCount > (s.tools?.length || 0) ? ` (+${s.toolsCount - s.tools.length} more)` : ''}</div>`;
  }

  function buildTooltipHtml(ttKey, { snap, step, doc } = {}) {
    if (!ttKey) return '';
    if (ttKey === 'ctx-limit') return buildCtxLimitTooltip(snap);
    if (ttKey === 'fast-memory') return buildFastMemoryTooltip(snap, doc);
    if (ttKey === 'media-summary') return buildMediaSummaryTooltip(snap);
    if (ttKey === 'helpers') return buildHelpersTooltip(snap);
    if (ttKey === 'bar') return buildStepChartTooltip(step);
    if (ttKey === 'hit') return buildHitBadgeTooltip(step);
    if (ttKey === 'media') return buildMediaTooltip(step);
    if (ttKey === 'payload') return buildPayloadTooltip(step);
    if (ttKey === 'tools-more') return buildToolsMoreTooltip(step);
    return '';
  }

  globalThis.__ContextMonitorCalmSummary = {
    resolveCtxStatus,
    renderSummaryCard,
    renderFreshness,
    formatStepDelta,
    formatHitBadge,
    formatStepMetrics,
    buildStepChips,
    buildTooltipHtml,
    buildCtxLimitTooltip,
    buildFastMemoryTooltip,
    buildMediaSummaryTooltip,
    buildHelpersTooltip,
    buildStepChartTooltip,
    buildHitBadgeTooltip,
    buildMediaTooltip,
    buildPayloadTooltip,
    buildToolsMoreTooltip,
  };
})();
