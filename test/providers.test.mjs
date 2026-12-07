import test from 'node:test';
import assert from 'node:assert/strict';
import { wavBytes } from '../extension/offscreen.js';
import { createProvider } from '../server/providers.mjs';

function fixture(handler) {
  const calls = [];
  const provider = createProvider({
    apiKey: 'fixture-key',
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer fixture-key');
      const call = { path: new URL(url).pathname, payload: JSON.parse(init.body), signal: init.signal };
      calls.push(call);
      return handler(call);
    },
  });
  return { calls, provider };
}

function videoResult(cues, complete = true, status = 'completed') {
  return Response.json({
    status,
    output: [
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ complete, cues }) }] },
    ],
  });
}

function chatResult(content) {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
}

const video = { videoId: '0123456789A', title: 'Git', language: 'en', duration: 50 };
const cues = [
  { start: 5, end: 9, text: 'Use git switch.' },
  { start: 10, end: 14, text: 'Check the branch.' },
];

test('analyses a public YouTube URL once on the Google AI Studio route and preserves timings', async () => {
  const { calls, provider } = fixture(() => videoResult(cues));
  assert.deepEqual(await provider.fromVideo(video), cues);
  assert.equal(calls.length, 1);
  const { path, payload } = calls[0];
  assert.equal(path, '/api/v1/responses');
  assert.equal(payload.model, 'google/gemini-4-carbon');
  assert.deepEqual(payload.provider.only, ['google-ai-studio']);
  assert.deepEqual(payload.input[0].content[1], {
    type: 'input_video',
    video_url: 'https://www.youtube.com/watch?v=0123456789A',
  });
  assert.equal(payload.text.format.type, 'json_schema');
  await assert.rejects(provider.fromVideo({ ...video, videoId: 'wrong/path' }), /Identificatore/);
  assert.equal(calls.length, 1);
});

test('caps the output request for longer lectures at the standard Google AI Studio limit', async () => {
  const { calls, provider } = fixture(({ payload }) =>
    payload.max_output_tokens > 32_768
      ? Response.json({ error: { code: 400 } }, { status: 400 })
      : videoResult(cues)
  );
  for (const duration of [video.duration, 3600, 3 * 3600]) {
    assert.deepEqual(await provider.fromVideo({ ...video, duration }), cues);
  }
  assert.deepEqual(calls.map(({ payload }) => payload.max_output_tokens), [2898, 32_768, 32_768]);
});

test('rejects links beyond the default video context before sending anything to OpenRouter', async () => {
  const { calls, provider } = fixture(() => videoResult(cues));
  await assert.rejects(provider.fromVideo({ ...video, duration: 18_930 }), /troppo lungo.*Audio della scheda/);
  assert.equal(calls.length, 0);
});

test('rejects truncated or out-of-range model timelines', async () => {
  for (const result of [
    videoResult(cues, false),
    videoResult(cues, true, 'incomplete'),
    videoResult([{ ...cues[0], end: 75 }]),
  ]) {
    const { provider } = fixture(() => result);
    await assert.rejects(provider.fromVideo(video), /incompleta|incoerenti/);
  }
});

test('auto-detects the original video language independently of the dubbing language', async () => {
  const { calls, provider } = fixture(() => videoResult(cues));
  assert.deepEqual(await provider.fromVideo({ ...video, language: 'auto', targetLanguage: 'fr' }), cues);
  const { payload } = calls[0];
  assert.match(payload.instructions, /lingua originale/i);
  const metadata = JSON.parse(payload.input[0].content[0].text);
  assert.match(metadata.language, /rileva la lingua/i);
  assert.equal(metadata.targetLanguage, undefined);
});

test('carries context over lengthy transcripts, through the final chapter', async () => {
  const { provider, calls } = fixture(() => chatResult('Termine rilevante: Git.'));
  const source = [{ text: 'inizio ' + 'c'.repeat(100_000) }, { text: 'fine' }];
  assert.equal(await provider.context({ ...video, cues: source }), 'Termine rilevante: Git.');
  assert.equal(calls.length, 2);
  const materials = calls.map((call) => JSON.parse(call.payload.messages[1].content));
  assert.equal(materials[1].previousNotes, 'Termine rilevante: Git.');
  assert.equal(materials.map((m) => m.chapter).join(''), source.map((cue) => cue.text).join('\n'));
});

