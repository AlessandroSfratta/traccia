import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { detachLiveTab, handleLive, stopLiveTab } from '../extension/live.js';
import { wavBytes } from '../extension/offscreen.js';

test('i segmenti sono WAV PCM mono decodificabili singolarmente', () => {
  const buffer = Buffer.from(wavBytes(Int16Array.of(-32000, 0, 32000), 16000));
  assert.equal(buffer.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buffer.readUInt32LE(4), buffer.length - 8);
  assert.equal(buffer.readUInt16LE(22), 1);
  assert.equal(buffer.readUInt32LE(24), 16000);
  assert.equal(buffer.readUInt16LE(34), 16);
  assert.equal(buffer.readUInt32LE(40), 6);
  assert.equal(buffer.readInt16LE(44), -32000);
});

test('il worklet tralascia il silenzio e scarta il parlato della posizione precedente dopo un salto', async () => {
  const script = await readFile(new URL('../extension/capture-worklet.js', import.meta.url), 'utf8');
  const chunks = [];
  let processor;
  const rate = 16000;
  vm.runInNewContext(script, {
    sampleRate: rate,
    AudioWorkletProcessor: class {
      port = { postMessage: (chunk) => chunks.push(chunk) };
    },
    registerProcessor: (_name, Class) => {
      processor = new Class();
    },
  });
  const apply = (epoch, playing) => processor.port.onmessage({ data: { epoch, playing } });
  const feed = (seconds, amp) => {
    const channel = new Float32Array(128).fill(amp);
    for (let n = 0; n < seconds * rate; n += channel.length) processor.process([[channel]]);
  };
  apply(1, true);
  feed(10, 0);
  assert.equal(chunks.length, 0);
  feed(1, 0.1);
  apply(2, false);
  feed(8, 0.1);
  assert.equal(chunks.length, 0);
  apply(2, true);
  feed(2, 0.3);
  feed(1.5, 0);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].epoch, 2);
  assert(chunks[0].pcm.every((v) => v === 0 || v === Math.round(0.3 * 32767)));
});

test('solo la scheda proprietaria e il documento cattura controllano il lavoro della sessione', async (t) => {
  const videoId = 'c0d3Example';
  const extensionId = 'fixture';
  const getURL = (name) => 'chrome-extension://' + extensionId + '/' + name;
  const uploads = [];
  const commands = [];
  const stopCalls = [];
  const lifecycle = [];
  const checkpoint = {
    position: 180.5,
    snapshot: {
      receivedSeconds: 8,
      voicedSeconds: 3,
      voicedChunks: 1,
      voicedRanges: [[177, 180]],
      clips: [{ audio: btoa('voice'), offset: 1.25 }],
    },
  };
  const heartbeat = {
    progress: {
      receivedSeconds: 8,
      voicedSeconds: 0,
      voicedChunks: 0,
      queuedClips: 0,
      hasVoice: false,
      stage: 'processing',
    },
  };
  const saved = {};
  let hasDoc = false;
  let announceUpload;
  const uploading = new Promise((resolve) => {
    announceUpload = resolve;
  });
  globalThis.chrome = {
    runtime: {
      id: extensionId,
      getURL,
      getContexts: async () => (hasDoc ? [{}] : []),
      sendMessage: async (msg) => {
        commands.push(msg);
        return {
          ok: true,
          data:
            msg.type === 'offscreen:state'
              ? heartbeat
              : msg.type === 'offscreen:detach'
              ? checkpoint
              : undefined,
        };
      },
    },
    storage: {
      session: {
        get: async () => structuredClone(saved),
        set: async (fields) => Object.assign(saved, structuredClone(fields)),
        remove: async (key) => {
          delete saved[key];
        },
      },
    },
    tabs: {
      get: async () => ({ url: 'https://www.youtube.com/watch?v=' + videoId }),
      sendMessage: async () => {},
    },
    offscreen: {
      createDocument: async () => {
        hasDoc = true;
      },
      closeDocument: async () => {
        hasDoc = false;
      },
    },
    tabCapture: { getMediaStreamId: async () => 'stream' },
  };
  t.after(() => {
    delete globalThis.chrome;
  });
  const popup = { id: extensionId, url: getURL('popup.html') };
  const offscreen = { id: extensionId, url: getURL('offscreen.html') };
  const tab = { id: extensionId, tab: { id: 5 }, frameId: 0 };
  const api = async (op, body, signal) => {
    if (['openLive', 'takeLive', 'detach', 'touch'].includes(op)) {
      lifecycle.push({ op, body });
      return op === 'takeLive' ? { snapshot: checkpoint.snapshot } : {};
    }
    if (op === 'stop') {
      stopCalls.push(body.sessionId);
      return {};
    }
    uploads.push(body);
    announceUpload();
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    );
  };
  const start = {
    type: 'live:start',
    tabId: 5,
    videoId,
    language: 'auto',
    targetLanguage: 'fr',
    voice: 'Zephyr',
    limitUsd: 0.25,
  };
  await assert.rejects(handleLive(start, tab, api));
  const { sessionId } = await handleLive(start, popup, api);
  assert.equal(hasDoc, true);
  assert.equal(lifecycle[0].op, 'openLive');
  assert.equal(lifecycle[0].body.limitUsd, 0.25);
  const msg = { type: 'live:chunk', sessionId, epoch: 0, audio: 'AA==' };
  await assert.rejects(handleLive(msg, tab, api));
  const abortResult = assert.rejects(handleLive(msg, offscreen, api), /aborted/);
  await uploading;
  const state = { type: 'live:state', sessionId, videoId, reset: true, playing: true, rate: 1 };
  await handleLive(state, { ...tab, tab: { id: 99 } }, api);
  assert.equal(commands.length, 1);
  assert.deepEqual(await handleLive(state, tab, api), heartbeat);
  await abortResult;
  assert.equal(commands.at(-1).epoch, 1);
  assert.deepEqual(await handleLive(msg, offscreen, api), { audio: null });
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].voice, 'Zephyr');
  assert.equal(uploads[0].targetLanguage, 'fr');
  await stopLiveTab(99, api);
  assert.equal(hasDoc, true);
  await stopLiveTab(5, api, videoId);
  assert.equal(hasDoc, true);
  await stopLiveTab(5, api, 'nuovoVideo1');
  assert.equal(hasDoc, false);
  assert.deepEqual(stopCalls, [sessionId]);

  const second = await handleLive(start, popup, api);
  const savedSession = await detachLiveTab(5, api);
  assert.equal(savedSession.sessionId, second.sessionId);
  assert.equal(lifecycle.at(-1).op, 'detach');
  assert.equal(lifecycle.at(-1).body.position, checkpoint.position);
  assert.deepEqual(lifecycle.at(-1).body.liveSnapshot, checkpoint.snapshot);
  assert.equal(hasDoc, false);
  const recoveredSessionId = crypto.randomUUID(); // A new capability granted by restore.
  await handleLive({ ...start, recoveredSessionId, recoveredPosition: 180.5 }, popup, api);
  assert.equal(lifecycle.at(-1).op, 'takeLive');
  assert.deepEqual(commands.at(-1).snapshot, checkpoint.snapshot);
  await handleLive({ ...state, sessionId: recoveredSessionId, position: 180.7 }, tab, api);
  assert.equal(commands.at(-1).epoch, 0, 'initial reset preserves recovered voice');
  await handleLive({ ...state, sessionId: recoveredSessionId, position: 30 }, tab, api);
  assert.equal(commands.at(-1).epoch, 1, 'an actual seek invalidates recovered voice');
  await stopLiveTab(5, api);
});

