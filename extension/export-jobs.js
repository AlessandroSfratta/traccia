import { storedExportConfig } from './export-config.js';
import { resolveVoice } from './voices.js';

const prefix = 'traccia:export:';
const ticketOrigin = 'http://127.0.0.1:43187';
const finished = new Set(['failed', 'interrupted']);
const deliverable = new Set(['complete', 'interrupted', 'error']);

// Each durable record is also its alarm name. A suspended worker can pick up
// the same paid job and any download Chrome accepted before it suspended.
export function createExportJobs(chrome, api) {
  const pending = new Map();

  function ordered(key, run) {
    const task = (pending.get(key) || Promise.resolve()).catch(() => {}).then(run);
    pending.set(key, task);
    return task.finally(() => { if (pending.get(key) === task) pending.delete(key); });
  }

  const get = async (key) => (await chrome.storage.local.get(key))[key];
  const save = (key, record) => chrome.storage.local.set({ [key]: record });

  function missingJob(error) {
    return [400, 404].includes(error.status) && error.message === 'Export job not found.';
  }

  async function forget(key) {
    await chrome.storage.local.remove(key);
    await chrome.alarms.clear(key);
    return null;
  }

  function publicState(record) {
    if (!record) return null;
    return { ...record.status, delivery: record.delivery || '', downloadError: record.downloadError || '' };
  }

  async function schedule(key) {
    if (!(await chrome.alarms.get(key))) await chrome.alarms.create(key, { periodInMinutes: 1 });
  }

  async function deliver(key, record) {
    if (deliverable.has(record.delivery)) return;
    try {
      let item;
      if (record.downloadId !== undefined) [item] = await chrome.downloads.search({ id: record.downloadId });
      else if (record.ticketUrl) [item] = await chrome.downloads.search({ url: record.ticketUrl, limit: 1, orderBy: ['-startTime'] });
      if (item) {
        record.downloadId = item.id;
        record.delivery = item.state;
      } else if (record.downloadId !== undefined) {
        record.delivery = 'interrupted';
      } else {
        const { url, filename } = await api('export/ticket', { jobId: record.spec.jobId });
        const parsed = new URL(url);
        if (parsed.origin !== ticketOrigin || parsed.username || parsed.password || parsed.search || parsed.hash ||
            !/^\/export-download\/[a-f0-9]{64}$/.test(parsed.pathname) ||
            filename !== 'youtube_video_' + record.spec.targetLanguage + '.zip') {
          throw new Error('Archivio non disponibile.');
        }
        record.ticketUrl = url;
        await save(key, record);
        record.downloadId = await chrome.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false });
        record.delivery = 'in_progress';
      }
      if (record.downloadId !== undefined) delete record.ticketUrl;
    } catch (error) {
      if (missingJob(error)) throw error;
      // Chrome may include the ticket URL in its own error message.
      record.delivery = 'error';
      record.downloadError = 'Download non riuscito. Riprova a scaricare lo ZIP.';
    }
    await save(key, record);
  }

  async function refresh(key, record) {
    if (!record) return null;
    // Never replay an unacknowledged job from an obsolete speech backend.
    if (record.pendingStart && record.spec.ttsBackend !== 'openrouter') {
      return forget(key);
    }
    if (!finished.has(record.status.state) && record.status.state !== 'complete') {
      const wasPending = record.pendingStart;
      try {
        record.status = wasPending
          ? await api('export/start', record.spec)
          : await api('export/status', { jobId: record.spec.jobId });
        record.pendingStart = false;
        await save(key, record);
      } catch (error) {
        if (wasPending) {
          record.status = { ...record.status, state: 'interrupted', error: error.message };
          await save(key, record);
        } else if (missingJob(error)) {
          return forget(key);
        } else {
          // A temporary disconnect must not strand an export while the popup is closed.
          return { ...publicState(record), pollError: error.message };
        }
      }
    }
    if (record.status.state === 'complete') {
      try { await deliver(key, record); }
      catch (error) { if (missingJob(error)) return forget(key); throw error; }
    }
    if (finished.has(record.status.state) || deliverable.has(record.delivery)) await chrome.alarms.clear(key);
    else await schedule(key);
    return publicState(record);
  }

  async function handle(message) {
    const { videoId, targetLanguage, limitUsd } = message;
    if (!/^[\w-]{11}$/.test(videoId) || typeof targetLanguage !== 'string') throw new Error('Apri un video di YouTube.');
    const { voice } = resolveVoice(targetLanguage, message.voice);
    const key = prefix + videoId + ':' + targetLanguage;
    return ordered(key, async () => {
      let record = await get(key);
      if (message.type === 'export:inspect' && !record) return null;
      const { exportPreferences } = await chrome.storage.local.get('exportPreferences');
      const config = storedExportConfig(exportPreferences);
      const sameConfig = record && record.spec.voice === voice && record.spec.speechMode === 'continuous' && record.spec.ttsBackend === config.ttsBackend &&
        Object.keys(config.models).every(stage => record.spec.models[stage] === config.models[stage]);
      if (message.type === 'export:inspect') {
        const status = await refresh(key, record);
        return status && { ...status, sameConfig };
      }
      if (message.type !== 'export:go') throw new Error('Comando sconosciuto.');
      const current = await chrome.tabs.get(message.tabId);
      const tabUrl = new URL(current.url);
      if (!current.active || tabUrl.origin !== 'https://www.youtube.com' || tabUrl.pathname !== '/watch' || tabUrl.searchParams.get('v') !== videoId) {
        throw new Error('Il video è cambiato. Riapri il pannello.');
      }
      if (limitUsd !== null && (!Number.isFinite(limitUsd) || limitUsd < 0 || limitUsd > 1000000)) {
        throw new Error('Limite esportazione non valido.');
      }
      if (record && !finished.has(record.status.state) && record.status.state !== 'complete') return refresh(key, record);
      if (record?.pendingStart) {
        // A lost first response can hide a job already accepted by the companion.
        // Replay the exact idempotency key and payload before considering a new export.
        record.status.state = 'queued';
        record.status.error = '';
        await schedule(key);
        await save(key, record);
      } else if (sameConfig && record.status.state === 'complete') {
        if (deliverable.has(record.delivery)) {
          delete record.ticketUrl;
          delete record.downloadId;
          record.delivery = '';
          record.downloadError = '';
          await save(key, record);
        }
      } else if (sameConfig && finished.has(record.status.state) && !record.pendingStart) {
        // Monitor the original job even if the worker vanishes after the companion
        // accepts the resume. Status reads are safe; automatically replaying a
        // resume could retry a terminal paid failure a second time.
        await schedule(key);
        record.status = { ...record.status, state: 'queued', error: '' };
        record.spec.limitUsd = limitUsd;
        await save(key, record);
        try {
          record.status = await api('export/resume', { jobId: record.spec.jobId, limitUsd });
          await save(key, record);
        } catch (error) {
          if (missingJob(error)) return forget(key);
          return { ...publicState(record), pollError: error.message };
        }
      } else {
        const jobId = crypto.randomUUID();
        record = { spec: { jobId, videoId, targetLanguage, voice, speechMode: 'continuous', ...config, limitUsd }, pendingStart: true,
          status: { jobId, videoId, targetLanguage, state: 'queued', phase: 'queued', done: 0, total: 0 } };
        await schedule(key);
        await save(key, record);
      }
      return refresh(key, record);
    });
  }

  async function poll(key) {
    if (!key.startsWith(prefix)) return;
    return ordered(key, async () => {
      const record = await get(key);
      if (record) await refresh(key, record);
      else await chrome.alarms.clear(key);
    });
  }

  async function restore() {
    const records = await chrome.storage.local.get(null);
    await Promise.all(Object.entries(records).filter(([key, r]) => key.startsWith(prefix) &&
      !finished.has(r.status.state) && !deliverable.has(r.delivery)).map(([key]) => schedule(key)));
  }
  return { handle, poll, restore };
}
