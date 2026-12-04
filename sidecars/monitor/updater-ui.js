(() => {
  const RESTART_TIMEOUT_MS = 8000;
  const COPY_RESET_MS = 1500;
  const RELEASES_PREFIX = 'https://github.com/RazvanBugoi/antigravity-context-monitor/releases';

  const sharedUi = globalThis.__ContextMonitorUiUtils || {};
  const esc =
    sharedUi.esc ||
    ((s) =>
      String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[c])));

  function isBusyState(state) {
    return (
      state === 'downloading' ||
      state === 'verifying' ||
      state === 'installing' ||
      state === 'restarting'
    );
  }

  function isVisibleUpdate(update) {
    return Boolean(
      update &&
        typeof update === 'object' &&
        update.state &&
        update.state !== 'idle' &&
        !update.dismissed &&
        update.latestVersion
    );
  }

  function safeReleaseUrl(url) {
    if (typeof url === 'string' && url.startsWith(RELEASES_PREFIX)) {
      return url;
    }
    return `${RELEASES_PREFIX}/latest`;
  }

  function pillLabelFor(state) {
    if (state === 'downloading') return 'Downloading…';
    if (state === 'verifying') return 'Verifying…';
    if (state === 'installing') return 'Installing…';
    if (state === 'restarting') return 'Restarting…';
    if (state === 'error') return 'Update failed';
    return 'Update';
  }

  function createUpdaterUi(env = {}) {
    const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
    const doc = env.document ?? win?.document ?? (typeof document !== 'undefined' ? document : undefined);
    if (!win || !doc) return null;

    const nav = env.navigator ?? win.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
    const loc = env.location ?? win.location ?? (typeof location !== 'undefined' ? location : undefined);
    const getFetch =
      typeof env.getFetch === 'function'
        ? env.getFetch
        : () => env.fetch ?? win.sidecar?.fetch?.bind(win.sidecar) ?? win.fetch?.bind(win);
    const setT = env.setTimeout ?? win.setTimeout?.bind(win) ?? setTimeout;
    const clearT = env.clearTimeout ?? win.clearTimeout?.bind(win) ?? clearTimeout;
    const onOpen = typeof env.onOpen === 'function' ? env.onOpen : null;
    const onTriggerPoll = typeof env.onTriggerPoll === 'function' ? env.onTriggerPoll : null;
    const onReload = typeof env.onReload === 'function' ? env.onReload : null;

    const pill = doc.getElementById('update-pill');
    const pillText = doc.getElementById('update-pill-text');
    const popover = doc.getElementById('update-popover');

    let destroyed = false;
    let open = false;
    let currentUpdate = null;
    let initialVersion = '';
    let sawUpdating = false;
    let activeApplyVersion = '';
    let awaitingRestart = false;
    let restartTimer = 0;
    let restartTimedOut = false;
    let copyCmdTimer = 0;
    let copiedCmd = false;
    let requestPending = false;
    let lastRenderKey = '';

    function reloadPage(nextVersion) {
      if (destroyed) return;
      if (onReload) {
        onReload(nextVersion);
        return;
      }
      loc?.reload?.();
    }

    function clearRestartTimer() {
      if (restartTimer) {
        clearT(restartTimer);
        restartTimer = 0;
      }
    }

    function clearCopyTimer() {
      if (copyCmdTimer) {
        clearT(copyCmdTimer);
        copyCmdTimer = 0;
      }
    }

    function updatePillAppearance() {
      if (!pill) return;
      const visible = isVisibleUpdate(currentUpdate);
      const state = currentUpdate?.state || 'idle';
      const busy = visible && isBusyState(state) && !restartTimedOut;
      pill.classList.toggle('hidden', !visible);
      pill.classList.toggle('is-busy', busy);
      pill.classList.toggle('is-error', visible && state === 'error');
      if (visible) {
        const label = restartTimedOut ? 'Reload' : pillLabelFor(state);
        if (pillText && pillText.textContent !== label) {
          pillText.textContent = label;
        }
        const tip = restartTimedOut
          ? `Reload Antigravity to switch to v${currentUpdate.latestVersion}`
          : state === 'error'
            ? `Update to v${currentUpdate.latestVersion} failed`
            : `Update available: v${currentUpdate.latestVersion}`;
        if (pill.title !== tip) pill.title = tip;
      } else if (open) {
        close(false);
      }
    }

    function armRestartTimer() {
      if (restartTimer || restartTimedOut) return;
      restartTimer = setT(() => {
        restartTimer = 0;
        if (destroyed) return;
        restartTimedOut = true;
        updatePillAppearance();
        if (open) renderPopover(true);
      }, RESTART_TIMEOUT_MS);
    }

    function buildRenderKey(u) {
      if (!u) return 'none';
      return [
        u.state || '',
        u.currentVersion || '',
        u.latestVersion || '',
        u.installMode || '',
        u.canAutoUpdate ? '1' : '0',
        u.error || '',
        u.fallbackCommand || '',
        u.releaseUrl || '',
        u.releaseNotes || '',
        restartTimedOut ? '1' : '0',
        copiedCmd ? '1' : '0',
        requestPending ? '1' : '0',
      ].join('\u0001');
    }

    function buildPopoverHtml(u) {
      const state = u.state || 'available';
      const curVer = esc(u.currentVersion || '');
      const nextVer = esc(u.latestVersion || '');
      const relUrl = esc(safeReleaseUrl(u.releaseUrl));
      const notes = u.releaseNotes ? `<p class="update-pop-notes">${esc(u.releaseNotes)}</p>` : '';
      const versionChip = curVer && nextVer
        ? `<span class="update-ver-chip mono">v${curVer} → v${nextVer}</span>`
        : '';

      if (state === 'downloading' || state === 'verifying' || state === 'installing' || state === 'restarting') {
        let heading = `Updating to v${nextVer}…`;
        let body = 'Applying the verified update safely in place.';
        let actionHtml = `<button class="update-btn update-btn-primary" type="button" disabled>${esc(pillLabelFor(state))}</button>`;

        if (restartTimedOut) {
          heading = 'Update installed';
          body = `Reload Antigravity (or toggle Context Monitor in Plugins) to switch to v${nextVer}.`;
          actionHtml = `<button class="update-btn update-btn-primary" type="button" data-upd-action="reload">Reload pane</button>`;
        } else if (state === 'downloading') {
          heading = `Downloading v${nextVer}…`;
          body = 'Fetching the release archive and SHA-256 checksum from GitHub.';
        } else if (state === 'verifying') {
          heading = 'Verifying checksum…';
          body = 'Checking SHA-256 signature and archive contents before writing files.';
        } else if (state === 'installing') {
          heading = `Installing v${nextVer}…`;
          body = 'Updating Context Monitor files safely in place.';
        } else if (state === 'restarting') {
          heading = 'Restarting Context Monitor…';
          body = `Waiting for Antigravity to restart the sidecar on v${nextVer}.`;
        }

        return [
          `<div class="update-pop-head"><strong id="update-popover-title">${heading}</strong>${versionChip}</div>`,
          `<p class="update-pop-body">${body}</p>`,
          `<div class="update-pop-actions">${actionHtml}<a class="update-pop-link" href="${relUrl}" target="_blank" rel="noopener noreferrer">Releases ↗</a></div>`,
        ].join('');
      }

      if (state === 'error') {
        const errText = esc(u.error || 'Update could not be completed.');
        const cmdBlock = u.fallbackCommand
          ? `<div class="update-cmd-wrap"><code class="update-cmd mono">${esc(u.fallbackCommand)}</code><button class="update-btn update-btn-ghost update-copy-btn" type="button" data-upd-action="copy-cmd">${copiedCmd ? 'Copied' : 'Copy command'}</button></div>`
          : '';
        const retryBtn = u.canAutoUpdate
          ? `<button class="update-btn update-btn-primary" type="button" data-upd-action="apply"${requestPending ? ' disabled' : ''}>Try again</button>`
          : '';
        return [
          `<div class="update-pop-head"><strong id="update-popover-title">Could not complete update</strong>${versionChip}</div>`,
          `<div class="update-pop-error" role="alert">${errText}</div>`,
          cmdBlock,
          `<div class="update-pop-actions">${retryBtn}<button class="update-btn update-btn-ghost" type="button" data-upd-action="dismiss"${requestPending ? ' disabled' : ''}>Not now</button><a class="update-pop-link" href="${relUrl}" target="_blank" rel="noopener noreferrer">Releases ↗</a></div>`,
        ].join('');
      }

      // Available state
      if (!u.canAutoUpdate) {
        const reasonCopy =
          u.installMode === 'git_dirty'
            ? 'This plugin folder is a Git checkout with local changes or a non-main branch, so one-click update is paused to keep your work safe.'
            : 'This plugin folder is read-only, so Context Monitor cannot write updates automatically.';
        const cmdBlock = u.fallbackCommand
          ? `<div class="update-cmd-wrap"><code class="update-cmd mono">${esc(u.fallbackCommand)}</code><button class="update-btn update-btn-ghost update-copy-btn" type="button" data-upd-action="copy-cmd">${copiedCmd ? 'Copied' : 'Copy command'}</button></div>`
          : '';
        return [
          `<div class="update-pop-head"><strong id="update-popover-title">Update available</strong>${versionChip}</div>`,
          `<p class="update-pop-body">${reasonCopy}</p>`,
          notes,
          cmdBlock,
          `<div class="update-pop-actions"><button class="update-btn update-btn-ghost" type="button" data-upd-action="dismiss"${requestPending ? ' disabled' : ''}>Not now</button><a class="update-pop-link" href="${relUrl}" target="_blank" rel="noopener noreferrer">Releases ↗</a></div>`,
        ].join('');
      }

      const modeCopy =
        u.installMode === 'git_clean'
          ? 'Pulls the latest release on main (fast-forward only) and restarts Context Monitor.'
          : 'Downloads and SHA-256 verifies the official GitHub release before restarting Context Monitor.';

      return [
        `<div class="update-pop-head"><strong id="update-popover-title">Update available</strong>${versionChip}</div>`,
        `<p class="update-pop-body">${modeCopy}</p>`,
        notes,
        `<div class="update-pop-actions"><button class="update-btn update-btn-primary" type="button" data-upd-action="apply"${requestPending ? ' disabled' : ''}>Update to v${nextVer}</button><button class="update-btn update-btn-ghost" type="button" data-upd-action="dismiss"${requestPending ? ' disabled' : ''}>Not now</button><a class="update-pop-link" href="${relUrl}" target="_blank" rel="noopener noreferrer">Releases ↗</a></div>`,
      ].join('');
    }

    function positionPopover() {
      if (!open || !popover || !pill || popover.classList.contains('hidden')) return;
      const margin = 8;
      const vw = Number(win.innerWidth) || 360;
      const vh = Number(win.innerHeight) || 640;

      popover.style.left = '0px';
      popover.style.top = '0px';
      const rect = popover.getBoundingClientRect();
      const ar = pill.getBoundingClientRect();

      let x = ar.right - rect.width;
      let y = ar.bottom + 6;
      if (y + rect.height > vh - margin) {
        y = ar.top - rect.height - 6;
      }

      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      x = Math.max(margin, Math.min(vw - rect.width - margin, x));
      y = Math.max(margin, Math.min(vh - rect.height - margin, y));
      popover.style.left = `${Math.round(x)}px`;
      popover.style.top = `${Math.round(y)}px`;
    }

    function renderPopover(force = false) {
      if (!open || !popover || !currentUpdate) return;
      const key = buildRenderKey(currentUpdate);
      if (!force && key === lastRenderKey) {
        positionPopover();
        return;
      }

      const active = doc.activeElement;
      const focusedAction =
        active && popover.contains(active) ? active.dataset?.updAction || '' : '';

      lastRenderKey = key;
      popover.innerHTML = buildPopoverHtml(currentUpdate);
      positionPopover();

      if (focusedAction) {
        const nextFocus = popover.querySelector(`[data-upd-action="${focusedAction}"]`);
        if (nextFocus && !nextFocus.disabled && !nextFocus.hasAttribute('disabled')) {
          nextFocus.focus({ preventScroll: true });
        }
      }
    }

    function close(restoreFocus = false) {
      if (!open) return;
      open = false;
      lastRenderKey = '';
      if (popover) popover.classList.add('hidden');
      if (pill) {
        pill.setAttribute('aria-expanded', 'false');
        if (restoreFocus && !pill.classList.contains('hidden')) {
          pill.focus({ preventScroll: true });
        }
      }
    }

    function openPopover() {
      if (destroyed || !popover || !pill || !isVisibleUpdate(currentUpdate)) return;
      onOpen?.();
      open = true;
      pill.setAttribute('aria-expanded', 'true');
      popover.classList.remove('hidden');
      renderPopover(true);
    }

    function sync(updateData, pluginVersion = '') {
      if (destroyed) return;

      const ver = String(pluginVersion || '').trim();
      if (ver) {
        if (!initialVersion) {
          initialVersion = ver;
        } else if (ver !== initialVersion && (sawUpdating || awaitingRestart)) {
          clearRestartTimer();
          awaitingRestart = false;
          sawUpdating = false;
          activeApplyVersion = '';
          restartTimedOut = false;
          close(false);
          reloadPage(ver);
          return;
        }
      }

      const incoming = updateData && typeof updateData === 'object' ? updateData : null;
      // Ignore stale in-flight polls that predate a just-triggered apply for the same version.
      if (
        activeApplyVersion &&
        incoming &&
        incoming.state === 'available' &&
        !incoming.dismissed &&
        incoming.latestVersion === activeApplyVersion
      ) {
        return;
      }

      currentUpdate = incoming;
      const state = currentUpdate?.state || 'idle';

      if (isBusyState(state)) {
        sawUpdating = true;
        if (currentUpdate?.latestVersion) {
          activeApplyVersion = currentUpdate.latestVersion;
        }
      } else {
        activeApplyVersion = '';
      }

      if (state === 'restarting') {
        awaitingRestart = true;
        armRestartTimer();
      } else if (!awaitingRestart || state === 'error' || state === 'idle') {
        clearRestartTimer();
        if (state === 'error' || state === 'idle') {
          awaitingRestart = false;
          sawUpdating = false;
          restartTimedOut = false;
        }
      }

      updatePillAppearance();

      if (open && isVisibleUpdate(currentUpdate)) {
        renderPopover(false);
      }
    }

    function notifyPollError() {
      if (destroyed) return;
      if (sawUpdating && !restartTimedOut) {
        awaitingRestart = true;
        armRestartTimer();
      }
    }

    async function handleApply() {
      if (destroyed || requestPending || !currentUpdate) return;
      requestPending = true;
      restartTimedOut = false;
      renderPopover(true);

      try {
        const f = getFetch();
        const res = await f('/api/update/apply', { method: 'POST' });
        if (destroyed) return;
        let payload = null;
        try {
          payload = await res.json();
        } catch {
          payload = null;
        }
        if (destroyed) return;
        requestPending = false;
        if (payload?.update) {
          if (payload.ok) sawUpdating = true;
          sync(payload.update, '');
        } else if (!res.ok) {
          sync(
            {
              ...currentUpdate,
              state: 'error',
              error: `Could not start update (HTTP ${res.status}).`,
            },
            ''
          );
        } else {
          renderPopover(true);
        }
        onTriggerPoll?.();
      } catch (err) {
        if (destroyed) return;
        requestPending = false;
        sync(
          {
            ...currentUpdate,
            state: 'error',
            error: err?.message || 'Could not reach Context Monitor to start the update.',
          },
          ''
        );
      }
    }

    async function handleDismiss() {
      if (destroyed || requestPending || !currentUpdate?.latestVersion) return;
      requestPending = true;
      const ver = currentUpdate.latestVersion;
      renderPopover(true);

      try {
        const f = getFetch();
        const res = await f(`/api/update/dismiss?version=${encodeURIComponent(ver)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: ver }),
        });
        if (destroyed) return;
        const payload = await res.json();
        if (destroyed) return;
        requestPending = false;
        close(false);
        if (payload?.update) {
          sync(payload.update, '');
        }
        onTriggerPoll?.();
      } catch {
        if (destroyed) return;
        requestPending = false;
        close(false);
      }
    }

    async function handleCopyCommand() {
      const cmd = currentUpdate?.fallbackCommand;
      if (destroyed || !cmd) return;
      let ok = false;
      try {
        if (nav?.clipboard?.writeText) {
          await nav.clipboard.writeText(cmd);
          ok = true;
        }
      } catch {
        ok = false;
      }
      if (!ok && doc.body) {
        const ta = doc.createElement('textarea');
        ta.value = cmd;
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
      clearCopyTimer();
      copiedCmd = true;
      renderPopover(true);
      copyCmdTimer = setT(() => {
        copyCmdTimer = 0;
        if (destroyed) return;
        copiedCmd = false;
        renderPopover(true);
      }, COPY_RESET_MS);
    }

    function onPillClick(e) {
      e?.stopPropagation?.();
      if (open) close(false);
      else openPopover();
    }

    function onPopoverClick(e) {
      e?.stopPropagation?.();
      const target = e?.target?.nodeType === 1 ? e.target : e?.target?.parentElement;
      const btn = target?.closest?.('[data-upd-action]');
      if (!btn || btn.disabled || btn.hasAttribute('disabled')) return;
      const action = btn.dataset?.updAction;
      if (action === 'apply') handleApply();
      else if (action === 'dismiss') handleDismiss();
      else if (action === 'copy-cmd') handleCopyCommand();
      else if (action === 'reload') reloadPage(currentUpdate?.latestVersion || '');
    }

    function onDocClick(e) {
      if (!open) return;
      const target = e?.target?.nodeType === 1 ? e.target : e?.target?.parentElement;
      if (!target) return;
      if (popover?.contains(target) || pill?.contains(target)) return;
      close(false);
    }

    pill?.addEventListener('click', onPillClick);
    popover?.addEventListener('click', onPopoverClick);
    doc.addEventListener('click', onDocClick);

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearRestartTimer();
      clearCopyTimer();
      pill?.removeEventListener('click', onPillClick);
      popover?.removeEventListener('click', onPopoverClick);
      doc.removeEventListener('click', onDocClick);
      close(false);
    }

    return {
      sync,
      notifyPollError,
      open: openPopover,
      close,
      isOpen: () => open,
      reposition: positionPopover,
      destroy,
    };
  }

  globalThis.__ContextMonitorUpdater = {
    createUpdaterUi,
    helpers: {
      isBusyState,
      isVisibleUpdate,
      pillLabelFor,
      safeReleaseUrl,
    },
  };
})();
