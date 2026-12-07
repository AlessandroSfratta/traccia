import { resolveVoice } from './voices.js';

// The offscreen document owns media. Keep only the identity of its session across worker restarts.
const storageKey = 'italianVoiceLiveSession';
let control = Promise.resolve();
const requests = new Map();

function serialized(operation) {
  const result = control.then(operation);
  control = result.catch(() => {});
  return result;
}

async function session() {
  return (await chrome.storage.session.get(storageKey))[storageKey];
}

function videoFromUrl(url) {
  try {
    const page = new URL(url);
    if (page.origin === 'https://www.youtube.com' && page.pathname === '/watch') {
      return page.searchParams.get('v');
    }
  } catch {}
  return null;
}

function offscreenUrl() {
  return chrome.runtime.getURL('offscreen.html');
}

async function hasDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [offscreenUrl()],
  });
  return contexts.length > 0;
}

async function sendOffscreen(type, fields) {
  const reply = await chrome.runtime.sendMessage({ type: 'offscreen:' + type, ...fields });
  if (!reply?.ok) throw new Error(reply?.error || 'Il riproduttore della scheda non risponde.');
  return reply.data;
}

async function release(active, api, { detach = false, saved } = {}) {
  await chrome.storage.session.remove(storageKey);
  requests.get(active.sessionId)?.abort();
  requests.delete(active.sessionId);
  if (await hasDocument()) {
    if (detach) {
      const checkpoint = await sendOffscreen('detach', { sessionId: active.sessionId }).catch(() => null);
      if (checkpoint?.snapshot) saved = checkpoint;
    } else await sendOffscreen('stop', { sessionId: active.sessionId }).catch(() => {});
    await chrome.offscreen.closeDocument().catch(() => {});
  }
  if (!detach) {
    if (api) return api('stop', { sessionId: active.sessionId }, AbortSignal.timeout(3000)).catch(() => ({}));
    return {};
  }
  const { sessionId, videoId, language, targetLanguage, voice } = active;
  const position = saved?.position ?? active.position ?? 0;
  const metadata = { sessionId, videoId, language, targetLanguage, voice, position, mode: 'live' };
  const result = await api(
    'detach',
    { ...metadata, liveSnapshot: saved?.snapshot, requireExisting:true },
    AbortSignal.timeout(3000)
  );
  return { ...metadata, ...result };
}

async function notifyTab(active, type, fields) {
  await chrome.tabs
    .sendMessage(active.tabId, {
      type,
      sessionId: active.sessionId,
      videoId: active.videoId,
      ...fields,
    })
    .catch(() => {});
}

function isPopup(sender) {
  return sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('popup.html');
}

function isOffscreen(sender) {
  return sender.id === chrome.runtime.id && sender.url === offscreenUrl();
}

export function stopLiveTab(tabId, api, keepVideoId) {
  return serialized(async () => {
    const active = await session();
    if (active && active.tabId === tabId && active.videoId !== keepVideoId) return release(active, api);
  });
}

export function detachLiveTab(tabId, api, keepVideoId) {
  return serialized(async () => {
    const active = await session();
    if (active && active.tabId === tabId && active.videoId !== keepVideoId)
      return release(active, api, { detach: true });
  });
}

async function start(message, sender, api) {
  if (!isPopup(sender)) throw new Error('Avvia la cattura dall’icona dell’estensione.');
  const { tabId, videoId, language = 'auto', recoveredSessionId } = message;
  const { targetLanguage, voice } = resolveVoice(message.targetLanguage, message.voice);
  if (!Number.isInteger(tabId) || !/^[\w-]{11}$/.test(videoId)) throw new Error('Video non valido.');
  const tab = await chrome.tabs.get(tabId);
  if (videoFromUrl(tab.url) !== videoId) throw new Error('Apri il video in una scheda YouTube.');
  const previous = await session();
  if (previous) {
    await release(previous, api);
    await notifyTab(previous, 'live:error', { error: 'È stata avviata una nuova cattura.' });
  }
  const active = {
    tabId,
    videoId,
    language,
    targetLanguage,
    voice,
    sessionId: recoveredSessionId || crypto.randomUUID(),
    epoch: 0,
    awaitingRestoredPlayer: Boolean(recoveredSessionId),
    position: message.recoveredPosition ?? message.position ?? null,
    lastTouch: Date.now(),
  };
  let saved, billing;
  await chrome.storage.session.set({ [storageKey]: active });
  try {
    if (!(await hasDocument())) {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['USER_MEDIA'],
        justification:
          'Acquisire il parlato della scheda scelta e riprodurre la voce nella lingua di ascolto.',
      });
    }
    const streamId = message.streamId || (await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }));
    if (recoveredSessionId) {
      const response = await api('takeLive', { sessionId: active.sessionId }, AbortSignal.timeout(3000));
      saved = { position: active.position, snapshot: response.snapshot };
      billing = response.billing;
    } else {
      const opened = await api('openLive', {
        sessionId: active.sessionId,
        videoId,
        language,
        targetLanguage,
        voice,
        position: active.position ?? 0,
        limitUsd: message.limitUsd,
      });
      billing = opened?.billing;
    }
    await sendOffscreen('start', {
      sessionId: active.sessionId,
      streamId,
      position: active.position,
      snapshot: saved?.snapshot,
    });
    return { sessionId: active.sessionId, billing };
  } catch (error) {
    await release(active, api, { detach: Boolean(recoveredSessionId), saved }).catch(() => {});
    throw new Error(
      'Impossibile acquisire l’audio della scheda. ' + (error.message || 'Riapri il pannello e riprova.')
    );
  }
}

