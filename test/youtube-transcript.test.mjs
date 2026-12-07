import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readYouTubeTranscript } from '../extension/youtube-transcript.js';
import { parseSubtitles } from '../server/subtitles.mjs';

const videoId = 'ygXn5nV5qFc';

// Model the elements YouTube exposes, including its initial collapsed description.
function watchPage(t, { entries, duration = 18931, open = true, legacy = false, filter = '', total, navigate = false, chapters = false }) {
  const old = { document: globalThis.document, location: globalThis.location };
  const actions = [];
  let expanded = false;
  const rows = entries.map(([stamp, words]) => ({
    getAttribute: name => name === 'aria-setsize' ? String(total ?? -1) : null,
    querySelector(selector) {
      if (selector.includes(legacy ? '.segment-timestamp' : '.ytwTranscriptSegmentViewModelTimestamp')) return { textContent: stamp };
      if (selector.includes(legacy ? '.segment-text' : 'span[role="text"]')) return { textContent: words };
      return null;
    },
  }));
  const button = click => ({click, getClientRects: () => [1], disabled: false, textContent: ''});
  const panel = {
    querySelector(selector) {
      if (selector.includes('transcript-segment')) return open && !chapters ? rows[0] : null;
      if (selector.includes('input')) return filter ? { value: filter } : null;
      if (selector.includes('#visibility-button')) return button(() => { open = false; actions.push('close'); });
      return null;
    },
    querySelectorAll(selector) {
      if (selector.includes('transcript-segment')) return chapters ? [] : rows;
      if (selector.includes('[role="tab"]') && chapters) {
        return [{ ...button(() => { chapters = false; actions.push('tab'); }), textContent: 'Trascrizione' }];
      }
      return [];
    },
    getAttribute: () => null,
  };
  const watch = {
    getAttribute: () => videoId,
    querySelectorAll: selector => selector.includes('engagement-panel') ? open ? [panel] : [] : [],
    querySelector(selector) {
      if (selector.includes('video.html5-main-video')) return { duration };
      if (selector.includes('description-transcript-section') && expanded) {
        return button(() => { open = true; actions.push('open'); if (navigate) globalThis.location.href = 'https://www.youtube.com/watch?v=otherVideo1'; });
      }
      if (selector.includes('#expand') && !expanded) return button(() => { expanded = true; actions.push('expand'); });
      if (selector.includes('#collapse') && expanded) return button(() => { expanded = false; actions.push('collapse'); });
      return null;
    },
  };
  globalThis.document = { querySelectorAll: () => [watch] };
  globalThis.location = { href: 'https://www.youtube.com/watch?v='+videoId+'&list=playlist' };
  t.after(() => {
    for (const [k,v] of Object.entries(old)) {
      if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
    }
  });
  return actions;
}

for (const legacy of [false,true]) test(`reads ${legacy ? 'legacy' : 'modern'} transcript across hours, combining same-second labels`, async t => {
  const actions = watchPage(t, {entries:[['0:01','Start'], ['0:01','with <T>'], ['1:00:00','An hour in'], ['5:15:24','End']], legacy});
  const {subtitleText} = await readYouTubeTranscript(videoId);
  assert.deepEqual(parseSubtitles(subtitleText).map(({start,text}) => [start,text]), [[1,'Start with <T>'],[3600,'An hour in'],[18924,'End']]);
  assert.deepEqual(actions, []);
});

test('opens the built-in transcript and only closes panels it opened', async t => {
  const actions = watchPage(t, {duration:60, entries:[['0:00','A'],['0:57','B']], open:false});
  assert.ok((await readYouTubeTranscript(videoId)).subtitleText.startsWith('WEBVTT'));
  assert.deepEqual(actions,['expand','open','close','collapse']);
});

test('switches the newly opened Chapters panel to its Transcript tab', async t => {
  const actions = watchPage(t, {duration:60, entries:[['0:00','A'],['0:57','B']], open:false, chapters:true});
  assert.ok((await readYouTubeTranscript(videoId)).subtitleText.startsWith('WEBVTT'));
  assert.deepEqual(actions,['expand','open','tab','close','collapse']);
});

test('drops a partial list when accessibility metadata declares more rows', async t => {
  watchPage(t, {duration:60, entries:[['0:00','A'],['0:57','B']], total:22});
  assert.equal((await readYouTubeTranscript(videoId)).subtitleText,'');
});

test('does not send a partial window or an actively searched transcript', async t => {
  watchPage(t, {entries:[['3:12:34','A'],['3:12:44','B']], filter:'token'});
  assert.equal((await readYouTubeTranscript(videoId)).subtitleText,'');
});

test('rejects a virtual window in the middle even without accessibility counts', async t => {
  watchPage(t, {entries:[['3:12:34','A'],['3:12:44','B']]});
  assert.equal((await readYouTubeTranscript(videoId)).subtitleText,'');
});

test('abandons rows and cleanup after a YouTube navigation', async t => {
  const actions = watchPage(t, {duration:60, entries:[['0:00','Wrong video']], open:false, navigate:true});
  assert.equal((await readYouTubeTranscript(videoId)).subtitleText,'');
  assert.deepEqual(actions,['expand','open']);
});

test('enforces the companion limit in UTF-8 bytes', async t => {
  watchPage(t, {duration:30, entries:[['0:00','界'.repeat(670000)],['0:29','End']]});
  assert.equal((await readYouTubeTranscript(videoId)).subtitleText,'');
});
