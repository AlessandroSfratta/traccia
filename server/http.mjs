import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { DubbingSessions } from './sessions.mjs';

const extensionOrigins = new Set([
  'chrome-extension://ngpgkjgiehefmjeppndpncpikhhimmdd', // Chrome Web Store item
  'chrome-extension://gahhbcbejpbogdaifknbgnbimapohmmb', // Unpacked development build
]);
const operations = new Set([
  'start',
  'poll',
  'audio',
  'live',
  'openLive',
  'detach',
  'restore',
  'takeLive',
  'touch',
  'stop',
]);
const httpError = (message, status) => Object.assign(new Error(message), { status });
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 3_000_000) throw httpError('Richiesta troppo grande.', 413);
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw httpError('JSON non valido.', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw httpError('Corpo della richiesta non valido.', 400);
  return body;
}
export function localServer({ provider, configured, saveKey, keyPreview = () => null, history, keyUsage, exports }) {
  const isConfigured = () => (typeof configured === 'function' ? configured() : Boolean(configured));
  const sessions = new DubbingSessions(
    provider,
    Date.now,
    history ? (_, change) => history.record(change) : undefined
  );
  const token = randomBytes(32).toString('hex');
  const timer = setInterval(() => sessions.expire(), 15_000).unref();
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const reply = (status, data) => {
      if (!res.destroyed) {
        res.statusCode = status;
        res.end(JSON.stringify(data));
      }
    };
    try {
      if (req.headers.host !== `127.0.0.1:${server.address().port}`)
        throw httpError('Host non consentito.', 403);
      if (req.method === 'GET' && req.url === '/health' && !req.headers.origin)
        return reply(200, { service: 'Traccia', configured: isConfigured() });
      if (req.method === 'GET' && req.url.startsWith('/export-download/') && exports)
        return await exports.download(req, res);
      const requestOrigin = req.headers.origin;
      if (!extensionOrigins.has(requestOrigin))
        throw httpError('Richiesta riservata all’estensione Traccia.', 403);
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
        res.writeHead(204);
        return res.end();
      }
      if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json'))
        throw httpError('Serve una richiesta JSON tramite POST.', 405);
      if (req.url === '/api/connect') return reply(200, { token, configured: isConfigured() });
      if (req.headers.authorization !== `Bearer ${token}`)
        throw httpError('Riconnetti l’estensione al servizio locale.', 401);
      if (req.url === '/api/reports/key' && keyUsage) return reply(200, await keyUsage());
      if (req.url === '/api/reports/usage' && history) return reply(200, history.report(await exports?.costs()));
      if (req.url === '/api/settings/status')
        return reply(200, { configured: isConfigured(), keyPreview: keyPreview() });
      if (req.url === '/api/settings/key' && saveKey) {
        const body = await readJson(req);
        saveKey(body.apiKey);
        return reply(200, { configured: isConfigured(), keyPreview: keyPreview() });
      }
      if (req.url.startsWith('/api/export/') && exports)
        return reply(200, await exports.operation(req.url.slice('/api/export/'.length), await readJson(req), server.address().port));
      const op = req.url?.slice('/api/'.length);
      if (!req.url?.startsWith('/api/') || !operations.has(op))
        throw httpError('Operazione sconosciuta.', 404);
      if (!isConfigured())
        throw httpError('Inserisci la chiave OpenRouter nelle Impostazioni di Traccia.', 503);
      const body = await readJson(req);
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      const data = await sessions.handle(op, body, controller.signal);
      reply(200, data);
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      const code =
        Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
      reply(code, { error: code === 500 ? 'Errore nel servizio locale.' : error.message });
    }
  });
  server.on('close', () => {
    clearInterval(timer);
    exports?.close();
    for (const id of sessions.items.keys()) sessions.stop(id);
  });
  return server;
}
