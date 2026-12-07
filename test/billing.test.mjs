import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionBudget } from '../server/billing.mjs';

const editor = {
  model: 'openai/gpt-5.4-mini',
  messages: [{ role: 'user', content: 'Controlla il testo.' }],
  max_tokens: 800,
};
const speech = { model: 'google/gemini-3.8-flash-lite-tts', input: 'Il comando restituisce 401.' };
const film = (duration) => ({
  model: 'google/gemini-4-carbon',
  input: [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: JSON.stringify({ durationSeconds: duration }) },
        { type: 'input_video', video_url: 'https://www.youtube.com/watch?v=example0001' },
      ],
    },
  ],
  max_output_tokens: 4096,
});
function recordedAudio(seconds) {
  const b = Buffer.alloc(44 + 32_000 * seconds);
  b.write('RIFF', 0);
  b.writeUInt32LE(b.length - 8, 4);
  b.write('WAVE', 8);
  b.write('fmt ', 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16_000, 24);
  b.writeUInt32LE(32_000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(b.length - 44, 40);
  return {
    model: 'microsoft/mai-transcribe-2.5',
    input_audio: { data: b.toString('base64'), format: 'wav' },
  };
}

test('una sessione senza tetto riserva e poi registra il costo della singola generazione', () => {
  const budget = new SessionBudget();
  const t = budget.begin('chat/completions', editor);
  assert.ok(budget.snapshot().reservedUsd > 0);
  t.finish({ data: { usage: { cost: 0.000278, prompt_tokens: 150, completion_tokens: 10 } } });
  t.finish({ cost: 0.000278 });
  t.uncertain();
  t.cancel();
  assert.deepEqual(budget.snapshot(), {
    limitUsd: null,
    confirmedUsd: 0.000278,
    estimatedUsd: 0,
    reservedUsd: 0,
    blocked: false,
  });
});
test('tetto a zero, importi non validi e massimo sei decimali', () => {
  const budget = new SessionBudget(0);
  assert.throws(() => budget.begin('audio/speech', speech), { code: 'BUDGET_LIMIT' });
  assert.equal(budget.snapshot().reservedUsd, 0);
  for (const value of [-1, 0.0000001, {}, true, '1', NaN, Infinity])
    assert.throws(() => new SessionBudget(value), { status: 400 });
  assert.equal(new SessionBudget(0.000001).snapshot().limitUsd, 0.000001);
});
test('la prenotazione di una richiesta concorrente impegna il credito disponibile', () => {
  const budget = new SessionBudget(0.005);
  const a = budget.begin('chat/completions', editor);
  assert.throws(() => budget.begin('chat/completions', editor), { code: 'BUDGET_LIMIT' });
  a.cancel();
  assert.equal(budget.snapshot().reservedUsd, 0);
  assert.equal(budget.snapshot().blocked, true);
  assert.throws(() => budget.begin('audio/speech', speech), { code: 'BUDGET_LIMIT' });
});
test('la previsione del link contabilizza anche il video successivo alla finestra di riproduzione', () => {
  const budget = new SessionBudget(0.25);
  budget.begin('responses', film(30)).cancel();
  assert.throws(() => budget.begin('responses', film(18_930)), { code: 'BUDGET_LIMIT' });
  assert.equal(budget.snapshot().confirmedUsd, 0);
});
test('input e output dei modelli testuali usano i token reali se manca solo il costo', () => {
  const budget = new SessionBudget();
  budget.begin('responses', film(30)).finish({ data: { usage: { input_tokens: 1000, output_tokens: 50 } } });
  assert.equal(budget.snapshot().estimatedUsd, 0.005);
  budget
    .begin('chat/completions', editor)
    .finish({ data: { usage: { prompt_tokens: 1000, completion_tokens: 50 } } });
  assert.equal(budget.snapshot().estimatedUsd, 0.005975);
  assert.throws(
    () => budget.begin('chat/completions', { ...editor, max_tokens: undefined }),
    /Limite dei token/
  );
});
test('stima la trascrizione da campioni WAV e la voce dai secondi audio effettivi', () => {
  const budget = new SessionBudget();
  const t = budget.begin('audio/transcriptions', recordedAudio(9));
  assert.equal(budget.snapshot().reservedUsd, 0.00025);
  t.finish();
  assert.equal(budget.snapshot().estimatedUsd, 0.00025);
  const voice = budget.begin('audio/speech', speech);
  voice.finish({ audioSeconds: 5 });
  const expected = ((Buffer.byteLength(speech.input) + 32) * 0.5) / 1_000_000 + (5 * 25 * 6) / 1_000_000;
  assert.ok(Math.abs(budget.snapshot().estimatedUsd - (0.00025 + expected)) <= 1e-9);
  voice.confirm('0.0007');
  voice.confirm(0.0008);
  assert.equal(budget.snapshot().confirmedUsd, 0.0007);
  assert.equal(budget.snapshot().estimatedUsd, 0.00025);
});
test('un errore prima dell’accettazione libera il credito, un esito incerto mantiene la stima', () => {
  const budget = new SessionBudget(0.1);
  const a = budget.begin('audio/speech', speech);
  a.cancel();
  a.confirm(0.2);
  assert.equal(budget.snapshot().confirmedUsd, 0);
  const b = budget.begin('audio/speech', speech),
    hold = budget.snapshot().reservedUsd;
  b.uncertain();
  b.cancel();
  assert.equal(budget.snapshot().estimatedUsd, hold);
  b.finish({ cost: '0' });
  assert.deepEqual(budget.snapshot(), {
    limitUsd: 0.1,
    reservedUsd: 0,
    estimatedUsd: 0,
    confirmedUsd: 0,
    blocked: false,
  });
});
test('a stop converte i token in volo in stime e accetta un riscontro tardivo una sola volta', () => {
  const budget = new SessionBudget();
  const a = budget.begin('audio/speech', speech),
    b = budget.begin('chat/completions', editor);
  const hold = budget.snapshot().reservedUsd;
  assert.equal(budget.close().estimatedUsd, hold);
  assert.equal(budget.close().reservedUsd, 0);
  assert.throws(() => budget.begin('audio/speech', speech), { status: 409 });
  a.finish({ audioSeconds: 2 });
  a.confirm(0.0004);
  b.confirm(0.001);
  b.confirm(0.002);
  assert.deepEqual(budget.snapshot(), {
    limitUsd: null,
    reservedUsd: 0,
    estimatedUsd: 0,
    confirmedUsd: 0.0014,
    blocked: false,
  });
});
test('l’addebito completato è visibile anche se supera il residuo stimato e blocca la richiesta seguente', () => {
  const budget = new SessionBudget(0.02);
  budget.begin('audio/speech', speech).finish({ cost: 0.04 });
  assert.equal(budget.snapshot().confirmedUsd, 0.04);
  assert.equal(budget.snapshot().blocked, true);
  assert.throws(() => budget.begin('audio/speech', speech), { code: 'BUDGET_LIMIT' });
});
test('report: emette soltanto delta fatturati/stimati e corregge il giorno della richiesta originale', (t) => {
  const start = Date.UTC(2026, 11, 6, 22, 59, 59),
    later = start + 3600_000;
  const now = t.mock.method(Date, 'now', () => start);
  const entries = [];
  const budget = new SessionBudget(null, (snapshot, delta) => entries.push({ snapshot, delta }));
  budget.begin('audio/speech', speech).cancel();
  const a = budget.begin('audio/speech', speech);
  assert.equal(entries.length, 0);
  now.mock.mockImplementation(() => later);
  const first = budget.close().estimatedUsd;
  a.confirm('0.0012');
  a.confirm('0.0012');
  assert.deepEqual(
    entries.map((row) => row.delta),
    [
      { at: start, confirmedDelta: 0, estimatedDelta: first },
      { at: start, confirmedDelta: 0.0012, estimatedDelta: -first },
    ]
  );
  assert.equal(entries[1].snapshot.estimatedUsd, 0);
});
