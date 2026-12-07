(() => {
  if (globalThis.tracciaTimeline) return;

  const height = 6;
  const legend =
    'Doppiaggio Traccia. Riga superiore verde chiaro: testo tradotto. Riga inferiore verde scuro: voce generata. Gli spazi vuoti indicano tratti non elaborati.';
  let track;

  function equalRanges(a, b) {
    return (
      a === b || (a.length === b.length && a.every(([start, end], i) => start === b[i][0] && end === b[i][1]))
    );
  }

  function draw(s) {
    const canvas = s.canvas;
    const brush = canvas.getContext('2d');
    if (!brush || !s.width) return;
    const ratio = window.devicePixelRatio || 1;
    const widthPx = Math.max(1, Math.round(s.width * ratio));
    const heightPx = Math.max(1, Math.round(height * ratio));
    if (canvas.width !== widthPx) canvas.width = widthPx;
    if (canvas.height !== heightPx) canvas.height = heightPx;
    brush.clearRect(0, 0, widthPx, heightPx);
    function row(ranges, y, color) {
      brush.fillStyle = color;
      for (const [start, end] of ranges) {
        const left = Math.max(0, start);
        const right = Math.min(end, s.duration);
        if (right > left)
          brush.fillRect(
            (left / s.duration) * widthPx,
            y * ratio,
            ((right - left) / s.duration) * widthPx,
            2.5 * ratio
          );
      }
    }
    row(s.translated, 0, '#c6f39c');
    row(s.voiced, 3.5, '#308355');
  }

  function layout(s) {
    const bounds = s.player.getBoundingClientRect();
    const width = s.player.clientWidth;
    const playerHeight = s.player.clientHeight;
    if (!bounds.width || !bounds.height || !width || !playerHeight) return;
    const bar =
      s.player.querySelector('.ytp-progress-bar') || s.player.querySelector('.ytp-progress-bar-container');
    if (bar !== s.bar) {
      if (s.bar) s.resize.unobserve(s.bar);
      s.bar = bar;
      if (bar) s.resize.observe(bar);
    }
    const rect = bar?.getBoundingClientRect();
    const scaleX = width / bounds.width,
      scaleY = playerHeight / bounds.height;
    const inset = Math.min(12, width * 0.02);
    let x = inset,
      end = width - inset;
    let y = Math.max(0, playerHeight - Math.min(56, playerHeight / 4));
    if (rect && rect.width > 0 && rect.top > bounds.top && rect.top <= bounds.bottom) {
      x = Math.max(0, (rect.left - bounds.left) * scaleX);
      end = Math.min(width, (rect.right - bounds.left) * scaleX);
      y = Math.max(0, (rect.top - bounds.top) * scaleY - height - 2);
    } else if (s.layoutWidth === width && s.layoutHeight === playerHeight) {
      // Some layouts collapse YouTube's controls while the mouse is idle.
      // Keep the last measured geometry until the native seekbar is visible again.
      return;
    }
    s.layoutWidth = width;
    s.layoutHeight = playerHeight;
    s.width = Math.max(0, end - x);
    Object.assign(s.canvas.style, { left: x + 'px', top: y + 'px', width: s.width + 'px' });
  }

  function schedule(s) {
    if (s.frame || s.canvas.hidden) return;
    s.frame = window.requestAnimationFrame(() => {
      s.frame = 0;
      if (track !== s || s.canvas.hidden) return;
      layout(s);
      draw(s);
    });
  }

  function clear() {
    if (!track) return;
    const s = track;
    track = null;
    if (s.frame) window.cancelAnimationFrame(s.frame);
    s.resize.disconnect();
    s.observeClass.disconnect();
    s.events.abort();
    s.canvas.remove();
  }

  function mount(player) {
    const canvas = document.createElement('canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', legend);
    globalThis.tracciaContentLocale?.bind(canvas, 'legend');
    Object.assign(canvas.style, {
      position: 'absolute',
      height: height + 'px',
      pointerEvents: 'none',
      zIndex: '40',
      background: 'rgba(30,40,35,.55)',
      borderRadius: '1px',
    });
    player.appendChild(canvas);
    const s = {
      player,
      canvas,
      frame: 0,
      duration: 0,
      width: 0,
      translated: [],
      voiced: [],
      events: new AbortController(),
    };
    const refresh = () => schedule(s);
    s.resize = new ResizeObserver(refresh);
    s.resize.observe(player);
    s.observeClass = new MutationObserver(refresh);
    s.observeClass.observe(player, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('fullscreenchange', refresh, { signal: s.events.signal });
    window.addEventListener('resize', refresh, { signal: s.events.signal });
    return s;
  }

  function update(video, { duration, translatedRanges = [], voicedRanges = [], ad = false }) {
    const player = video?.closest('#movie_player, .html5-video-player');
    if (!player || !Number.isFinite(duration) || duration <= 0) return clear();
    if (player !== track?.player || !track.canvas.isConnected) {
      clear();
      track = mount(player);
    }
    const s = track;
    const visibleAgain = s.canvas.hidden && !ad;
    s.canvas.hidden = ad;
    if (ad) return;
    const changed =
      s.duration !== duration ||
      !equalRanges(s.translated, translatedRanges) ||
      !equalRanges(s.voiced, voicedRanges);
    if (changed) {
      s.duration = duration;
      s.translated = translatedRanges.map(([start, end]) => [start, end]);
      s.voiced = voicedRanges.map(([start, end]) => [start, end]);
    }
    const newBar = s.bar
      ? !s.bar.isConnected
      : s.player.querySelector('.ytp-progress-bar, .ytp-progress-bar-container');
    if (changed || visibleAgain || !s.width || newBar) schedule(s);
  }

  globalThis.tracciaTimeline = { update, clear };
})();
