import { addRange } from './ranges.js';

let current;
let endedSession;
const maxSavedAudioChars = 2_800_000;

function boundedClips(clips, remaining = maxSavedAudioChars) {
  const kept = [];
  for (const clip of clips) {
    if (typeof clip?.audio !== 'string' || !clip.audio.length || clip.audio.length > remaining) continue;
    kept.push({
      audio: clip.audio,
      mime: clip.mime || 'audio/mpeg',
      offset: Number.isFinite(clip.offset) && clip.offset > 0 ? clip.offset : 0,
    });
    remaining -= clip.audio.length;
    if (kept.length === 3) break;
  }
  return kept;
}

function checkpoint(s) {
  const voicedRanges = s.voicedRanges.slice(-30_000);
  const audioBudget = Math.min(maxSavedAudioChars, 2_900_000 - JSON.stringify(voicedRanges).length);
  const clips = [...s.ready];
  if (s.activeClip && !s.voice.ended) {
    const offset = s.awaitingOffset ? s.activeClip.offset : s.voice.currentTime;
    clips.unshift({ ...s.activeClip, offset });
  }
  return {
    position: playbackPosition(s),
    snapshot: {
      clips: boundedClips(clips, audioBudget),
      receivedSeconds: s.receivedSeconds,
      voicedSeconds: s.voicedSeconds,
      voicedChunks: s.voicedChunks,
      voicedRanges,
    },
  };
}

function playbackPosition(s) {
  if (!Number.isFinite(s.position)) return null;
  return s.playing ? s.position + ((performance.now() - s.anchorTime) / 1000) * s.rate : s.position;
}

export function wavBytes(samples, rate) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const label = (index, value) => bytes.set(new TextEncoder().encode(value), index);
  label(0, 'RIFF');
  view.setUint32(4, bytes.length - 8, true);
  label(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i], true);
  return bytes;
}

function base64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

function notify(s, type, fields) {
  return chrome.runtime.sendMessage({ type, sessionId: s.sessionId, ...fields }).catch(() => {});
}

function warnDelay(s) {
  if (performance.now() - s.lastWarning < 15000) return;
  s.lastWarning = performance.now();
  void notify(s, 'live:notice', { message: 'La traduzione è in ritardo. Riprendo dalle frasi più recenti.' });
}

function progress(s) {
  const hasVoice = Boolean(s.voice || s.ready.length);
  let stage = 'capturing';
  if (s.speaking) stage = 'speaking';
  else if (hasVoice) stage = 'ready';
  else if (s.request) stage = 'processing';
  return {
    receivedSeconds: s.receivedSeconds,
    voicedSeconds: s.voicedSeconds,
    voicedChunks: s.voicedChunks,
    voicedRanges: s.voicedRanges,
    queuedClips: s.ready.length,
    hasVoice,
    stage,
  };
}

function clearVoice(s) {
  s.speaking = false;
  if (!s.voice) return;
  s.voice.onloadedmetadata = null;
  s.voice.onplaying = s.voice.onpause = s.voice.onwaiting = null;
  s.voice.onended = null;
  s.voice.onerror = null;
  s.voice.pause();
  s.voice.removeAttribute('src');
  s.voice.load();
  URL.revokeObjectURL(s.url);
  s.url = null;
  s.voice = null;
  s.activeClip = null;
  s.awaitingOffset = false;
}

function clearQueue(s) {
  clearVoice(s);
  s.ready.length = 0;
  s.pending.length = 0;
  s.request = null;
}

function dispose(s) {
  if (current === s) current = null;
  clearTimeout(s.awaitingPlayer);
  clearQueue(s);
  if (s.worker) {
    s.worker.port.onmessage = null;
    s.worker.port.close();
    s.worker.disconnect();
  }
  s.source?.disconnect();
  for (const track of s.stream?.getTracks() || []) {
    track.onended = null;
    track.stop();
  }
  if (s.context?.state !== 'closed') void s.context?.close().catch(() => {});
}

