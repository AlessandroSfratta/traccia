import { SessionBudget } from './billing.mjs';
import { parseSubtitles, makeSegments } from './subtitles.mjs';
import { resolveVoice } from '../extension/voices.js';
import { addRange } from '../extension/ranges.js';

const windowSeconds = 300;
const maxAudioBytes = 32 * 1024 * 1024;
const retentionMs = 30_000;
// Keep only retired UUIDs beyond the longest provider timeout to reject late requests.
const retiredIdMs = 10 * 60_000;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
function bounded(value, max) {
  return typeof value === 'string' && value.length <= max;
}
function positionOf(value, duration) {
  if (!Number.isFinite(value)) throw fail('Posizione del video non valida.');
  return Math.max(0, Math.min(value, duration));
}
function sourceDetails(body) {
  if (!/^[\w-]{11}$/.test(body.videoId || '')) throw fail('Apri un video di YouTube.');
  const language = body.language || 'auto';
  if (!/^(auto|[a-z]{2,3})$/.test(language)) throw fail('Lingua del video non valida.');
  return { videoId: body.videoId, language, title: String(body.title || '').slice(0, 400) };
}

function outputDetails(body) {
  try {
    return resolveVoice(body.targetLanguage, body.voice);
  } catch (error) {
    throw fail(error.message);
  }
}

function audioResponse(bytes) {
  const wave =
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WAVE';
  return { audio: bytes.toString('base64'), mime: wave ? 'audio/wav' : 'audio/mpeg' };
}

function liveSnapshot(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.clips) || input.clips.length > 3)
    throw fail('Memoria audio della scheda non valida.');
  const result = {};
  for (const key of ['receivedSeconds', 'voicedSeconds', 'voicedChunks']) {
    const value = input[key] ?? 0;
    if (!Number.isFinite(value) || value < 0 || (key === 'voicedChunks' && !Number.isSafeInteger(value)))
      throw fail('Progresso audio della scheda non valido.');
    result[key] = value;
  }
  const ranges = input.voicedRanges ?? [];
  if (!Array.isArray(ranges) || ranges.length > 30_000) throw fail('Intervalli della voce non validi.');
  result.voicedRanges = [];
  let previousEnd = 0;
  for (const interval of ranges) {
    if (
      !Array.isArray(interval) ||
      interval.length !== 2 ||
      !Number.isFinite(interval[0]) ||
      !Number.isFinite(interval[1]) ||
      interval[0] < previousEnd ||
      interval[1] <= interval[0]
    )
      throw fail('Intervalli della voce non validi.');
    addRange(result.voicedRanges, interval[0], interval[1]);
    previousEnd = interval[1];
  }
  let length = 0;
  result.clips = input.clips.map((clip) => {
    const { audio, offset = 0, mime = 'audio/mpeg' } = clip ?? {};
    if (
      !bounded(audio, 2_800_000) ||
      !audio.length ||
      (length += audio.length) > 2_800_000 ||
      audio.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(audio) ||
      !Number.isFinite(offset) ||
      offset < 0 ||
      (mime !== 'audio/wav' && mime !== 'audio/mpeg')
    )
      throw fail('Segmento audio da conservare non valido.');
    return { audio, offset, mime };
  });
  return result;
}

// Short gaps may sit inside a grouped segment; measure only the union of its actual caption intervals.
function measureSpeech(segments, cues, duration) {
  for (const segment of segments) {
    segment.speechSeconds = 0;
    segment.speechRanges = [];
  }
  const intervals = cues
    .filter(
      (cue) =>
        Number.isFinite(cue.start) &&
        cue.start >= 0 &&
        Number.isFinite(cue.end) &&
        String(cue.text ?? '').trim()
    )
    .sort((a, b) => a.start - b.start);
  let segmentIndex = 0;
  let coveredUntil = 0;
  for (const cue of intervals) {
    const start = Math.max(coveredUntil, cue.start);
    const end = Math.min(duration, cue.end);
    if (start >= end) continue;
    coveredUntil = end;
    while (segmentIndex < segments.length && segments[segmentIndex].end <= start) segmentIndex++;
    for (let i = segmentIndex; i < segments.length && segments[i].start < end; i++) {
      const segment = segments[i];
      const from = Math.max(start, segment.start);
      const to = Math.min(end, segment.end);
      segment.speechSeconds += to - from;
      addRange(segment.speechRanges, from, to);
    }
  }
  return segments.reduce((total, segment) => total + segment.speechSeconds, 0);
}

