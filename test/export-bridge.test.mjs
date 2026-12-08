import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { localServer } from '../server/http.mjs';
import { exportBridge } from '../server/export-bridge.mjs';
import { UsageHistory } from '../server/usage-history.mjs';

test('archives need an extension-issued grant, and repeated cost reports cannot count an export twice', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'traccia-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // This worker only supplies the internal status endpoint. The public HTTP server, access
  // checks, ZIP byte stream, and usage aggregation are the production implementations.
  await writeFile(
    join(root, 'export_service.py'),
    `
import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer
class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers['content-length'])))
        ok=self.path=='/status' and self.headers.get('x-traccia-worker')==os.environ['TRACCIA_WORKER_TOKEN']
        self.send_response(200 if ok else 403);self.end_headers()
        self.wfile.write(json.dumps({'jobId':body['jobId'],'state':'complete','targetLanguage':'it'}).encode())
    def log_message(self,*args): pass
server=HTTPServer(('127.0.0.1',0),Handler)
print(server.server_port,flush=True)
server.serve_forever()
`
  );
  const jobId = randomUUID();
  const directory = join(root, '.traccia', 'exports', jobId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'export.zip'), 'ZIP fixture bytes');
  const history = new UsageHistory(join(root, 'usage'));
  const day = history.day(Date.now());
  await writeFile(
    join(directory, 'billing.json'),
    JSON.stringify({ days: { [day]: { confirmedUsd: 0.03, estimatedUsd: 0.01 } } })
  );
  const server = localServer({
    provider: {},
    configured: () => true,
    history,
    exports: exportBridge(root, () => 'test'),
  });
  await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const origin = 'chrome-extension://gahhbcbejpbogdaifknbgnbimapohmmb';
  const post = (path, body, headers) =>
    fetch(base + '/api/' + path, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  assert.equal((await post('export/ticket', { jobId })).status, 401);
  assert.equal((await post('connect', {}, { Origin: 'https://www.youtube.com' })).status, 403);
  const { token } = await (await post('connect', {})).json();
  const auth = { Authorization: 'Bearer ' + token };
  assert.equal((await post('export/ticket', { jobId: '../secret' }, auth)).status, 400);
  const response = await post('export/ticket', { jobId }, auth);
  assert.equal(response.status, 200);
  const ticket = await response.json();
  assert.equal(ticket.filename, 'youtube_video_it.zip');
  assert.equal((await fetch(base + '/export-download/' + jobId)).status, 404);
  const archive = await fetch(ticket.url);
  assert.equal(archive.headers.get('content-type'), 'application/zip');
  assert.equal(await archive.text(), 'ZIP fixture bytes');
  const saved = join(root, '.traccia', 'exports', '.usage');
  await mkdir(saved);
  await writeFile(
    join(saved, jobId + '.json'),
    JSON.stringify({ days: { [day]: { confirmedUsd: 0.03, estimatedUsd: 0.01 } } })
  );
  for (let i = 0; i < 2; i++) {
    if (i === 1) await rm(directory, { recursive: true });
    const report = await (await post('reports/usage', {}, auth)).json();
    assert.equal(report.today.totalUsd, 0.04);
    assert.equal(report.allTime.confirmedUsd, 0.03);
  }
});