async function chunk(message, sender, api) {
  if (!isOffscreen(sender)) throw new Error('Origine audio non valida.');
  const active = await session();
  if (!active || active.sessionId !== message.sessionId || active.epoch !== message.epoch)
    return { audio: null };
  if (typeof message.audio !== 'string' || message.audio.length > 500_000)
    throw new Error('Segmento audio non valido.');
  if (requests.has(active.sessionId)) throw new Error('Una frase è già in elaborazione.');
  const controller = new AbortController();
  requests.set(active.sessionId, controller);
  try {
    const result = await api(
      'live',
      {
        sessionId: active.sessionId,
        videoId: active.videoId,
        language: active.language,
        targetLanguage: active.targetLanguage,
        voice: active.voice,
        requireExisting:true,
        audio: message.audio,
        duration: message.duration,
      },
      controller.signal
    );
    if (result?.billing && !controller.signal.aborted) {
      await notifyTab(active, 'live:billing', { billing: result.billing });
    }
    return result;
  } finally {
    if (requests.get(active.sessionId) === controller) requests.delete(active.sessionId);
  }
}

export async function handleLive(message, sender, api) {
  if (message.type === 'live:chunk') return chunk(message, sender, api);
  return serialized(async () => {
    if (message.type === 'live:start') return start(message, sender, api);
    const active = await session();
    if (!active) return {};
    if (message.type === 'live:track-ended') {
      if (isOffscreen(sender) && active.sessionId === message.sessionId) {
        await release(active, api, { detach: true });
        await notifyTab(active, 'live:error', { error: 'La cattura della scheda è terminata.' });
      }
      return {};
    }
    if (message.type === 'live:failure' || message.type === 'live:notice') {
      if (!isOffscreen(sender) || active.sessionId !== message.sessionId) return {};
      if (message.type === 'live:failure') {
        const closed = await release(active, api);
        await notifyTab(active, 'live:error', {
          error: String(message.error || 'Acquisizione interrotta.'),
          budgetMessage: message.budgetMessage,
          billing: closed?.billing ?? message.billing,
        });
      } else {
        await notifyTab(active, 'live:notice', { message: String(message.message) });
      }
      return {};
    }
    if (message.sessionId && message.sessionId !== active.sessionId) return {};
    const fromTab =
      sender.id === chrome.runtime.id && sender.tab?.id === active.tabId && sender.frameId === 0;
    if (message.type === 'live:stop') {
      if (fromTab || (isPopup(sender) && message.tabId === active.tabId)) return release(active, api);
      return {};
    }
    if (message.type !== 'live:state' || !fromTab || message.videoId !== active.videoId) return {};
    const position = Number.isFinite(message.position) && message.position >= 0 ? message.position : null;
    const firstRestoredState = active.awaitingRestoredPlayer;
    const samePosition =
      position === null || active.position === null || Math.abs(position - active.position) <= 2;
    const reset = firstRestoredState ? !samePosition : Boolean(message.reset);
    if (reset) {
      active.epoch++;
      requests.get(active.sessionId)?.abort();
      requests.delete(active.sessionId);
    }
    active.awaitingRestoredPlayer = false;
    if (position !== null) active.position = position;
    const touch = Date.now() - active.lastTouch >= (requests.has(active.sessionId) ? 3000 : 15000);
    let billing;
    if (touch) {
      active.lastTouch = Date.now();
      const usage = await api(
        'touch',
        { sessionId: active.sessionId, position: active.position ?? 0 },
        AbortSignal.timeout(3000)
      ).catch(() => null);
      billing = usage?.billing;
    }
    if (firstRestoredState || reset || touch) await chrome.storage.session.set({ [storageKey]: active });
    try {
      const status = await sendOffscreen('state', {
        sessionId: active.sessionId,
        epoch: active.epoch,
        playing: Boolean(message.playing),
        position,
        rate: Math.max(0.25, Math.min(4, Number(message.rate) || 1)),
      });
      return billing ? { ...status, billing } : status;
    } catch (error) {
      await release(active, api);
      await notifyTab(active, 'live:error', { error: error.message });
    }
    return {};
  });
}
