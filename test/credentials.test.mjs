import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialStore } from '../server/credentials.mjs';
import { localServer } from '../server/http.mjs';

const sample = (suffix) => ['sk', 'or', 'v1', suffix.repeat(30)].join('-');
test('la chiave delle impostazioni è atomica, privata, persistente e conserva gli altri parametri', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'traccia-key-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = sample('a'),
    next = sample('b');
  writeFileSync(join(dir, '.env'), `OPENROUTER_API_KEY=${old}\n`);
  writeFileSync(join(dir, '.env.local'), '# configurazione personale\nOTHER=1\n');
  const store = credentialStore(dir, {});
  assert.equal(store.getKey(), old);
  assert.equal(store.preview(), old.slice(0, 12) + '…' + old.slice(-4));
  assert.throws(() => store.save('token non valido'), { status: 400 });
  assert.equal(store.getKey(), old);
  store.save(next);
  assert.equal(store.getKey(), next);
  assert.equal(credentialStore(dir, {}).getKey(), next);
  assert.equal(statSync(join(dir, '.env.local')).mode & 0o777, 0o600);
  assert.match(readFileSync(join(dir, '.env.local'), 'utf8'), /^OTHER=1$/m);
  store.save(old);
  assert.equal(readFileSync(join(dir, '.env.local'), 'utf8').includes(next), false);
});
test('il pannello può configurare il servizio senza una precedente chiave e senza riceverla in risposta', async (t) => {
  let key = '';
  const app = localServer({
    provider: {},
    configured: () => Boolean(key),
    keyPreview: () => (key ? key.slice(0, 12) + '…' + key.slice(-4) : null),
    saveKey: (v) => {
      key = v;
    },
  });
  await new Promise((ok, no) => app.once('error', no).listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((r) => app.close(r)));
  const base = `http://127.0.0.1:${app.address().port}/api/`;
  const origin = 'chrome-extension://gahhbcbejpbogdaifknbgnbimapohmmb';
  const post = (path, body, headers = {}) =>
    fetch(base + path, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const init = await (await post('connect', {})).json();
  assert.equal(init.configured, false);
  const body = { apiKey: sample('c') },
    auth = { Authorization: 'Bearer ' + init.token };
  assert.equal((await post('settings/key', body)).status, 401);
  assert.equal(
    (await post('settings/key', body, { ...auth, Origin: 'https://www.youtube.com' })).status,
    403
  );
  const saved = await post('settings/key', body, auth);
  assert.equal(saved.status, 200);
  const masked = { configured: true, keyPreview: body.apiKey.slice(0, 12) + '…' + body.apiKey.slice(-4) };
  assert.deepEqual(await saved.json(), masked);
  assert.equal((await post('settings/status', {})).status, 401);
  assert.deepEqual(await (await post('settings/status', {}, auth)).json(), masked);
  assert.equal(key, body.apiKey);
  assert.equal((await (await post('connect', {})).json()).configured, true);
});
