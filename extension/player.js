(() => {
  if (globalThis.__italianDubPlayer) return;
  globalThis.__italianDubPlayer = true;

  let current = null;
  let lastError = '';
  let lastReport = null;
  let recovered = null;
  let recoveredTimer;
  let attemptedVideo = '';
  let recoveryVersion = 0;
  let pageVisible = true;
  const startupSeconds = 15;

  function watchId() {
    const url = new URL(location.href);
    const id = url.searchParams.get('v') || '';
    return url.pathname === '/watch' && /^[\w-]{11}$/.test(id) ? id : '';
  }

  function videoElement() {
    return (
      document.querySelector('#movie_player video.html5-main-video') ||
      document.querySelector('#movie_player video') ||
      document.querySelector('ytd-watch-flexy video')
    );
  }

  function advertisement() {
    return Boolean(document.querySelector('#movie_player.ad-showing, #movie_player.ad-interrupting'));
  }

  function status() {
    const s = current;
    const position = s?.ad ? s.lastContentTime : (s?.video || videoElement())?.currentTime || 0;
    const readyUntil = s?.sourceReady ? s.readyUntil : null;
    return {
      active: Boolean(s),
      videoId: watchId(),
      position,
      duration: s?.duration ?? null,
      targetLanguage: s?.targetLanguage ?? recovered?.targetLanguage ?? 'it',
      voice: s?.voice ?? recovered?.voice ?? 'Charon',
      recovery: !s && recovered?.mode === 'live' ? recovered : null,
      billing: s
        ? s.billing
        : recovered?.billing || (lastReport?.videoId === watchId() ? lastReport.billing : null),
      mode: s?.mode || 'video',
      phase: s?.phase || (lastError ? 'error' : 'idle'),
      message: s?.message || lastError || 'Pronto',
      readySeconds: readyUntil === null ? 0 : Math.max(0, readyUntil - position),
      readyUntil,
      sourceReady: Boolean(s?.sourceReady),
      startup: s?.mode === 'video' ? readiness(s, position) : null,
      progress: s?.progress ?? null,
      liveProgress: s?.liveProgress ?? null,
    };
  }

  function currentCue(s, time) {
    return s.segments.find((seg) => seg.start <= time && seg.end > time + 0.015);
  }

  // The popup and the actual play gate use the same timeline and decoder checks.
  function readiness(s, time, cue = currentCue(s, time)) {
    const remaining = Math.max(0, s.duration - time);
    // At the limit all remaining playable material is already buffered. A short paid clip can still start.
    const targetSeconds = Math.min(
      startupSeconds,
      remaining,
      s.budgetMessage ? Math.max(0, s.readyUntil - time) : Infinity
    );
    const preparedSeconds = s.sourceReady ? Math.min(targetSeconds, Math.max(0, s.readyUntil - time)) : 0;
    const needed = s.warm ? targetSeconds : Math.min(0.025, remaining);
    const audio = cue && s.clips.get(cue.id)?.audio;
    let stage = 'ready';
    if (s.ad || s.video.seeking) stage = 'waiting';
    else if (!s.sourceReady) stage = 'preparing';
    else if (s.unlock) stage = 'blocked';
    else if (s.readyUntil + 0.01 < time + needed) stage = 'buffering';
    else if (cue && !(audio?.readyState >= 2 && Number.isFinite(audio.duration))) stage = 'decoding';
    return { targetSeconds, preparedSeconds, playable: stage === 'ready', warming: s.warm, stage };
  }

  function showState(s, phase, message) {
    s.phase = phase;
    s.message = message;
  }

  async function api(s, op, fields = {}) {
    const result = await chrome.runtime.sendMessage({ type: 'api', op, sessionId: s.id, ...fields });
    if (!result?.ok) throw new Error(result?.error || 'Il servizio locale non risponde.');
    return result.data;
  }

  function pauseAudio(s) {
    for (const clip of s.clips.values()) clip.audio?.pause();
  }

  function release(clip) {
    clip.disposed = true;
    if (clip.audio) {
      clip.audio.pause();
      clip.audio.removeAttribute('src');
      clip.audio.load();
    }
    if (clip.url) URL.revokeObjectURL(clip.url);
  }

  function dropClips(s) {
    for (const clip of s.clips.values()) release(clip);
    s.clips.clear();
  }

  function detachVideo(s) {
    s.events?.abort();
    if (s.mode === 'video' && s.video) s.video.muted = s.originalMuted;
  }

  function finish(s, error = '', restorePlay = true, detach = false) {
    if (current !== s) return;
    current = null;
    globalThis.tracciaTimeline?.clear();
    lastError = error;
    const report = { videoId: s.videoId, billing: s.billing };
    lastReport = detach ? null : report;
    clearInterval(s.timer);
    s.unlock?.remove();
    dropClips(s);
    detachVideo(s);
    if (restorePlay && s.mode === 'video' && s.held && s.wantsPlay && s.video.isConnected && !s.video.ended) {
      s.video.play().catch(() => {});
    }
    if (detach) {
      api(s, 'detach', { position: s.lastContentTime }).catch(() => {});
      return;
    }
    const stopped =
      s.mode === 'live'
        ? chrome.runtime
            .sendMessage({ type: 'live:stop', videoId: s.videoId, sessionId: s.liveSessionId })
            .then((reply) => reply?.data)
        : api(s, 'stop');
    stopped
      .then((result) => {
        if (lastReport === report && result?.billing) report.billing = result.billing;
      })
      .catch(() => {});
  }

  function finishAtLimit(s, message) {
    if (current !== s) return;
    finish(s, message, false);
    if (s.video.isConnected && !s.video.ended && !s.video.paused) s.video.pause();
  }

  function fail(s, error) {
    finish(s, error instanceof Error ? error.message : String(error));
  }

  // A pause imposed by the buffer is distinct from an explicit pause by the viewer.
  function hold(s) {
    s.held = true;
    pauseAudio(s);
    if (!s.video.paused) {
      s.expectPause = true;
      s.video.pause();
    }
  }

  function unlockAudio(s) {
    if (s.unlock || current !== s) return;
    hold(s);
    showState(s, 'paused', 'Premi «Attiva la voce» nel video.');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Attiva la voce';
    globalThis.tracciaContentLocale?.bind(button,'activate');
    Object.assign(button.style, {
      position: 'fixed',
      bottom: '30px',
      left: '50%',
      transform: 'translateX(-50%)',
      zIndex: '2147483647',
      padding: '12px 20px',
      borderRadius: '24px',
      border: '2px solid white',
      background: '#22342d',
      color: 'white',
      font: '600 16px system-ui',
      cursor: 'pointer',
    });
    button.addEventListener(
      'click',
      () => {
        button.remove();
        s.unlock = null;
        s.wantsPlay = true;
        tick(s);
      },
      { once: true }
    );
    s.unlock = button;
    (document.fullscreenElement || document.body).append(button);
  }

  function liveState(s, reset = false) {
    if (reset && s.liveProgress) {
      s.liveProgress = { ...s.liveProgress, hasVoice: false, queuedClips: 0, stage: 'capturing' };
    }
    const generation = s.generation;
    const update = ++s.liveUpdate;
    s.lastPoll = performance.now();
    chrome.runtime
      .sendMessage({
        type: 'live:state',
        videoId: s.videoId,
        sessionId: s.liveSessionId,
        playing: !s.ad && !s.waiting && !s.video.seeking && !s.video.paused && !s.video.ended,
        position: s.ad ? s.lastContentTime : s.video.currentTime,
        rate: s.video.playbackRate,
        reset,
      })
      .then((result) => {
        if (current !== s || generation !== s.generation || update < s.appliedLiveUpdate) return;
        s.appliedLiveUpdate = update;
        if (result?.data?.billing) s.billing = result.data.billing;
        if (result?.ok === false) fail(s, result.error || 'Acquisizione audio interrotta.');
        else if (result?.data?.progress) {
          s.liveProgress = result.data.progress;
          drawTimeline(s);
        }
      })
      .catch((error) => {
        if (generation === s.generation && update >= s.appliedLiveUpdate) fail(s, error);
      });
  }

  function bindVideo(s, video) {
    if (s.events) detachVideo(s);
    s.video = video;
    s.originalMuted = video.muted;
    s.events = new AbortController();
    const on = (name, fn) => video.addEventListener(name, fn, { signal: s.events.signal });
    if (s.mode === 'video' && !s.ad) video.muted = true;

    on('pause', () => {
      if (!video.paused || s.ad || advertisement()) return;
      pauseAudio(s);
      if (s.expectPause) {
        s.expectPause = false;
        return;
      }
      s.wantsPlay = false;
      s.lastPoll = -Infinity;
      if (s.mode === 'live') liveState(s);
      tick(s);
    });
    on('play', () => {
      if (s.ad || advertisement()) return;
      s.expectPause = false;
      s.wantsPlay = true;
      s.lastPoll = -Infinity;
      tick(s);
    });
    on('waiting', () => {
      s.waiting = true;
      pauseAudio(s);
      if (s.mode === 'live') liveState(s);
    });
    for (const event of ['playing', 'canplay'])
      on(event, () => {
        s.waiting = false;
        if (s.mode === 'live') liveState(s);
        tick(s);
      });
    on('seeking', () => {
      if (s.ad || advertisement()) return;
      s.generation++;
      s.readyUntil = 0;
      s.sourceReady = false;
      s.segments = [];
      s.warm = true;
      dropClips(s);
      if (s.mode === 'live') liveState(s, true);
    });
    on('seeked', () => {
      if (s.ad || advertisement()) return;
      s.waiting = false;
      s.lastPoll = -Infinity;
      if (s.mode === 'live') liveState(s, true);
      tick(s);
    });
    on('ratechange', () => {
      s.lastPoll = -Infinity;
      tick(s);
    });
    on('ended', () => {
      if (!s.ad && !advertisement()) finish(s, '', false);
    });
    on('volumechange', () => {
      if (s.mode === 'video' && !s.ad && !advertisement() && !video.muted) {
        s.originalMuted = false;
        video.muted = true;
      }
    });
  }

  function loadClip(s, segment) {
    const clip = { audio: null, url: null, disposed: false, starting: false };
    s.clips.set(segment.id, clip);
    api(s, 'audio', { segmentId: segment.id })
      .then((payload) => {
        if (clip.disposed || current !== s) return;
        const bytes = Uint8Array.from(atob(payload.audio), (char) => char.charCodeAt(0));
        clip.url = URL.createObjectURL(new Blob([bytes], { type: payload.mime || 'audio/mpeg' }));
        const audio = new Audio();
        clip.audio = audio;
        audio.preload = 'auto';
        audio.preservesPitch = true;
        audio.addEventListener('error', () => {
          if (!clip.disposed) fail(s, 'Chrome non riesce a riprodurre la battuta doppiata.');
        });
        audio.src = clip.url;
        audio.load();
      })
      .catch((error) => {
        if (!clip.disposed) fail(s, error);
      });
  }

  function playCue(s, cue, clip) {
    const a = clip.audio;
    const v = s.video;
    const fit = Math.max(1, a.duration / (cue.end - cue.start));
    const offset = (v.currentTime - cue.start) * fit;
    // Preserve a natural pause when the Italian sentence is shorter than its source window.
    if (offset >= a.duration - 0.02) {
      a.pause();
      return;
    }
    a.volume = v.volume;
    a.playbackRate = Math.min(16, Math.max(0.0625, fit * v.playbackRate));
    if (Math.abs(a.currentTime - offset) > 0.17) a.currentTime = Math.max(0, offset);
    if (!a.paused || clip.starting) return;
    clip.starting = true;
    a.play()
      .catch((error) => {
        if (current !== s || clip.disposed || error.name === 'AbortError') return;
        if (error.name === 'NotAllowedError') unlockAudio(s);
        else fail(s, 'Riproduzione della voce interrotta.');
      })
      .finally(() => {
        clip.starting = false;
      });
  }

  function poll(s, suspended = false) {
    if (s.polling || !s.created || performance.now() - s.lastPoll < (suspended ? 15000 : 850)) return;
    s.polling = true;
    s.lastPoll = performance.now();
    const generation = s.generation;
    // Keep the content position stable during an ad. Its clock belongs to another media item.
    api(s, 'poll', {
      position: s.lastContentTime,
      playing: !suspended && (s.warm || s.wantsPlay),
      rate: s.video.playbackRate,
    })
      .then((data) => {
        if (current !== s || generation !== s.generation || s.ad) return;
        if (data.billing) s.billing = data.billing;
        s.budgetMessage = data.budgetMessage || '';
        if (data.phase === 'error' && s.budgetMessage) {
          finishAtLimit(s, s.budgetMessage);
          return;
        }
        if (data.phase === 'error') throw new Error(data.message || 'Preparazione del copione interrotta.');
        s.readyUntil = Number(data.readyUntil) || 0;
        s.segments = data.segments || [];
        s.sourceReady = data.phase === 'ready';
        s.progress = data.progress ?? null;
        drawTimeline(s);
        if (!s.sourceReady) showState(s, 'preparing', data.message || 'Preparo il copione…');
      })
      .catch((error) => fail(s, error))
      .finally(() => {
        s.polling = false;
      });
  }

  function drawTimeline(s) {
    if (current !== s) return;
    const source = s.mode === 'live' ? s.liveProgress : s.progress;
    globalThis.tracciaTimeline?.update(s.video, {
      duration: s.duration,
      ad: s.ad,
      translatedRanges: source?.translatedRanges ?? source?.voicedRanges ?? [],
      voicedRanges: source?.voicedRanges || [],
    });
  }

  function tick(s) {
    if (current !== s) return;
    if (watchId() !== s.videoId) {
      finish(s, '', false, true);
      return;
    }
    const ad = advertisement();
    const v = videoElement();
    if (v && v !== s.video) {
      pauseAudio(s);
      bindVideo(s, v);
      s.generation++;
      s.warm = true;
      s.readyUntil = 0;
      s.sourceReady = false;
      s.segments = [];
      s.waiting = false;
      s.lastPoll = -Infinity;
      dropClips(s);
    }
    if (s.ad !== ad) {
      s.ad = ad;
      drawTimeline(s);
      s.generation++;
      pauseAudio(s);
      if (s.mode === 'video') s.video.muted = ad ? s.originalMuted : true;
      s.lastPoll = -Infinity;
      if (s.mode === 'live') liveState(s, true);
    }
    if (ad || !v) {
      pauseAudio(s);
      if (s.mode === 'video') poll(s, true);
      showState(
        s,
        'paused',
        ad ? 'Il doppiaggio riprenderà dopo la pubblicità.' : 'Attendo il player YouTube…'
      );
      return;
    }
    s.lastContentTime = v.currentTime;
    if (s.mode === 'live') {
      if (performance.now() - s.lastPoll > 900) liveState(s);
      const paused = v.paused || s.waiting || v.seeking;
      showState(
        s,
        paused ? 'paused' : 'playing',
        paused ? 'Interpretazione in pausa.' : s.notice || 'Interpreto l’audio della scheda.'
      );
      return;
    }
    if (v.seeking || v.ended) {
      pauseAudio(s);
      return;
    }
    poll(s);
    if (!s.sourceReady) {
      if (s.wantsPlay && !v.paused) hold(s);
      return;
    }

    const t = v.currentTime;
    if (s.budgetMessage && t >= s.readyUntil && t < s.duration) {
      finishAtLimit(s, s.budgetMessage);
      return;
    }
    const next = s.segments.filter((segment) => segment.end > t + 0.015).slice(0, 2);
    const ids = new Set(next.map((segment) => segment.id));
    for (const [id, clip] of s.clips) {
      if (!ids.has(id)) {
        release(clip);
        s.clips.delete(id);
      }
    }
    for (const segment of next) if (segment.ready && !s.clips.has(segment.id)) loadClip(s, segment);
    const cue = next.find((segment) => segment.start <= t);
    const clip = cue && s.clips.get(cue.id);
    if (s.unlock) return;
    if (!readiness(s, t, cue).playable) {
      if (s.wantsPlay) {
        hold(s);
        showState(s, 'buffering', 'Preparo la voce…');
      } else {
        pauseAudio(s);
        showState(
          s,
          s.warm ? 'preparing' : 'paused',
          s.warm ? 'Preparo le prime battute…' : 'Doppiaggio in pausa.'
        );
      }
      return;
    }
    s.warm = false;
    if (s.held) {
      s.held = false;
      if (s.wantsPlay && v.paused) {
        v.play().catch((error) => {
          if (current !== s || error.name === 'AbortError') return;
          if (error.name === 'NotAllowedError') unlockAudio(s);
          else fail(s, 'Avvia il video dal player YouTube.');
        });
      }
    }
    if (v.paused || s.waiting || v.readyState < 2) {
      pauseAudio(s);
      showState(s, 'paused', s.waiting ? 'Attendo il video…' : 'Doppiaggio in pausa.');
      return;
    }
    showState(s, 'playing', 'Doppiaggio attivo.');
    if (cue && clip) playCue(s, cue, clip);
  }

  async function startVideo(s, message) {
    let subtitleText = message.subtitleText || '';
    if (!subtitleText && s.duration > 30 * 60) {
      showState(s, 'preparing', 'Leggo i sottotitoli…');
      const captions = await api(s, 'captions', { videoId: s.videoId });
      if (current !== s) return;
      if (watchId() !== s.videoId) throw new Error('Il video è cambiato. Riapri il pannello.');
      subtitleText = captions.subtitleText;
    }
    const title = document.querySelector('ytd-watch-metadata h1')?.textContent?.trim() || document.title;
    return api(s, 'start', {
      videoId: s.videoId,
      targetLanguage: s.targetLanguage,
      voice: s.voice,
      title,
      duration: s.duration,
      language: 'auto',
      subtitleText,
      position: s.video.currentTime,
      limitUsd: message.limitUsd,
    });
  }

  function start(message) {
    const videoId = watchId();
    const video = videoElement();
    if (!videoId || !video) throw new Error('Apri un video su YouTube per avviare il doppiaggio.');
    if (message.videoId && message.videoId !== videoId)
      throw new Error('Il video è cambiato. Avvia il doppiaggio dal nuovo video.');
    if (advertisement()) throw new Error('Attendi la fine della pubblicità e riprova.');
    if (message.mode !== 'live' && (!Number.isFinite(video.duration) || video.duration <= 0))
      throw new Error('Attendi il caricamento del video oppure scegli l’audio della scheda.');
    if (message.mode === 'live' && !message.liveSessionId)
      throw new Error('Avvia prima la cattura della scheda.');
    if (
      current?.videoId === videoId &&
      current.mode === 'live' &&
      message.liveSessionId === current.liveSessionId
    )
      return { ok: true };
    if (current) finish(current, '', false);
    const previousBilling = message.restoreId || message.recovering ? recovered?.billing : null;
    discardReservation();
    recoveryVersion++;
    lastError = '';
    lastReport = null;
    const s = {
      id: message.restoreId || message.liveSessionId || crypto.randomUUID(),
      targetLanguage: message.targetLanguage || 'it',
      voice: message.voice || 'Charon',
      liveSessionId: message.liveSessionId,
      mode: message.mode === 'live' ? 'live' : 'video',
      videoId,
      video,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      wantsPlay: !video.paused,
      warm: true,
      held: false,
      expectPause: false,
      waiting: false,
      ad: false,
      generation: 0,
      liveUpdate: 0,
      appliedLiveUpdate: 0,
      lastContentTime: video.currentTime,
      phase: 'preparing',
      message: 'Preparo il copione…',
      readyUntil: 0,
      segments: [],
      clips: new Map(),
      lastPoll: -Infinity,
      billing: message.billing ?? previousBilling ?? null,
    };
    current = s;
    bindVideo(s, video);
    drawTimeline(s);
    if (s.mode === 'video') {
      if (s.wantsPlay) hold(s);
      const started = message.restoreId ? Promise.resolve() : startVideo(s, message);
      started
        .then((result) => {
          if (current !== s) return;
          if (result?.billing) s.billing = result.billing;
          s.created = true;
          tick(s);
        })
        .catch((error) => fail(s, error));
    } else {
      liveState(s, !message.recovering);
    }
    s.timer = setInterval(() => tick(s), 100);
    return { ok: true };
  }

  function discardReservation() {
    clearInterval(recoveredTimer);
    recoveredTimer = undefined;
    recovered = null;
  }

  function detachReservation() {
    if (recovered)
      api({ id: recovered.sessionId }, 'detach', { position: recovered.position }).catch(() => {});
    discardReservation();
  }

  function resumeAtCheckpoint(video, position) {
    if (!Number.isFinite(position) || position < 0 || !Number.isFinite(video.duration)) return;
    const url = new URL(location.href);
    if (
      !url.searchParams.has('t') &&
      !url.searchParams.has('start') &&
      Math.abs(video.currentTime - position) > 1
    )
      video.currentTime = Math.min(position, video.duration);
  }

  function attachRecovered() {
    const r = recovered;
    const video = videoElement();
    if (
      !r ||
      r.videoId !== watchId() ||
      !video ||
      !Number.isFinite(video.duration) ||
      video.duration <= 0 ||
      advertisement()
    )
      return;
    if (!r.positioned) {
      resumeAtCheckpoint(video, r.position);
      r.positioned = true;
    }
    if (r.mode === 'video') {
      start({
        videoId: r.videoId,
        mode: 'video',
        restoreId: r.sessionId,
        targetLanguage: r.targetLanguage,
        voice: r.voice,
      });
    }
  }

  async function tryRestore() {
    const videoId = watchId();
    if (!pageVisible || !videoId || current || recovered || attemptedVideo === videoId) return;
    attemptedVideo = videoId;
    const version = ++recoveryVersion;
    let id = crypto.randomUUID();
    try {
      const result = await api({ id }, 'restore', { videoId });
      if (!result?.restored) return;
      id = result.sessionId || id;
      if (version !== recoveryVersion || !pageVisible || current || videoId !== watchId()) {
        await api({ id }, 'detach', {});
        return;
      }
      recovered = { ...result, videoId, sessionId: id };
      let heartbeat = performance.now();
      recoveredTimer = setInterval(() => {
        if (watchId() !== videoId) {
          detachReservation();
          return;
        }
        if (performance.now() - heartbeat > 10000) {
          heartbeat = performance.now();
          api({ id }, 'touch')
            .then((data) => {
              if (recovered?.sessionId === id && data?.billing) recovered.billing = data.billing;
            })
            .catch(() => {
              if (recovered?.sessionId === id) discardReservation();
            });
        }
        attachRecovered();
      }, 500);
      attachRecovered();
    } catch {
      /* The local service can be offline when the viewer is only browsing. */
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message?.type) {
      case 'ui:status':
        sendResponse(status());
        break;
      case 'ui:start':
        try {
          sendResponse(start(message));
        } catch (error) {
          sendResponse({ ok: false, error: error.message });
        }
        break;
      case 'ui:stop':
        if (current) finish(current);
        lastError = '';
        sendResponse({ ok: true });
        break;
      case 'live:error':
        if (
          current?.mode === 'live' &&
          message.sessionId === current.liveSessionId &&
          message.videoId === current.videoId
        ) {
          if (message.billing) current.billing = message.billing;
          if (message.budgetMessage) finishAtLimit(current, message.budgetMessage);
          else fail(current, message.error);
        }
        break;
      case 'live:billing':
        if (
          current?.mode === 'live' &&
          message.sessionId === current.liveSessionId &&
          message.videoId === current.videoId &&
          message.billing
        )
          current.billing = message.billing;
        break;
      case 'live:notice':
        if (
          current?.mode === 'live' &&
          message.sessionId === current.liveSessionId &&
          message.videoId === current.videoId
        )
          current.notice = message.message;
        break;
    }
  });
  const checkLocation = () => {
    const videoId = watchId();
    if (lastReport && lastReport.videoId !== videoId) {
      lastReport = null;
      lastError = '';
    }
    if (current && current.videoId !== videoId) finish(current, '', false, true);
    if (recovered && recovered.videoId !== videoId) detachReservation();
    if (attemptedVideo !== videoId) {
      attemptedVideo = '';
      void tryRestore();
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (current && !document.hidden) tick(current);
  });
  document.addEventListener('yt-navigate-finish', checkLocation);
  window.addEventListener('popstate', checkLocation);
  window.addEventListener('pagehide', () => {
    pageVisible = false;
    recoveryVersion++;
    if (current) finish(current, '', false, true);
    detachReservation();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      pageVisible = true;
      attemptedVideo = '';
      void tryRestore();
    }
  });
  void tryRestore();
})();
