// Chrome serializes this function into the YouTube tab's MAIN world.
export async function readYouTubeCaptions(videoId) {
  const none = { subtitleText: '' };
  const sourceOrigin = 'https://www.youtube.com';
  const maxBytes = 2_000_000;
  const isCurrent = () => {
    const url = new URL(location.href);
    return url.origin === sourceOrigin && url.pathname === '/watch' && url.searchParams.get('v') === videoId;
  };
  function timestamp(ms) {
    const hours = Math.floor(ms / 3_600_000);
    const minutes = Math.floor(ms / 60_000) % 60;
    const seconds = Math.floor(ms / 1000) % 60;
    return [hours, minutes, seconds].map(n => String(n).padStart(2, '0')).join(':') +
      '.' + String(ms % 1000).padStart(3, '0');
  }
  function convert(events, asr, durationMs) {
    const rows = [];
    for (const event of events) {
      if (!Number.isSafeInteger(event?.tStartMs) || event.tStartMs < 0 ||
          event.tStartMs >= durationMs || !Array.isArray(event.segs)) continue;
      const text = event.segs.map(s => typeof s?.utf8 === 'string' ? s.utf8 : '').join('')
        .replace(/\s+/gu, ' ').trim();
      if (text) rows.push({ start: event.tStartMs, length: event.dDurationMs, text });
    }
    rows.sort((a, b) => a.start - b.start);
    const cues = [];
    for (const [i, row] of rows.entries()) {
      const end = Math.min(durationMs, Number.isSafeInteger(row.length) && row.length > 0
        ? row.start + row.length : (rows[i + 1]?.start ?? row.start + 4000));
      if (end <= row.start) continue;
      const prev = cues.at(-1);
      if (prev && prev.end > row.start) {
        if (row.text === prev.text) {
          prev.end = Math.max(prev.end, end);
          continue;
        }
        // Rolling ASR windows sometimes repeat the last words of the previous cue.
        if (asr) {
          const before = prev.text.split(' '), after = row.text.split(' ');
          for (let n = Math.min(before.length, after.length, 32); n > 0; n--) {
            if (before.slice(-n).join(' ') !== after.slice(0, n).join(' ')) continue;
            row.text = after.slice(n).join(' ');
            break;
          }
          if (!row.text) {
            prev.end = Math.max(prev.end, end);
            continue;
          }
        }
        if (prev.start === row.start) {
          prev.text += ' ' + row.text;
          prev.end = Math.max(prev.end, end);
          continue;
        }
        prev.end = row.start;
      }
      cues.push({ start: row.start, end, text: row.text });
    }
    if (!cues.length) return '';
    const blocks = ['WEBVTT'];
    const encoder = new TextEncoder();
    let bytes = 6;
    for (const cue of cues) {
      const literal = cue.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const block = timestamp(cue.start) + ' --> ' + timestamp(cue.end) + '\n' + literal;
      bytes += 2 + encoder.encode(block).length;
      if (bytes > maxBytes) return '';
      blocks.push(block);
    }
    return blocks.join('\n\n');
  }
  try {
    if (!/^[\w-]{11}$/.test(videoId) || !isCurrent()) return none;
    const player = document.getElementById('movie_player');
    const playerId = player?.getVideoData?.()?.video_id;
    if (playerId && playerId !== videoId) return none;
    const active = player?.getPlayerResponse?.();
    if (active?.videoDetails?.videoId === videoId && active.playabilityStatus?.status &&
        active.playabilityStatus.status !== 'OK') return none;
    const response = [active, window.ytInitialPlayerResponse]
      .find(r => r?.videoDetails?.videoId === videoId && r.captions?.playerCaptionsTracklistRenderer);
    if (!response || (response.playabilityStatus?.status && response.playabilityStatus.status !== 'OK'))
      return none;
    const list = response.captions.playerCaptionsTracklistRenderer;
    if (!Array.isArray(list.captionTracks)) return none;
    const tracks = list.captionTracks.map(track => {
      if (typeof track?.baseUrl !== 'string') return null;
      try {
        const url = new URL(track.baseUrl, sourceOrigin);
        if (url.origin === sourceOrigin && !url.username && !url.password && url.pathname === '/api/timedtext' &&
            url.searchParams.getAll('v').length === 1 && url.searchParams.get('v') === videoId &&
            !url.searchParams.has('tlang')) return { url, language: track.languageCode, asr: track.kind === 'asr', isDefault: track.isDefault };
      } catch { /* An unusable descriptor cannot be a source caption track. */ }
      return null;
    });
    const audio = list.audioTracks?.[list.defaultAudioTrackIndex ?? 0];
    const preferred = tracks[audio?.defaultCaptionTrackIndex] ??
      tracks.find(t => t?.isDefault) ?? tracks.find(t => t?.asr) ?? tracks.find(Boolean);
    if (!preferred) return none;
    const track = tracks.find(t => t && preferred.language && t.language === preferred.language && !t.asr) ?? preferred;
    const url = track.url;
    url.searchParams.set('fmt', 'json3');
    const result = await fetch(url.href, { mode: 'same-origin', credentials: 'same-origin',
      redirect: 'error', signal: AbortSignal.timeout(6000) });
    if (!result.ok || !result.body || Number(result.headers.get('content-length')) > maxBytes) {
      await result.body?.cancel();
      return none;
    }
    const reader = result.body.getReader();
    const decoder = new TextDecoder();
    let raw = '', received = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes || !isCurrent()) {
        await reader.cancel();
        return none;
      }
      raw += decoder.decode(value, { stream: true });
    }
    const events = JSON.parse(raw + decoder.decode())?.events;
    if (!Array.isArray(events) || !isCurrent()) return none;
    const lengthMs = Math.round(Number(response.videoDetails.lengthSeconds) * 1000);
    const durationMs = lengthMs > 0 && lengthMs < 3_600_000_000 ? lengthMs : 3_599_999_999;
    return { subtitleText: convert(events, track.asr, durationMs) };
  } catch {
    // Missing, expired or restricted tracks leave the normal player settings intact.
    return none;
  }
}
