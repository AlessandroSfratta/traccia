import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const script = await readFile(new URL('../extension/player.js', import.meta.url), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));
const segments = [
  { id: 'a', start: 0, end: 6, ready: true },
  { id: 'b', start: 6, end: 12, ready: true },
  { id: 'c', start: 12, end: 20, ready: true },
];

class Media extends EventTarget {
  constructor() {
    super();
    Object.assign(this, {
      duration: 60,
      currentTime: 0,
      paused: true,
      playbackRate: 1,
      muted: false,
      volume: 0.6,
      readyState: 4,
      isConnected: true,
      seeking: false,
      ended: false,
    });
  }
  play() {
    if (this.paused) {
      this.paused = false;
      queueMicrotask(() => {
        if (!this.paused) {
          this.dispatchEvent(new Event('play'));
          this.dispatchEvent(new Event('playing'));
        }
      });
    }
    return Promise.resolve();
  }
  pause() {
    if (!this.paused) {
      this.paused = true;
      queueMicrotask(() => this.dispatchEvent(new Event('pause')));
    }
  }
  seek(time) {
    this.seeking = true;
    this.dispatchEvent(new Event('seeking'));
    this.currentTime = time;
    this.seeking = false;
    this.dispatchEvent(new Event('seeked'));
  }
  load() {}
  removeAttribute() {}
}

function fixture({ paused = false, reply } = {}) {
  const calls = [],
    audios = [],
    urls = new Set(),
    timers = new Map();
  let listener,
    now = 0,
    id = 0,
    ad = false;
  const video = new Media();
  video.paused = paused;
  const location = { href: 'https://www.youtube.com/watch?v=abcdefghijk' };
  const doc = new EventTarget();
  doc.title = 'Lezione di Git';
  doc.querySelector = (query) =>
    query.includes('.ad-showing') ? (ad ? {} : null) : query.includes('video') ? video : null;
  const defaultReply = (call) => {
    if (call.op === 'poll') return { ok: true, data: { phase: 'ready', segments, readyUntil: 60 } };
    if (call.op === 'audio') return { ok: true, data: { mime: 'audio/mpeg', audio: 'AQID' } };
    return { ok: true, data: {} };
  };
  class Clip extends Media {
    constructor() {
      super();
      this.duration = 6;
      audios.push(this);
    }
  }
  class LocalURL extends URL {
    static createObjectURL() {
      const url = 'blob:' + ++id;
      urls.add(url);
      return url;
    }
    static revokeObjectURL(url) {
      urls.delete(url);
    }
  }
  const win = new EventTarget();
  runInNewContext(script, {
    document: doc,
    window: win,
    location,
    Audio: Clip,
    URL: LocalURL,
    Blob,
    atob,
    crypto,
    AbortController,
    performance: { now: () => now },
    setInterval: (fn) => {
      const timer = ++id;
      timers.set(timer, fn);
      return timer;
    },
    clearInterval: (id) => timers.delete(id),
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => (listener = fn) },
        sendMessage: async (call) => {
          calls.push(call);
          return await (reply?.(call) ?? defaultReply(call));
        },
      },
    },
  });
  const message = (type, options = {}) => {
    let result;
    listener({ type, ...options }, {}, (response) => {
      result = response;
    });
    return result;
  };
  async function tick(count = 1, step = 100) {
    for (let i = 0; i < count; i++) {
      await flush();
      now += step;
      for (const fn of timers.values()) fn();
    }
    await flush();
  }
  return {
    video,
    doc,
    win,
    calls,
    audios,
    urls,
    location,
    message,
    tick,
    setAd: (value) => {
      ad = value;
    },
  };
}

test('a long YouTube lecture starts from the captions at the current position and keeps its spending limit', async () => {
  const subtitleText = 'WEBVTT\n\n00:44:55.000 --> 00:45:01.000\nOpen the notebook.';
  const f = fixture({ reply: call => call.op === 'captions' ? { ok: true, data: { subtitleText } } : undefined });
  f.video.duration = 18931;
  f.video.currentTime = 2694;
  f.message('ui:start', { limitUsd: 0.25 });
  await f.tick();
  const request = f.calls.find(call => call.op === 'start');
  assert.equal(request.subtitleText, subtitleText);
  assert.equal(request.position, 2694);
  assert.equal(request.limitUsd, 0.25);
});

