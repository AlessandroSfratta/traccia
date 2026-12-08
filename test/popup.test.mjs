import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolveVoice } from '../extension/voices.js';

const html = await readFile(new URL('../extension/popup.html', import.meta.url), 'utf8');
const videoId = 'abcdefghijk';
const tab = { id: 8, url: 'https://www.youtube.com/watch?v=' + videoId };
const flush = () => new Promise((resolve) => setImmediate(resolve));

function element() {
  const events = {};
  return {
    dataset: {},
    files: [],
    options: [],
    textContent: '',
    value: '',
    addEventListener(name, callback) {
      events[name] = callback;
    },
    trigger(name) {
      return events[name]();
    },
    replaceChildren(...options) {
      this.options = options;
    },
    setAttribute(name, value) {
      this[name] = value;
    },
  };
}

async function popup(t, status, preferences = {}, readPreferences = async () => preferences) {
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, element()]));
  const buttonLabel = element();
  nodes.action.querySelector = () => buttonLabel;
  nodes.source.value = 'video';
  const saved = [],
    messages = [];
  let tick;
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    if (ms === 1000) tick = callback;
  });
  globalThis.document = {
    querySelectorAll: () => [],
    documentElement: { lang: 'it' },
    getElementById: (id) => nodes[id],
    createElement: element,
  };
  const event = { addListener() {} };
  globalThis.chrome = {
    tabs: {
      onUpdated: event,
      onActivated: event,
      query: async () => [tab],
      get: async () => tab,
      async sendMessage(id, message) {
        messages.push(message);
        if (message.type === 'ui:status') return status;
        return { ok: true };
      },
    },
    storage: { local: { get: readPreferences, set: async (value) => saved.push(value) } },
    runtime: {
      async sendMessage(message) {
        messages.push(message);
        return {
          ok: true,
          data: message.type === 'health' ? { configured: true } : { sessionId: 'live-test' },
        };
      },
    },
  };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.chrome;
  });
  await import('../extension/popup.js?case=' + encodeURIComponent(t.name));
  await flush();
  return { nodes, buttonLabel, saved, messages, tick };
}

test('la disponibilità distingue soglia di avvio, copione, voce generata e anticipo attuale', async (t) => {
  const status = {
    active: true,
    mode: 'video',
    videoId,
    position: 2713,
    duration: 18930,
    sourceReady: false,
    startup: { targetSeconds: 15, preparedSeconds: 0, stage: 'preparing', playable: false, warming: true },
  };
  const { nodes, tick } = await popup(t, status);
  assert.equal(nodes['video-work'].hidden, true);
  assert.equal(nodes['position'].textContent, '45:13 / 5:15:30');
  assert.equal(nodes['availability-title'].textContent, 'Preparo il copione');
  Object.assign(status, {
    sourceReady: true,
    readyUntil: 2722,
    readySeconds: 9,
    startup: { targetSeconds: 15, preparedSeconds: 9, stage: 'buffering', playable: false, warming: true },
    progress: {
      totalSegments: 100,
      translatedSegments: 20,
      voicedSegments: 10,
      translatedSeconds: 191,
      voicedSeconds: 82,
      totalSpeechSeconds: 820,
    },
  });
  await tick();
  assert.match(nodes['startup-detail'].textContent, /0:09 di 0:15/);
  assert.match(nodes['buffer-detail'].textContent, /45:22/);
  assert.equal(nodes['translation-value'].textContent, '20%');
  assert.equal(nodes['speech-value'].textContent, '10%');
  assert.match(nodes['speech-detail'].textContent, /10 di 100 battute · 1:22 su 13:40/);
  status.startup = { targetSeconds: 15, preparedSeconds: 15, stage: 'ready', playable: true };
  await tick();
  assert.equal(nodes['availability-title'].textContent, 'Pronto per l’ascolto');
  assert.equal(nodes['startup-bar'].hidden, true);
});

