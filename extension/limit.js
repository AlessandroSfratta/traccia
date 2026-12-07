export function parseLimit(input) {
  const text = input.trim();
  if (!text) return null;
  if (!/^(?:\d+(?:[.,]\d{0,6})?|[.,]\d{1,6})$/.test(text)) return NaN;
  const value = Number(text.replace(',', '.'));
  return Number.isSafeInteger(Math.round(value * 1_000_000)) ? value : NaN;
}
export function formatLimit(value, locale) {
  return Number.isFinite(value) && value >= 0
    ? value.toLocaleString(locale, { useGrouping: false, maximumFractionDigits: 6 })
    : '';
}
function checked(value) {
  if (
    value === null ||
    (Number.isFinite(value) && value >= 0 && Number.isSafeInteger(Math.round(value * 1_000_000)))
  )
    return value;
  throw new Error('Invalid stored limit');
}
export async function readDefaultLimit() {
  const stored = await chrome.storage.local.get(['defaultLimitUsd', 'limitUsd']);
  if (Object.hasOwn(stored, 'defaultLimitUsd')) return checked(stored.defaultLimitUsd);
  if (Object.hasOwn(stored, 'limitUsd')) {
    await chrome.storage.local.set({ defaultLimitUsd: checked(stored.limitUsd) });
    return stored.limitUsd;
  }
  return null;
}
