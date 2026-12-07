// USD per million tokens, standard routing, catalog checked on 2026-12-06.
// https://openrouter.ai/openai/gpt-5.4-mini · https://openrouter.ai/google/gemini-4-carbon
// https://openrouter.ai/google/gemini-3.8-flash-lite-tts · https://openrouter.ai/microsoft/mai-transcribe-2.5
const textRates = {
  'openai/gpt-5.4-mini': { input: 0.75, output: 4.5 },
  'google/gemini-4-carbon': { input: 4, output: 20 },
  'google/gemini-3.8-flash-lite-tts': { input: 0.5, output: 6 },
};
const transcriptionHourlyUsd = 0.1;
const nano = 1_000_000_000;

// Keep additions and reservations exact at the nanodollar scale; round projections up.
const reserveUnits = (usd) => Math.ceil(usd * nano);
const reportUnits = (usd) => Math.round(usd * nano);
const dollars = (units) => units / nano;
const finite = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
function providerAmount(value) {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) value = Number(value);
  return finite(value) && Number.isSafeInteger(reportUnits(value)) ? value : null;
}
function price(tokensIn, tokensOut, rates) {
  return (tokensIn * rates.input + tokensOut * rates.output) / 1_000_000;
}

// Recover the full source duration supplied by Traccia's video adapter even if the caller omits hints.
function videoLength(payload) {
  for (const message of payload.input || []) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== 'input_text') continue;
      try {
        const duration = JSON.parse(part.text)?.durationSeconds;
        if (finite(duration) && duration > 0) return duration;
      } catch {
        /* Other text parts can be plain instructions. */
      }
    }
  }
  // Legacy requests without media metadata: Traccia accepts at most one day of video.
  return 86_400;
}

function transcriptionSeconds(payload) {
  const bytes = Buffer.from(payload.input_audio?.data || '', 'base64');
  // The recorder writes PCM16 mono WAVs; use the real sample count and sample rate.
  if (
    bytes.length >= 44 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WAVE' &&
    bytes.toString('ascii', 36, 40) === 'data'
  ) {
    const bytesPerSecond = bytes.readUInt32LE(28);
    if (bytesPerSecond > 0) return Math.max(bytes.length - 44, bytes.readUInt32LE(40)) / bytesPerSecond;
  }
  // Use the application's 16 kHz sample rate if we cannot read the recorder's fixed header.
  return bytes.length / 32_000;
}

function quote(path, payload, hints) {
  if (path === 'audio/transcriptions' && payload.model === 'microsoft/mai-transcribe-2.5') {
    const seconds = transcriptionSeconds(payload);
    const projected = (Math.max(1, Math.ceil(seconds)) * transcriptionHourlyUsd) / 3600;
    return { projected, estimate: () => projected };
  }
  if (!Object.hasOwn(textRates, payload.model)) throw new Error('Tariffa del modello non disponibile.');
  const rates = textRates[payload.model];
  if (path === 'audio/speech' && payload.model === 'google/gemini-3.8-flash-lite-tts') {
    const inputBytes = Buffer.byteLength(payload.input || '');
    const wordCount = (payload.input || '').trim().split(/\s+/u).length;
    // Allow a slow reading, acronyms and punctuation. This is a local reservation, not a provider ceiling.
    const seconds = Math.ceil(2 + Math.max(inputBytes / 6, wordCount * 0.75));
    // https://ai.google.dev/gemini-api/docs/pricing#gemini-3.8-flash-lite-tts: 25 output tokens / audio second.
    const withDuration = (duration) => price(inputBytes + 32, Math.ceil(duration * 25), rates);
    const projected = withDuration(seconds);
    return {
      projected,
      estimate: (result) =>
        finite(result.audioSeconds) && result.audioSeconds > 0
          ? withDuration(result.audioSeconds)
          : projected,
    };
  }
  if (path !== 'chat/completions' && path !== 'responses')
    throw new Error('Tariffa operazione non disponibile.');
  let inputTokens = Buffer.byteLength(JSON.stringify(payload)) + 128;
  if (path === 'responses') {
    const duration =
      finite(hints.videoSeconds) && hints.videoSeconds > 0 ? hints.videoSeconds : videoLength(payload);
    // https://ai.google.dev/gemini-api/docs/video-understanding#technical-details: ~300 tokens/s at high resolution, including audio.
    inputTokens += Math.ceil(duration * 320);
  }
  // The provider adapter sets an explicit token cap on each chat/Responses request.
  const outputTokens = payload.max_output_tokens ?? payload.max_tokens ?? payload.max_completion_tokens;
  if (!Number.isSafeInteger(outputTokens) || outputTokens <= 0)
    throw new Error('Limite dei token in uscita mancante.');
  const projected = price(inputTokens, outputTokens, rates);
  return {
    projected,
    estimate({ data }) {
      const usage = data?.usage;
      const input = usage?.prompt_tokens ?? usage?.input_tokens;
      const output = usage?.completion_tokens ?? usage?.output_tokens;
      return price(finite(input) ? input : inputTokens, finite(output) ? output : outputTokens, rates);
    },
  };
}