test('audio della scheda mostra parlato ricevuto e doppiato anche riaprendo il pannello', async (t) => {
  const status = {
    active: true,
    mode: 'live',
    phase: 'playing',
    videoId,
    position: 2713,
    liveProgress: {
      stage: 'speaking',
      hasVoice: true,
      receivedSeconds: 24,
      voicedSeconds: 16,
      voicedChunks: 2,
      queuedClips: 1,
    },
  };
  const { nodes } = await popup(t, status);
  assert.equal(nodes['received-time'].textContent, '0:24');
  assert.equal(nodes['voiced-time'].textContent, '0:16');
  assert.equal(nodes['availability-title'].textContent, 'Voce in riproduzione');
  assert.equal(nodes['video-work'].hidden, true);
  assert.equal(nodes['startup-bar'].hidden, true);
  assert.equal(nodes['live-work'].hidden, false);
});

test('la lingua di ascolto controlla le voci e il sorgente resta automatico nei due percorsi', async (t) => {
  const french = resolveVoice('fr', 'Puck');
  const { nodes, buttonLabel, saved, messages } = await popup(t, { active: false, videoId }, french);
  assert.equal(nodes.language.value, 'fr');
  assert.equal(nodes.voice.value, french.voice);
  assert.match(buttonLabel.textContent, /francese/i);
  nodes.source.value = 'live';
  await nodes.action.trigger('click');
  for (const type of ['live:start', 'ui:start']) {
    const sent = messages.find((m) => m.type === type);
    assert.equal(sent.language, 'auto');
    assert.equal(sent.targetLanguage, 'fr');
    assert.equal(sent.voice, french.voice);
  }
  nodes.source.value = 'video';
  nodes.language.value = 'it';
  nodes.language.trigger('change');
  assert.equal(nodes.voice.value, 'Puck');
  assert.deepEqual(saved.at(-1), { targetLanguage: 'it', voice: 'Puck' });
  await nodes.action.trigger('click');
  const request = messages.filter((m) => m.type === 'ui:start').at(-1);
  assert.equal(request.mode, 'video');
  assert.equal(request.voice, 'Puck');
});

test('la raccolta live si riattiva su gesto dell’utente e solo con le stesse scelte', async (t) => {
  const recovery = { mode: 'live', sessionId: 'from-before', ...resolveVoice('it', 'Puck') };
  const { nodes, buttonLabel, tick, messages } = await popup(
    t,
    { videoId, active: false, recovery },
    resolveVoice('fr')
  );
  assert.equal(nodes.source.value, 'live');
  assert.equal(nodes.voice.value, 'Puck');
  assert.equal(buttonLabel.textContent, 'Riprendi doppiaggio');
  assert.match(nodes.notice.textContent, /Audio conservato/);
  assert.equal(
    messages.some((m) => m.type === 'live:start'),
    false
  );
  await nodes.action.trigger('click');
  assert.equal(messages.find((m) => m.type === 'live:start').recoveredSessionId, 'from-before');
  assert.equal(messages.find((m) => m.type === 'ui:start').recovering, true);

  nodes.language.value = 'fr';
  nodes.language.trigger('change');
  await tick();
  assert.equal(nodes.language.value, 'fr');
  assert.match(buttonLabel.textContent, /francese/);
  await nodes.action.trigger('click');
  assert.equal(messages.filter((m) => m.type === 'live:start').at(-1).recoveredSessionId, undefined);
  assert.equal(messages.filter((m) => m.type === 'ui:start').at(-1).recovering, undefined);
});

test('Charon maschile è la voce iniziale e il genere viene mostrato una sola volta', async (t) => {
  const { nodes } = await popup(t, { videoId, active: false });
  assert.equal(nodes.voice.value, 'Charon');
  assert.equal(nodes.voice.options.find((item) => item.value === 'Charon').textContent, 'Charon · maschile');
});

