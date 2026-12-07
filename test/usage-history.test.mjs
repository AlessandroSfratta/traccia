import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsageHistory } from '../server/usage-history.mjs';
import { DubbingSessions } from '../server/sessions.mjs';
import { createProvider } from '../server/providers.mjs';
import { SessionBudget } from '../server/billing.mjs';
const base = { videoId: 'example0001', title: 'Tutorial', language: 'auto', duration: 30, position: 0 };
const captions = 'WEBVTT\n\n00:00:00.000 --> 00:00:07.000\nOpen the notebook.';
const inputAudio = Buffer.from('RIFF...WAVE').toString('base64');
const signal = new AbortController().signal;
const next = () => new Promise((r) => setImmediate(r));
function fixture(t, at) {
  const dir = mkdtempSync(join(tmpdir(), 'traccia-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const opts = { timeZone: 'Europe/Rome', now: () => Date.parse(at) };
  return { dir, history: new UsageHistory(dir, opts), opts };
}

test('oggi, settimana da lunedì e tutto lo storico persistono, con rettifica alla data originale', (t) => {
  const { dir, history, opts } = fixture(t, '2026-12-07T10:00:00Z');
  const prev = Date.parse('2026-12-06T22:59:59Z'),
    mon = Date.parse('2026-12-06T23:00:00Z');
  history.record({ at: prev, confirmedDelta: 0, estimatedDelta: 0.03 });
  history.record({ at: mon, confirmedDelta: 0.1, estimatedDelta: 0 });
  history.record({ at: prev, confirmedDelta: 0.02, estimatedDelta: -0.03 });
  const report = new UsageHistory(dir, opts).report();
  assert.equal(report.date, '2026-12-07');
  assert.equal(report.weekStart, '2026-12-07');
  assert.equal(report.trackingSince, prev);
  assert.equal(report.today.totalUsd, 0.1);
  assert.equal(report.week.totalUsd, 0.1);
  assert.equal(report.allTime.confirmedUsd, 0.12);
  assert.equal(report.allTime.estimatedUsd, 0);
  assert.equal(report.weeks.length, 2);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, 'usage.json'))).days), [
    '2026-12-06',
    '2026-12-07',
  ]);
});
test('report vuoto leggibile e file danneggiato preservato', (t) => {
  const { dir, history, opts } = fixture(t, '2026-12-07T12:00Z');
  assert.deepEqual(history.report().weeks, []);
  assert.equal(history.report().trackingSince, null);
  writeFileSync(join(dir, 'usage.json'), 'corrotto');
  const broken = new UsageHistory(dir, opts);
  broken.record({ at: Date.now(), confirmedDelta: 0.01, estimatedDelta: 0 });
  assert.throws(() => broken.report(), { status: 503 });
  assert.equal(readFileSync(join(dir, 'usage.json'), 'utf8'), 'corrotto');
});
test('tetto zero ferma le tre sorgenti prima della prima POST pagata e resta zero dopo il recupero', async () => {
  let calls = 0;
  const api = createProvider({
    apiKey: 'fittizia',
    fetchImpl: async () => {
      calls++;
      throw Error('fetch inattesa');
    },
  });
  const sessions = new DubbingSessions(api, () => 0);
  for (const subtitleText of ['', captions]) {
    const sessionId = crypto.randomUUID();
    await sessions.handle('start', { ...base, sessionId, limitUsd: 0, subtitleText }, signal);
    await next();
    const result = await sessions.handle('poll', { sessionId, position: 0, playing: true }, signal);
    assert.equal(result.phase, 'error');
    assert.equal(result.billing.blocked, true);
    assert.match(result.budgetMessage, /Limite/);
    await sessions.handle('detach', { sessionId }, signal);
    const id2 = crypto.randomUUID();
    const recovered = await sessions.handle('restore', { sessionId: id2, videoId: base.videoId }, signal);
    assert.equal(recovered.billing.limitUsd, 0);
    sessions.stop(id2);
  }
  const id = crypto.randomUUID();
  await sessions.handle('openLive', { ...base, limitUsd: 0, sessionId: id }, signal);
  const live = await sessions.handle('live', { ...base, sessionId: id, audio: inputAudio }, signal);
  assert.equal(live.audio, null);
  assert.ok(live.billing.blocked);
  assert.equal(calls, 0);
  sessions.stop(id);
});
test('la spesa JSON è confermata; il costo audio viene rettificato tramite ID senza doppio addebito', async () => {
  const wav = Buffer.alloc(44 + 48000);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24);
  wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(48000, 40);
  const billed = new SessionBudget(1);
  const calls = [];
  let resolveMetadata;
  const api = createProvider({
    apiKey: 'fittizia',
    budget: billed,
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.includes('generation?'))
        return await new Promise((resolve) => {
          resolveMetadata = resolve;
        });
      if (url.endsWith('/audio/speech'))
        return new Response(wav, { headers: { 'Content-Type': 'audio/wav', 'X-Generation-Id': 'gen-test' } });
      return Response.json({
        usage: { cost: 0.01 },
        choices: [{ message: { content: 'Glossario' }, finish_reason: 'stop' }],
      });
    },
  });
  await api.context({ title: '', language: 'auto', cues: [{ text: 'API' }] }, signal);
  await api.speak('Ciao', signal);
  assert.equal(billed.snapshot().confirmedUsd, 0.01);
  assert.ok(billed.snapshot().estimatedUsd > 0);
  resolveMetadata(Response.json({ data: { total_cost: 0.002 } }));
  await next();
  assert.equal(billed.snapshot().confirmedUsd, 0.012);
  assert.equal(billed.snapshot().estimatedUsd, 0);
  assert.equal(calls.length, 3);
});

