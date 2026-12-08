import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../extension/settings.html', import.meta.url), 'utf8');
async function settings(t, responder, preferences = {}, storage = {}) {
  const nodes = Object.fromEntries(
    [...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [
      id,
      {
        value: '',
        textContent: '',
        dataset: {},
        listeners: {},
        options: [],
        focus() {
          globalThis.document.activeElement = this;
        },
        append(value) {
          this.options.push(value);
        },
        setAttribute(name, value) {
          this[name] = value;
        },
        addEventListener(name, fn) {
          this.listeners[name] = fn;
        },
      },
    ])
  );
  const sent = [];
  globalThis.document = {
    querySelectorAll: () => [],
    documentElement: { lang: 'it' },
    createElement: () => ({}),
    getElementById: (id) => nodes[id],
  };
  globalThis.window = { addEventListener() {} };
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({ ...preferences }),
        set: async (fields) => Object.assign(preferences, fields),
        ...storage,
      },
    },
    runtime: {
      sendMessage: async (msg) => {
        sent.push(msg);
        return responder(msg);
      },
    },
  };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.chrome;
    delete globalThis.window;
  });
  await import('../extension/settings.js?case=' + encodeURIComponent(t.name));
  await new Promise((resolve) => setImmediate(resolve));
  return { nodes, sent };
}

test('le impostazioni mostrano solo l’anteprima mascherata e la aggiornano dopo la sostituzione', async (t) => {
  const oldPreview = 'sk-or-v1-old…1234';
  const newPreview = 'sk-or-v1-new…5678';
  const { nodes, sent } = await settings(t, ({ type }) => ({
    ok: true,
    data: { configured: true, keyPreview: type === 'settings:status' ? oldPreview : newPreview },
  }));
  const field = html.match(/<input\b[^>]*\bid="api-key"[^>]*>/)?.[0] || '';
  assert.match(field, /type="password"/);
  assert.match(field, /autocomplete="off"/);
  assert.equal(nodes['key-state'].textContent, 'Chiave configurata');
  assert.equal(nodes['api-key'].value, '');
  assert.equal(nodes['save-key'].disabled, true);
  assert.equal(nodes['key-preview-row'].hidden, false);
  assert.equal(nodes['key-preview'].textContent, oldPreview);
  assert.deepEqual(sent, [{ type: 'settings:status' }]);
  assert.equal(nodes['key-form'].hidden, true);
  assert.equal(nodes['edit-key'].hidden, false);
  nodes['edit-key'].listeners.click();
  assert.equal(nodes['key-form'].hidden, false);
  assert.equal(nodes['cancel-key'].hidden, false);
  assert.equal(document.activeElement, nodes['api-key']);
  nodes['api-key'].value = 'discarded-draft';
  nodes['api-key'].listeners.input();
  nodes['cancel-key'].listeners.click();
  assert.equal(nodes['key-form'].hidden, true);
  assert.equal(nodes['api-key'].value, '');
  assert.equal(document.activeElement, nodes['edit-key']);
  assert.equal(sent.length, 1);
  nodes['edit-key'].listeners.click();
  const demoKey = 'fixture-only';
  nodes['api-key'].value = demoKey;
  nodes['api-key'].listeners.input();
  assert.equal(nodes['save-key'].disabled, false);
  await nodes['key-form'].listeners.submit({ preventDefault() {} });
  assert.deepEqual(sent.at(-1), { type: 'settings:save-key', apiKey: demoKey });
  assert.equal(nodes['api-key'].value, '');
  assert.equal(nodes['save-key'].disabled, true);
  assert.equal(nodes['key-preview'].textContent, newPreview);
  assert.equal(nodes['key-form'].hidden, true);
  assert.equal(document.activeElement, nodes['edit-key']);
});
test('il servizio offline blocca il salvataggio; dopo il ricollegamento un errore non espone la chiave inviata', async (t) => {
  let online = false;
  const { nodes, sent } = await settings(t, (msg) =>
    online
      ? msg.type === 'settings:status'
        ? { ok: true, data: { configured: true, keyPreview: 'sk-or-v1-old…1234' } }
        : { ok: false, error: 'errore contenente ' + msg.apiKey }
      : { ok: false }
  );
  assert.equal(nodes['key-state'].textContent, 'Servizio offline');
  assert.match(nodes.feedback.textContent, /npm start/);
  assert.equal(nodes['api-key'].disabled, true);
  assert.equal(nodes['save-key'].disabled, true);
  await nodes['key-form'].listeners.submit({ preventDefault() {} });
  assert.equal(sent.length, 1);
  online = true;
  nodes.retry.focus();
  await nodes.retry.listeners.click();
  assert.equal(nodes['key-preview'].textContent, 'sk-or-v1-old…1234');
  assert.equal(document.activeElement, nodes['edit-key']);
  nodes['edit-key'].listeners.click();
  nodes['api-key'].value = 'fixture-only';
  nodes['api-key'].listeners.input();
  assert.equal(nodes['save-key'].disabled, false);
  await nodes['key-form'].listeners.submit({ preventDefault() {} });
  assert.match(nodes.feedback.textContent, /Salvataggio non riuscito/);
  assert.doesNotMatch(nodes.feedback.textContent, /fixture-only/);
  assert.equal(nodes['key-preview'].textContent, '');
  assert.equal(nodes['key-preview-row'].hidden, true);
});