test('maps each edited utterance to its original ID, rejecting missing or duplicate lines', async () => {
  const segments = cues.map((cue, id) => ({ id, ...cue }));
  const work = { ...video, context: 'Git', segments };
  const valid = [
    { id: '1', text: 'Controlla il branch.' },
    { id: '0', text: 'Usa git switch.' },
  ];
  const { provider, calls } = fixture(() => chatResult(JSON.stringify({ lines: valid })));
  assert.deepEqual(await provider.revise(work), ['Usa git switch.', 'Controlla il branch.']);
  assert.equal(calls[0].payload.response_format.type, 'json_schema');
  assert.equal(calls[0].payload.model, 'openai/gpt-5.4-mini');
  for (const bad of [valid.slice(1), [valid[1], valid[1]], [valid[0], { id: '9', text: 'Altra.' }]]) {
    const f = fixture(() => chatResult(JSON.stringify({ lines: bad })));
    await assert.rejects(f.provider.revise(work), /incompleto/);
  }
});

test('writes context and spoken lines in the chosen language even when the input language is automatic', async () => {
  for (const [targetLanguage, label, translation] of [
    ['en', 'inglese', 'Check the branch.'],
    ['fr', 'francese', 'Vérifie la branche.'],
  ]) {
    const { provider, calls } = fixture(({ payload }) =>
      payload.response_format
        ? chatResult(JSON.stringify({ lines: [{ id: 'a', text: translation }] }))
        : chatResult('Git')
    );
    const options = { ...video, language: 'auto', targetLanguage };
    const context = await provider.context({ ...options, cues });
    const segments = [{ id: 'a', ...cues[0] }];
    assert.deepEqual(await provider.revise({ ...options, context, segments }), [translation]);
    for (const { payload } of calls) {
      const instructions = payload.messages[0].content.toLowerCase();
      assert.ok(instructions.includes(label));
      assert.doesNotMatch(instructions, /italian[oa]/);
      const material = JSON.parse(payload.messages[1].content);
      assert.match(material.sourceLanguage, /rileva la lingua/i);
      assert.equal(material.targetLanguage, targetLanguage);
    }
    assert.equal(calls[1].payload.response_format.json_schema.name, 'dubbed_script');
  }
});

test('synthesizes a decodable Gemini WAV with Charon by default and the selected voice for French', async () => {
  const wav = Buffer.from(wavBytes(Int16Array.of(1, 2, 3, 4), 24_000));
  const { provider, calls } = fixture(() => new Response(wav, { headers: { 'Content-Type': 'audio/wav' } }));
  assert.deepEqual(await provider.speak('Controlla il branch.'), wav);
  assert.deepEqual(await provider.speak('Vérifie la branche.', undefined, 'Zephyr', 'fr'), wav);
  assert.equal(calls[0].path, '/api/v1/audio/speech');
  assert.deepEqual(calls[0].payload, {
    model: 'google/gemini-3.8-flash-lite-tts',
    voice: 'Charon',
    input: 'Controlla il branch.',
    response_format: 'wav',
    output_delivery: 'stream',
  });
  assert.equal(calls[1].payload.voice, 'Zephyr');
  assert.equal(calls[1].payload.input, 'Vérifie la branche.');
  for (const invalid of [
    Response.json({ url: 'https://invalid.example/' }),
    new Response('garbage', { headers: { 'Content-Type': 'audio/wav' } }),
  ]) {
    const bad = fixture(() => invalid);
    await assert.rejects(bad.provider.speak('Test.'), /WAV/);
  }
});

test('STT submits WAV with an optional language hint and keeps silence empty', async () => {
  const { provider, calls } = fixture(() => Response.json({ text: '' }));
  for (const language of ['auto', 'en'])
    assert.equal(await provider.transcribe({ audio: 'd2F2', language, targetLanguage: 'fr' }), '');
  assert.equal(calls[0].path, '/api/v1/audio/transcriptions');
  assert.equal(calls[0].payload.model, 'microsoft/mai-transcribe-2.5');
  assert.equal(calls[0].payload.language, undefined);
  assert.deepEqual(calls[1].payload.input_audio, { data: 'd2F2', format: 'wav' });
  assert.equal(calls[1].payload.language, 'en');
});

test('a provider error is actionable and does not include raw external data', async () => {
  const { provider } = fixture(() =>
    Response.json({ error: { message: 'do not expose this string' } }, { status: 402 })
  );
  await assert.rejects(
    provider.transcribe({ audio: 'd2F2' }),
    (err) =>
      err.message.includes('Credito') &&
      !err.message.includes('expose') &&
      !err.message.includes('fixture-key')
  );
  await assert.rejects(createProvider({}).transcribe({ audio: 'd2F2' }), /Impostazioni/);
});

test('cancellation reaches an in-flight call and prevents the next paid request', async () => {
  const { provider, calls } = fixture(
    ({ signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
  );
  const abort = new AbortController();
  const utterance = provider.speak('Esegui il test.', abort.signal);
  abort.abort();
  await assert.rejects(utterance, { name: 'AbortError' });
  await assert.rejects(provider.speak('Altra frase.', abort.signal), { name: 'AbortError' });
  assert.equal(calls.length, 1);
});
