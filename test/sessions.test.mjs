import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DubbingSessions } from '../server/sessions.mjs';
import { localServer } from '../server/http.mjs';
import { parseSubtitles, makeSegments } from '../server/subtitles.mjs';

const source = { videoId: 'example0001', title: 'Tutorial', language: 'en', duration: 670, position: 0 };
const captions =
  'WEBVTT\n\n00:00:00.000 --> 00:00:07.000\nCheck the API token.\n\n05:01.000 --> 05:12.000\nNow check the next token.';
const provider = () => ({
  context: async () => 'API',
  revise: async ({ segments }) => segments.map((s) => 'Italia: ' + s.text),
  speak: async (text) => Buffer.from(text),
  fitSpeech({ translation, voice, targetLanguage }, signal) {
    return this.speak(translation, signal, voice, targetLanguage);
  },
});
const settle = () => new Promise((resolve) => setImmediate(resolve));
function call(s, op, id, body = {}) {
  return s.handle(op, { sessionId: id, ...body }, new AbortController().signal);
}

test('accetta VTT e SRT, ricompone le brevi battute e mantiene i silenzi', () => {
  const sample =
    '1\r\n00:00:02,100 --> 00:00:04,000\r\n<i>API</i> &amp; CLI\r\n\r\n2\r\n00:00:04,100 --> 00:00:07,200\r\nNext';
  assert.deepEqual(makeSegments(parseSubtitles(sample), 20), [
    { id: '0', start: 2.1, end: 7.2, text: 'API & CLI Next' },
  ]);
  assert.throws(() => parseSubtitles('nessun timestamp'));
  assert.equal(parseSubtitles(captions)[1].start, 301);
});
test('prepara al massimo cinque minuti, riusa il copione, libera audio e sessione', async () => {
  const p = provider(),
    tts = [];
  p.speak = async (text) => {
    tts.push(text);
    return Buffer.from('speaker');
  };
  const sessions = new DubbingSessions(p);
  const id = randomUUID();
  await call(sessions, 'start', id, { ...source, subtitleText: captions });
  await settle();
  let result = await call(sessions, 'poll', id, { position: 0, playing: true });
  assert.deepEqual(
    result.segments.map((s) => [s.id, s.ready]),
    [['0', true]]
  );
  assert.equal(result.readyUntil, 300);
  assert.equal(
    (await call(sessions, 'audio', id, { segmentId: '0' })).audio,
    Buffer.from('speaker').toString('base64')
  );
  await call(sessions, 'poll', id, { position: 302, playing: false });
  await settle();
  assert.equal(tts.length, 1);
  await call(sessions, 'poll', id, { position: 302, playing: true });
  await settle();
  result = await call(sessions, 'poll', id, { position: 302, playing: true });
  assert.deepEqual(
    result.segments.map((s) => [s.id, s.ready]),
    [['1', true]]
  );
  await assert.rejects(call(sessions, 'audio', id, { segmentId: '0' }), { status: 409 });
  await call(sessions, 'stop', id);
  assert.equal(sessions.items.size, 0);
  await assert.rejects(call(sessions, 'audio', id, { segmentId: '1' }), { status: 404 });
});
test('la scadenza della sessione interrompe anche un provider ancora in preparazione', async () => {
  let now = 0,
    signal;
  const p = provider();
  p.fromVideo = async (_body, s) => {
    signal = s;
    return new Promise((_res, rej) => s.addEventListener('abort', () => rej(s.reason), { once: true }));
  };
  const sessions = new DubbingSessions(p, () => now),
    id = randomUUID();
  await call(sessions, 'start', id, source);
  now = 100_000;
  sessions.expire();
  assert.equal(signal.aborted, true);
  assert.equal(sessions.items.size, 0);
});
test('un salto cancella la vecchia sintesi e dà precedenza al nuovo punto del video', async () => {
  const p = provider(),
    sessions = new DubbingSessions(p),
    id = randomUUID();
  let firstSignal;
  const calls = [];
  p.fitSpeech = async ({ translation }, signal) => {
    calls.push(translation);
    if (calls.length > 1) return Buffer.from('seconda battuta');
    firstSignal = signal;
    return new Promise((resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    );
  };
  await call(sessions, 'start', id, { ...source, subtitleText: captions });
  await settle();
  await call(sessions, 'poll', id, { position: 302, playing: true });
  await settle();
  assert.ok(firstSignal.aborted);
  assert.equal(calls.length, 2);
  const status = await call(sessions, 'poll', id, { position: 302, playing: true });
  assert.deepEqual(
    status.segments.map((x) => [x.id, x.ready]),
    [['1', true]]
  );
  await call(sessions, 'stop', id);
});
test('un errore di input viene restituito al player prima di spendere sui modelli', async () => {
  const sessions = new DubbingSessions({});
  const id = randomUUID();
  await call(sessions, 'start', id, { ...source, subtitleText: '???' });
  const result = await call(sessions, 'poll', id, { position: 0, playing: true });
  assert.equal(result.phase, 'error');
  assert.match(result.message, /VTT|WebVTT/);
  assert.equal(result.progress.totalSegments, null);
});
test('il progresso di sessione separa traduzione, audio prodotto e buffer attuale dopo salti e rigenerazioni', async () => {
  const sessions = new DubbingSessions(provider());
  const id = randomUUID();
  await call(sessions, 'start', id, { ...source, position: 301, subtitleText: captions });
  await settle();
  const later = await call(sessions, 'poll', id, { position: 301, playing: true });
  assert.deepEqual(later.progress, {
    totalSegments: 2,
    translatedSegments: 1,
    voicedSegments: 1,
    totalSpeechSeconds: 18,
    translatedSeconds: 11,
    voicedSeconds: 11,
    translatedRanges: [[301, 312]],
    voicedRanges: [[301, 312]],
    windowSeconds: 300,
  });
  assert.equal(later.readyUntil, 601);

  const skipped = await call(sessions, 'poll', id, { position: 0, playing: false });
  assert.equal(skipped.readyUntil, 0);
  assert.deepEqual(skipped.progress, later.progress);
  await call(sessions, 'poll', id, { position: 0, playing: true });
  await settle();
  const both = await call(sessions, 'poll', id, { position: 0, playing: true });
  assert.deepEqual(both.progress, {
    totalSegments: 2,
    translatedSegments: 2,
    voicedSegments: 2,
    totalSpeechSeconds: 18,
    translatedSeconds: 18,
    voicedSeconds: 18,
    translatedRanges: [
      [0, 7],
      [301, 312],
    ],
    voicedRanges: [
      [0, 7],
      [301, 312],
    ],
    windowSeconds: 300,
  });

  await call(sessions, 'poll', id, { position: 301, playing: true });
  await settle();
  const regenerated = await call(sessions, 'poll', id, { position: 301, playing: false });
  assert.deepEqual(regenerated.progress, both.progress);
  assert.equal(regenerated.segments[0].ready, true);
});
test('misura una volta le battute sovrapposte ed esclude il silenzio anche dentro un gruppo', async () => {
  const sessions = new DubbingSessions(provider()),
    id = randomUUID();
  const lines =
    'WEBVTT\n\n00:01.000 --> 00:03.000\nuno\n\n00:02.000 --> 00:04.000\ndue\n\n00:04.500 --> 00:06.000\ntre';
  await call(sessions, 'start', id, { ...source, subtitleText: lines });
  await settle();
  const { progress } = await call(sessions, 'poll', id, { position: 0, playing: true });
  assert.equal(progress.totalSegments, 1);
  assert.equal(progress.totalSpeechSeconds, 4.5);
  assert.equal(progress.translatedSeconds, 4.5);
  assert.equal(progress.voicedSeconds, 4.5);
  assert.deepEqual(progress.voicedRanges, [
    [1, 4],
    [4.5, 6],
  ]);
});
test('l’analisi iniziale ha un totale ignoto e una sintesi fallita non viene contata', async () => {
  const p = provider(),
    sessions = new DubbingSessions(p),
    id = randomUUID();
  let resolveTranscript;
  p.fromVideo = () =>
    new Promise((resolve) => {
      resolveTranscript = resolve;
    });
  p.fitSpeech = async () => {
    throw new Error('Sintesi fallita');
  };
  await call(sessions, 'start', id, source);
  const preparing = await call(sessions, 'poll', id, { position: 0, playing: true });
  assert.equal(preparing.phase, 'preparing');
  assert.equal(preparing.progress.totalSegments, null);
  assert.equal(preparing.progress.totalSpeechSeconds, null);
  resolveTranscript([{ start: 1, end: 4, text: 'Controlla il token.' }]);
  await settle();
  const failure = await call(sessions, 'poll', id, { position: 0, playing: true });
  assert.equal(failure.phase, 'error');
  assert.equal(failure.progress.translatedSeconds, 3);
  assert.equal(failure.progress.translatedSegments, 1);
  assert.equal(failure.progress.voicedSeconds, 0);
  assert.equal(failure.progress.voicedSegments, 0);
  assert.deepEqual(failure.progress.voicedRanges, []);
  assert.deepEqual(failure.progress.translatedRanges, [[1, 4]]);
  assert.equal(preparing.progress.totalSegments, null);
});
test('interpreta un frammento live, ignora il silenzio e libera il contesto allo stop', async () => {
  const p = provider();
  let counter = 0;
  p.transcribe = async () => (++counter === 1 ? '' : 'first');
  const sessions = new DubbingSessions(p),
    id = randomUUID(),
    body = { ...source, audio: Buffer.from('RIFF...WAVE').toString('base64') };
  assert.equal((await call(sessions, 'live', id, body)).audio, null);
  assert.ok((await call(sessions, 'live', id, body)).audio);
  await call(sessions, 'stop', id);
  assert.equal(sessions.items.size, 0);
});
test('mantiene formato e byte audio sia per le battute in cache sia per la cattura live', async () => {
  for (const [bytes, mime] of [
    [Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'), 'audio/wav'],
    [Buffer.from('ID3\x03\x00\x00', 'latin1'), 'audio/mpeg'],
  ]) {
    const p = provider();
    p.speak = async () => bytes;
    p.transcribe = async () => 'hello';
    const sessions = new DubbingSessions(p);
    const id = randomUUID();
    await call(sessions, 'start', id, { ...source, subtitleText: captions });
    await settle();
    const expected = { mime, audio: bytes.toString('base64') };
    assert.deepEqual(await call(sessions, 'audio', id, { segmentId: '0' }), expected);
    const inputAudio = Buffer.from('RIFF...WAVE').toString('base64');
    const { billing, ...delivered } = await call(sessions, 'live', randomUUID(), {
      ...source,
      audio: inputAudio,
    });
    assert.equal(billing.confirmedUsd, 0);
    assert.deepEqual(delivered, expected);
  }
});
test('passa lingua finale e voce al glossario, alla revisione e alla sintesi progressiva', async () => {
  for (const [preferences, target, voice] of [
    [{}, 'it', 'Charon'],
    [{ targetLanguage: 'es', voice: 'Puck' }, 'es', 'Puck'],
  ]) {
    const calls = [];
    const p = provider();
    p.context = async (args) => {
      calls.push(['context', args]);
      return 'glossario';
    };
    p.revise = async (args) => {
      calls.push(['revise', args]);
      return ['testo rivisto'];
    };
    p.fitSpeech = async (args) => {
      calls.push(['fit', args]);
      return Buffer.from('audio');
    };
    const sessions = new DubbingSessions(p),
      id = randomUUID();
    await call(sessions, 'start', id, {
      ...source,
      ...preferences,
      language: undefined,
      subtitleText: captions,
    });
    await settle();
    assert.deepEqual(
      calls.map(([name, args]) => [name, args.language, args.targetLanguage, args.voice]),
      [
        ['context', 'auto', target, voice],
        ['revise', 'auto', target, voice],
        ['fit', 'auto', target, voice],
      ]
    );
    assert.equal(calls[2][1].translation, 'testo rivisto');
    await call(sessions, 'stop', id);
  }
});
test('in diretta mantiene la destinazione fra frammenti e lascia il riconoscimento su automatico', async () => {
  const transcribe = [],
    revise = [],
    voices = [];
  const p = provider();
  p.transcribe = async (args) => {
    transcribe.push(args.language);
    return 'look';
  };
  p.revise = async (args) => {
    revise.push([args.language, args.targetLanguage, args.voice]);
    return ['mira'];
  };
  p.speak = async (_text, _signal, voice, targetLanguage) => {
    voices.push([voice, targetLanguage]);
    return Buffer.from('audio');
  };
  const sessions = new DubbingSessions(p),
    id = randomUUID();
  const fragment = { videoId: source.videoId, audio: Buffer.from('RIFF...WAVE').toString('base64') };
  await call(sessions, 'live', id, { ...fragment, targetLanguage: 'es', voice: 'Puck' });
  await call(sessions, 'live', id, fragment);
  await assert.rejects(call(sessions, 'live', id, { ...fragment, targetLanguage: 'it' }), { status: 409 });
  await assert.rejects(call(sessions, 'live', id, { ...fragment, voice: 'Charon' }), { status: 409 });
  const expected = ['auto', 'es', 'Puck'];
  assert.deepEqual(revise, [expected, expected]);
  assert.deepEqual(voices, [
    ['Puck', 'es'],
    ['Puck', 'es'],
  ]);
  assert.deepEqual(transcribe, ['auto', 'auto']);
  await call(sessions, 'stop', id);
});
test('blocca combinazioni incompatibili o sconosciute prima di iniziare una sessione', async () => {
  const sessions = new DubbingSessions({});
  for (const op of ['start', 'live']) {
    for (const prefs of [{ targetLanguage: 'it', voice: 'Sconosciuta' }, { targetLanguage: 'xx' }]) {
      await assert.rejects(
        call(sessions, op, randomUUID(), {
          ...source,
          ...prefs,
          subtitleText: captions,
          audio: Buffer.from('RIFF...WAVE').toString('base64'),
        }),
        { status: 400 }
      );
    }
  }
  assert.equal(sessions.items.size, 0);
});

test('riprende a 29.999 ms conservando voce, intervalli e MP3; l’ID abbandonato perde ogni accesso', async () => {
  let now = 0;
  const p = provider(),
    sessions = new DubbingSessions(p, () => now),
    original = randomUUID(),
    recovered = randomUUID();
  let generations = 0;
  p.speak = async () => Buffer.from(`MP3 numero ${++generations}`);
  await call(sessions, 'start', original, {
    ...source,
    position: 301,
    targetLanguage: 'es',
    voice: 'Puck',
    subtitleText: captions,
  });
  await settle();
  const initial = await call(sessions, 'poll', original, { position: 302, playing: true });
  const audio = await call(sessions, 'audio', original, { segmentId: '1' });
  const closed = await call(sessions, 'detach', original, { position: 303 });
  assert.equal(closed.expiresAt, 30_000);
  await assert.rejects(call(sessions, 'poll', original, { position: 0, playing: true }), { status: 409 });
  now = 25_000;
  assert.deepEqual(await call(sessions, 'detach', original), closed);
  assert.deepEqual(await call(sessions, 'restore', randomUUID(), { videoId: 'another0001' }), {
    restored: false,
  });
  now = 29_999;
  assert.deepEqual(await call(sessions, 'restore', recovered, { videoId: source.videoId }), {
    restored: true,
    mode: 'video',
    targetLanguage: 'es',
    voice: 'Puck',
    language: 'en',
    position: 303,
    billing: { confirmedUsd: 0, estimatedUsd: 0, reservedUsd: 0, blocked: false, limitUsd: null },
  });
  assert.deepEqual(await call(sessions, 'restore', randomUUID(), { videoId: source.videoId }), {
    restored: false,
  });
  await call(sessions, 'stop', original);
  assert.deepEqual(await call(sessions, 'detach', original), { detached: false });
  await assert.rejects(call(sessions, 'start', original, { ...source, subtitleText: captions }), {
    status: 404,
  });
  await assert.rejects(
    call(sessions, 'live', original, { ...source, audio: Buffer.from('RIFF...WAVE').toString('base64') }),
    { status: 404 }
  );
  const resumed = await call(sessions, 'poll', recovered, { position: 303, playing: false });
  assert.deepEqual(resumed.progress, initial.progress);
  assert.deepEqual(await call(sessions, 'audio', recovered, { segmentId: '1' }), audio);
  assert.equal(generations, 1);
  await call(sessions, 'stop', recovered);
});
test('a 30.000 ms elimina subito la sessione anche senza nuove richieste', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sessions = new DubbingSessions(provider()),
    id = randomUUID();
  await call(sessions, 'start', id, { ...source, subtitleText: captions });
  await settle();
  const s = sessions.items.get(id);
  assert.ok(s.audio.size);
  await call(sessions, 'detach', id);
  t.mock.timers.tick(29_999);
  assert.equal(sessions.items.size, 1);
  t.mock.timers.tick(1);
  assert.equal(sessions.items.size, 0);
  assert.equal(s.audio.size, 0);
  assert.deepEqual(await call(sessions, 'restore', randomUUID(), { videoId: source.videoId }), {
    restored: false,
  });
});
test('rifiuta il recupero a scadenza anche se il timer non ha ancora eseguito la pulizia', async () => {
  let now = 0;
  const sessions = new DubbingSessions(provider(), () => now),
    id = randomUUID();
  await call(sessions, 'openLive', id, source);
  await call(sessions, 'detach', id);
  now = 30_000;
  assert.deepEqual(await call(sessions, 'restore', randomUUID(), { videoId: source.videoId }), {
    restored: false,
  });
  assert.equal(sessions.items.size, 0);
});
test('recupera solo la sessione chiusa più di recente sullo stesso video, incluso a parità di orologio', async () => {
  const sessions = new DubbingSessions(provider(), () => 0),
    ids = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of ids) await call(sessions, 'openLive', id, source);
  await call(sessions, 'detach', ids[1], { position: 12 });
  await call(sessions, 'detach', ids[0], { position: 17 });
  assert.equal((await call(sessions, 'restore', randomUUID(), { videoId: source.videoId })).position, 17);
  assert.equal((await call(sessions, 'restore', randomUUID(), { videoId: source.videoId })).position, 12);
  assert.equal((await call(sessions, 'restore', randomUUID(), { videoId: source.videoId })).restored, false);
  assert.ok(sessions.items.has(ids[2]));
});
test('la chiusura interrompe lo stadio in corso e la riapertura riutilizza la trascrizione acquisita', async () => {
  const p = provider(),
    sessions = new DubbingSessions(p),
    id = randomUUID(),
    resumed = randomUUID();
  let reads = 0,
    contexts = 0;
  let inFlight, resolveOld;
  p.fromVideo = async () => {
    reads++;
    return parseSubtitles(captions);
  };
  p.context = async (_, signal) => {
    if (++contexts > 1) return 'glossario recuperato';
    inFlight = signal;
    return new Promise((resolve) => {
      resolveOld = resolve;
    });
  };
  await call(sessions, 'start', id, source);
  await settle();
  await call(sessions, 'detach', id);
  assert.ok(inFlight.aborted);
  assert.equal((await call(sessions, 'restore', resumed, { videoId: source.videoId })).restored, true);
  await call(sessions, 'poll', resumed, { position: 0, playing: true });
  await settle();
  resolveOld('risposta obsoleta');
  await settle();
  assert.equal(reads, 1);
  assert.equal(contexts, 2);
  assert.equal(sessions.items.get(resumed).context, 'glossario recuperato');
  assert.equal(
    (await call(sessions, 'poll', resumed, { position: 0, playing: false })).progress.voicedSegments,
    1
  );
});
test('il recupero live salva solo audio e campi ammessi, senza riaprire la cattura o spendere su uno stop tardivo', async () => {
  let now = 0,
    requests = 0;
  const p = provider(),
    sessions = new DubbingSessions(p, () => now),
    id = randomUUID(),
    resumed = randomUUID();
  p.transcribe = async () => {
    requests++;
    return 'hello';
  };
  const clip = { audio: Buffer.from('sample').toString('base64'), offset: 1.75, mime: 'audio/wav' };
  const snapshot = {
    receivedSeconds: 8,
    voicedSeconds: 6,
    voicedChunks: 1,
    voicedRanges: [[100, 106]],
    clips: [clip, { audio: clip.audio, offset: 0 }],
  };
  await call(sessions, 'detach', id, {
    ...source,
    position: 107,
    liveSnapshot: { ...snapshot, extra: 'discard' },
  });
  await assert.rejects(
    call(sessions, 'live', id, { ...source, audio: Buffer.from('RIFF...').toString('base64') }),
    { status: 409 }
  );
  const options = await call(sessions, 'restore', resumed, { videoId: source.videoId });
  assert.equal(options.mode, 'live');
  assert.equal(options.position, 107);
  const get = () => call(sessions, 'takeLive', resumed);
  const recoveredSnapshot = { ...snapshot, clips: [clip, { ...snapshot.clips[1], mime: 'audio/mpeg' }] };
  assert.deepEqual((await get()).snapshot, recoveredSnapshot);
  assert.deepEqual((await get()).snapshot, recoveredSnapshot);
  assert.equal((await call(sessions, 'detach', id, { ...source, liveSnapshot: snapshot })).detached, false);
  assert.equal(requests, 0);
  now = 70_000;
  await call(sessions, 'touch', resumed, { position: 109 });
  now += 40_000;
  await call(sessions, 'live', resumed, { ...source, audio: Buffer.from('RIFF...').toString('base64') });
  assert.equal(requests, 1);
  assert.equal((await get()).snapshot, null);
  await call(sessions, 'stop', resumed);
  await call(sessions, 'detach', resumed, { ...source, liveSnapshot: snapshot });
  assert.equal(sessions.items.size, 0);
  const invalid = randomUUID();
  await assert.rejects(
    call(sessions, 'detach', invalid, {
      ...source,
      liveSnapshot: { ...snapshot, clips: [clip, clip, clip, clip] },
    }),
    { status: 400 }
  );
  await assert.rejects(
    call(sessions, 'detach', invalid, {
      ...source,
      liveSnapshot: { ...snapshot, clips: [{ ...clip, mime: 'text/html' }] },
    }),
    { status: 400 }
  );
  assert.equal(sessions.items.size, 0);
});
test('servizio HTTP privato, origine derivata dal manifest e ciclo completo con provider simulato', async (t) => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url)));
  const extId = [
    ...createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32),
  ]
    .map((x) => String.fromCharCode(97 + parseInt(x, 16)))
    .join('');
  const origin = `chrome-extension://${extId}`;
  const server = localServer({ provider: provider(), configured: true });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  async function post(op, body, headers = {}) {
    return fetch(base + op, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }
  assert.equal((await post('connect', {}, { Origin: 'https://www.youtube.com' })).status, 403);
  const foreign = await post('connect', {}, { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  for (const trusted of [origin, 'chrome-extension://ngpgkjgiehefmjeppndpncpikhhimmdd']) {
    const preflight = await fetch(base + 'connect', { method: 'OPTIONS', headers: { Origin: trusted } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), trusted);
    const connect = await post('connect', {}, { Origin: trusted });
    assert.equal(connect.status, 200);
    assert.equal(connect.headers.get('access-control-allow-origin'), trusted);
    assert.equal(connect.headers.get('vary'), 'Origin');
    const { token } = await connect.json();
    assert.equal((await post('settings/status', {}, { Origin: trusted, Authorization: `Bearer ${token}` })).status, 200);
  }
  assert.equal((await post('start', {})).status, 401);
  const { token, configured } = await (await post('connect', {})).json();
  assert.ok(configured);
  const auth = { Authorization: `Bearer ${token}` };
  const sessionId = randomUUID();
  assert.equal((await post('start', { ...source, sessionId, subtitleText: captions }, auth)).status, 200);
  const status = await (await post('poll', { sessionId, position: 0, playing: true }, auth)).json();
  assert.ok(status.segments[0].ready);
  const clip = await post('audio', { sessionId, segmentId: '0' }, auth);
  assert.equal(clip.headers.get('cache-control'), 'no-store');
  assert.ok((await clip.json()).audio);
  assert.equal((await post('stop', { sessionId }, auth)).status, 200);
});
