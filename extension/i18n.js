import { uiMessages } from './ui-messages.js';
import { statusMessages } from './status-messages.js';

export const languages = [
  { code: 'it', name: 'Italiano', flag: '🇮🇹' },
  { code: 'en', name: 'English', flag: '🇬🇧' },
  { code: 'es', name: 'Español', flag: '🇪🇸' },
  { code: 'fr', name: 'Français', flag: '🇫🇷' },
  { code: 'de', name: 'Deutsch', flag: '🇩🇪' },
  { code: 'ja', name: '日本語', flag: '🇯🇵' },
  { code: 'zh', name: '中文', flag: '🇨🇳' },
  { code: 'pt', name: 'Português', flag: '🇵🇹' },
];
const messages = new Map([...Object.entries(statusMessages), ...Object.entries(uiMessages)]);
const sourceText = new WeakMap();
const regions = {
  it: 'it-IT',
  en: 'en-GB',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  ja: 'ja-JP',
  zh: 'zh-CN',
  pt: 'pt-PT',
};
let locale = 'it';
let revision = 0;
let renderPage = () => {};

export function registerMessages(table) {
  for (const [source, translations] of Object.entries(table)) messages.set(source, translations);
}
export function getLocale() {
  return locale;
}
export function region() {
  return regions[locale];
}
export function t(source, values = {}) {
  const index = languages.findIndex((lang) => lang.code === locale) - 1;
  const pattern = (index >= 0 && messages.get(source)?.[index]) || source;
  return pattern.replace(/\{(\w+)\}/g, (original, key) =>
    Object.hasOwn(values, key) ? String(values[key]) : original
  );
}
export function statusText(text) {
  if (!text || locale === 'it') return text || '';
  if (messages.has(text)) return t(text);
  // The provider returns a localised operation, a failure reason and occasionally an HTTP status.
  const code = text.match(/ (\(HTTP \d{3}\))$/)?.[0] || '';
  const detail = code ? text.slice(0, -code.length) : text;
  const colon = detail.indexOf(': ');
  if (colon >= 0) return t(detail.slice(0, colon)) + ': ' + t(detail.slice(colon + 2)) + code;
  const capture = 'Impossibile acquisire l’audio della scheda. ';
  if (detail.startsWith(capture)) return t(capture.trimEnd()) + ' ' + t(detail.slice(capture.length)) + code;
  return t(detail) + code;
}
export function translatePage(root = document) {
  if (root.documentElement) root.documentElement.lang = locale;
  for (const node of root.querySelectorAll('[data-i18n]')) {
    const source = node.dataset.i18n || sourceText.get(node) || node.textContent.trim();
    sourceText.set(node, source);
    node.textContent = t(source);
  }
  for (const node of root.querySelectorAll('[data-i18n-aria]'))
    node.setAttribute('aria-label', t(node.dataset.i18nAria));
  for (const node of root.querySelectorAll('[data-i18n-placeholder]'))
    node.setAttribute('placeholder', t(node.dataset.i18nPlaceholder));
}
function change(code) {
  locale = languages.some((lang) => lang.code === code) ? code : 'it';
  translatePage();
  renderPage();
}
export async function initLocale(onChange = () => {}) {
  renderPage = onChange;
  const initialRevision = revision;
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.uiLanguage) {
      revision++;
      change(changes.uiLanguage.newValue);
    }
  });
  const { uiLanguage } = await chrome.storage.local.get('uiLanguage');
  if (initialRevision === revision) change(uiLanguage);
}
export async function setLocale(code) {
  if (!languages.some((lang) => lang.code === code)) return;
  const previous = locale;
  revision++;
  change(code);
  try {
    await chrome.storage.local.set({ uiLanguage: code });
  } catch (error) {
    change(previous);
    throw error;
  }
}
export function languageName(code, inSentence = false) {
  const spoken = { pt: 'pt-BR', zh: 'zh-Hans' }[code] || code;
  if (locale === 'it') {
    const names = {
      it: 'Italiano',
      en: 'Inglese',
      es: 'Spagnolo',
      fr: 'Francese',
      de: 'Tedesco',
      pt: 'Portoghese brasiliano',
      hi: 'Hindi',
      ja: 'Giapponese',
      zh: 'Cinese mandarino',
    };
    return inSentence ? names[code].toLocaleLowerCase('it-IT') : names[code];
  }
  if (code === 'zh') return t('Cinese mandarino');
  return new Intl.DisplayNames(region(), { type: 'language', languageDisplay: 'dialect' }).of(spoken);
}
