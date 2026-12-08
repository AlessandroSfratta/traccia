import { exportBridge } from './export-bridge.mjs';
import { readKeyUsage } from './key-usage.mjs';
import { UsageHistory } from './usage-history.mjs';
import { fileURLToPath } from 'node:url';
import { credentialStore } from './credentials.mjs';
import { createProvider } from './providers.mjs';
import { localServer } from './http.mjs';
const credentials = credentialStore(fileURLToPath(new URL('../', import.meta.url)));
const server = localServer({
  exports: exportBridge(fileURLToPath(new URL('../', import.meta.url)), credentials.getKey),
  provider: createProvider({ apiKey: credentials.getKey }),
  configured: () => Boolean(credentials.getKey()),
  saveKey: credentials.save,
  keyPreview: credentials.preview,
  keyUsage: () => readKeyUsage(credentials.getKey()),
  history: new UsageHistory(fileURLToPath(new URL('../.traccia/', import.meta.url))),
});
server.on('error', (error) => {
  console.error(
    error.code === 'EADDRINUSE'
      ? 'La porta 43187 è già in uso. Verifica se Traccia è già avviato.'
      : `Avvio non riuscito (${error.code || 'errore'}).`
  );
  process.exitCode = 1;
});
server.listen(43187, '127.0.0.1', () =>
  console.log(
    `Traccia su http://127.0.0.1:43187 · ${
      credentials.getKey() ? 'chiave configurata' : 'apri Impostazioni in Traccia per inserire la chiave'
    }`
  )
);
