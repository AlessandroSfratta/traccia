import test from 'node:test';
import assert from 'node:assert/strict';
import { createProvider } from '../server/providers.mjs';
import { wavDuration } from '../server/speech-audio.mjs';
import { wavBytes } from '../extension/offscreen.js';

const audio = (seconds) => Buffer.from(wavBytes(new Int16Array(seconds * 24_000), 24_000));

test('measures PCM from its sample count and skips padded RIFF metadata', () => {
  const clean = audio(0.5);
  assert.equal(wavDuration(clean), 0.5);
  const junk = Buffer.from([74, 85, 78, 75, 1, 0, 0, 0, 42, 0]);
  const annotated = Buffer.concat([clean.subarray(0, 12), junk, clean.subarray(12)]);
  annotated.writeUInt32LE(annotated.length - 8, 4);
  assert.equal(wavDuration(annotated), 0.5);
});

test('rejects empty or incomplete waveforms and unexpected sample formats', () => {
  const wrongRate = audio(1);
  wrongRate.writeUInt32LE(8000, 24);
  for (const invalid of [audio(0), audio(1).subarray(0, -2), Buffer.from('RIFF'), wrongRate]) {
    assert.equal(wavDuration(invalid), null);
  }
});

const long = audio(3.12);
const short = audio(1.68);
const work = {
  title: 'HTTP',
  language: 'en',
  context: 'API',
  segment: { id: 'a', start: 4, end: 6, text: 'Do not retry after 401.' },
  translation: 'Quando ricevi un errore 401, non ripetere mai la richiesta.',
};
const reduced = 'Errore 401? Non riprovare.';

function scenario({ first = long, rewritten = reduced, second = short, abortDuringSecond } = {}) {
  const calls = [];
  const provider = createProvider({
    apiKey: 'fixture',
    fetchImpl: async (url, init) => {
      calls.push(JSON.parse(init.body));
      if (url.endsWith('chat/completions')) {
        if (rewritten instanceof Error) throw rewritten;
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: rewritten } }] });
      }
      if (calls.length > 1) abortDuringSecond?.abort();
      const bytes = calls.length === 1 ? first : second;
      if (bytes instanceof Error) throw bytes;
      return new Response(bytes, { headers: { 'Content-Type': 'audio/wav' } });
    },
  });
  return { calls, provider };
}

test('an in-time WAV costs only the first TTS request', async () => {
  for (const first of [short, audio(2.84)]) {
    const { provider, calls } = scenario({ first });
    assert.deepEqual(await provider.fitSpeech(work), first);
    assert.equal(calls.length, 1);
  }
});

test('rewrites only the overlong utterance and keeps the shorter measured WAV', async () => {
  const { provider, calls } = scenario();
  assert.deepEqual(await provider.fitSpeech({ ...work, voice: 'Puck' }), short);
  assert.deepEqual(
    calls.map((call) => call.model),
    ['google/gemini-3.8-flash-lite-tts', 'openai/gpt-5.4-mini', 'google/gemini-3.8-flash-lite-tts']
  );
  const material = JSON.parse(calls[1].messages[1].content);
  assert.equal(material.source, work.segment.text);
  assert.equal(material.translation, work.translation);
  assert.equal(material.targetLanguage, 'it');
  assert.equal(calls[0].voice, 'Puck');
  assert.equal(calls[2].voice, 'Puck');
  assert.equal(material.seconds, 2);
  assert.ok(material.targetWords < work.translation.split(' ').length);
  assert.equal(calls[2].input, reduced);
});

test('synthesizes overlong English and French lines with their selected voice and no Italian rewrite', async () => {
  for (const [targetLanguage, voice, translation] of [
    ['en', 'Charon', "When the server returns a 401 error, don't retry."],
    ['fr', 'Zephyr', 'Si le serveur renvoie une erreur 401, ne réessaie pas.'],
  ]) {
    const { provider, calls } = scenario();
    assert.deepEqual(await provider.fitSpeech({ ...work, translation, targetLanguage, voice }), long);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input, translation);
    assert.equal(calls[0].voice, voice);
  }
});

test('rejects identical, longer or technically changed rewrites before a second TTS charge', async () => {
  for (const rewritten of [
    work.translation,
    work.translation + ' Riprova.',
    'Errore 404? Non riprovare.',
    'Errore 401? Riprova.',
  ]) {
    const { provider, calls } = scenario({ rewritten });
    assert.deepEqual(await provider.fitSpeech(work), long);
    assert.equal(calls.length, 2);
  }
});

test('keeps the first clip if the optional retry fails or produces unusable timing', async () => {
  for (const options of [
    { rewritten: new Error() },
    { second: new Error() },
    { second: audio(3.5) },
    { second: Buffer.from('bad') },
  ]) {
    const { provider, calls } = scenario(options);
    assert.deepEqual(await provider.fitSpeech(work), long);
    assert.ok(calls.length <= 3);
  }
});

test('propagates cancellation during the optional synthesis', async () => {
  const controller = new AbortController();
  const { provider } = scenario({ abortDuringSecond: controller });
  await assert.rejects(provider.fitSpeech(work, controller.signal), { name: 'AbortError' });
});