function fail(s, message, fields = {}) {
  if (current !== s) return;
  dispose(s);
  void notify(s, 'live:failure', { error: message, ...fields });
}

function playNext(s) {
  if (s !== current || !s.playing || s.voice || s.ready.length === 0) return;
  const clip = s.ready.shift();
  s.activeClip = clip;
  // Keep the encoded bytes for a bounded checkpoint. Decode only the playing clip.
  const bytes = Uint8Array.from(atob(clip.audio), (c) => c.charCodeAt(0));
  s.url = URL.createObjectURL(new Blob([bytes], { type: clip.mime }));
  const voice = new Audio(s.url);
  s.voice = voice;
  voice.playbackRate = s.rate;
  voice.onplaying = () => {
    s.speaking = s.playing && !voice.paused;
  };
  voice.onpause = voice.onwaiting = () => {
    s.speaking = false;
  };
  voice.onended = () => {
    clearVoice(s);
    playNext(s);
  };
  voice.onerror = () => fail(s, 'La voce ricevuta non è riproducibile.');
  if (clip.offset > 0) {
    s.awaitingOffset = true;
    const resumeAtOffset = () => {
      if (s !== current || voice !== s.voice) return;
      voice.onloadedmetadata = null;
      s.awaitingOffset = false;
      if (Number.isFinite(voice.duration) && clip.offset >= voice.duration) {
        clearVoice(s);
        playNext(s);
        return;
      }
      voice.currentTime = clip.offset;
      if (s.playing) play(s);
    };
    if (voice.readyState >= 1) resumeAtOffset();
    else voice.onloadedmetadata = resumeAtOffset;
  } else play(s);
}

function play(s) {
  if (s.awaitingOffset) return;
  const voice = s.voice;
  void voice.play().catch((error) => {
    if (s === current && s.playing && voice === s.voice && error.name !== 'AbortError') {
      fail(s, 'Chrome non riesce a riprodurre la voce. Riapri il pannello e riprova.');
    }
  });
}

async function translateNext(s) {
  if (current !== s || !s.playing || s.request || !s.pending.length) return;
  const request = s.pending.shift();
  s.request = request;
  try {
    const reply = await chrome.runtime.sendMessage({
      type: 'live:chunk',
      sessionId: s.sessionId,
      epoch: s.epoch,
      audio: base64(wavBytes(request.pcm, s.context.sampleRate)),
      duration: request.duration,
    });
    if (current !== s || s.request !== request) return;
    if (!reply?.ok) throw new Error(reply?.error || 'Il servizio di traduzione non risponde.');
    if (reply.data?.budgetMessage) {
      fail(s, reply.data.budgetMessage, {
        billing: reply.data.billing,
        budgetMessage: reply.data.budgetMessage,
      });
      return;
    }
    if (reply.data?.audio) {
      if (s.ready.length >= 2) {
        s.ready.shift();
        warnDelay(s);
      }
      s.ready.push({ audio: reply.data.audio, mime: reply.data.mime || 'audio/mpeg', offset: 0 });
      s.voicedSeconds += request.duration;
      s.voicedChunks++;
      if (request.range) addRange(s.voicedRanges, ...request.range);
      playNext(s);
    }
  } catch (error) {
    if (current === s && s.request === request) fail(s, error.message);
  } finally {
    if (s.request === request) {
      s.request = null;
      void translateNext(s);
    }
  }
}

function updateState(s, state) {
  if (state.epoch < s.epoch) return { progress: progress(s) };
  clearTimeout(s.awaitingPlayer);
  const position =
    Number.isFinite(state.position) && state.position >= 0 ? state.position : playbackPosition(s);
  if (s.anchorTime === null || state.epoch !== s.epoch) s.captureFrom = position;
  s.position = position;
  s.anchorTime = performance.now();
  if (state.epoch !== s.epoch) {
    clearQueue(s);
    s.epoch = state.epoch;
  }
  const wasPlaying = s.playing;
  s.playing = state.playing;
  s.rate = state.rate;
  s.worker.port.postMessage({ epoch: s.epoch, playing: s.playing });
  if (s.voice) {
    s.voice.playbackRate = s.rate;
    if (s.playing && !wasPlaying) play(s);
    if (!s.playing && wasPlaying) {
      s.speaking = false;
      s.voice.pause();
    }
  }
  if (s.playing) {
    playNext(s);
    void translateNext(s);
  }
  return { progress: progress(s) };
}

