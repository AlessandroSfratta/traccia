import { readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// Daily aggregates alone survive the session. Units on disk are integer billionths of one USD.
const NANO = 1e9;
const readable = (row) => ({
  confirmedUsd: row[0] / NANO,
  estimatedUsd: row[1] / NANO,
  totalUsd: (row[0] + row[1]) / NANO,
});
function shift(date, days) {
  const value = new Date(date + 'T12:00:00Z');
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
function monday(date) {
  return shift(date, -((new Date(date + 'T12:00:00Z').getUTCDay() + 6) % 7));
}
function add(to, from) {
  to[0] += from[0];
  to[1] += from[1];
}
const reportError = () =>
  Object.assign(new Error('Lo storico dei consumi non è disponibile.'), { status: 503 });

export class UsageHistory {
  constructor(
    directory,
    { now = Date.now, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}
  ) {
    this.directory = directory;
    this.file = join(directory, 'usage.json');
    this.now = now;
    this.state = { version: 1, timeZone, trackingSince: null, days: {} };
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      if (
        saved.version !== 1 ||
        typeof saved.timeZone !== 'string' ||
        (saved.trackingSince !== null && !Number.isFinite(saved.trackingSince)) ||
        !saved.days ||
        Array.isArray(saved.days) ||
        typeof saved.days !== 'object' ||
        Object.entries(saved.days).some(
          ([day, pair]) =>
            !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            pair.some((n) => !Number.isSafeInteger(n) || n < 0)
        )
      )
        throw reportError();
      new Intl.DateTimeFormat('en', { timeZone: saved.timeZone });
      this.state = saved;
    } catch (error) {
      if (error.code !== 'ENOENT') this.unreadable = true;
    }
    this.calendar = new Intl.DateTimeFormat('en-CA', {
      timeZone: this.state.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  }
  day(at) {
    const parts = Object.fromEntries(this.calendar.formatToParts(at).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  record({ at, confirmedDelta, estimatedDelta }) {
    if (this.unreadable) return;
    const day = this.day(at),
      totals = this.state.days[day] ?? [0, 0];
    this.state.days[day] = [
      totals[0] + Math.round(confirmedDelta * NANO),
      totals[1] + Math.round(estimatedDelta * NANO),
    ];
    this.state.trackingSince = Math.min(this.state.trackingSince ?? at, at);
    this.dirty = true;
    this.flush();
  }
  flush() {
    if (!this.dirty) return;
    const tmp = join(this.directory, `.usage-${randomUUID()}.tmp`);
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.file);
      this.dirty = false;
    } catch {
      // Preserve the last valid file and retry the in-memory update on the next event or read.
      try {
        unlinkSync(tmp);
      } catch {}
    }
  }
  report(exportDays = {}) {
    this.flush();
    if (this.unreadable || this.dirty) throw reportError();
    const today = this.day(this.now()),
      weekStart = monday(today);
    const weekly = new Map(),
      all = [0, 0];
    const days = {...this.state.days};
    for (const [day, amounts] of Object.entries(exportDays)) {
      days[day] = [...(days[day] ?? [0, 0])];
      add(days[day], amounts);
    }
    const firstExport = Object.keys(exportDays).sort()[0];
    const exportSince = firstExport ? Math.min(this.now(), Date.parse(firstExport + 'T00:00:00')) : null;
    for (const [key, amounts] of Object.entries(days)) {
      const week = monday(key);
      const aggregate = weekly.get(week) ?? [0, 0];
      add(aggregate, amounts);
      weekly.set(week, aggregate);
      add(all, amounts);
    }
    const empty = [0, 0];
    return {
      date: today,
      timeZone: this.state.timeZone,
      trackingSince: exportSince === null ? this.state.trackingSince : Math.min(this.state.trackingSince ?? exportSince, exportSince),
      weekStart,
      today: readable(days[today] ?? empty),
      week: readable(weekly.get(weekStart) ?? empty),
      allTime: readable(all),
      weeks: [...weekly]
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([start, amounts]) => ({ start, end: shift(start, 6), ...readable(amounts) })),
    };
  }
}
