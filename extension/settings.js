import { exportConfig, storedExportConfig, defaultExportModels } from './export-config.js';
import { t, languages, getLocale, region, initLocale, setLocale } from './i18n.js';
import { parseLimit, formatLimit, readDefaultLimit } from './limit.js';

const el = (id) => document.getElementById(id);
const language = el('ui-language');
const limitField = el('default-limit');
const saveLimit = el('save-limit');
const keyForm = el('key-form');
const keyField = el('api-key');
const editKey = el('edit-key');
const cancelKey = el('cancel-key');
const saveKey = el('save-key');
const retry = el('retry');
const feedbacks = [el('language-feedback'), el('limit-feedback'), el('feedback'), el('export-feedback')];

function feedback(id, text = '', error = false) {
  const node = el(id);
  node.dataset.message = text;
  node.dataset.kind = error ? 'error' : 'status';
  node.textContent = t(text);
  node.hidden = !text;
}

for (const { code, flag, name } of languages) {
  const option = document.createElement('option');
  option.value = option.lang = code;
  option.textContent = `${flag} ${name}`;
  language.append(option);
}
language.addEventListener('change', async () => {
  const chosen = language.value;
  language.disabled = true;
  feedback('language-feedback');
  try {
    await setLocale(chosen);
    feedback('language-feedback', 'Lingua salvata.');
  } catch {
    feedback('language-feedback', 'Impossibile salvare la preferenza.', true);
  } finally {
    language.disabled = false;
  }
});

let defaultLimit;
let loadingLimit = true;
let savingLimit = false;
let limitEdited = false;
let limitRevision = 0;

function refreshLimitButton() {
  const draft = parseLimit(limitField.value);
  saveLimit.disabled =
    loadingLimit || savingLimit || !limitEdited || Number.isNaN(draft) || draft === defaultLimit;
}
function acceptStoredLimit(value) {
  defaultLimit = value;
  if (!limitEdited) limitField.value = formatLimit(value, region());
  refreshLimitButton();
}
const invalidLimit = 'Inserisci un importo positivo o zero, con un massimo di sei decimali.';
limitField.addEventListener('input', () => {
  limitEdited = true;
  const invalid = Number.isNaN(parseLimit(limitField.value));
  limitField.setAttribute('aria-invalid', String(invalid));
  feedback('limit-feedback', invalid ? invalidLimit : '', invalid);
  refreshLimitButton();
});
el('default-budget').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (loadingLimit || savingLimit || !limitEdited) return;
  const limit = parseLimit(limitField.value);
  if (Number.isNaN(limit)) {
    limitField.setAttribute('aria-invalid', 'true');
    feedback('limit-feedback', invalidLimit, true);
    return;
  }
  if (limit === defaultLimit) return;
  savingLimit = true;
  limitField.disabled = true;
  refreshLimitButton();
  try {
    await chrome.storage.local.set({ defaultLimitUsd: limit });
    limitEdited = false;
    acceptStoredLimit(limit);
    feedback('limit-feedback', 'Limite predefinito salvato.');
  } catch {
    feedback('limit-feedback', 'Impossibile salvare la preferenza.', true);
  } finally {
    savingLimit = false;
    limitField.disabled = false;
    refreshLimitButton();
  }
});
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === 'local' && changes.defaultLimitUsd) {
    limitRevision++;
    acceptStoredLimit(changes.defaultLimitUsd.newValue ?? null);
  }
});
async function loadLimit() {
  const revision = limitRevision;
  try {
    const value = await readDefaultLimit();
    if (revision === limitRevision) acceptStoredLimit(value);
  } catch {
    if (revision === limitRevision) {
      feedback(
        'limit-feedback',
        'Impossibile leggere il limite salvato. Inserisci un valore per sostituirlo.',
        true
      );
    }
  } finally {
    loadingLimit = false;
    refreshLimitButton();
  }
}

const exportForm = el('export-preferences');
const exportSave = el('save-export');
const stages = Object.keys(defaultExportModels);
let editingExport = false;
function showExportPreferences(value) {
  const settings = storedExportConfig(value);
  for (const stage of stages) el('model-' + stage).value = settings.models[stage];
}
showExportPreferences();
chrome.storage.local.get('exportPreferences').then(({ exportPreferences }) => {
  if (!editingExport) showExportPreferences(exportPreferences);
}).catch(() => feedback('export-feedback', 'Impossibile leggere i modelli salvati.', true));
exportForm.addEventListener('input', () => {
  editingExport = true;
  exportSave.disabled = false;
  feedback('export-feedback');
});
exportForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  exportSave.disabled = true;
  try {
    const models = Object.fromEntries(stages.map(stage => [stage, el('model-' + stage).value.trim()]));
    const preferences = exportConfig({ models });
    await chrome.storage.local.set({ exportPreferences: { ...preferences, voiceConfigVersion: 1, contextualTextDefaults: true } });
    editingExport = false;
    feedback('export-feedback', 'Modelli salvati.');
  } catch (error) {
    exportSave.disabled = false;
    feedback('export-feedback', error.message.startsWith('Inserisci un ID') ? error.message : 'Impossibile salvare la preferenza.', true);
  }
});