test('una sessione attribuisce le POST al report, non i poll, e interrompe la generazione al limite', async (t) => {
  const { history } = fixture(t, new Date().toISOString());
  const calls = [];
  const api = createProvider({
    apiKey: 'fittizia',
    fetchImpl: async (url) => {
      calls.push(url);
      // Provider-reported charge, deliberately larger than the local forecast.
      return Response.json({
        usage: { cost: 0.075 },
        choices: [{ message: { content: 'Glossario di prova' }, finish_reason: 'stop' }],
      });
    },
  });
  const s = new DubbingSessions(api, Date.now, (_, change) => history.record(change));
  const id = crypto.randomUUID();
  await s.handle('start', { ...base, sessionId: id, limitUsd: 0.05, subtitleText: captions }, signal);
  await next();
  const status = await s.handle('poll', { sessionId: id, position: 0, playing: true }, signal);
  assert.equal(status.billing.limitUsd, 0.05);
  assert.equal(status.billing.confirmedUsd, 0.075);
  assert.equal(status.phase, 'error');
  assert.equal(calls.length, 1);
  assert.equal(s.stop(id).billing.confirmedUsd, 0.075);
  assert.equal(history.report().allTime.totalUsd, 0.075);
});

test('la consultazione facoltativa della chiave restituisce soltanto i tre totali pubblicabili', async () => {
  const { readKeyUsage } = await import('../server/key-usage.mjs');
  const reported = await readKeyUsage('test-only', async (url, request) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/key');
    assert.equal(request.headers.Authorization, 'Bearer test-only');
    return Response.json({
      data: { usage: 7.1, usage_daily: 0, usage_weekly: 1.3, label: 'private', hash: 'secret' },
    });
  });
  assert.deepEqual(reported, { todayUsd: 0, weekUsd: 1.3, allTimeUsd: 7.1 });
  await assert.rejects(
    readKeyUsage('test-only', async () => Response.json({ data: { usage: 3 } })),
    { status: 502 }
  );
  await assert.rejects(
    readKeyUsage('', () => {
      throw Error('fetch non previsto');
    }),
    { status: 503 }
  );
});