test('migra la voce Kokoro alla nuova predefinita mantenendo la lingua impostata', async (t) => {
  const { nodes, saved, buttonLabel } = await popup(
    t,
    { videoId, active: false },
    { targetLanguage: 'fr', voice: 'ff_siwis' }
  );
  assert.equal(nodes.voice.value, 'Charon');
  assert.equal(nodes.language.value, 'fr');
  assert.match(buttonLabel.textContent, /francese/);
  assert.deepEqual(saved.at(-1), { targetLanguage: 'fr', voice: 'Charon' });
});

test('il limite facoltativo consente zero e accetta la virgola, senza addebitare al cambio', async (t) => {
  const { nodes, messages, saved } = await popup(t, { videoId, active: false });
  const field = nodes['limit-usd'];
  assert.equal(field.value, '');
  await nodes.action.trigger('click');
  assert.equal(messages.find((m) => m.type === 'ui:start').limitUsd, null);
  for (const invalid of ['-2', '1e3', '0,1234567', 'uno']) {
    field.value = invalid;
    field.trigger('input');
    assert.equal(nodes.action.disabled, true);
    assert.equal(nodes['limit-error'].hidden, false);
  }
  field.value = '0';
  field.trigger('input');
  assert.equal(nodes.action.disabled, false);
  assert.equal(
    saved.some((entry) => Object.hasOwn(entry, 'limitUsd') || Object.hasOwn(entry, 'defaultLimitUsd')),
    false
  );
  nodes.source.value = 'live';
  await nodes.action.trigger('click');
  for (const kind of ['ui:start', 'live:start'])
    assert.equal(messages.filter((m) => m.type === kind).at(-1).limitUsd, 0);
  field.value = '0,0125';
  field.trigger('input');
  await nodes.action.trigger('click');
  assert.equal(messages.filter((m) => m.type === 'ui:start').at(-1).limitUsd, 0.0125);
  assert.equal(
    saved.some((entry) => Object.hasOwn(entry, 'limitUsd') || Object.hasOwn(entry, 'defaultLimitUsd')),
    false
  );
});

test('il totale distingue stime e richieste in corso e resta leggibile allo stop', async (t) => {
  const billing = {
    limitUsd: 0.02,
    confirmedUsd: 0.0004,
    estimatedUsd: 0.002,
    reservedUsd: 0.01,
    blocked: false,
  };
  const status = { videoId, active: true, mode: 'live', billing };
  const { nodes, tick } = await popup(t, status, { defaultLimitUsd: 1.01 });
  assert.equal(nodes['limit-usd'].value, '1,01');
  assert.equal(nodes.billing.hidden, false);
  assert.equal(nodes['billing-total'].textContent, '≈ 0,0024 USD');
  assert.equal(nodes['billing-confirmed'].textContent, '0,0004 USD');
  assert.equal(nodes['billing-estimated'].textContent, '0,002 USD');
  assert.equal(nodes['billing-reserved'].textContent, '0,01 USD');
  assert.equal(nodes['billing-limit'].textContent, '0,02 USD');
  status.active = false;
  Object.assign(billing, { reservedUsd: 0, blocked: true });
  await tick();
  assert.equal(nodes['billing-title'].textContent, 'Costo ultima sessione');
  assert.equal(nodes['billing-reserved-row'].hidden, true);
  assert.equal(nodes['billing-blocked'].hidden, false);
  delete status.billing;
  await tick();
  assert.equal(nodes.billing.hidden, true);
});

test('la ripresa tiene il limite già assegnato anche con una preferenza diversa', async (t) => {
  const recovery = {
    mode: 'live',
    sessionId: 'earlier',
    ...resolveVoice('it'),
    billing: { limitUsd: 0.1, confirmedUsd: 0.02, estimatedUsd: 0, reservedUsd: 0, blocked: false },
  };
  const { nodes, messages } = await popup(t, { videoId, active: false, recovery }, { limitUsd: 0.75 });
  assert.equal(nodes['limit-usd'].disabled, true);
  assert.equal(nodes['billing-limit'].textContent, '0,10 USD');
  await nodes.action.trigger('click');
  for (const kind of ['ui:start', 'live:start'])
    assert.equal(
      Object.hasOwn(
        messages.find((m) => m.type === kind),
        'limitUsd'
      ),
      false
    );
});

