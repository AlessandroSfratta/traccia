import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../extension/report.html', import.meta.url), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));
function node() {
  const listeners = new Map();
  return {
    dataset: {},
    textContent: '',
    children: [],
    append(child) {
      this.children.push(child);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    addEventListener(name, fn) {
      listeners.set(name, fn);
    },
    invoke(name) {
      return listeners.get(name)?.();
    },
  };
}
const summary = (confirmedUsd, estimatedUsd) => ({
  confirmedUsd,
  estimatedUsd,
  totalUsd: confirmedUsd + estimatedUsd,
});
const usage = {
  today: summary(0.001234, 0.008),
  week: summary(0.99, 0.02),
  allTime: summary(3, 0.03),
  weeks: [{ start: '2026-11-30', end: '2026-12-06', ...summary(0.99, 0.02) }],
  timeZone: 'Europe/Rome',
  trackingSince: Date.UTC(2026, 11, 1),
};
async function page(t, respond, locale = 'it') {
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, node()]));
  const calls = [];
  let tick, changed;
  t.mock.method(globalThis, 'setInterval', (callback) => {
    tick = callback;
    return 1;
  });
  globalThis.document = Object.assign(node(), {
    hidden: false,
    documentElement: { lang: 'it' },
    createElement: node,
    getElementById: (id) => nodes[id],
    querySelectorAll: () => [],
  });
  globalThis.chrome = {
    runtime: {
      sendMessage: async (msg) => {
        calls.push(msg.type);
        return respond(msg.type);
      },
    },
    storage: {
      local: { get: async () => ({ uiLanguage: locale }) },
      onChanged: {
        addListener: (fn) => {
          changed = fn;
        },
      },
    },
  };
  t.after(() => {
    delete globalThis.chrome;
    delete globalThis.document;
  });
  await import('../extension/report.js?case=' + encodeURIComponent(t.name));
  await flush();
  return {
    nodes,
    calls,
    tick: async () => {
      tick();
      await flush();
    },
    locale: (code) => changed({ uiLanguage: { newValue: code } }, 'local'),
  };
}

test('la chiave viene interrogata solo al clic e i suoi totali UTC rimangono separati dallo storico del Mac', async (t) => {
  const globalTotals = { todayUsd: 10.12345, weekUsd: 20.9, allTimeUsd: 305.88 };
  const { nodes, calls, tick, locale } = await page(t, (type) => ({
    ok: true,
    data: type === 'reports:usage' ? usage : globalTotals,
  }));
  assert.deepEqual(calls, ['reports:usage']);
  assert.equal(nodes['key-summary'].hidden, true);
  await tick();
  document.invoke('visibilitychange');
  await flush();
  assert.ok(calls.every((type) => type === 'reports:usage'));
  const localToday = nodes['today-total'].textContent;
  await nodes['load-key-usage'].invoke('click');
  assert.equal(nodes['key-summary'].hidden, false);
  assert.equal(nodes['today-total'].textContent, localToday);
  const currency = (n, language) =>
    new Intl.NumberFormat(language, {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
    }).format(n);
  assert.equal(nodes['key-today'].textContent, currency(globalTotals.todayUsd, 'it'));
  assert.equal(localToday, currency(usage.today.totalUsd, 'it'));
  assert.equal(nodes['weeks'].children.length, 1);
  locale('en');
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(document.title, 'Usage report · Traccia');
  assert.equal(nodes['today-total'].textContent, currency(usage.today.totalUsd, 'en'));
  assert.equal(nodes['key-today'].textContent, currency(globalTotals.todayUsd, 'en'));
  assert.match(nodes['today-details'].textContent, /Confirmed .*Estimated /);
  await tick();
  assert.equal(calls.filter((type) => type === 'reports:key').length, 1);
});
test('servizio offline, richiesta della chiave fallita e riapertura mantengono coerenti i due stati', async (t) => {
  let available = false,
    keyOk = false;
  const { nodes, tick } = await page(t, (type) =>
    type === 'reports:usage'
      ? available
        ? { ok: true, data: usage }
        : { ok: false }
      : keyOk
      ? { ok: true, data: { todayUsd: 0, weekUsd: 0, allTimeUsd: 0 } }
      : { ok: false }
  );
  assert.equal(nodes['report-data'].hidden, true);
  assert.equal(nodes['report-status'].hidden, false);
  assert.match(nodes['report-status'].textContent, /servizio locale/);
  await nodes['load-key-usage'].invoke('click');
  assert.equal(nodes['load-key-usage'].disabled, false);
  assert.equal(nodes['key-summary'].hidden, true);
  assert.match(nodes['key-status'].textContent, /non disponibili/);
  available = true;
  await tick();
  assert.equal(nodes['report-status'].hidden, true);
  assert.equal(nodes['report-data'].hidden, false);
  keyOk = true;
  await nodes['load-key-usage'].invoke('click');
  assert.equal(nodes['key-status'].hidden, true);
  available = false;
  await tick();
  assert.equal(nodes['report-status'].hidden, false);
  assert.equal(nodes['report-data'].hidden, false);
  assert.equal(nodes['key-summary'].hidden, false);
  keyOk = false;
  await nodes['load-key-usage'].invoke('click');
  assert.equal(nodes['key-summary'].hidden, true);
});
test('pannello e impostazioni aprono lo stesso report locale con etichetta traducibile', async () => {
  for (const name of ['popup', 'settings']) {
    const source = await readFile(new URL(`../extension/${name}.html`, import.meta.url), 'utf8');
    assert.match(source, /<a\b[^>]*\bhref="report\.html"[^>]*data-i18n[^>]*>Report consumi<\/a>/);
  }
});
