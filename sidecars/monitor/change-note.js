(() => {
  const FAMILY_COOLDOWN = {
    claude: 300,
    openai: 600,
    gemini: 1800,
    unknown: 300,
  };

  const ui = globalThis.__ContextMonitorUiUtils || {};
  const { fmtGuideTokens, fmtBytes } = ui;

  function setTextIfChanged(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function fmtFriendlyGap(sec) {
    const raw = Number(sec);
    const s = Number.isFinite(raw) ? Math.max(0, raw) : 0;
    if (s >= 3600) {
      let h = Math.floor(s / 3600);
      let m = Math.round((s % 3600) / 60);
      if (m >= 60) {
        h += 1;
        m = 0;
      }
      return m > 0
        ? `${h} hour${h === 1 ? '' : 's'} ${m} minute${m === 1 ? '' : 's'}`
        : `${h} hour${h === 1 ? '' : 's'}`;
    }
    const m = Math.max(1, Math.round(s / 60));
    return `${m} minute${m === 1 ? '' : 's'}`;
  }

  function resolveCooldownSec(snap, latest) {
    const modelStr = String(snap?.model || latest?.model || '').toLowerCase();
    const family =
      snap?.modelFamily ||
      (modelStr.includes('claude')
        ? 'claude'
        : modelStr.includes('gemini')
          ? 'gemini'
          : modelStr.includes('gpt') || modelStr.includes('openai') || modelStr.includes('codex')
            ? 'openai'
            : 'unknown');
    return FAMILY_COOLDOWN[family] || 300;
  }

  function resolveWhyItChanged(snap) {
    if (!snap?.hasData || !Array.isArray(snap.steps) || snap.steps.length < 1) {
      return null;
    }

    // Priority 0: Compaction checkpoint completed, waiting for next reply
    if (
      snap.pendingCompaction &&
      typeof snap.pendingCompaction === 'object' &&
      !Array.isArray(snap.pendingCompaction)
    ) {
      const pc = snap.pendingCompaction;
      const preNum = Number(pc.preTokens);
      const sumNum = Number(pc.summaryTokens);
      const hasPre = Number.isFinite(preNum) && preNum > 0;
      const hasSum = Number.isFinite(sumNum) && sumNum > 0;
      const isManual = pc.manualCompact === true;
      const title = isManual
        ? 'Why it changed: /compact finished'
        : 'Why it changed: Auto-compact finished';
      let body;
      if (hasPre && hasSum) {
        body = `Summarized ${fmtGuideTokens(preNum)} into a ~${fmtGuideTokens(sumNum)} checkpoint. Chat space will drop on your next reply.`;
      } else if (hasPre) {
        body = `Summarized ${fmtGuideTokens(preNum)} into a fresh checkpoint. Chat space will drop on your next reply.`;
      } else if (hasSum) {
        body = `Conversation summarized into a ~${fmtGuideTokens(sumNum)} checkpoint. Chat space will drop on your next reply.`;
      } else {
        body = 'Conversation summarized into a fresh checkpoint. Chat space will drop on your next reply.';
      }
      return {
        priority: 0,
        kind: isManual ? 'pending_manual_compact' : 'pending_auto_compact',
        title,
        body,
      };
    }

    if (snap.steps.length < 2) {
      return null;
    }
    const latest = snap.steps[snap.steps.length - 1];
    const prev = snap.steps[snap.steps.length - 2];
    if (!latest || !prev) return null;

    // Priority 1: Compaction fired
    if (latest.compacted === true) {
      const ev = Array.isArray(snap.compactionEvents)
        ? snap.compactionEvents.find((e) => e && e.turnNum === latest.turnNum)
        : null;
      const preTokens = ev?.preTokens ?? prev.totalContext;
      const postTokens = ev?.postTokens ?? latest.totalContext;
      const preNum = Number(preTokens);
      const postNum = Number(postTokens);
      const shrank = Number.isFinite(preNum) && Number.isFinite(postNum) && postNum < preNum;
      const pre = fmtGuideTokens(preTokens);
      const post = fmtGuideTokens(postTokens);
      const rawDelta = Number(latest.delta);
      const absDelta =
        Number.isFinite(rawDelta) && rawDelta < 0
          ? Math.abs(rawDelta)
          : Math.max(0, (Number.isFinite(preNum) ? preNum : 0) - (Number.isFinite(postNum) ? postNum : 0));
      const diff = fmtGuideTokens(absDelta);
      const isManual = latest.manualCompact === true || ev?.manualCompact === true;
      if (isManual) {
        return {
          priority: 1,
          kind: 'manual_compact',
          title: 'Why it changed: You ran /compact to shorten earlier steps',
          body: shrank
            ? `Chat size shrank from ${pre} to ${post} (${diff} smaller) so you can keep going on this task.`
            : `Chat summarized earlier steps (now ${post}) so you can keep going on this task.`,
        };
      }
      return {
        priority: 1,
        kind: 'auto_compact',
        title: 'Why it changed: Chat auto-compacted earlier steps',
        body: shrank
          ? `Automatic compaction summarized older turns (${pre} \u2192 ${post}) to keep the conversation responsive.`
          : `Automatic compaction summarized older turns (now ${post}) to keep the conversation responsive.`,
      };
    }

    // Priority 2: Switched models
    if (latest.modelSwitched === true) {
      const nextLabel =
        latest.modelLabel || snap.modelLabel || latest.model || snap.model || 'another model';
      const prevLabel =
        typeof latest.prevModelLabel === 'string' ? latest.prevModelLabel.trim() : '';
      const rawSwitchHit = latest.cacheHitPct == null ? NaN : Number(latest.cacheHitPct);
      const switchHit = Number.isFinite(rawSwitchHit)
        ? Math.min(100, Math.max(0, rawSwitchHit))
        : NaN;
      const stayedWarm = Number.isFinite(switchHit) && switchHit >= 50;
      const cacheSentence = stayedWarm
        ? `Fast memory stayed warm (${Math.round(switchHit)}% reused).`
        : 'Fast memory resets for one reply before warming back up.';
      return {
        priority: 2,
        kind: 'model_switched',
        title: `Why it changed: Switched to ${nextLabel}`,
        body: prevLabel
          ? `Changed models from ${prevLabel}. ${cacheSentence}`
          : `Changed models mid-chat. ${cacheSentence}`,
      };
    }

    // Priority 3: Paused past fast-memory window
    const latestMs = latest.createdAt ? Date.parse(latest.createdAt) : NaN;
    const prevMs = prev.createdAt ? Date.parse(prev.createdAt) : NaN;
    const gapSec =
      Number.isFinite(latestMs) && Number.isFinite(prevMs) ? (latestMs - prevMs) / 1000 : NaN;
    const cooldown = resolveCooldownSec(snap, latest);
    const hit = latest.cacheHitPct == null ? NaN : Number(latest.cacheHitPct);
    if (Number.isFinite(gapSec) && gapSec >= cooldown && Number.isFinite(hit) && hit < 50) {
      return {
        priority: 3,
        kind: 'cooled_off',
        title: 'Why it changed: Fast memory cooled off after a pause',
        body: `${fmtFriendlyGap(gapSec)} passed between replies, so the model rebuilt prompt memory from scratch on this reply.`,
      };
    }

    // Priority 4: Large file, image, or parallel batch added
    const delta = Number(latest.delta);
    const mediaCount = Number(latest.mediaCount) || 0;
    if (Number.isFinite(delta) && (delta >= 20_000 || (mediaCount > 0 && delta >= 10_000))) {
      const plusDelta = `+${fmtGuideTokens(delta)}`;
      if (mediaCount > 0) {
        const allImages =
          Array.isArray(latest.mediaTypes) &&
          latest.mediaTypes.length > 0 &&
          latest.mediaTypes.every((t) => String(t).startsWith('image/'));
        const noun = allImages
          ? mediaCount === 1
            ? 'an image'
            : `${mediaCount} images`
          : mediaCount === 1
            ? 'media'
            : `${mediaCount} media items`;
        return {
          priority: 4,
          kind: 'media',
          title: `Why it changed: Added ${noun}`,
          body: `New visual or file input added ${plusDelta} to chat space on this reply.`,
        };
      }

      const heavy = Array.isArray(latest.heavyReturns) ? latest.heavyReturns : [];
      const ambig = heavy.find((r) => r && r.ambiguous);
      if (ambig) {
        const n = ambig.parallelCount || ambig.candidates?.length || latest.toolReturnsCount || 2;
        return {
          priority: 4,
          kind: 'parallel',
          title: `Why it changed: Finished ${n} parallel actions with large output`,
          body: `Several actions returned together (${plusDelta} added). Hover the reply badge below to inspect the candidate actions.`,
        };
      }

      if (heavy.length > 0) {
        const what = heavy.length === 1 ? heavy[0]?.tool || 'action' : `${heavy.length} actions`;
        return {
          priority: 4,
          kind: 'tool_output',
          title: `Why it changed: Added large output from ${what}`,
          body: `Incoming results (${fmtBytes(latest.incomingBytes)}) added ${plusDelta} to chat space on this reply.`,
        };
      }

      return {
        priority: 4,
        kind: 'large_message',
        title: 'Why it changed: Large message added to the chat',
        body: `This reply added ${plusDelta} to chat space in a single step.`,
      };
    }

    return null;
  }

  function renderChangeNote(doc, snap) {
    if (!doc) return null;
    const noteEl = doc.getElementById('change-note');
    const titleEl = doc.getElementById('change-note-title');
    const bodyEl = doc.getElementById('change-note-body');
    const note = resolveWhyItChanged(snap);
    if (!note) {
      noteEl?.classList.add('hidden');
      setTextIfChanged(titleEl, '');
      setTextIfChanged(bodyEl, '');
      return null;
    }
    setTextIfChanged(titleEl, note.title);
    setTextIfChanged(bodyEl, note.body);
    noteEl?.classList.remove('hidden');
    return note;
  }

  function clearChangeNote(doc) {
    if (!doc) return;
    doc.getElementById('change-note')?.classList.add('hidden');
    setTextIfChanged(doc.getElementById('change-note-title'), '');
    setTextIfChanged(doc.getElementById('change-note-body'), '');
  }

  globalThis.__ContextMonitorChangeNote = {
    fmtFriendlyGap,
    resolveWhyItChanged,
    renderChangeNote,
    clearChangeNote,
  };
})();
