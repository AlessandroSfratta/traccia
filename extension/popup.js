import { t, statusText, initLocale, languageName, region } from './i18n.js';
import { parseLimit, formatLimit, readDefaultLimit } from './limit.js';
import { targets, resolveVoice } from './voices.js';

const el = (id) => document.getElementById(id);
const language = el('language');
const voice = el('voice');
const source = el('source');
const subtitle = el('subtitle');
const action = el('action');
const limitInput = el('limit-usd');
let formatUsd = new Intl.NumberFormat(region(), { minimumFractionDigits: 2, maximumFractionDigits: 6 });
let limitLoaded = false;
let limitReadPending = true;
let limitFailed = false;
let defaultLimit = null;
let limitEdited = false;
const notes = {
  video:
    'Oltre 30 min, Traccia cerca prima i sottotitoli su YouTube e ne invia il testo a OpenRouter. Negli altri casi Gemini analizza l’intero video pubblico, fino a 3 ore. Per video più lunghi senza sottotitoli, scegli un file o Audio della scheda. Traccia prepara 15 s per iniziare, poi fino a 5 min in anticipo.',
  file: 'Carica un VTT o SRT fino a 2 MB. OpenRouter elabora il testo. Traccia prepara i primi 15 s per l’avvio, poi fino a 5 min in anticipo.',
  live: 'OpenRouter elabora il parlato a frammenti di massimo 8 s mentre guardi. La voce segue il video con un ritardo di elaborazione.',
};
let tabId = null;
let videoId = '';
let player = null;
let connection = 'checking';
let connectionError = '';
let actionError = '';
let playerError = '';
let busy = false;
let readingStatus = false;
let checkingHealth = false;
let viewVersion = 0;
let tabQueryVersion = 0;
let preferenceVersion = 0;
let offeredSession = '';

const exportAction = el('export-action');
let exportState = null;
let exportScope = '';
let exportBusy = false;
let exportReading = false;
let exportError = '';
const exportPhases = {
  queued: 'In coda', ingestion: 'Acquisizione del video', transcript: 'Sottotitoli', context: 'Analisi del contesto',
  enhancement: 'Revisione del testo', translation: 'Traduzione', validation: 'Verifica della traduzione',
  speech: 'Sintesi vocale', synchronization: 'Sincronizzazione audio', integration: 'Montaggio del video', packaging: 'Creazione ZIP',
};

const exportErrors = {
  "The export speech model does not list the selected voice. Choose a compatible Gemini TTS model.": "Il modello vocale non offre la voce scelta. Seleziona un modello Gemini TTS compatibile.",
  "The narration reached the speech model output limit.": "La narrazione ha raggiunto il limite del modello vocale.",
  "OpenRouter returned an incomplete text response. Resume to retry this batch.": "Il modello di testo ha restituito una risposta incompleta. Riprendi l’esportazione per ritentare.",
  "The text model reached its output token limit.": "Il modello di testo ha raggiunto il limite di token in uscita.",
  "The text model returned no readable text.": "Il modello ha restituito una risposta senza testo leggibile.",
  "The text provider declined this batch.": "Il provider ha rifiutato questo gruppo di battute.",
  "The text provider reported a generation error.": "Il provider ha segnalato un errore nella generazione del testo.",
  "The text provider stopped before completing the response.": "Il provider si è fermato prima di completare la risposta.",
  "The text provider did not confirm completion.": "Il provider non ha confermato il completamento della risposta.",
  'Export spending limit reached. Increase the limit to resume.': 'Limite di esportazione raggiunto. Aumenta il limite per riprendere.',
  'Export service unavailable. Install requirements-export.txt in the companion export virtual environment.': 'Installa requirements-export.txt nell’ambiente Python del companion.',
  'No accessible timed transcript was found for this video. Choose a captioned recording.': 'I sottotitoli di questo video non sono disponibili. Scegli un video con sottotitoli.',
  'Install FFmpeg and ffprobe before exporting a video.': 'Installa FFmpeg e ffprobe nel companion.',
  'Install FFmpeg and ffprobe for offline exports.': 'Installa FFmpeg e ffprobe nel companion.',
  'YouTube did not provide the video. Check video availability and update yt-dlp.': 'Verifica che il video sia accessibile e aggiorna yt-dlp.',
  'The companion stopped. Resume this export.': 'Il servizio locale si è fermato. Riprendi l’esportazione.',
  'Save your OpenRouter key in Traccia settings.': 'Apri Impostazioni per inserire la chiave OpenRouter.',
};

