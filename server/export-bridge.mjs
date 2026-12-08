import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fail = (message, status = 503) => Object.assign(new Error(message), { status });
const installHelp =
  'Export service unavailable. Install requirements-export.txt in the companion export virtual environment.';

export function exportBridge(root, getKey) {
  const directory = join(root, '.traccia', 'exports');
  const grants = new Map();
  let child;
  let ready;

  function launch() {
    const envPython = join(
      root,
      '.traccia',
      'export-venv',
      ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'])
    );
    const python = process.env.TRACCIA_EXPORT_PYTHON || (existsSync(envPython) ? envPython : 'python3');
    const secret = randomBytes(32).toString('hex');
    const env = { ...process.env, TRACCIA_EXPORT_DIR: directory, TRACCIA_WORKER_TOKEN: secret };
    delete env.OPENROUTER_API_KEY;
    const worker = spawn(python, ['-B', '-m', 'export_service'], {
      cwd: root,
      env,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    child = worker;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(fail(installHelp));
        worker.kill();
      }, 15000);
      const lines = createInterface({ input: worker.stdout });
      const ended = () => {
        clearTimeout(timeout);
        if (worker === child) {
          ready = undefined;
          child = undefined;
        }
        reject(fail(installHelp));
      };
      worker.once('error', ended);
      worker.once('exit', ended);
      lines.once('line', (line) => {
        const port = Number(line);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          worker.kill();
          return;
        }
        clearTimeout(timeout);
        resolve({ base: 'http://127.0.0.1:' + port, secret });
      });
    });
  }

  async function rpc(op, body) {
    ready ??= launch();
    const { base, secret } = await ready;
    const headers = { 'Content-Type': 'application/json', 'X-Traccia-Worker': secret };
    if (op === 'start' || op === 'resume') headers['X-OpenRouter-Key'] = getKey() || '';
    const response = await fetch(base + '/' + op, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    }).catch(() => {
      throw fail('Export service disconnected. Reopen Traccia and resume.');
    });
    const data = await response.json();
    if (!response.ok) throw fail(data.error || 'Invalid export request.', response.status);
    return data;
  }

  return {
    async operation(op, body, port) {
      if (!['start', 'resume', 'status', 'ticket'].includes(op) || !uuid.test(body?.jobId))
        throw fail('Invalid export job.', 400);
      if (op !== 'ticket') return rpc(op, body);
      const job = await rpc('status', { jobId: body.jobId });
      if (job.state !== 'complete') throw fail('Export is not complete.', 409);
      const now = Date.now();
      for (const [token, grant] of grants) if (grant.until < now) grants.delete(token);
      const filename = 'youtube_video_' + job.targetLanguage + '.zip';
      const token = randomBytes(32).toString('hex');
      grants.set(token, {
        file: join(directory, body.jobId, 'export.zip'),
        filename,
        until: now + 15 * 60 * 1000,
      });
      return { url: 'http://127.0.0.1:' + port + '/export-download/' + token, filename };
    },
    async download(req, res) {
      const grant = grants.get(req.url.slice('/export-download/'.length));
      if (!grant || grant.until < Date.now()) throw fail('Download link expired.', 404);
      const fd = await open(grant.file, 'r').catch(() => {
        throw fail('Archive unavailable.', 404);
      });
      try {
        const { size } = await fd.stat();
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': size,
          'Content-Disposition': 'attachment; filename="' + grant.filename + '"',
          'Referrer-Policy': 'no-referrer',
        });
        await pipeline(fd.createReadStream({ autoClose: false }), res);
      } finally {
        await fd.close();
      }
    },
    async costs() {
      async function names(path) {
        try {
          return await readdir(path);
        } catch (error) {
          if (error.code === 'ENOENT') return [];
          throw error;
        }
      }
      const snapshots = join(directory, '.usage');
      const [jobs, saved] = await Promise.all([names(directory), names(snapshots)]);
      const ids = new Set(
        [...jobs, ...saved.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5))].filter((n) =>
          uuid.test(n)
        )
      );
      const totals = {};
      for (const id of ids) {
        let data;
        // The live ledger is authoritative. The daily snapshot survives media cleanup.
        for (const path of [join(directory, id, 'billing.json'), join(snapshots, id + '.json')]) {
          try {
            data = JSON.parse(await readFile(path, 'utf8'));
            break;
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
        if (!data) continue;
        for (const [day, pair] of Object.entries(data.days || {})) {
          if (
            !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
            ![pair.confirmedUsd, pair.estimatedUsd].every((v) => Number.isFinite(v) && v >= 0)
          )
            throw fail('Export cost history is unreadable.');
          const sum = (totals[day] ??= [0, 0]);
          sum[0] += Math.round(pair.confirmedUsd * 1e9);
          sum[1] += Math.round(pair.estimatedUsd * 1e9);
        }
      }
      return totals;
    },
    close() {
      child?.kill('SIGKILL');
      grants.clear();
    },
  };
}
