import { t, getLocale, initLocale, translatePage, registerMessages } from './i18n.js';
import { reportMessages } from './report-messages.js';
registerMessages(reportMessages);
const el = (id) => document.getElementById(id);
let report,
  offline = false,
  fetching = false;
let keyTotals,
  keyState = '';
function renderKey() {
  const feedback = el('key-status');
  feedback.textContent = t(keyState);
  feedback.hidden = !keyState;
  el('key-summary').hidden = !keyTotals;
  if (keyTotals) {
    const money = new Intl.NumberFormat(getLocale(), {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
    });
    for (const [id, key] of [
      ['key-today', 'todayUsd'],
      ['key-week', 'weekUsd'],
      ['key-all', 'allTimeUsd'],
    ])
      el(id).textContent = money.format(keyTotals[key]);
  }
}
el('load-key-usage').addEventListener('click', async () => {
  const button = el('load-key-usage');
  button.disabled = true;
  keyState = 'Caricamento…';
  renderKey();
  try {
    const res = await chrome.runtime.sendMessage({ type: 'reports:key' });
    if (!res?.ok) throw new Error();
    keyTotals = res.data;
    keyState = '';
  } catch {
    keyTotals = null;
    keyState = 'Dati della chiave non disponibili.';
  } finally {
    button.disabled = false;
    renderKey();
  }
});
function render() {
  translatePage(document);
  document.title = t('Report consumi') + ' · Traccia';
  renderKey();
  const status = el('report-status');
  status.hidden = Boolean(report) && !offline;
  if (offline) status.textContent = t('Report non disponibile. Verifica che il servizio locale sia avviato.');
  el('report-data').hidden = !report;
  if (!report) return;
  const locale = getLocale();
  const money = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
  const day = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  for (const [id, amount] of [
    ['today', report.today],
    ['week', report.week],
    ['all', report.allTime],
  ]) {
    el(id + '-total').textContent = money.format(amount.totalUsd);
    el(id + '-details').textContent = t('Confermato {confirmed} · Stimato {estimated}', {
      confirmed: money.format(amount.confirmedUsd),
      estimated: money.format(amount.estimatedUsd),
    });
  }
  el('tracking').textContent =
    report.trackingSince === null
      ? t('Lo storico parte dalla prima richiesta registrata con questa versione.')
      : t('Registrazione dal {date}. Le settimane iniziano il lunedì ({zone}).', {
          date: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: report.timeZone }).format(
            report.trackingSince
          ),
          zone: report.timeZone,
        });
  el('weekly-table').hidden = !report.weeks.length;
  el('empty').hidden = Boolean(report.weeks.length);
  const rows = report.weeks.map((week) => {
    const row = document.createElement('tr');
    const range = document.createElement('th');
    range.scope = 'row';
    range.textContent = day.formatRange(new Date(week.start + 'T12:00Z'), new Date(week.end + 'T12:00Z'));
    row.append(range);
    for (const k of ['confirmedUsd', 'estimatedUsd', 'totalUsd']) {
      const cell = document.createElement('td');
      cell.textContent = money.format(week[k]);
      row.append(cell);
    }
    return row;
  });
  el('weeks').replaceChildren(...rows);
}
async function refresh() {
  if (fetching) return;
  fetching = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'reports:usage' });
    if (!response?.ok) throw new Error();
    report = response.data;
    offline = false;
  } catch {
    offline = true;
  } finally {
    fetching = false;
    render();
  }
}
await initLocale(render);
render();
void refresh();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refresh();
});
setInterval(() => {
  if (!document.hidden) void refresh();
}, 5000);