function renderExport() {
  const state = exportScope === [videoId, language.value, voice.value].join(':') ? exportState : null;
  const running = state && ['queued', 'running'].includes(state.state);
  const downloading = state?.state === 'complete' && !['complete', 'interrupted', 'error'].includes(state.delivery);
  const resume = ['failed', 'interrupted'].includes(state?.state) && state?.sameConfig !== false;
  const ready = state?.state === 'complete' && state?.sameConfig !== false;
  exportAction.textContent = t(resume ? 'Riprendi esportazione' : ready ? 'Scarica di nuovo lo ZIP' : 'Traduci e scarica');
  exportAction.disabled = !videoId || exportBusy || running || downloading || connection !== 'ok' ||
    !limitLoaded || limitReadPending || Number.isNaN(inputLimit());
  const status = el('export-status');
  const error = exportError || state?.pollError || state?.downloadError || state?.error;
  let message = '';
  if (error) message = statusText(exportErrors[error] || error);
  else if (running) message = t(exportPhases[state.phase] || 'Esportazione in corso');
  else if (state?.delivery === 'complete') message = t('ZIP scaricato.');
  else if (state?.delivery === 'interrupted') message = t('Download non riuscito. Riprova a scaricare lo ZIP.');
  else if (downloading) message = t('Download dello ZIP…');
  if (running && state.total > 0) message += ' · ' + state.done + '/' + state.total;
  status.hidden = !message;
  status.dataset.kind = error ? 'error' : 'status';
  if (status.textContent !== message) status.textContent = message;
  const progress = el('export-progress');
  progress.hidden = !running || !(state.total > 0);
  if (!progress.hidden) {
    progress.max = state.total;
    progress.value = state.done;
  }
  const cost = el('export-cost');
  cost.hidden = !state;
  if (state) cost.textContent = t('Confermato da OpenRouter') + ' ' + usd(state.confirmedUsd || 0) +
    ' · ' + t('Stimato da Traccia') + ' ' + usd(state.estimatedUsd || 0);
}

async function exportRequest(type) {
  if (!videoId || (type === 'export:inspect' && (exportReading || exportBusy))) return;
  const scope = [videoId, language.value, voice.value].join(':');
  if (scope !== exportScope) {
    exportState = null;
    exportError = '';
    exportScope = scope;
  }
  if (type === 'export:go') exportBusy = true;
  else exportReading = true;
  renderExport();
  try {
    const state = await worker({ type, tabId, videoId, targetLanguage: language.value, voice: voice.value, limitUsd: inputLimit() });
    if (scope === [videoId, language.value, voice.value].join(':')) {
      exportState = state?.jobId ? state : null;
      exportError = '';
    }
  } catch (error) {
    if (scope === [videoId, language.value, voice.value].join(':')) exportError = error.message;
  } finally {
    if (type === 'export:go') exportBusy = false;
    else exportReading = false;
    renderExport();
  }
}
exportAction.addEventListener('click', () => {
  if (!exportAction.disabled) return exportRequest('export:go');
});

function option(value, text) {
  const node = document.createElement('option');
  node.value = value;
  node.textContent = text;
  return node;
}