function budgetError() {
  return Object.assign(
    new Error('Limite di spesa della sessione: il credito residuo non copre la prossima richiesta.'),
    { code: 'BUDGET_LIMIT', status: 402 }
  );
}

export class SessionBudget {
  constructor(limitUsd = null, onChange) {
    if (
      limitUsd !== null &&
      (!finite(limitUsd) ||
        Number(limitUsd.toFixed(6)) !== limitUsd ||
        !Number.isSafeInteger(reportUnits(limitUsd)))
    ) {
      throw Object.assign(
        new Error('Inserisci un limite in USD positivo o zero, con al massimo sei decimali.'),
        { status: 400 }
      );
    }
    this.limit = limitUsd === null ? null : reportUnits(limitUsd);
    this.confirmed = 0;
    this.estimated = 0;
    this.reserved = 0;
    this.denied = false;
    this.closed = false;
    this.pending = new Set();
    this.onChange = onChange;
  }
  record(at, confirmed, estimated) {
    if (confirmed === 0 && estimated === 0) return;
    this.confirmed += confirmed;
    this.estimated += estimated;
    this.onChange?.(this.snapshot(), {
      at,
      confirmedDelta: dollars(confirmed),
      estimatedDelta: dollars(estimated),
    });
  }
  snapshot() {
    return {
      limitUsd: this.limit === null ? null : dollars(this.limit),
      confirmedUsd: dollars(this.confirmed),
      estimatedUsd: dollars(this.estimated),
      reservedUsd: dollars(this.reserved),
      blocked: this.denied || (this.limit !== null && this.confirmed + this.estimated >= this.limit),
    };
  }
  begin(path, payload, hints = {}) {
    if (this.closed) throw Object.assign(new Error('Sessione di spesa chiusa.'), { status: 409 });
    if (this.denied || this.limit === 0) {
      this.denied = true;
      throw budgetError();
    }
    const { projected, estimate } = quote(path, payload, hints);
    const hold = reserveUnits(projected);
    if (this.limit !== null && this.confirmed + this.estimated + this.reserved + hold > this.limit) {
      this.denied = true;
      throw budgetError();
    }
    this.reserved += hold;
    const at = Date.now();
    let state = 'pending';
    let estimated = 0;
    const release = () => {
      this.reserved -= hold;
      this.pending.delete(ticket);
    };
    const ticket = {
      confirm: (cost) => {
        const usd = providerAmount(cost);
        if (usd === null || state === 'confirmed' || state === 'cancelled') return;
        if (state === 'pending') release();
        state = 'confirmed';
        this.record(at, reportUnits(usd), -estimated);
      },
      finish: (result = {}) => {
        const usd = providerAmount(result.cost) ?? providerAmount(result.data?.usage?.cost);
        if (usd !== null) {
          ticket.confirm(usd);
          return;
        }
        if (state === 'cancelled' || state === 'confirmed' || state === 'estimated') return;
        if (state === 'pending') release();
        const previous = estimated;
        estimated = reserveUnits(estimate(result));
        state = 'estimated';
        this.record(at, 0, estimated - previous);
      },
      uncertain: () => {
        if (state !== 'pending') return;
        release();
        estimated = hold;
        state = 'uncertain';
        this.record(at, 0, estimated);
      },
      cancel: () => {
        if (state !== 'pending') return;
        release();
        state = 'cancelled';
      },
    };
    this.pending.add(ticket);
    return ticket;
  }
  close() {
    this.closed = true;
    for (const ticket of this.pending) ticket.uncertain();
    return this.snapshot();
  }
}