let keyState = 'checking';
let editingKey = false;
let keyBusy = false;
let keyNeedsRetry = false;
const keyStateLabels = {
  checking: 'Collegamento…',
  offline: 'Servizio offline',
  empty: 'Chiave da configurare',
  configured: 'Chiave configurata',
};
function refreshKey() {
  const online = keyState === 'configured' || keyState === 'empty';
  const editorOpen = keyState === 'empty' || editingKey;
  const state = el('key-state');
  state.textContent = t(keyStateLabels[keyState]);
  state.dataset.state = keyState;
  state.dataset.kind = keyState === 'offline' ? 'error' : 'status';
  keyForm.hidden = !editorOpen;
  keyField.disabled = !editorOpen || !online || keyBusy;
  editKey.hidden = keyState !== 'configured' || editingKey;
  editKey.disabled = keyBusy;
  editKey.setAttribute('aria-expanded', String(editingKey));
  cancelKey.hidden = !editingKey;
  cancelKey.disabled = keyBusy;
  saveKey.disabled = keyField.disabled || !keyField.value.trim();
  saveKey.textContent = t('Salva chiave');
  retry.hidden = !(keyState === 'offline' || keyNeedsRetry);
  retry.disabled = keyBusy;
}
function showPreview(value) {
  const masked = typeof value === 'string' && /^(?:[A-Za-z0-9_-]{12}…[A-Za-z0-9_-]{4}|…)$/.test(value);
  el('key-preview').textContent = masked ? value : '';
  el('key-preview-row').hidden = !masked;
}
async function checkKey() {
  if (keyBusy) return;
  const retryFocused = document.activeElement === retry;
  keyBusy = true;
  refreshKey();
  try {
    const result = await chrome.runtime.sendMessage({ type: 'settings:status' });
    if (!result?.ok || typeof result.data?.configured !== 'boolean') throw new Error();
    keyState = result.data.configured ? 'configured' : 'empty';
    // A retry can discover a key saved elsewhere while the user was editing a draft.
    editingKey = keyState === 'configured' && (editingKey || Boolean(keyField.value));
    keyNeedsRetry = false;
    showPreview(result.data.configured && result.data.keyPreview);
    feedback('feedback');
  } catch {
    keyState = 'offline';
    showPreview(null);
    feedback('feedback', 'Avvia npm start nella cartella del progetto, poi riprova il collegamento.', true);
  } finally {
    keyBusy = false;
    refreshKey();
    if (retryFocused && retry.hidden) (keyForm.hidden ? editKey : keyField).focus();
  }
}
editKey.addEventListener('click', () => {
  if (keyBusy || keyState !== 'configured') return;
  editingKey = true;
  keyField.value = '';
  feedback('feedback');
  refreshKey();
  keyField.focus();
});
cancelKey.addEventListener('click', () => {
  if (!editingKey || keyBusy) return;
  editingKey = false;
  keyField.value = '';
  feedback('feedback');
  refreshKey();
  (editKey.hidden ? retry : editKey).focus();
});
keyForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (keyBusy || keyForm.hidden || keyState === 'offline' || !keyField.value.trim()) return;
  keyBusy = true;
  refreshKey();
  feedback('feedback', 'Salvataggio in corso…');
  let saved = false;
  try {
    const result = await chrome.runtime.sendMessage({
      type: 'settings:save-key',
      apiKey: keyField.value.trim(),
    });
    if (!result?.ok || result.data?.configured !== true) throw new Error();
    keyField.value = '';
    editingKey = false;
    keyNeedsRetry = false;
    keyState = 'configured';
    showPreview(result.data.keyPreview);
    feedback('feedback', 'Chiave salvata. Puoi avviare il doppiaggio.');
    saved = true;
  } catch {
    // The local service can have accepted the key before a connection failure.
    // A fresh status check is the authoritative source for the masked preview.
    showPreview(null);
    keyNeedsRetry = true;
    feedback(
      'feedback',
      'Salvataggio non riuscito. Controlla la chiave e verifica che il servizio locale sia avviato.',
      true
    );
  } finally {
    keyBusy = false;
    refreshKey();
    (saved ? editKey : keyField).focus();
  }
});
keyField.addEventListener('input', () => {
  saveKey.disabled = keyField.disabled || !keyField.value.trim();
});
retry.addEventListener('click', checkKey);
window.addEventListener('pagehide', () => {
  keyField.value = '';
  editingKey = false;
  refreshKey();
});

function refreshLocale() {
  language.value = getLocale();
  if (!limitEdited) limitField.value = formatLimit(defaultLimit, region());
  for (const node of feedbacks) node.textContent = t(node.dataset.message || '');
  refreshKey();
}
refreshLimitButton();
void loadLimit();
void initLocale(refreshLocale).catch(refreshLocale);
void checkKey();