function selectVoice(code, voiceId) {
  const target =
    targets.find((entry) => entry.code === code) ||
    targets.find((entry) => entry.code === resolveVoice().targetLanguage);
  const selected = resolveVoice(
    target.code,
    target.voices.some((entry) => entry.id === voiceId) ? voiceId : undefined
  );
  language.value = target.code;
  voice.replaceChildren(...target.voices.map((entry) => option(entry.id, voiceLabel(entry))));
  voice.value = selected.voice;
  return selected;
}

function saveVoice() {
  preferenceVersion++;
  chrome.storage.local.set({ targetLanguage: language.value, voice: voice.value }).catch(() => {});
  render();
}

function voiceLabel(entry) {
  const [name, gender] = entry.label.split(' · ');
  return gender ? name + ' · ' + t(gender) : name;
}

function languageOptions() {
  language.replaceChildren(...targets.map((entry) => option(entry.code, languageName(entry.code))));
}
languageOptions();
selectVoice();

function speakerDetails(code, voiceId) {
  const target = targets.find((entry) => entry.code === code) || targets.find((entry) => entry.code === 'it');
  const speaker = target.voices.find((entry) => entry.id === voiceId) || target.voices[0];
  return {
    language: languageName(target.code, true),
    speaker: voiceLabel(speaker),
  };
}

function watchId(url) {
  try {
    const parsed = new URL(url);
    const id = parsed.searchParams.get('v') || '';
    if (parsed.origin === 'https://www.youtube.com' && parsed.pathname === '/watch' && /^[\w-]{11}$/.test(id))
      return id;
  } catch {}
  return '';
}

function fileProblem() {
  if (source.value !== 'file') return '';
  const file = subtitle.files[0];
  if (!file) return 'Seleziona un file di sottotitoli per iniziare.';
  if (!/\.(vtt|srt)$/i.test(file.name)) return 'Scegli un file con estensione .vtt o .srt.';
  if (!file.size || file.size > 2_000_000)
    return 'Il file deve contenere sottotitoli e pesare al massimo 2 MB.';
  return '';
}