test('stopping while YouTube loads captions prevents a subsequent paid session', async () => {
  let release;
  const f = fixture({ reply: call => call.op === 'captions' ? new Promise(resolve => { release = resolve; }) : undefined });
  f.video.duration = 18931;
  f.message('ui:start');
  f.message('ui:stop');
  release({ ok: true, data: { subtitleText: '' } });
  await f.tick();
  assert.ok(!f.calls.some(call => call.op === 'start'));
});

test('il doppiaggio segue pausa, velocità e salti e libera tutti i segmenti allo stop', async () => {
  const f = fixture();
  assert.equal(f.message('ui:start', { language: 'en', subtitleText: 'WEBVTT' }).ok, true);
  assert.equal(f.video.muted, true);
  await f.tick(4);
  assert.equal(f.message('ui:status').phase, 'playing');
  assert.equal(f.calls.find((call) => call.op === 'start').subtitleText, 'WEBVTT');
  assert.equal(f.calls.find((call) => call.op === 'start').title, 'Lezione di Git');
  assert.equal(f.urls.size, 2);
  assert.equal(f.audios[0].paused, false);
  assert.equal(f.audios[1].paused, true);

  f.video.pause();
  await f.tick(2, 850);
  assert.equal(f.message('ui:status').phase, 'paused');
  assert.equal(f.calls.filter((call) => call.op === 'poll').at(-1).playing, false);
  assert.equal(f.audios[0].paused, true);
  f.video.playbackRate = 1.5;
  await f.video.play();
  await f.tick();
  assert.equal(f.audios[0].playbackRate, 1.5);

  f.video.seek(8);
  await f.tick(4);
  const newClip = f.audios.find((audio) => !audio.paused);
  assert.ok(newClip);
  assert.ok(Math.abs(newClip.currentTime - 2) < 0.01);
  assert.equal(f.audios[0].paused, true);
  assert.equal(f.urls.size, 2);
  f.message('ui:stop');
  await f.tick();
  assert.equal(f.urls.size, 0);
  assert.equal(f.video.muted, false);
  assert.equal(f.message('ui:status').active, false);
  assert.equal(f.calls.filter((call) => call.op === 'stop').length, 1);
});

test('la chiusura durante una richiesta audio impedisce a una risposta tardiva di riprodursi', async () => {
  let resolveFirst;
  const pending = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  const f = fixture({
    reply: (message) => (message.op === 'audio' && message.segmentId === 'a' ? pending : undefined),
  });
  f.message('ui:start');
  await f.tick(2);
  f.location.href = 'https://www.youtube.com/watch?v=lmnopqrstuv';
  f.doc.dispatchEvent(new Event('yt-navigate-finish'));
  resolveFirst({ ok: true, data: { audio: 'AQID', mime: 'audio/mpeg' } });
  await f.tick(2);
  assert.equal(
    f.audios.every((audio) => audio.paused),
    true
  );
  assert.equal(f.urls.size, 0);
  assert.equal(f.video.muted, false);
  assert.equal(f.message('ui:status').active, false);
});

test('partendo da un video in pausa mantiene la scelta anche dopo la preparazione', async () => {
  const f = fixture({ paused: true });
  f.video.muted = true;
  f.message('ui:start');
  await f.tick(5);
  assert.equal(f.video.paused, true);
  assert.equal(f.message('ui:status').phase, 'paused');
  f.message('ui:stop');
  assert.equal(f.video.muted, true);
});

test('un errore del servizio durante la preparazione ripristina la riproduzione originale', async () => {
  const f = fixture({
    reply: (message) => (message.op === 'start' ? { ok: false, error: 'Chiave API mancante' } : undefined),
  });
  f.message('ui:start');
  await f.tick();
  assert.equal(f.message('ui:status').message, 'Chiave API mancante');
  assert.equal(f.video.muted, false);
  assert.equal(f.video.paused, false);
});

test('in diretta lascia udibile la sorgente al catturatore e notifica pausa e discontinuità', async () => {
  const f = fixture();
  f.message('ui:start', { mode: 'live', liveSessionId: 'new-session' });
  await f.tick();
  assert.equal(f.video.paused, false);
  assert.equal(f.video.muted, false);
  assert.equal(
    f.calls.some((call) => call.type === 'api' && call.op !== 'restore'),
    false
  );
  f.video.pause();
  await f.tick();
  assert.equal(f.calls.at(-1).playing, false);
  f.video.seek(35);
  await f.tick();
  assert.equal(f.calls.filter((call) => call.type === 'live:state' && call.reset).at(-1).position, 35);
  f.message('live:error', {
    videoId: 'abcdefghijk',
    sessionId: 'old-session',
    error: 'Connessione obsoleta',
  });
  assert.equal(f.message('ui:status').active, true);
  f.message('live:error', { videoId: 'abcdefghijk', sessionId: 'new-session', error: 'Connessione persa' });
  await f.tick();
  assert.equal(f.calls.at(-1).type, 'live:stop');
  assert.equal(f.calls.at(-1).sessionId, 'new-session');
  assert.equal(f.message('ui:status').phase, 'error');
});

