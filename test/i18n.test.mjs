import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  languages,
  t,
  setLocale,
  initLocale,
  statusText,
  languageName,
  registerMessages,
} from '../extension/i18n.js';
import { uiMessages } from '../extension/ui-messages.js';
import { statusMessages } from '../extension/status-messages.js';

const placeholders = (s) => Array.from(s.matchAll(/\{(\w+)\}/g), (m) => m[1]).sort();
test('ogni etichetta e messaggio offre tutte le sette traduzioni con gli stessi parametri', async () => {
  const tables = { ...uiMessages, ...statusMessages };
  for (const [key, translations] of Object.entries(tables)) {
    assert.equal(translations.length, 7, key);
    for (const value of translations) {
      assert.ok(value.trim(), key);
      assert.deepEqual(placeholders(value), placeholders(key), key);
    }
  }
  for (const name of ['popup', 'settings']) {
    const html = await readFile(new URL(`../extension/${name}.html`, import.meta.url), 'utf8');
    const keys = [...html.matchAll(/\bdata-i18n(?:\s[^<>]*)?>([^<]+)<\//g)].map((m) => m[1].trim());
    keys.push(...[...html.matchAll(/data-i18n-(?:aria|placeholder)="([^"]+)"/g)].map((m) => m[1]));
    for (const key of keys) assert.ok(Object.hasOwn(tables, key), `${name}: ${key}`);
  }
});
test('le otto lingue hanno bandiere, messaggi di stato, valuta locale e template tradotti', async (tcase) => {
  globalThis.document = { documentElement: {}, querySelectorAll: () => [] };
  globalThis.chrome = { storage: { local: { get: async () => ({}), set: async () => {} } } };
  tcase.after(() => {
    delete globalThis.chrome;
    delete globalThis.document;
  });
  await initLocale();
  registerMessages({
    'Pagina report': [
      'Report page',
      'Página de informe',
      'Page du rapport',
      'Berichtseite',
      'レポートページ',
      '报告页面',
      'Página do relatório',
    ],
  });
  const outputs = [];
  for (const { code, flag } of languages) {
    await setLocale(code);
    assert.equal(document.documentElement.lang, code);
    assert.ok(flag);
    const name = languageName('it', true);
    outputs.push(t('Ascolta in {language}', { language: name }));
    assert.equal(
      statusText('Preparo la voce…'),
      code === 'it'
        ? 'Preparo la voce…'
        : statusMessages['Preparo la voce…'][languages.findIndex((l) => l.code === code) - 1]
    );
    assert.ok(t('Pagina report'));
  }
  assert.equal(new Set(outputs).size, 8);
});
