(() => {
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
    const raw = Number(rawMax);
    const v = Number.isFinite(raw) && raw > 1 ? raw : 1;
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

  function fmtDuration(sec) {
    const raw = Number(sec);
    const s = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
    if (s >= 3600) {
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      return `${h}h ${String(m).padStart(2, '0')}m`;
    }
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  function fmtClock(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function fmtBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 10 * 1024) return `${Math.round(b / 1024)} KB`;
    if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${Math.round(b)} B`;
  }

  function fmtSignedTokens(d) {
    const n = Number(d);
    if (!Number.isFinite(n) || n === 0) return '0';
    return `${n > 0 ? '+' : '-'}${fmtGuideTokens(Math.abs(n))}`;
  }

  function fmtSignedExact(d) {
    const n = Number(d);
    if (!Number.isFinite(n) || n === 0) return '0';
    return `${n > 0 ? '+' : '-'}${fmtExact(Math.abs(n))}`;
  }

  globalThis.__ContextMonitorUiUtils = {
    fmtGuideTokens,
    fmtExact,
    esc,
    niceScaleMax,
    fmtDuration,
    fmtClock,
    fmtBytes,
    fmtSignedTokens,
    fmtSignedExact,
  };
})();