test('il popup riprende il limite predefinito, traduce la UI e invia soltanto l’override di sessione', async (t) => {
  const prefs = { uiLanguage: 'en', targetLanguage: 'it', voice: 'Charon', defaultLimitUsd: 1.04 };
  const { nodes, messages, saved, buttonLabel } = await popup(t, { videoId, active: false }, prefs);
  assert.equal(buttonLabel.textContent, 'Listen in Italian');
  assert.equal(nodes['limit-usd'].value, '1.04');
  assert.equal(nodes.voice.options.find((item) => item.value === 'Charon').textContent, 'Charon · male');
  nodes['limit-usd'].value = '0.16';
  nodes['limit-usd'].trigger('input');
  await nodes.action.trigger('click');
  assert.equal(messages.find((item) => item.type === 'ui:start').limitUsd, 0.16);
  assert.ok(
    saved.every((item) => !Object.hasOwn(item, 'defaultLimitUsd') && !Object.hasOwn(item, 'limitUsd'))
  );
});

test('la prima richiesta attende il tetto configurato anche se il lettore è già pronto', async (t) => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const read = async (keys) => (Array.isArray(keys) && keys.includes('defaultLimitUsd') ? pending : {});
  const { nodes, messages } = await popup(t, { videoId, active: false }, {}, read);
  assert.equal(nodes.action.disabled, true);
  await nodes.action.trigger('click');
  assert.ok(messages.every((m) => m.type !== 'ui:start'));
  release({ defaultLimitUsd: 0.01 });
  await flush();
  assert.equal(nodes['limit-usd'].value, '0,01');
  assert.equal(nodes.action.disabled, false);
});
test('una preferenza di spesa illeggibile richiede una scelta esplicita', async (t) => {
  const { nodes, messages } = await popup(t, { videoId, active: false }, { defaultLimitUsd: 'errato' });
  assert.equal(nodes.action.disabled, true);
  assert.match(nodes.notice.textContent, /limite predefinito/);
  nodes['limit-usd'].value = '0';
  nodes['limit-usd'].trigger('input');
  await nodes.action.trigger('click');
  assert.equal(messages.find((m) => m.type === 'ui:start').limitUsd, 0);
});

test('il pulsante ZIP usa il video attivo, la lingua e il limite anche senza una sessione di ascolto', async (t) => {
  const { nodes, messages } = await popup(t, {videoId, active:false}, {targetLanguage:'fr', defaultLimitUsd:0.1});
  assert.equal(nodes['export-action'].disabled,false);
  await nodes['export-action'].trigger('click');
  const sent = messages.find(message => message.type === 'export:go');
  assert.deepEqual(sent, {type:'export:go', tabId:tab.id, videoId, targetLanguage:'fr', voice:'Charon', limitUsd:0.1});
  assert.equal(messages.some(message => message.type === 'ui:start'),false);
});

test('a same-tab video change detected by the player refreshes the popup without starting a session', async t => {
  const status = { videoId, active: false };
  const { nodes, messages, tick } = await popup(t, status);
  const nextId = 'next0000001';
  const nextTab = { ...tab, url: 'https://www.youtube.com/watch?v=' + nextId + '&list=course' };
  chrome.tabs.query = async () => [nextTab];
  chrome.tabs.get = async () => nextTab;
  status.videoId = nextId;
  await tick();
  await flush();
  assert.equal(messages.some(m => m.type === 'ui:start'), false);
  await tick();
  await flush();
  assert.equal(nodes.action.disabled, false);
  await nodes.action.trigger('click');
  assert.equal(messages.find(m => m.type === 'ui:start')?.videoId, nextId);
});
