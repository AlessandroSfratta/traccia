// Times in this module and on the wire use seconds on the original video timeline.
const timestamp = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{3})$/;
function seconds(value) {
  const match = timestamp.exec(value);
  if (!match || Number(match[3]) > 59 || (match[1] && Number(match[2]) > 59)) return NaN;
  return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
}
function plainText(value) {
  return value
    .replace(/<[^>]*>/g, '')
    .replace(
      /&(amp|lt|gt|nbsp|quot|#39);/g,
      (_, key) => ({ amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', '#39': "'" }[key])
    )
    .replace(/\s+/g, ' ')
    .trim();
}
export function parseSubtitles(input) {
  const cues = [];
  for (const block of input
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .split(/\n[\t ]*\n/)) {
    const lines = block.split('\n');
    if (/^(NOTE(?:\s|$)|STYLE$|REGION$)/.test(lines[0])) continue;
    const index = lines.findIndex((line) => line.includes('-->'));
    if (index < 0) continue;
    const parts = lines[index].trim().split(/\s+-->\s+/);
    const start = seconds(parts[0]),
      end = seconds((parts[1] || '').split(/\s/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
      throw new Error('Il file contiene un tempo dei sottotitoli non valido.');
    const text = plainText(lines.slice(index + 1).join(' '));
    if (text) cues.push({ start, end, text });
  }
  if (!cues.length) throw new Error('Nessuna battuta trovata. Scegli un file WebVTT o SRT con i tempi.');
  return cues;
}
export function makeSegments(cues, duration) {
  const sorted = cues
    .map((cue) => ({
      start: cue.start,
      end: Math.min(cue.end, duration),
      text: String(cue.text ?? '').trim(),
    }))
    .filter(
      (cue) =>
        Number.isFinite(cue.start) &&
        Number.isFinite(cue.end) &&
        cue.start >= 0 &&
        cue.end > cue.start &&
        cue.text
    )
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const segments = [];
  for (const cue of sorted) {
    const last = segments.at(-1);
    if (last && last.text === cue.text && cue.start <= last.end + 0.1) {
      last.end = Math.max(last.end, cue.end);
      continue;
    }
    if (
      last &&
      cue.start - last.end <= 0.8 &&
      (cue.end - last.start <= 14 || cue.start === last.start) &&
      last.text.length + cue.text.length < 1100
    ) {
      last.text += ' ' + cue.text;
      last.end = Math.max(last.end, cue.end);
    } else {
      if (last && cue.start < last.end) last.end = cue.start;
      segments.push({ ...cue, id: String(segments.length) });
    }
  }
  return segments.filter((item) => item.end > item.start);
}