test('durante una pubblicità interrompe la voce e restituisce l’originale, poi riprende', async () => {
  const f = fixture();
  f.message('ui:start');
  await f.tick(4);
  f.setAd(true);
  await f.tick();
  assert.equal(f.video.muted, false);
  assert.equal(
    f.audios.every((audio) => audio.paused),
    true
  );
  f.video.currentTime = 31;
  await f.tick(8, 15_000);
  const heartbeat = f.calls.filter((call) => call.op === 'poll').at(-1);
  assert.equal(heartbeat.playing, false);
  assert.equal(heartbeat.position, 0);
  f.video.currentTime = 0;
  f.setAd(false);
  await f.tick(4);
  assert.equal(f.video.muted, true);
  assert.equal(f.message('ui:status').phase, 'playing');
  f.message('ui:stop');
});

test('rifiuta un avvio dal pannello riferito al video precedente', () => {
  const f = fixture();
  const result = f.message('ui:start', { videoId: 'lmnopqrstuv' });
  assert.equal(result.ok, false);
  assert.equal(f.message('ui:status').active, false);
  assert.equal(f.video.muted, false);
  assert.equal(f.video.paused, false);
  assert.deepEqual(
    f.calls.map((call) => call.op),
    ['restore']
  );
});

test('la disponibilità distingue copertura e decodifica locale e la sorgente è automatica', async () => {
  let encoded;
  const pending = new Promise((resolve) => {
    encoded = resolve;
  });
  const progress = { totalSegments: 3, translatedSegments: 2, voicedSegments: 1 };
  const f = fixture({
    paused: true,
    reply: (msg) => {
      if (msg.op === 'poll')
        return { ok: true, data: { phase: 'ready', segments, readyUntil: 20, progress } };
      if (msg.op === 'audio' && msg.segmentId === 'a') return pending;
    },
  });
  f.message('ui:start', { targetLanguage: 'es', voice: 'Puck' });
  const start = f.calls.find((c) => c.op === 'start');
  assert.equal(start.language, 'auto');
  assert.equal(start.targetLanguage, 'es');
  assert.equal(start.voice, 'Puck');
  await f.tick(3);
  let s = f.message('ui:status');
  assert.equal(s.startup.stage, 'decoding');
  assert.equal(s.startup.preparedSeconds, 15);
  assert.equal(s.startup.playable, false);
  assert.equal(s.progress.voicedSegments, 1);
  encoded({ ok: true, data: { mime: 'audio/mpeg', audio: 'AQID' } });
  await f.tick(2);
  s = f.message('ui:status');
  assert.ok(s.startup.playable);
  assert.equal(s.readyUntil, 20);
  assert.equal(s.duration, 60);
});
test('riaprire la pagina riutilizza la sessione video senza chiamare start', async () => {
  const f = fixture({
    paused: true,
    reply: (msg) =>
      msg.op === 'restore'
        ? {
            ok: true,
            data: { restored: true, mode: 'video', targetLanguage: 'it', voice: 'Fenrir', position: 7 },
          }
        : undefined,
  });
  await f.tick(3);
  const status = f.message('ui:status');
  assert.equal(status.active, true);
  assert.equal(status.voice, 'Fenrir');
  assert.equal(f.video.currentTime, 7);
  assert.equal(
    f.calls.some((m) => m.op === 'start'),
    false
  );
  f.win.dispatchEvent(new Event('pagehide'));
  await f.tick();
  assert.equal(f.calls.at(-1).op, 'detach');
  assert.equal(f.calls.at(-1).sessionId, f.calls[0].sessionId);
  assert.equal(f.video.muted, false);
});
test('riaprire la scheda live conserva i dati senza acquisire audio prima del clic', async () => {
  const f = fixture({
    paused: true,
    reply: (msg) =>
      msg.op === 'restore'
        ? {
            ok: true,
            data: { restored: true, mode: 'live', targetLanguage: 'it', voice: 'Charon', position: 9 },
          }
        : undefined,
  });
  await f.tick(2);
  let s = f.message('ui:status');
  assert.equal(s.active, false);
  assert.equal(s.recovery.sessionId, f.calls[0].sessionId);
  assert.equal(
    f.calls.some((m) => m.type.startsWith('live:')),
    false
  );
  await f.tick(1, 11_000);
  assert.equal(f.calls.at(-1).op, 'touch');
  f.win.dispatchEvent(new Event('pagehide'));
  assert.equal(f.calls.at(-1).op, 'detach');
});

