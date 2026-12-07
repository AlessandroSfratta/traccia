import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readYouTubeCaptions } from '../extension/youtube-captions.js';
import { parseSubtitles } from '../server/subtitles.mjs';

const id = 'abcdefghijk';
const elsewhere = 'ABCDEFGHIJK';
const watch = 'https://www.youtube.com/watch?v=' + id;
const timed = 'https://www.youtube.com/api/timedtext?v=' + id;
const track = { baseUrl: timed + '&lang=en', languageCode: 'en', kind: 'asr' };
const cue = (tStartMs, dDurationMs, text) => ({ tStartMs, dDurationMs, segs: [{ utf8: text }] });
const metadata = (tracks, videoId = id) => ({
  videoDetails: { videoId, lengthSeconds: '200' },
  playabilityStatus: { status: 'OK' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
});
function fixture({ tracks = [track], active, initial, events = [cue(0, 1000, 'Hello')],
  reply, playerId = id, page = watch } = {}) {
  const seen = [];
  const location = { href: page };
  const player = { getVideoData: () => ({ video_id: playerId }),
    getPlayerResponse: () => active === undefined ? metadata(tracks) : active };
  const context = { location, window: { ytInitialPlayerResponse: initial },
    document: { getElementById: () => player }, URL, AbortSignal, TextDecoder, TextEncoder,
    fetch: async (url, options) => {
      seen.push({ url: new URL(url), options });
      return reply ? reply(location) : Response.json({ events });
    } };
  // Execute the same serialized function Chrome injects into a tab.
  return { seen, run: () => runInNewContext('(' + readYouTubeCaptions.toString() + ')("' + id + '")', context) };
}

test('reads only a same-video source caption track and preserves literal code and ASR timing', async () => {
  const f = fixture({ events: [
    { tStartMs: 0, id: 1 }, cue(0, 3000, 'Run npm install'),
    cue(2000, 3000, 'npm install then'), cue(3000, 2000, 'then'),
    cue(5000, 950, 'again'), cue(5950, 1000, 'again'),
    cue(8000, 1000, 'Map<T> & IDs'), cue(9000, 1000, '\n'),
  ] });
  const result = await f.run();
  assert.deepEqual(Object.keys(result), ['subtitleText']);
  assert.deepEqual(parseSubtitles(result.subtitleText), [
    { start: 0, end: 2, text: 'Run npm install' }, { start: 2, end: 5, text: 'then' },
    { start: 5, end: 5.95, text: 'again' }, { start: 5.95, end: 6.95, text: 'again' },
    { start: 8, end: 9, text: 'Map<T> & IDs' },
  ]);
  assert.equal(f.seen.length, 1);
  assert.equal(f.seen[0].url.searchParams.get('fmt'), 'json3');
  assert.equal(f.seen[0].url.searchParams.get('lang'), 'en');
  assert.equal(f.seen[0].options.mode, 'same-origin');
  assert.equal(f.seen[0].options.redirect, 'error');
});

test('prefers authored source-language captions over ASR and unrelated language tracks', async () => {
  const data = metadata([{ baseUrl: timed + '&lang=de', languageCode:'de' }, track,
    { baseUrl: timed + '&lang=en-US', languageCode: 'en' }]);
  data.captions.playerCaptionsTracklistRenderer.audioTracks = [{ defaultCaptionTrackIndex: 1 }];
  const f = fixture({ active: metadata([track], elsewhere), initial: data });
  assert.ok((await f.run()).subtitleText);
  assert.equal(f.seen[0].url.searchParams.get('lang'), 'en-US');
});

test('rejects wrong/stale video, translated tracks, restricted pages, redirects and off-origin URLs', async () => {
  const locked = metadata([track]);
  locked.playabilityStatus.status = 'LOGIN_REQUIRED';
  const restrictedWithoutTracks = { ...locked, captions: undefined };
  for (const options of [
    { page: watch.replace(id, elsewhere) }, { page: watch.replace('www.', 'm.') }, { playerId: elsewhere },
    { active: metadata([track], elsewhere) }, { active: locked },
    { active: restrictedWithoutTracks, initial: metadata([track]) },
    ...[timed.replace('www.youtube.com','example.org'), timed.replace(id, elsewhere),
      timed + '&v=' + elsewhere, timed + '&tlang=it', timed.replace('/api/timedtext','/redirect'),
      timed.replace('https://','https://user@')].map(baseUrl => ({ tracks: [{ ...track, baseUrl }] })),
  ]) {
    const f = fixture(options);
    assert.equal((await f.run()).subtitleText, '');
    assert.equal(f.seen.length, 0);
  }
  for (const reply of [
    () => new Response(null, {status:403}), () => new Response(''),
    () => new Response('<html>Consent</html>'), () => { throw new Error('redirect'); },
    () => Response.json({ events: [{ tStartMs: 1, segs: [] }] }),
    location => { location.href = watch.replace(id, elsewhere); return Response.json({ events: [cue(0, 900, 'old')] }); },
    () => new Response('x'.repeat(2_000_001)), () => new Response('small',{headers:{'content-length':'5000000'}}),
    () => Response.json({events:[cue(0,900,'<'.repeat(530000))]}),
  ]) {
    const f = fixture({ reply });
    assert.equal((await f.run()).subtitleText, '');
    assert.equal(f.seen.length, 1);
  }
});
