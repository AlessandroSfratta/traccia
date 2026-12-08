import { createExportJobs } from './export-jobs.js';
import { handleLive, stopLiveTab, detachLiveTab } from './live.js';
import { resolveVoice } from './voices.js';
import { readYouTubeCaptions } from './youtube-captions.js';
import { readYouTubeTranscript } from './youtube-transcript.js';

const base = 'http://127.0.0.1:43187/api/';
let connection;
async function request(path, body, token, signal) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    response = await fetch(base + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('Servizio locale non raggiungibile. Avvia npm start nella cartella del progetto.');
  }
  const result = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(result.error || 'Errore nel servizio locale.'), {
      status: response.status,
    });
  return result;
}
function connect() {
  if (!connection)
    connection = request('connect', {}).catch((error) => {
      connection = undefined;
      throw error;
    });
  return connection;
}
async function api(op, body, signal) {
  const { token } = await connect();
  try {
    return await request(op, body, token, signal);
  } catch (error) {
    connection = undefined;
    if (error.status !== 401 || signal?.aborted) throw error;
    return request(op, body, (await connect()).token, signal);
  }
}
const storageKey = (id) => `progress:${id}`;
const idFromUrl = (url) => {
  try {
    const u = new URL(url);
    return u.origin === 'https://www.youtube.com' && u.pathname === '/watch' ? u.searchParams.get('v') : null;
  } catch {
    return null;
  }
};
// A reopened video may acquire a new tab ID. Order ownership transfers across tabs as well as within a tab.
let lifecycle = Promise.resolve();
function ordered(fn) {
  const task = lifecycle.then(fn);
  lifecycle = task.catch(() => {});
  return task;
}
async function lookup(tabId) {
  const key = storageKey(tabId);
  return (await chrome.storage.session.get(key))[key];
}
async function retire(tabId, session, detach, position) {
  await chrome.storage.session.remove(storageKey(tabId));
  if (session?.mode === 'live' && !session.waitingCapture) {
    if (detach) {
      const released = await detachLiveTab(tabId, api);
      if (released) return;
    } else {
      const stopped = await stopLiveTab(tabId, api);
      if (stopped?.billing) return stopped;
    }
  }
  if (session)
    return api(detach ? 'detach' : 'stop', { sessionId: session.sessionId, position }).catch(() => {});
}
function leave(tabId, { keepVideo, keepDocument } = {}) {
  return ordered(async () => {
    const s = await lookup(tabId);
    if (!s || (keepDocument && s.documentId === keepDocument) || (keepVideo && s.videoId === keepVideo))
      return;
    await retire(tabId, s, true);
  });
}
function remember(tabId, record) {
  return chrome.storage.session.set({ [storageKey(tabId)]: record });
}
// Claim at navigation commit, before a heavy YouTube page finishes loading its player.
function arrived({ tabId, frameId, documentId, url }, sameDocument) {
  if (frameId !== 0) return;
  const videoId = idFromUrl(url);
  void ordered(async () => {
    const old = await lookup(tabId);
    if (old && old.videoId === videoId && (old.documentId === documentId || (sameDocument && !documentId)))
      return;
    if (old) await retire(tabId, old, true);
    if (!videoId || !/^[\w-]{11}$/.test(videoId)) return;
    const sessionId = crypto.randomUUID();
    const restored = await api('restore', { sessionId, videoId });
    if (restored.restored)
      await remember(tabId, {
        ...restored,
        sessionId,
        videoId,
        documentId,
        pendingRestore: true,
        waitingCapture: restored.mode === 'live',
      });
  }).catch(() => {});
}
// A YouTube content script can keep its original sender.url across pushState.
// Resolve the active main frame and keep document ownership when checking its current video.
async function currentPlayerVideo(sender) {
  const frame = await chrome.webNavigation.getFrame({ tabId: sender.tab.id, frameId: 0 });
  if (!frame || !sender.documentId || frame.documentId !== sender.documentId)
    throw new Error('Il video è cambiato. Riapri il pannello.');
  const id = idFromUrl(frame.url);
  if (!id || !/^[\w-]{11}$/.test(id)) throw new Error('Apri un video di YouTube.');
  return id;
}
async function playerApi(msg, sender) {
  const tabId = sender.tab?.id;
  if (!Number.isInteger(tabId) || sender.frameId !== 0) throw new Error('Apri un video di YouTube.');
  const { op, sessionId } = msg;
  if (op === 'stop' || op === 'detach')
    return ordered(async () => {
      const s = await lookup(tabId);
      if (s?.sessionId === sessionId) return retire(tabId, s, op === 'detach', msg.position);
      return {};
    });
  if (op === 'captions') {
    const videoId = await currentPlayerVideo(sender);
    if (msg.videoId !== videoId) throw new Error('Il video è cambiato. Riapri il pannello.');
    const target = { tabId, documentIds: [sender.documentId] };
    for (const [world, func] of [['MAIN', readYouTubeCaptions], ['ISOLATED', readYouTubeTranscript]]) {
      const [injection] = await chrome.scripting.executeScript({ target, world, func, args: [videoId] });
      const text = injection?.result?.subtitleText;
      if (typeof text === 'string' && text.startsWith('WEBVTT') && text.length <= 2_000_000)
        return { subtitleText: text };
    }
    return { subtitleText: '' };
  }
  if (op === 'restore' || op === 'start')
    return ordered(async () => {
      const videoId = await currentPlayerVideo(sender);
      if (msg.videoId !== videoId) throw new Error('Il video è cambiato. Riapri il pannello.');
      const old = await lookup(tabId);
      if (op === 'restore' && old && old.videoId === videoId && old.documentId === sender.documentId) {
        if (!old.pendingRestore) return { restored: false };
        await remember(tabId, { ...old, pendingRestore: false });
        return { ...old, restored: true };
      }
      if (old) await retire(tabId, old, op === 'restore');
      if (await currentPlayerVideo(sender) !== videoId) throw new Error('Il video è cambiato. Riapri il pannello.');
      const result =
        op === 'restore'
          ? await api(op, { sessionId, videoId })
          : await api(op, {
              sessionId,
              videoId,
              title: msg.title,
              limitUsd: msg.limitUsd,
              duration: msg.duration,
              language: 'auto',
              ...resolveVoice(msg.targetLanguage, msg.voice),
              subtitleText: msg.subtitleText,
              position: msg.position,
            });
      if (op === 'start' || result.restored) {
        await chrome.storage.session.set({
          [storageKey(tabId)]: {
            sessionId,
            videoId,
            documentId: sender.documentId,
            mode: result.mode || 'video',
            waitingCapture: result.mode === 'live',
            position: result.position,
            targetLanguage: result.targetLanguage,
            voice: result.voice,
          },
        });
      }
      return result;
    });
  const videoId = await currentPlayerVideo(sender);
  const s = await lookup(tabId);
  if (
    s?.sessionId !== sessionId ||
    s.videoId !== videoId ||
    (s.documentId && s.documentId !== sender.documentId)
  )
    throw new Error('Sessione terminata. Riavvia il doppiaggio.');
  if (op === 'touch') return api(op, { sessionId });
  if (op === 'poll')
    return api(op, { sessionId, position: msg.position, playing: msg.playing, rate: msg.rate });
  if (op === 'audio') return api(op, { sessionId, segmentId: msg.segmentId });
  throw new Error('Comando sconosciuto.');
}
async function startCapture(msg, sender) {
  if (sender.url !== chrome.runtime.getURL('popup.html'))
    throw new Error('Avvia la cattura dal pannello di Traccia.');
  const old = await lookup(msg.tabId);
  const selection = resolveVoice(msg.targetLanguage, msg.voice);
  const recovery =
    old?.waitingCapture &&
    old.videoId === msg.videoId &&
    old.targetLanguage === selection.targetLanguage &&
    old.voice === selection.voice &&
    old.sessionId === msg.recoveredSessionId;
  if (!recovery && old) await retire(msg.tabId, old, false);
  const frame = await chrome.webNavigation.getFrame({ tabId: msg.tabId, frameId: 0 });
  const result = await handleLive(
    {
      ...msg,
      ...selection,
      language: 'auto',
      recoveredSessionId: recovery ? old.sessionId : undefined,
      recoveredPosition: recovery ? old.position : undefined,
    },
    sender,
    api
  );
  await chrome.storage.session.set({
    [storageKey(msg.tabId)]: {
      sessionId: result.sessionId,
      videoId: msg.videoId,
      documentId: frame?.documentId,
      mode: 'live',
      waitingCapture: false,
      ...selection,
    },
  });
  return result;
}
const exportsController = createExportJobs(chrome, api);
chrome.alarms.onAlarm.addListener(({ name }) => { void exportsController.poll(name).catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { void exportsController.restore().catch(() => {}); });
chrome.runtime.onInstalled.addListener(() => { void exportsController.restore().catch(() => {}); });

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !message?.type) return;
  let job;
  const settings = sender.url === chrome.runtime.getURL('settings.html');
  if (
    ['reports:usage', 'reports:key'].includes(message.type) &&
    sender.url === chrome.runtime.getURL('report.html')
  )
    job = api(message.type === 'reports:key' ? 'reports/key' : 'reports/usage', {});
  else if (['export:inspect', 'export:go'].includes(message.type) && sender.url === chrome.runtime.getURL('popup.html'))
    job = exportsController.handle(message);
  else if (message.type === 'api') job = playerApi(message, sender);
  else if (message.type === 'health' && (settings || sender.url === chrome.runtime.getURL('popup.html'))) {
    connection = undefined;
    job = connect().then(({ configured }) => ({ configured }));
  } else if (message.type === 'settings:status' && settings) {
    job = api('settings/status', {});
  } else if (message.type === 'settings:save-key' && settings) {
    job = api('settings/key', { apiKey: message.apiKey }).then((result) => {
      connection = undefined;
      return result;
    });
  } else if (message.type === 'live:start') job = ordered(() => startCapture(message, sender));
  else if (message.type === 'live:stop')
    job = ordered(async () => {
      const tabId = sender.tab?.id ?? message.tabId;
      const active = await lookup(tabId);
      const result = await handleLive(message, sender, api);
      if (
        active &&
        active.sessionId === message.sessionId &&
        (sender.url === chrome.runtime.getURL('popup.html') ||
          (sender.frameId === 0 && sender.tab?.id === tabId && active.documentId === sender.documentId))
      )
        await chrome.storage.session.remove(storageKey(tabId));
      return result;
    });
  else if (message.type.startsWith('live:') && message.type !== 'live:error')
    job = handleLive(message, sender, api);
  else return;
  Promise.resolve(job)
    .then((data) => reply({ ok: true, data }))
    .catch((error) => reply({ ok: false, error: error.message || 'Operazione non riuscita.' }));
  return true;
});
chrome.tabs.onRemoved.addListener((tabId) => {
  void leave(tabId).catch(() => {});
});
chrome.webNavigation.onCommitted.addListener((event) => arrived(event, false));
chrome.webNavigation.onHistoryStateUpdated.addListener((event) => arrived(event, true));

// The user can choose an interface language independently of Chrome's own display language.
function updateToolbarTitle(code) {
  const titles = {it:'Doppiaggio',en:'Dubbing',es:'Doblaje',fr:'Doublage',de:'Synchronisation',ja:'吹き替え',zh:'配音',pt:'Dobragem'};
  return chrome.action.setTitle({title:'Traccia · '+(Object.hasOwn(titles,code) ? titles[code] : titles.it)});
}
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='local' && changes.uiLanguage) void updateToolbarTitle(changes.uiLanguage.newValue).catch(()=>{});
});
void chrome.storage.local.get('uiLanguage').then(({uiLanguage})=>updateToolbarTitle(uiLanguage)).catch(()=>{});