async function start({ sessionId, streamId, snapshot, position }) {
  if (current) dispose(current);
  endedSession = null;
  const s = {
    sessionId,
    epoch: 0,
    rate: 1,
    playing: false,
    pending: [],
    position: Number.isFinite(position) && position >= 0 ? position : null,
    anchorTime: null,
    captureFrom: null,
    ready: boundedClips(snapshot?.clips || []),
    // Seconds of captured PCM during this session. Replaying a passage captures it again.
    // Skipped silence and the video's unvisited timeline do not enter these totals.
    receivedSeconds: snapshot?.receivedSeconds ?? 0,
    voicedSeconds: snapshot?.voicedSeconds ?? 0,
    voicedChunks: snapshot?.voicedChunks ?? 0,
    voicedRanges: snapshot?.voicedRanges || [],
    speaking: false,
    lastWarning: -Infinity,
  };
  current = s;
  try {
    s.stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: false,
    });
    s.context = new AudioContext({ sampleRate: 16_000 });
    await s.context.audioWorklet.addModule('capture-worklet.js');
    s.source = s.context.createMediaStreamSource(s.stream);
    s.worker = new AudioWorkletNode(s.context, 'speech-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    s.worker.onprocessorerror = () => fail(s, 'Acquisizione audio interrotta. Riapri il pannello e riprova.');
    s.worker.port.onmessage = ({ data }) => {
      if (s !== current || data.epoch !== s.epoch || !s.playing) return;
      const duration = data.pcm.length / s.context.sampleRate;
      const end = playbackPosition(s);
      const range = end === null ? null : [Math.max(0, s.captureFrom ?? 0, end - duration * s.rate), end];
      s.receivedSeconds += duration;
      if (s.pending.length >= 2) {
        s.pending.shift();
        warnDelay(s);
      }
      s.pending.push({ pcm: data.pcm, duration, range });
      void translateNext(s);
    };
    s.source.connect(s.worker).connect(s.context.destination);
    for (const track of s.stream.getAudioTracks())
      track.onended = () => {
        if (s !== current) return;
        // Chrome may end the track before tabs.onRemoved is delivered to the worker.
        endedSession = { sessionId: s.sessionId, ...checkpoint(s) };
        dispose(s);
        void notify(s, 'live:track-ended', {});
      };
    let deadline;
    try {
      await Promise.race([
        s.context.resume(),
        new Promise((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error('Chrome non ha attivato il dispositivo audio.')),
            5000
          );
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
    // The popup may disappear after capture permission but before attaching the on-page controls.
    s.awaitingPlayer = setTimeout(
      () => fail(s, 'Il player non ha confermato l’avvio della cattura.'),
      10_000
    );
  } catch (error) {
    dispose(s);
    throw error;
  }
}

async function command(message) {
  if (message.type === 'offscreen:start') return start(message);
  if (message.type === 'offscreen:detach') {
    if (current?.sessionId === message.sessionId) {
      const saved = checkpoint(current);
      dispose(current);
      return saved;
    }
    if (endedSession?.sessionId === message.sessionId) {
      const saved = endedSession;
      endedSession = null;
      return saved;
    }
    return;
  }
  if (!current || current.sessionId !== message.sessionId) return;
  if (message.type === 'offscreen:state') return updateState(current, message);
  else if (message.type === 'offscreen:stop') dispose(current);
}

if (globalThis.chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (!message.type?.startsWith('offscreen:') || sender.id !== chrome.runtime.id || sender.tab) return;
    command(message).then(
      (data) => reply({ ok: true, data }),
      (error) => reply({ ok: false, error: error.message })
    );
    return true;
  });
}
