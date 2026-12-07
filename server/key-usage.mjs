// OpenRouter's read-only endpoint reports key-wide credits in UTC, including prior installations.
export async function readKeyUsage(key, fetchImpl = fetch) {
  if (!key) throw Object.assign(new Error('Chiave da configurare'), { status: 503 });
  let response;
  try {
    response = await fetchImpl('https://openrouter.ai/api/v1/key', {
      headers: { Authorization: `Bearer ${key}` },
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error();
    }
    const { data } = await response.json();
    const values = [data?.usage_daily, data?.usage_weekly, data?.usage];
    if (!values.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) throw new Error();
    return { todayUsd: values[0], weekUsd: values[1], allTimeUsd: values[2] };
  } catch {
    throw Object.assign(new Error('Dati della chiave non disponibili.'), { status: 502 });
  }
}