test('il pannello scarta qualsiasi anteprima priva della maschera prevista', async (t) => {
  const { nodes } = await settings(t, () => ({
    ok: true,
    data: { configured: true, keyPreview: 'unmasked-fixture' },
  }));
  assert.equal(nodes['key-preview'].textContent, '');
  assert.equal(nodes['key-preview-row'].hidden, true);
  assert.equal(nodes['api-key'].value, '');
});

test('il link di supporto ha etichetta inglese e usa il logo incorporato nel pacchetto', async () => {
  const link = html.match(/<a class="coffee"[^>]*>[\s\S]*?<\/a>/)?.[0];
  assert.ok(link);
  assert.match(link, /lang="en"/);
  assert.match(link, /href="https:\/\/buymeacoffee\.com\/alessandrosfratta"/);
  assert.match(link, /Buy Me a Coffee/);
  assert.match(link, /src="icons\/buy-me-a-coffee\.svg"/);
  const graphic = await readFile(new URL('../extension/icons/buy-me-a-coffee.svg', import.meta.url), 'utf8');
  assert.match(graphic, /<svg[\s>]/);
  assert.doesNotMatch(graphic, /<script\b|\bhref\s*=/i);
});

test('nelle impostazioni si salvano lingua UI e budget predefinito indipendenti dalla lingua di ascolto', async (t) => {
  const preferences = { targetLanguage: 'it', limitUsd: 0.03 };
  const { nodes } = await settings(
    t,
    () => ({ ok: true, data: { configured: false, keyPreview: null } }),
    preferences
  );
  assert.equal(nodes['ui-language'].options.length, 8);
  assert.equal(nodes['default-limit'].value, '0,03');
  assert.equal(preferences.defaultLimitUsd, 0.03);
  nodes['ui-language'].value = 'en';
  await nodes['ui-language'].listeners.change();
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(preferences.targetLanguage, 'it');
  assert.equal(preferences.uiLanguage, 'en');
  assert.equal(nodes['save-key'].textContent, 'Save key');
  assert.equal(nodes['language-feedback'].textContent, 'Language saved.');
  assert.equal(nodes['limit-feedback'].textContent, '');
  assert.equal(nodes['save-limit'].disabled, true);
  nodes['default-limit'].value = '0';
  nodes['default-limit'].listeners.input();
  assert.equal(nodes['save-limit'].disabled, false);
  await nodes['default-budget'].listeners.submit({ preventDefault() {} });
  assert.equal(preferences.defaultLimitUsd, 0);
  assert.equal(nodes['limit-feedback'].textContent, 'Default limit saved.');
  nodes['default-limit'].value = '-1';
  nodes['default-limit'].listeners.input();
  await nodes['default-budget'].listeners.submit({ preventDefault() {} });
  assert.equal(preferences.defaultLimitUsd, 0);
  assert.equal(nodes['default-limit']['aria-invalid'], 'true');
});

