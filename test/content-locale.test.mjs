import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { statusMessages } from '../extension/status-messages.js';

const source = await readFile(new URL('../extension/content-strings.js', import.meta.url), 'utf8');
test('la voce e la barra sul player seguono le impostazioni anche prima della lettura iniziale', async () => {
  let done, updated;
  const context = {
    chrome: {
      storage: {
        local: {
          get: () =>
            new Promise((resolve) => {
              done = resolve;
            }),
        },
        onChanged: {
          addListener: (fn) => {
            updated = fn;
          },
        },
      },
    },
  };
  runInNewContext(source, context);
  const button = {},
    canvas = {
      setAttribute(name, value) {
        this[name] = value;
      },
    };
  context.tracciaContentLocale.bind(button, 'activate');
  context.tracciaContentLocale.bind(canvas, 'legend');
  assert.equal(button.textContent, 'Attiva la voce');
  updated({ uiLanguage: { newValue: 'fr' } }, 'local');
  assert.equal(button.textContent, 'Activer la voix');
  assert.match(canvas['aria-label'], /vert clair/);
  done({ uiLanguage: 'it' });
  await new Promise((r) => setImmediate(r));
  assert.equal(button.textContent, 'Activer la voix');
  updated({ uiLanguage: { newValue: 'ja' } }, 'local');
  assert.match(button.textContent, /音声/);
  updated({ uiLanguage: { newValue: 'unspecified' } }, 'local');
  assert.equal(button.textContent, 'Attiva la voce');
});
test('le traduzioni di stato coprono gli stati e gli errori in tutte le lingue di interfaccia', () => {
  for (const key of [
    'Preparo il copione…',
    'Sintesi vocale',
    'Credito OpenRouter insufficiente.',
    'Lo storico dei consumi non è disponibile.',
    'Limite di spesa della sessione: il credito residuo non copre la prossima richiesta.',
  ])
    assert.ok(Object.hasOwn(statusMessages, key), key);
  for (const [key, translations] of Object.entries(statusMessages)) {
    assert.equal(translations.length, 7, key);
    assert.ok(
      translations.every((s) => typeof s === 'string' && s.trim()),
      key
    );
  }
});
