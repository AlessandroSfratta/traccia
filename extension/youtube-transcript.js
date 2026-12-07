// Serialized by chrome.scripting.executeScript into the watch page's isolated world.
// Only read the transcript controls and captions that YouTube renders for this video.
export async function readYouTubeTranscript(videoId) {
  const empty = { subtitleText: '' };
  const pageMatches = () => {
    const url = new URL(location.href);
    return url.origin === 'https://www.youtube.com' && url.pathname === '/watch' && url.searchParams.get('v') === videoId;
  };
  if (!/^[\w-]{11}$/.test(videoId) || !pageMatches()) return empty;

  const watch = [...document.querySelectorAll('ytd-watch-flexy[video-id], ytd-watch-grid[video-id]')]
    .find(el => el.getAttribute('video-id') === videoId);
  if (!watch) return empty;
  const sameVideo = () => pageMatches() && watch.isConnected !== false && watch.getAttribute('video-id') === videoId;
  const duration = watch.querySelector('video.html5-main-video')?.duration;
  if (!Number.isFinite(duration) || duration <= 0 || duration > 86400) return empty;

  const rowsSelector = 'transcript-segment-view-model, ytd-transcript-segment-renderer';
  const panels = () => [...watch.querySelectorAll('ytd-engagement-panel-section-list-renderer[visibility$="EXPANDED"]')];
  const visible = el => el && !el.disabled && el.getClientRects().length > 0;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (find, ms) => {
    const end = Date.now() + ms;
    while (sameVideo()) {
      const match = find();
      if (match || Date.now() >= end) return match;
      await sleep(120);
    }
    return null;
  };
  const transcriptPanel = () => panels().find(p => p.querySelector(rowsSelector));
  const edgeTolerance = Math.min(60, Math.max(6, duration * 0.1));
  const oldPanels = new Set(panels());
  let openedTranscript = false, expandedDescription = false, activePanel;
  function showButton() {
    // This typed section exists independently of the display language.
    const button = watch.querySelector('ytd-video-description-transcript-section-renderer button');
    if (visible(button)) return button;
    const show = /^(show transcript|mostra trascrizione|mostrar transcripci[oó]n|afficher la transcription|transkript anzeigen|mostrar transcri[çc][aã]o|文字起こしを表示|文字稿を表示|显示文字稿|顯示文字稿)$/iu;
    return [...watch.querySelectorAll('#description button, ytd-structured-description-content-renderer button')]
      .find(el => visible(el) && show.test((el.textContent || el.getAttribute('aria-label') || '').trim()));
  }
  function startAt(row) {
    const time = row.querySelector('.ytwTranscriptSegmentViewModelTimestamp, .segment-timestamp')?.textContent?.trim();
    if (!/^(?:\d{1,2}:)?\d{1,3}:[0-5]\d$/.test(time || '')) return NaN;
    return time.split(':').reduce((seconds, value) => seconds * 60 + Number(value), 0);
  }

  try {
    activePanel = transcriptPanel();
    if (!activePanel) {
      let button = showButton();
      if (!button) {
        const expand = watch.querySelector('#description-inline-expander #expand, #description #expand');
        if (!visible(expand)) return empty;
        expand.click();
        expandedDescription = true;
        button = await until(showButton, 1500);
      }
      if (!button || !sameVideo()) return empty;
      button.click();
      openedTranscript = true;
      let selectedTab;
      activePanel = await until(() => {
        const panel = transcriptPanel();
        if (panel) {
          // YouTube can append a long transcript in batches after opening it.
          const rows = panel.querySelectorAll(rowsSelector);
          const last = rows[rows.length - 1];
          return last && duration - startAt(last) <= edgeTolerance ? panel : null;
        }
        // Some layouts combine Chapters and Transcript in a single panel.
        const labels = /^(transcript|trascrizione|transcripci[oó]n|transcription|transkript|transcri[çc][aã]o|文字起こし|文字稿)$/iu;
        for (const opened of panels()) {
          if (oldPanels.has(opened)) continue;
          const tab = [...opened.querySelectorAll('[role="tab"][aria-selected="false"]')].find(
            item => visible(item) && labels.test(item.textContent?.trim() || ''));
          if (tab && tab !== selectedTab) {
            selectedTab = tab;
            tab.click();
          }
        }
        return null;
      }, 6500);
    }
    if (!activePanel || !sameVideo()) return empty;
    // Do not export a search result or a loading window as a whole transcript.
    if (activePanel.querySelector('input:not([type]), input[type="text"], input[type="search"]')?.value?.trim()
      || activePanel.querySelector('[aria-busy="true"], [aria-rowcount="-1"]')) return empty;

    const rows = activePanel.querySelectorAll(rowsSelector);
    const cues = [];
    let declaredSize = 0;
    for (const row of rows) {
      declaredSize = Math.max(declaredSize, Number(row.getAttribute('aria-setsize')) || 0);
      const text = row.querySelector('span[role="text"], .segment-text')?.textContent?.replace(/\s+/gu, ' ').trim();
      const start = startAt(row);
      if (!text || !Number.isFinite(start)) return empty;
      const prev = cues.at(-1);
      if (start >= duration || (prev && prev.start > start)) return empty;
      if (prev?.start === start) {
        if (prev.text !== text) prev.text += ' ' + text;
      } else {
        cues.push({ start, text });
      }
    }
    if (declaredSize > rows.length || !cues.length || cues[0].start > edgeTolerance ||
      duration - cues.at(-1).start > edgeTolerance) return empty;

    function stamp(seconds) {
      const ms = Math.round(seconds * 1000);
      const two = n => String(n).padStart(2, '0');
      return two(Math.floor(ms / 3600000)) + ':' + two(Math.floor(ms / 60000) % 60) + ':' +
        two(Math.floor(ms / 1000) % 60) + '.' + String(ms % 1000).padStart(3, '0');
    }
    const lines = ['WEBVTT\n\n'];
    const encoder = new TextEncoder();
    let size = 8;
    for (let i = 0; i < cues.length; i++) {
      const {start, text} = cues[i];
      // The panel labels starts to the nearest second and does not expose cue ends.
      const end = Math.min(cues[i + 1]?.start ?? duration, start + 12);
      if (Math.round(end * 1000) <= start * 1000) return empty;
      const escaped = text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
      const line = stamp(start) + ' --> ' + stamp(end) + '\n' + escaped + '\n\n';
      size += encoder.encode(line).length;
      if (size > 2_000_000) return empty;
      lines.push(line);
    }
    return { subtitleText: lines.join('') };
  } finally {
    if (sameVideo()) {
      // Preserve a panel already open before dubbing. A different collapsed panel
      // becoming visible on the same watch page does not grant ownership of it.
      if (openedTranscript) {
        const opened = activePanel ?? panels().find(p => /transcript/.test(p.getAttribute('target-id') || ''));
        if (opened && !oldPanels.has(opened) && panels().includes(opened))
          opened.querySelector('#visibility-button button, #visibility-button tp-yt-paper-icon-button')?.click();
      }
      if (expandedDescription) {
        const collapse = watch.querySelector('#description-inline-expander #collapse, #description #collapse');
        if (visible(collapse)) collapse.click();
      }
    }
  }
}