test('la prima chiave si può salvare direttamente; il campo si svuota e passa alla vista mascherata', async (t) => {
  const { nodes, sent } = await settings(t, (msg) => ({
    ok: true,
    data:
      msg.type === 'settings:status'
        ? { configured: false }
        : { configured: true, keyPreview: 'sk-or-v1-new…5678' },
  }));
  assert.equal(nodes['key-form'].hidden, false);
  assert.equal(nodes['edit-key'].hidden, true);
  assert.equal(nodes['cancel-key'].hidden, true);
  nodes['api-key'].value = 'fixture-only';
  nodes['api-key'].listeners.input();
  await nodes['key-form'].listeners.submit({ preventDefault() {} });
  assert.equal(sent.length, 2);
  assert.equal(nodes['key-form'].hidden, true);
  assert.equal(nodes['api-key'].value, '');
  assert.equal(document.activeElement, nodes['edit-key']);
});

test('lettura e salvataggio asincroni del limite preservano la bozza e distinguono zero e vuoto', async (t) => {
  let finishRead, finishSave;
  const writes = [];
  const { nodes } = await settings(
    t,
    () => ({ ok: true, data: { configured: false } }),
    {},
    {
      get: (key) =>
        key === 'uiLanguage'
          ? Promise.resolve({ uiLanguage: 'it' })
          : new Promise((resolve) => {
              finishRead = resolve;
            }),
      set: (fields) => {
        writes.push(fields);
        return new Promise((resolve) => {
          finishSave = resolve;
        });
      },
    }
  );
  const field = nodes['default-limit'];
  const button = nodes['save-limit'];
  const submit = () => nodes['default-budget'].listeners.submit({ preventDefault() {} });
  field.value = '0';
  field.listeners.input();
  assert.equal(button.disabled, true);
  await submit();
  assert.deepEqual(writes, []);
  finishRead({ defaultLimitUsd: 1 });
  await new Promise((r) => setImmediate(r));
  assert.equal(field.value, '0');
  assert.equal(button.disabled, false);
  const saving = submit();
  assert.equal(button.disabled, true);
  assert.equal(field.disabled, true);
  await submit();
  assert.equal(writes.length, 1);
  finishSave();
  await saving;
  assert.equal(field.disabled, false);
  assert.equal(button.disabled, true);
  field.value = '';
  field.listeners.input();
  assert.equal(button.disabled, false);
  const clearing = submit();
  finishSave();
  await clearing;
  assert.equal(writes[1].defaultLimitUsd, null);
});

test('l’errore di salvataggio della lingua è accanto al selettore e conserva la bozza del limite', async (t) => {
  const { nodes } = await settings(
    t,
    () => ({ ok: true, data: { configured: false } }),
    { uiLanguage: 'it', defaultLimitUsd: 1 },
    {
      set: async (fields) => {
        if (fields.uiLanguage) throw new Error('Failed to store');
      },
    }
  );
  nodes['default-limit'].value = '2,50';
  nodes['default-limit'].listeners.input();
  nodes['ui-language'].value = 'de';
  await nodes['ui-language'].listeners.change();
  assert.equal(nodes['ui-language'].value, 'it');
  assert.equal(nodes['language-feedback'].dataset.kind, 'error');
  assert.equal(nodes['limit-feedback'].textContent, '');
  assert.equal(nodes['default-limit'].value, '2,50');
  assert.equal(nodes['save-limit'].disabled, false);
});

test('le preferenze ZIP salvano i quattro modelli OpenRouter separatamente dalla chiave',async (t) => {
  const saved = {};
  const {nodes, sent} = await settings(t, () => ({ok:true,data:{configured:true,keyPreview:null}}), saved);
  assert.equal(nodes['model-enhancement'].value,'openai/gpt-5.4-mini');
  assert.equal(nodes['model-tts'].value,'google/gemini-3.8-flash-lite-tts');
  nodes['model-translation'].value='qwen/example';
  nodes['export-preferences'].listeners.input();
  await nodes['export-preferences'].listeners.submit({preventDefault(){}});
  assert.deepEqual(saved.exportPreferences,{
    ttsBackend:'openrouter', voiceConfigVersion:1, contextualTextDefaults:true,
    models:{enhancement:'openai/gpt-5.4-mini',translation:'qwen/example',validation:'openai/gpt-5.4-mini',tts:'google/gemini-3.8-flash-lite-tts'},
  });
  assert.deepEqual(sent,[{type:'settings:status'}]);
  nodes['model-translation'].value='bad';
  await nodes['export-preferences'].listeners.submit({preventDefault(){}});
  assert.match(nodes['export-feedback'].textContent,/autore\/modello/);
  assert.equal(saved.exportPreferences.models.translation,'qwen/example');
});