test('limite zero prima dell’analisi mostra la spesa finale e lascia il video in pausa', async () => {
  const billing = { limitUsd: 0, confirmedUsd: 0, estimatedUsd: 0, reservedUsd: 0, blocked: true };
  const message = 'Il budget non copre la prossima richiesta.';
  const f = fixture({
    reply: (call) =>
      call.op === 'poll'
        ? { ok: true, data: { phase: 'error', billing, budgetMessage: message } }
        : undefined,
  });
  f.message('ui:start', { limitUsd: 0 });
  await f.tick(3);
  assert.equal(f.calls.find((c) => c.op === 'start').limitUsd, 0);
  const status = f.message('ui:status');
  assert.equal(status.active, false);
  assert.equal(status.billing.limitUsd, 0);
  assert.equal(status.message, message);
  assert.equal(f.video.paused, true);
  assert.equal(f.video.muted, false);
});
test('esaurito il budget conserva il tratto pronto più breve della normale soglia di avvio', async () => {
  const billing = { limitUsd: 0.02, confirmedUsd: 0.01, estimatedUsd: 0, reservedUsd: 0, blocked: true };
  const f = fixture({
    reply: (call) =>
      call.op === 'poll'
        ? {
            ok: true,
            data: {
              phase: 'ready',
              billing,
              budgetMessage: 'Budget insufficiente.',
              readyUntil: 6,
              segments: segments.slice(0, 1),
            },
          }
        : undefined,
  });
  f.message('ui:start', { limitUsd: 0.02 });
  await f.tick(4);
  assert.equal(f.audios[0].paused, false);
  assert.equal(f.message('ui:status').billing.blocked, true);
  f.video.currentTime = 6;
  await f.tick();
  assert.equal(f.video.paused, true);
  assert.equal(f.message('ui:status').active, false);
});
test('il conto definitivo di uno stop tardivo non può sostituire quello di una nuova sessione', async () => {
  let done;
  const pending = new Promise((resolve) => {
    done = resolve;
  });
  const first = { limitUsd: 1, confirmedUsd: 0.01, estimatedUsd: 0, reservedUsd: 0, blocked: false };
  const second = { ...first, limitUsd: 2 };
  let count = 0;
  const f = fixture({
    reply: (c) => {
      if (c.op === 'start') {
        count++;
        return { ok: true, data: { billing: count === 1 ? first : second } };
      }
      if (c.op === 'stop' && count === 1) return pending;
      if (c.op === 'stop') return { ok: true, data: { billing: { ...second, confirmedUsd: 0.04 } } };
    },
  });
  f.message('ui:start');
  await f.tick(2);
  f.message('ui:stop');
  assert.equal(f.message('ui:status').billing.limitUsd, 1);
  f.message('ui:start');
  await f.tick(2);
  done({ ok: true, data: { billing: { ...first, confirmedUsd: 0.03 } } });
  await f.tick();
  assert.equal(f.message('ui:status').billing.limitUsd, 2);
  f.message('ui:stop');
  await f.tick();
  assert.equal(f.message('ui:status').billing.confirmedUsd, 0.04);
  f.location.href = 'https://www.youtube.com/watch?v=lmnopqrstuv';
  assert.equal(f.message('ui:status').billing, null);
});
test('il blocco della cattura in diretta mantiene il conto della sessione e ferma il player', async () => {
  const bill = { limitUsd: 0.01, confirmedUsd: 0.009, estimatedUsd: 0, reservedUsd: 0, blocked: false };
  const common = { sessionId: 'live1', videoId: 'abcdefghijk' };
  const f = fixture();
  f.message('ui:start', { mode: 'live', liveSessionId: 'live1', billing: bill });
  await f.tick();
  f.message('live:billing', { ...common, billing: { ...bill, confirmedUsd: 0.0095 } });
  assert.equal(f.message('ui:status').billing.confirmedUsd, 0.0095);
  const final = { ...bill, confirmedUsd: 0.01, blocked: true };
  f.message('live:error', { ...common, billing: final, budgetMessage: 'Limite raggiunto.' });
  await f.tick();
  assert.equal(f.video.paused, true);
  assert.equal(f.message('ui:status').active, false);
  assert.equal(f.message('ui:status').billing.blocked, true);
});