test('una voce pronta durante la pausa suona alla ripresa; una risposta dopo un salto viene ignorata', async (t) => {
  let listener, node;
  let time = 0;
  const uploads = [];
  const voices = [];
  const track = {
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
  class Context {
    sampleRate = 16000;
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() {
      return { connect: (n) => n, disconnect() {} };
    }
    async resume() {}
    async close() {}
  }
  class Worklet {
    port = { postMessage() {}, close() {} };
    constructor() {
      node = this;
    }
    connect() {}
    disconnect() {}
  }
  class Voice {
    plays = 0;
    pauses = 0;
    paused = true;
    readyState = 1;
    currentTime = 0;
    duration = 2;
    constructor(url) {
      this.url = url;
      voices.push(this);
    }
    async play() {
      this.plays++;
      this.paused = false;
      this.onplaying?.();
    }
    pause() {
      this.pauses++;
      this.paused = true;
      this.onpause?.();
    }
    removeAttribute() {}
    load() {}
  }
  const overrides = {
    chrome: {
      runtime: {
        id: 'test',
        onMessage: {
          addListener: (fn) => {
            listener = fn;
          },
        },
        sendMessage: (msg) => new Promise((resolve) => uploads.push({ msg, resolve })),
      },
    },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
      },
    },
    AudioContext: Context,
    AudioWorkletNode: Worklet,
    Audio: Voice,
    performance: { now: () => time },
  };
  for (const [key, value] of Object.entries(overrides)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => (original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]));
  }
  await import('../extension/offscreen.js?test-lifecycle');
  const command = (type, fields = {}) =>
    new Promise((resolve, reject) => {
      listener({ type: 'offscreen:' + type, sessionId: 'session', ...fields }, { id: 'test' }, (r) =>
        r?.ok ? resolve(r.data) : reject(new Error(r?.error))
      );
    });
  const send = (epoch) => {
    time += 1000;
    node.port.onmessage({ data: { epoch, pcm: new Int16Array(16000) } });
  };
  const respond = async (idx) => {
    uploads[idx].resolve({ ok: true, data: { audio: btoa('mock wav'), mime: 'audio/wav' } });
    await new Promise((resolve) => setImmediate(resolve));
  };
  await command('start', { streamId: 'captured' });
  const state = (epoch, playing, position) => command('state', { epoch, playing, position, rate: 1 });
  const snapshot = async (epoch, playing) => (await state(epoch, playing)).progress;
  const initial = {
    receivedSeconds: 0,
    voicedSeconds: 0,
    voicedChunks: 0,
    voicedRanges: [],
    queuedClips: 0,
    hasVoice: false,
    stage: 'capturing',
  };
  assert.deepEqual((await state(1, true, 30)).progress, initial);
  send(1);
  assert.deepEqual(await snapshot(1, false), { ...initial, receivedSeconds: 1, stage: 'processing' });
  await respond(0);
  assert.equal(voices.length, 0);
  const first = {
    receivedSeconds: 1,
    voicedSeconds: 1,
    voicedChunks: 1,
    voicedRanges: [[30, 31]],
    queuedClips: 0,
    hasVoice: true,
    stage: 'speaking',
  };
  assert.deepEqual(await snapshot(1, false), { ...first, queuedClips: 1, stage: 'ready' });
  assert.deepEqual(await snapshot(1, true), first);
  assert.equal(voices[0].plays, 1);
  assert.equal((await fetch(voices[0].url)).headers.get('content-type'), 'audio/wav');
  assert.deepEqual(await snapshot(1, false), { ...first, stage: 'ready' });
  assert.equal(voices[0].pauses, 1);
  await state(1, true);
  assert.equal(voices[0].plays, 2);
  send(1);
  const afterSeek = {
    ...initial,
    receivedSeconds: 2,
    voicedSeconds: 1,
    voicedChunks: 1,
    voicedRanges: [[30, 31]],
  };
  assert.deepEqual(await snapshot(2, true), afterSeek);
  await respond(1);
  assert.deepEqual(await snapshot(2, true), afterSeek);
  assert.equal(voices.length, 1);
  send(1); // Late worklet message for the abandoned point.
  assert.deepEqual(await snapshot(2, true), afterSeek);
  send(2);
  uploads[2].resolve({ ok: true, data: { audio: null } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await snapshot(2, true), { ...afterSeek, receivedSeconds: 3 });
  const feedAndVoice = async (idx) => {
    send(2);
    await respond(idx);
  };
  await feedAndVoice(3);
  await feedAndVoice(4);
  await feedAndVoice(5);
  voices.at(-1).currentTime = 0.6;
  const { snapshot: pending, position } = await command('detach');
  assert.equal(pending.clips.length, 3);
  assert.equal(pending.clips[0].offset, 0.6);
  assert.ok(pending.clips.every((clip) => clip.mime === 'audio/wav'));
  assert.equal(pending.voicedChunks, 4);
  assert.ok(pending.voicedRanges.length);
  assert.equal(track.stopped, true);
  await command('start', { streamId: 'second', snapshot: pending, position });
  const restored = await state(0, true, position);
  assert.equal(voices.at(-1).currentTime, 0.6);
  assert.equal(restored.progress.queuedClips, 2);
  assert.equal(restored.progress.voicedChunks, 4);
  const oldest = voices.at(-1);
  track.onended();
  assert.equal(oldest.paused, true);
  const ended = await command('detach');
  assert.equal(ended.snapshot.clips.length, 3);
  assert.equal(ended.snapshot.clips[0].offset, 0.6);
  assert.equal(ended.snapshot.clips[0].mime, 'audio/wav');
  assert.equal(await command('detach'), undefined); // A later tabs.onRemoved cannot transfer it twice.
  await command('start', {
    streamId: 'third',
    position,
    snapshot: {
      ...ended.snapshot,
      clips: [{ audio: 'A'.repeat(2_800_004), offset: 0 }, ended.snapshot.clips[1]],
    },
  });
  const limited = await command('detach');
  assert.deepEqual(limited.snapshot.clips, [ended.snapshot.clips[1]]);
  assert.equal(limited.snapshot.voicedChunks, ended.snapshot.voicedChunks);
  const legacy = { audio: btoa('legacy MP3'), offset: 0 };
  await command('start', { streamId: 'legacy', snapshot: { clips: [legacy] }, position });
  await state(0, true, position);
  assert.equal((await fetch(voices.at(-1).url)).headers.get('content-type'), 'audio/mpeg');
  // A budget refusal arrives while another chunk waits. Stop the device before that chunk is submitted.
  track.stopped = false;
  const before = uploads.filter((u) => u.msg.type === 'live:chunk').length;
  send(0);
  send(0);
  const request = uploads.at(-1);
  assert.equal(request.msg.type, 'live:chunk');
  const billing = { limitUsd: 0.01, confirmedUsd: 0, estimatedUsd: 0.009, reservedUsd: 0, blocked: true };
  request.resolve({ ok: true, data: { audio: null, billing, budgetMessage: 'Budget insufficiente.' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(track.stopped, true);
  assert.equal(node.port.onmessage, null);
  assert.equal(uploads.at(-1).msg.type, 'live:failure');
  assert.equal(uploads.at(-1).msg.budgetMessage, 'Budget insufficiente.');
  assert.deepEqual(uploads.at(-1).msg.billing, billing);
  assert.equal(uploads.filter((u) => u.msg.type === 'live:chunk').length, before + 1);
});