function clock(seconds) {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const tail = String(value % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${tail}` : `${minutes}:${tail}`;
}

function setLabel(id, text) {
  const node = el(id);
  text = t(text);
  if (node.textContent !== text) node.textContent = text;
}

function inputLimit() {
  return parseLimit(limitInput.value);
}

function usd(value) {
  if (value > 0 && value < 0.000001) return '< ' + formatUsd.format(0.000001) + ' USD';
  return formatUsd.format(value) + ' USD';
}

function renderBilling(billing, active, resuming) {
  el('billing').hidden = !billing;
  if (!billing) return;
  setLabel('billing-title', active || resuming ? 'Costo della sessione' : 'Costo ultima sessione');
  const total = usd(billing.confirmedUsd + billing.estimatedUsd);
  setLabel('billing-total', billing.estimatedUsd > 0 ? '≈ ' + total : total);
  setLabel('billing-confirmed', usd(billing.confirmedUsd));
  el('billing-estimated-row').hidden = !billing.estimatedUsd;
  setLabel('billing-estimated', usd(billing.estimatedUsd));
  el('billing-reserved-row').hidden = !billing.reservedUsd;
  setLabel('billing-reserved', usd(billing.reservedUsd));
  setLabel('billing-limit', billing.limitUsd == null ? 'Nessun limite' : usd(billing.limitUsd));
  el('billing-blocked').hidden = !billing.blocked;
}

function renderMetric(id, count, total, seconds, totalSeconds) {
  const percent = Math.floor((count * 100) / total);
  setLabel(id + '-value', count && !percent ? '< 1%' : percent + '%');
  const detail = t('{count} di {total} battute · {done} su {duration} di parlato', {
    count,
    total,
    done: clock(seconds),
    duration: clock(totalSeconds),
  });
  setLabel(id + '-detail', detail);
  const bar = el(id + '-bar');
  bar.max = total;
  bar.value = count;
  bar.setAttribute('aria-valuetext', detail);
}

function renderVideoProgress(s) {
  const startup = s.startup || {};
  const labels = {
    preparing: 'Preparo il copione',
    buffering: 'Preparo l’audio',
    decoding: 'Carico la battuta nel player',
    blocked: 'Attiva la voce nel player',
    waiting: 'In attesa del player',
    ready: 'Pronto per l’ascolto',
  };
  setLabel('availability-title', labels[startup.stage] || labels.preparing);
  const target = startup.targetSeconds || 0;
  const prepared = Math.min(target, startup.preparedSeconds || 0);
  const showStartup =
    target > 0 &&
    startup.warming !== false &&
    !startup.playable &&
    ['preparing', 'buffering', 'decoding'].includes(startup.stage);
  const bar = el('startup-bar');
  bar.hidden = !showStartup;
  el('startup-detail').hidden = !showStartup;
  if (showStartup) {
    const text = t('{done} di {target} di video pronti per partire', {
      done: clock(prepared),
      target: clock(Math.ceil(target)),
    });
    setLabel('startup-detail', text);
    bar.max = target;
    bar.value = prepared;
    bar.setAttribute('aria-valuetext', text);
  }
  const buffer = el('buffer-detail');
  buffer.hidden = !s.sourceReady;
  if (!buffer.hidden) {
    setLabel(
      'buffer-detail',
      s.readySeconds > 0
        ? t('Ascoltabile fino a {end} · {ahead} di anticipo', {
            end: clock(s.readyUntil),
            ahead: clock(s.readySeconds),
          })
        : 'Nessun anticipo audio dal punto attuale.'
    );
  }
  el('live-work').hidden = true;
  const p = s.progress;
  const known = Number.isInteger(p?.totalSegments) && p.totalSegments > 0;
  el('video-work').hidden = !known;
  el('work-pending').hidden = known;
  if (known) {
    renderMetric(
      'translation',
      p.translatedSegments,
      p.totalSegments,
      p.translatedSeconds,
      p.totalSpeechSeconds
    );
    renderMetric('speech', p.voicedSegments, p.totalSegments, p.voicedSeconds, p.totalSpeechSeconds);
  }
}

function renderLiveProgress(s) {
  const p = s.liveProgress || {};
  let title = p.voicedChunks ? 'In attesa della prossima battuta' : 'In attesa della prima battuta';
  if (p.stage === 'processing') title = 'Elaboro il parlato';
  if (p.hasVoice)
    title = p.stage === 'speaking' && s.phase !== 'paused' ? 'Voce in riproduzione' : 'Voce pronta';
  setLabel('availability-title', title);
  el('startup-bar').hidden = true;
  el('buffer-detail').hidden = true;
  el('startup-detail').hidden = false;
  setLabel(
    'startup-detail',
    s.phase === 'paused'
      ? 'Riprendi il video per continuare.'
      : 'Acquisizione dalla scheda · fino a 8 s per frammento'
  );
  el('video-work').hidden = true;
  el('work-pending').hidden = true;
  el('live-work').hidden = false;
  setLabel('received-time', clock(p.receivedSeconds));
  setLabel('voiced-time', clock(p.voicedSeconds));
  setLabel(
    'live-detail',
    t(
      p.voicedChunks === 1
        ? '1 frammento doppiato · {queued} in coda'
        : '{count} frammenti doppiati · {queued} in coda',
      { count: p.voicedChunks || 0, queued: p.queuedClips || 0 }
    )
  );
}

function renderSession(s) {
  const chosen = speakerDetails(s.targetLanguage, s.voice);
  setLabel('active-speaker', chosen.speaker);
  setLabel('active-language', t('in {language}', { language: chosen.language }));
  const duration = Number.isFinite(s.duration) && s.duration > 0 ? ' / ' + clock(s.duration) : '';
  setLabel('position', clock(s.position) + duration);
  if (s.mode === 'live') renderLiveProgress(s);
  else renderVideoProgress(s);
}

function matchingRecovery() {
  const saved = player?.recovery;
  if (
    !player?.active &&
    saved?.mode === 'live' &&
    source.value === 'live' &&
    saved.targetLanguage === language.value &&
    saved.voice === voice.value
  )
    return saved;
  return null;
}

function offerRecovery(status) {
  const saved = status.recovery;
  if (status.active || saved?.mode !== 'live' || !saved.sessionId || offeredSession === saved.sessionId)
    return;
  offeredSession = saved.sessionId;
  // Select once. Later status updates must respect the viewer's edits.
  selectVoice(saved.targetLanguage, saved.voice);
  preferenceVersion++;
  source.value = 'live';
}

function render() {
  const active = Boolean(player?.active);
  const resuming = matchingRecovery();
  const fileIssue = fileProblem();
  const invalidLimit = !active && !resuming && Number.isNaN(inputLimit());
  limitInput.hidden = Boolean(resuming);
  limitInput.disabled = Boolean(busy || active || resuming || limitReadPending);
  limitInput.setAttribute('aria-invalid', String(invalidLimit));
  el('limit-error').hidden = !invalidLimit;
  if (invalidLimit)
    setLabel('limit-error', 'Inserisci un importo positivo o zero, con un massimo di sei decimali.');
  setLabel(
    'limit-note',
    resuming
      ? 'Alla ripresa viene mantenuto il limite della sessione originale.'
      : 'Facoltativo. Traccia controlla il costo previsto prima di ogni richiesta. L’addebito finale può variare.'
  );
  renderExport();
  renderBilling(player?.billing ?? (resuming ? resuming.billing : null), active, resuming);
  el('connection').dataset.state = connection === 'ok' ? 'ok' : connection === 'checking' ? '' : 'error';
  el('connection-label').textContent = t(
    {
      checking: 'Collegamento…',
      ok: 'Servizio online',
      offline: 'Servizio offline',
      unconfigured: 'Chiave assente',
    }[connection]
  );
  el('settings').hidden = active;
  el('session').hidden = !active;
  el('file-field').hidden = source.value !== 'file';
  setLabel(
    'source-note',
    t('La lingua del video viene rilevata automaticamente.') + ' ' + t(notes[source.value])
  );
  language.disabled = voice.disabled = source.disabled = subtitle.disabled = busy || active;
  if (active) renderSession(player);

  let message =
    actionError ||
    playerError ||
    connectionError ||
    (limitFailed && !active && !resuming
      ? 'Impossibile leggere il limite predefinito. Imposta il limite per questa sessione.'
      : '');
  let error = Boolean(message);
  if (!message && tabId !== null && !videoId) message = 'Apri un video su YouTube per avviare il doppiaggio.';
  if (!message && player?.phase === 'error') {
    message = player.message;
    error = true;
  }
  if (!message && active) message = player.message;
  if (!message && resuming)
    message = 'Audio conservato. Premi Riprendi per riattivare la cattura della scheda.';
  if (!message && source.value === 'file' && subtitle.files.length && fileIssue) {
    message = fileIssue;
    error = true;
  }
  const notice = el('notice');
  notice.hidden = !message;
  notice.dataset.kind = error ? 'error' : 'status';
  const translatedMessage = statusText(message);
  if (notice.textContent !== translatedMessage) notice.textContent = translatedMessage;
  action.dataset.active = String(active);
  action.querySelector('span').textContent = t(
    busy
      ? active
        ? 'Arresto…'
        : 'Avvio…'
      : active
      ? 'Ferma doppiaggio'
      : resuming
      ? 'Riprendi doppiaggio'
      : 'Ascolta in {language}',
    { language: speakerDetails(language.value, voice.value).language }
  );
  action.disabled =
    busy ||
    !videoId ||
    (!active &&
      (!player ||
        connection !== 'ok' ||
        (!resuming && (limitReadPending || !limitLoaded)) ||
        Boolean(fileIssue) ||
        invalidLimit));
}

async function worker(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (!result?.ok) throw new Error(result?.error || 'Il servizio dell’estensione non risponde.');
  return result.data;
}

async function health() {
  if (checkingHealth) return;
  checkingHealth = true;
  try {
    const result = await worker({ type: 'health' });
    connection = result?.configured ? 'ok' : 'unconfigured';
    connectionError = result?.configured ? '' : 'Apri Impostazioni per inserire la chiave OpenRouter.';
  } catch (error) {
    connection = 'offline';
    connectionError = error.message || 'Avvia il servizio locale con npm start nella cartella del progetto.';
  } finally {
    checkingHealth = false;
    render();
  }
}

async function refreshPlayer(repair = false) {
  if (readingStatus || busy || !videoId) return;
  readingStatus = true;
  const version = viewVersion;
  const target = tabId;
  try {
    let response;
    try {
      response = await chrome.tabs.sendMessage(target, { type: 'ui:status' });
    } catch (error) {
      if (!repair) throw error;
      await chrome.scripting.executeScript({
        target: { tabId: target },
        files: ['content-strings.js', 'timeline.js', 'player.js'],
      });
      response = await chrome.tabs.sendMessage(target, { type: 'ui:status' });
    }
    if (version === viewVersion && response?.videoId === videoId && typeof response.active === 'boolean') {
      player = response;
      offerRecovery(response);
      playerError = '';
    } else if (version === viewVersion && response && response.videoId !== videoId) {
      // The player can observe a history change before tabs.onUpdated reaches the popup.
      player = null;
      await selectTab();
    }
  } catch {
    if (version === viewVersion) {
      player = null;
      playerError = 'Il player non risponde. Ricarica la pagina YouTube e riapri Traccia.';
    }
  } finally {
    readingStatus = false;
    render();
  }
}

async function selectTab() {
  const query = ++tabQueryVersion;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (query !== tabQueryVersion) return;
  const nextId = watchId(tab?.url);
  if (tabId !== tab?.id || videoId !== nextId) {
    tabId = tab?.id ?? null;
    videoId = nextId;
    viewVersion++;
    player = null;
    offeredSession = '';
    playerError = '';
    actionError = '';
    subtitle.value = '';
    render();
  }
  void exportRequest('export:inspect');
  await refreshPlayer(true);
}

action.addEventListener('click', async () => {
  if (action.disabled) return;
  busy = true;
  actionError = '';
  viewVersion++;
  const target = tabId;
  const targetVideo = videoId;
  const stopping = Boolean(player?.active);
  let liveSessionId;
  render();
  try {
    if (stopping) {
      const reply = await chrome.tabs.sendMessage(target, { type: 'ui:stop' });
      if (!reply?.ok) throw new Error(reply?.error || 'Impossibile fermare il doppiaggio.');
      if (target === tabId && targetVideo === videoId)
        player = { ...player, active: false, phase: 'idle', message: '' };
    } else {
      const mode = source.value === 'live' ? 'live' : 'video';
      const destination = resolveVoice(language.value, voice.value);
      const recovery = matchingRecovery();
      const budget = recovery ? {} : { limitUsd: inputLimit() };
      let billing = recovery?.billing;
      let subtitleText = '';
      if (mode === 'live') {
        const started = await worker({
          type: 'live:start',
          tabId: target,
          videoId: targetVideo,
          language: 'auto',
          ...destination,
          ...budget,
          ...(recovery && { recoveredSessionId: recovery.sessionId }),
        });
        liveSessionId = started.sessionId;
        billing = started.billing ?? billing;
      } else if (source.value === 'file') {
        const problem = fileProblem();
        if (problem) throw new Error(problem);
        subtitleText = await subtitle.files[0].text();
        if (!subtitleText.trim() || !subtitleText.includes('-->'))
          throw new Error('Il file deve contenere battute con tempi in formato VTT o SRT.');
      }
      if (watchId((await chrome.tabs.get(target)).url) !== targetVideo)
        throw new Error('Il video è cambiato. Avvia il doppiaggio dal nuovo video.');
      const reply = await chrome.tabs.sendMessage(target, {
        type: 'ui:start',
        videoId: targetVideo,
        language: 'auto',
        ...destination,
        ...budget,
        mode,
        subtitleText,
        liveSessionId,
        ...(billing && { billing }),
        ...(recovery && { recovering: true }),
      });
      if (!reply?.ok) throw new Error(reply?.error || 'Il player non ha avviato il doppiaggio.');
      if (target === tabId && targetVideo === videoId) {
        player = {
          ...player,
          active: true,
          mode,
          ...destination,
          billing: billing ?? null,
          phase: 'preparing',
          message: 'Preparo la voce…',
        };
      }
    }
  } catch (error) {
    if (liveSessionId)
      await worker({ type: 'live:stop', tabId: target, sessionId: liveSessionId }).catch(() => {});
    await selectTab().catch(() => {});
    if (target === tabId && targetVideo === videoId)
      actionError = error.message || 'Operazione interrotta. Riapri il pannello e riprova.';
  } finally {
    busy = false;
    await refreshPlayer();
    render();
  }
});

language.addEventListener('change', () => {
  selectVoice(language.value, voice.value);
  saveVoice();
  void exportRequest('export:inspect');
});
voice.addEventListener('change', () => {
  saveVoice();
  void exportRequest('export:inspect');
});
limitInput.addEventListener('input', () => {
  limitEdited = true;
  limitLoaded = true;
  limitFailed = false;
  render();
});
el('open-settings').addEventListener('click', async () => {
  try {
    await chrome.runtime.openOptionsPage();
  } catch {
    actionError = 'Impossibile aprire le impostazioni. Riapri il pannello e riprova.';
    render();
  }
});
source.addEventListener('change', () => {
  actionError = '';
  render();
});
subtitle.addEventListener('change', () => {
  actionError = '';
  render();
});
chrome.storage.local
  .get(['targetLanguage', 'voice'])
  .then(({ targetLanguage, voice: storedVoice }) => {
    if (preferenceVersion) return;
    const selected = selectVoice(targetLanguage, storedVoice);
    if (
      (targetLanguage !== undefined || storedVoice !== undefined) &&
      (selected.targetLanguage !== targetLanguage || selected.voice !== storedVoice)
    )
      chrome.storage.local.set(selected).catch(() => {});
    render();
  })
  .catch(() => {});
function applyDefault(value) {
  defaultLimit = value;
  if (!limitEdited) limitInput.value = formatLimit(value, region());
  limitLoaded = true;
  limitFailed = false;
  render();
}
readDefaultLimit()
  .then((value) => {
    limitReadPending = false;
    applyDefault(value);
  })
  .catch(() => {
    limitReadPending = false;
    if (!limitEdited) {
      limitFailed = true;
      limitLoaded = false;
      render();
    }
  });
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === 'local' && changes.defaultLimitUsd) applyDefault(changes.defaultLimitUsd.newValue);
});
void initLocale(() => {
  const code = language.value,
    id = voice.value;
  formatUsd = new Intl.NumberFormat(region(), { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  languageOptions();
  selectVoice(code, id);
  if (!limitEdited) limitInput.value = formatLimit(defaultLimit, region());
  render();
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (id === tabId && (change.url || change.status === 'complete')) selectTab().catch(() => {});
});
chrome.tabs.onActivated.addListener(() => selectTab().catch(() => {}));
selectTab().catch(() => {
  actionError = 'Impossibile leggere la scheda attiva.';
  render();
});
health();
setInterval(() => refreshPlayer(), 1000);
setInterval(() => exportRequest('export:inspect'), 2500);
setInterval(() => {
  if (connection !== 'ok') health();
}, 4000);
render();