export class DubbingSessions {
  constructor(provider, now = Date.now, onCostChange) {
    this.onCostChange = onCostChange;
    this.provider = provider;
    this.now = now;
    this.items = new Map();
    this.retired = new Map();
    this.detachSequence = 0;
  }
  expire() {
    const now = this.now();
    for (const [id, until] of this.retired) if (until <= now) this.retired.delete(id);
    for (const [id, s] of this.items) {
      if (s.detached ? now >= s.detached.until : now - s.touched > 90_000) this.stop(id);
    }
  }
  stop(id) {
    if (!this.retired.has(id)) this.retired.set(id, this.now() + retiredIdMs);
    const s = this.items.get(id);
    if (!s) return {};
    this.items.delete(id);
    clearTimeout(s.detached?.timer);
    s.life.abort();
    s.work?.abort();
    s.audio?.clear();
    return { billing: s.budget.close() };
  }
  detach(id, existing, body) {
    if (existing?.detached) return { detached: true, expiresAt: existing.detached.until };
    if (!existing && (body.requireExisting || !body.liveSnapshot)) return { detached: false };
    if (existing && body.videoId !== undefined && body.videoId !== existing.videoId)
      throw fail('Video non corrispondente.', 409);
    if (existing?.mode === 'video' && body.liveSnapshot != null)
      throw fail('Tipo di sessione non corrispondente.', 409);
    const snapshot = body.liveSnapshot == null ? null : liveSnapshot(body.liveSnapshot);
    const position =
      body.position === undefined
        ? existing?.position ?? 0
        : positionOf(body.position, existing?.duration ?? Infinity);
    const s = existing || this.openLive(id, body);
    s.position = position;
    s.playing = false;
    if (snapshot) s.snapshot = snapshot;
    const until = this.now() + retentionMs;
    const timer = setTimeout(() => {
      if (this.items.get(id) === s && s.detached?.timer === timer) this.stop(id);
    }, retentionMs);
    timer.unref?.();
    s.detached = { until, timer, sequence: ++this.detachSequence };
    s.preparation?.abort();
    s.preparation = null;
    s.work?.abort();
    s.work = null;
    return { detached: true, expiresAt: until };
  }
  restore(newId, videoId) {
    if (!/^[\w-]{11}$/.test(videoId || '')) throw fail('Apri un video di YouTube.');
    if (this.items.has(newId)) throw fail('Serve un nuovo identificatore per il recupero.', 409);
    let oldId, selected;
    for (const [id, s] of this.items) {
      if (s.videoId !== videoId || !s.detached) continue;
      if (!selected || s.detached.sequence > selected.detached.sequence) {
        oldId = id;
        selected = s;
      }
    }
    if (!selected) return { restored: false };
    clearTimeout(selected.detached.timer);
    this.items.delete(oldId);
    this.retired.set(oldId, this.now() + retiredIdMs);
    selected.detached = null;
    selected.touched = this.now();
    this.items.set(newId, selected);
    const { mode, targetLanguage, voice, language, position } = selected;
    return {
      restored: true,
      mode,
      targetLanguage,
      voice,
      language,
      position,
      billing: selected.budget.snapshot(),
    };
  }
  allocate(id, props, limitUsd) {
    if (this.items.size >= 6) throw fail('Sono già aperte sei sessioni. Chiudi un altro doppiaggio.', 429);
    const budget = new SessionBudget(limitUsd, this.onCostChange);
    const provider = this.provider.withBudget ? this.provider.withBudget(budget) : this.provider;
    const s = { ...props, budget, provider, life: new AbortController(), touched: this.now() };
    this.items.set(id, s);
    return s;
  }
  async handle(op, body, requestSignal) {
    const id = body.sessionId;
    if (typeof id !== 'string' || !/^[\da-f]{8}-[\da-f-]{27}$/i.test(id))
      throw fail('Identificatore sessione non valido.');
    this.expire();
    if (op === 'stop') return this.stop(id);
    if (this.retired.has(id)) {
      if (op === 'detach') return { detached: false };
      throw fail('Sessione terminata.', 404);
    }
    if (op === 'restore') return this.restore(id, body.videoId);
    const existing = this.items.get(id);
    if (op === 'detach') return this.detach(id, existing, body);
    if (existing?.detached) throw fail('La scheda è chiusa.', 409);
    if (existing) existing.touched = this.now();
    if (op === 'openLive') {
      const s = this.openLive(id, body, existing);
      return { sessionId: id, billing: s.budget.snapshot() };
    }
    if (op === 'takeLive') {
      if (existing?.mode !== 'live') throw fail('Sessione audio assente.', 404);
      return { snapshot: existing.snapshot ?? null, billing: existing.budget.snapshot() };
    }
    if (op === 'touch') {
      if (!existing) throw fail('Sessione terminata.', 404);
      if (body.position !== undefined)
        existing.position = positionOf(body.position, existing.duration ?? Infinity);
      return { billing: existing.budget.snapshot() };
    }
    if (op === 'live') return this.live(id, existing, body, requestSignal);
    if (op === 'start') {
      if (existing) throw fail('Questa sessione è già attiva.', 409);
      if (!Number.isFinite(body.duration) || body.duration <= 0 || body.duration > 86400)
        throw fail('Per le dirette scegli Audio della scheda.');
      if (!bounded(body.subtitleText ?? '', 2_000_000))
        throw fail('Il file dei sottotitoli supera il limite di 2 MB.');
      const position = positionOf(body.position ?? 0, body.duration);
      const s = this.allocate(
        id,
        {
          ...sourceDetails(body),
          ...outputDetails(body),
          mode: 'video',
          phase: 'preparing',
          message: 'Leggo i sottotitoli…',
          duration: body.duration,
          subtitleText: body.subtitleText || '',
          position,
          playing: true,
          segments: [],
          byId: new Map(),
          audio: new Map(),
          progress: {
            totalSegments: null,
            translatedSegments: 0,
            voicedSegments: 0,
            totalSpeechSeconds: null,
            translatedSeconds: 0,
            voicedSeconds: 0,
            translatedRanges: [],
            voicedRanges: [],
            windowSeconds,
          },
        },
        body.limitUsd
      );
      void this.prepare(s);
      return { sessionId: id, billing: s.budget.snapshot() };
    }
    if (!existing || existing.mode !== 'video') throw fail('Sessione terminata. Riavvia il doppiaggio.', 404);
    const s = existing;
    if (op === 'audio') {
      const bytes = s.audio.get(String(body.segmentId));
      if (!bytes) throw fail('Battuta in preparazione.', 409);
      return audioResponse(bytes);
    }
    if (op !== 'poll') throw fail('Operazione sconosciuta.', 404);
    const position = positionOf(body.position, s.duration);
    if (position < s.position - 1 || position > s.position + 6) s.work?.abort();
    s.position = position;
    s.playing = Boolean(body.playing);
    if (s.phase === 'preparing') void this.prepare(s);
    for (const id of s.audio.keys()) {
      const seg = s.byId.get(id);
      if (seg.end <= position || seg.start >= position + windowSeconds) s.audio.delete(id);
    }
    this.pump(s);
    const upcoming = this.upcoming(s);
    const missing = upcoming.find((seg) => !s.audio.has(seg.id));
    let readyUntil = Math.min(s.duration, position + windowSeconds);
    if (s.phase !== 'ready') readyUntil = position;
    else if (missing) readyUntil = Math.max(position, missing.start);
    const budgetStoppedHere =
      s.budgetMessage && (s.phase !== 'ready' || (missing && missing.start <= position + 0.06));
    return {
      phase: budgetStoppedHere ? 'error' : s.phase,
      message: s.budgetMessage || s.message,
      budgetMessage: s.budgetMessage,
      billing: s.budget.snapshot(),
      duration: s.duration,
      readyUntil,
      progress: {
        ...s.progress,
        translatedRanges: s.progress.translatedRanges.map((range) => [...range]),
        voicedRanges: s.progress.voicedRanges.map((range) => [...range]),
      },
      segments: upcoming.map(({ id, start, end }) => ({ id, start, end, ready: s.audio.has(id) })),
    };
  }
  async prepare(s) {
    if (s.preparation || s.detached || s.life.signal.aborted) return;
    const preparing = new AbortController();
    s.preparation = preparing;
    const signal = AbortSignal.any([preparing.signal, s.life.signal]);
    try {
      if (!s.segments.length) {
        s.message = s.subtitleText ? 'Leggo i sottotitoli…' : 'Ricavo il parlato dal video con Gemini…';
        const cues = s.subtitleText ? parseSubtitles(s.subtitleText) : await s.provider.fromVideo(s, signal);
        signal.throwIfAborted();
        if (!Array.isArray(cues) || cues.length > 30_000)
          throw fail('Trascrizione troppo lunga. Usa un file SRT o VTT più breve.');
        const segments = makeSegments(cues, s.duration);
        if (!segments.length)
          throw fail('Nessuna battuta utilizzabile. Prova con i sottotitoli o con Audio della scheda.');
        s.progress.totalSegments = segments.length;
        s.progress.totalSpeechSeconds = measureSpeech(segments, cues, s.duration);
        s.segments = segments;
        s.byId = new Map(segments.map((segment) => [segment.id, segment]));
        delete s.subtitleText;
      }
      s.message = 'Preparo il glossario del tutorial…';
      const context = await s.provider.context(
        {
          title: s.title,
          language: s.language,
          targetLanguage: s.targetLanguage,
          voice: s.voice,
          cues: s.segments,
        },
        signal
      );
      signal.throwIfAborted();
      s.context = context;
      s.phase = 'ready';
      s.message = 'Preparo la voce…';
      this.pump(s);
    } catch (error) {
      if (!signal.aborted) this.setError(s, error);
    } finally {
      if (s.preparation === preparing) s.preparation = null;
    }
  }
  upcoming(s) {
    // Both ends are ordered. Jump straight to a new position even on a long lecture.
    let left = 0,
      right = s.segments.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (s.segments[mid].end <= s.position) left = mid + 1;
      else right = mid;
    }
    let end = left;
    while (end < s.segments.length && s.segments[end].start < s.position + windowSeconds) end++;
    return s.segments.slice(left, end);
  }
  setError(s, error) {
    if (s.life.signal.aborted) return;
    if (error.code === 'BUDGET_LIMIT') {
      s.budgetMessage = error.message;
      if (s.phase !== 'ready') s.phase = 'error';
      return;
    }
    s.phase = 'error';
    s.message = error.message || 'Elaborazione non riuscita.';
  }
  pump(s) {
    if (!s.playing || s.work || s.detached || s.budgetMessage || s.phase !== 'ready' || s.life.signal.aborted)
      return;
    const first = this.upcoming(s).find((seg) => !s.audio.has(seg.id));
    if (!first) return;
    const work = new AbortController();
    s.work = work;
    const signal = AbortSignal.any([work.signal, s.life.signal]);
    void (async () => {
      while (s.playing && !signal.aborted && this.now() - s.touched < 15_000) {
        const upcoming = this.upcoming(s);
        const next = upcoming.find((seg) => !s.audio.has(seg.id));
        if (!next) break;
        if (!next.translation) {
          const count = upcoming.some((seg) => s.audio.has(seg.id)) ? 12 : 2;
          const batch = upcoming.filter((seg) => !seg.translation && seg.start >= next.start).slice(0, count);
          const translations = await s.provider.revise(
            {
              title: s.title,
              language: s.language,
              targetLanguage: s.targetLanguage,
              voice: s.voice,
              context: s.context,
              segments: batch,
            },
            signal
          );
          signal.throwIfAborted();
          if (
            translations.length !== batch.length ||
            translations.some((line) => typeof line !== 'string' || !line.trim())
          )
            throw fail('Il revisore ha omesso una battuta.', 502);
          batch.forEach((seg, index) => {
            seg.translation = translations[index];
            s.progress.translatedSeconds += seg.speechSeconds;
            for (const [start, end] of seg.speechRanges) addRange(s.progress.translatedRanges, start, end);
          });
          s.progress.translatedSegments += batch.length;
        }
        if (!s.playing || next.end <= s.position) break;
        const audio = await s.provider.fitSpeech(
          {
            title: s.title,
            language: s.language,
            targetLanguage: s.targetLanguage,
            voice: s.voice,
            context: s.context,
            segment: next,
            translation: next.translation,
          },
          signal
        );
        signal.throwIfAborted();
        if (next.end > s.position && next.start < s.position + windowSeconds) {
          const usage = [...s.audio.values()].reduce((n, b) => n + b.length, audio.length);
          if (usage > maxAudioBytes)
            throw fail('Audio generato troppo grande per la finestra della sessione.', 502);
          s.audio.set(next.id, audio);
          if (!next.voicedOnce) {
            next.voicedOnce = true;
            s.progress.voicedSegments++;
            s.progress.voicedSeconds += next.speechSeconds;
            for (const [start, end] of next.speechRanges) addRange(s.progress.voicedRanges, start, end);
          }
        }
      }
    })()
      .catch((error) => {
        if (!signal.aborted) this.setError(s, error);
      })
      .finally(() => {
        if (s.work !== work) return;
        s.work = null;
        if (work.signal.aborted && !s.life.signal.aborted) this.pump(s);
      });
  }
  openLive(id, body, existing) {
    const details = sourceDetails(body);
    if (existing && (existing.mode !== 'live' || existing.videoId !== details.videoId))
      throw fail('La sessione appartiene a un altro video.', 409);
    if (
      existing &&
      ((body.targetLanguage !== undefined && body.targetLanguage !== existing.targetLanguage) ||
        (body.voice !== undefined && body.voice !== existing.voice))
    )
      throw fail('Avvia una nuova sessione per cambiare lingua o voce.', 409);
    return (
      existing ||
      this.allocate(
        id,
        {
          ...details,
          ...outputDetails(body),
          mode: 'live',
          history: [],
          position: positionOf(body.position ?? 0, Infinity),
        },
        body.limitUsd
      )
    );
  }
  async live(id, existing, body, requestSignal) {
    // A restarted local service cannot reconstruct the cap or costs of an old live session.
    if (body.requireExisting && !existing) throw fail('Sessione terminata. Riavvia il doppiaggio.', 404);
    if (
      !bounded(body.audio, 2_800_000) ||
      !body.audio ||
      Buffer.from(body.audio, 'base64').toString('ascii', 0, 4) !== 'RIFF'
    )
      throw fail('Frammento WAV non valido.');
    const s = this.openLive(id, body, existing);
    if (s.budgetMessage) return { audio: null, billing: s.budget.snapshot(), budgetMessage: s.budgetMessage };
    if (s.busy && !s.busy.aborted) throw fail('Frammento precedente ancora in elaborazione.', 409);
    const work = new AbortController();
    s.work = work;
    const signal = AbortSignal.any([work.signal, s.life.signal, requestSignal]);
    s.busy = signal;
    try {
      const text = await s.provider.transcribe({ audio: body.audio, language: s.language }, signal);
      signal.throwIfAborted();
      if (!text.trim()) {
        s.snapshot = null;
        return { audio: null, billing: s.budget.snapshot() };
      }
      const [translation] = await s.provider.revise(
        {
          title: s.title,
          language: s.language,
          targetLanguage: s.targetLanguage,
          voice: s.voice,
          context: s.history.join('\n'),
          segments: [{ id: 'live', start: 0, end: Math.min(30, Number(body.duration) || 6), text }],
        },
        signal
      );
      signal.throwIfAborted();
      const bytes = await s.provider.speak(translation, signal, s.voice, s.targetLanguage);
      signal.throwIfAborted();
      s.history = [...s.history, `${text} → ${translation}`].slice(-3);
      s.snapshot = null;
      return { ...audioResponse(bytes), billing: s.budget.snapshot() };
    } catch (error) {
      if (error.code !== 'BUDGET_LIMIT') throw error;
      s.budgetMessage = error.message;
      return { audio: null, budgetMessage: s.budgetMessage, billing: s.budget.snapshot() };
    } finally {
      if (s.busy === signal) s.busy = null;
      if (s.work === work) s.work = null;
    }
  }
}
