import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

function readOptional(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}
function readKey(path) {
  const content = readOptional(path);
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  for (const line of lines) {
    const m = /^(?:export\s+)?OPENROUTER_API_KEY\s*=\s*["']?([^\s"'#]+)["']?(?:\s*#.*)?$/i.exec(line);
    if (m) return m[1];
  }
  const keys = lines.join('\n').match(/sk-or-[A-Za-z0-9_-]{25,}/g);
  return keys?.length === 1 ? keys[0] : '';
}

export function credentialStore(directory, env = process.env) {
  const dest = join(directory, '.env.local');
  let key = readKey(dest) || env.OPENROUTER_API_KEY?.trim() || readKey(join(directory, '.env'));
  return {
    getKey: () => key,
    preview: () => (key ? (key.length >= 24 ? key.slice(0, 12) + '…' + key.slice(-4) : '…') : null),
    save(value) {
      const next = typeof value === 'string' ? value.trim() : '';
      if (!/^sk-or-[A-Za-z0-9_-]{25,250}$/.test(next))
        throw Object.assign(new Error('Inserisci una chiave OpenRouter valida che inizi con sk-or-.'), {
          status: 400,
        });
      const tmp = join(directory, '.env.local.' + randomUUID());
      try {
        const other = readOptional(dest)
          .split(/\r?\n/)
          .filter((line) => !/^\s*(?:export\s+)?OPENROUTER_API_KEY\s*=/i.test(line));
        if (other.at(-1) === '') other.pop();
        writeFileSync(tmp, [...other, `OPENROUTER_API_KEY=${next}`, ''].join('\n'), {
          mode: 0o600,
          flag: 'wx',
        });
        renameSync(tmp, dest);
        key = next;
      } catch {
        try {
          unlinkSync(tmp);
        } catch {}
        throw Object.assign(new Error('Impossibile salvare la chiave nella cartella del servizio.'), {
          status: 503,
        });
      }
    },
  };
}
