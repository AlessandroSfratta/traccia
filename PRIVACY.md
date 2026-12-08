# Traccia privacy policy

Updated December 8, 2026

Traccia dubs YouTube lessons into the language you choose. Its Chrome extension controls playback. A companion service on your computer sends the material needed for the dub to OpenRouter using your own API key. OpenRouter routes it to the providers serving the selected models. Traccia operates without a developer-hosted processing server, advertising, or behavioral analytics.

## What each listening mode sends

- **Public video link.** In version 0.3.1, when you start a video longer than 30 minutes, Traccia first looks for a timed caption track on YouTube. If it finds a usable track, the companion sends the subtitle text and related context to OpenRouter for editing and translation, as it does for a subtitle file. For shorter videos, or when usable captions are unavailable, the companion sends the canonical YouTube video URL, title and duration through OpenRouter to Google Gemini. Gemini analyzes the entire public video, including passages you may never watch. For videos over 3 hours without usable captions, Traccia asks you to choose a subtitle file or capture tab audio. Version 0.3.0 sends the link directly for whole-video analysis.
- **Subtitle file.** Starting this mode sends the text from the SRT or VTT file you picked for context and translation. Requests can include the video title, caption identifiers, timings and a working glossary.
- **Tab audio.** Starting capture sends short audio chunks from the chosen YouTube tab for speech recognition. They can include voices, music and other sounds playing in that tab. Traccia requests the tab’s audio stream, not microphone or camera access.

For each mode, OpenRouter processes source text, the requested listening language and related context to create a spoken script. Speech synthesis receives the translated lines and chosen voice and returns audio. The current integration uses Google Gemini for public video analysis and voice, GPT-5.4 mini for text editing and translation, and Microsoft MAI-Transcribe for tab audio.

## Full-video export

Starting **Translate & Download** gives the companion the video ID, target language, model preferences and spending limit. The companion contacts YouTube for the original media and captions. It sends caption text, timings, and global context to the configured OpenRouter text models. For the speech stage, it sends the validated script and selected voice to OpenRouter, using long blocks if the full script exceeds the estimated request capacity. All four model stages run through OpenRouter. Media acquisition, timing, muxing and packaging run on your computer.

Exports persist across browser restarts. Chrome stores the job ID, video ID, language, settings, progress, costs and download status so the service worker can resume monitoring and download the archive. The downloads permission saves your finished ZIP. Alarms check progress while the popup is closed. Source media, scripts, generated audio, the job ledger and the archive stay in the job directory under `.traccia/exports/` until you remove it. To delete an export, stop the companion, remove that job directory and delete the ZIP from Downloads. Daily cost totals also persist in `.traccia/exports/.usage/` so cleanup preserves your reports. To erase the export’s cost history as well, remove its matching JSON file there. Archive access uses a time-limited local download link.

## Browser and local service

Traccia inspects the active tab and main-frame navigation to identify supported YouTube videos. Opening a watch page can send the video ID and a temporary session ID to the local companion to look for a recent session. A match can restore its prepared work. Player position, pause, speed and seeking events keep the dub in step with the video. The extension and companion communicate on the computer’s loopback interface. The companion contacts OpenRouter over HTTPS.

- **Preferences.** Chrome extension storage keeps your interface language, listening language, voice and default spending limit. Temporary Chrome session storage links the tab, document and video to their active session.
- **API key.** Saving a key in Settings writes it to `.env.local` in the companion directory with owner-only permissions on supported systems. It is a local credential file, not an encrypted vault. The companion also supports a key supplied through an environment variable or `.env`. Settings shows a masked preview of the saved key. The companion uses the full key to authenticate with OpenRouter.
- **Session data.** During dubbing, the companion keeps the working transcript, translations, generated audio, playback progress and session costs in memory. Selecting Stop ends the session. Closing the tab normally starts a 30-second recovery window, after which the companion releases the abandoned session. A stale active session expires after roughly 90 seconds of inactivity plus the cleanup interval. Short-lived retired session IDs prevent late requests from starting old sessions again.
- **Costs.** The companion may send a generation ID back to OpenRouter to find the final charge. It stores daily spending totals, estimates and calendar information locally in `.traccia/usage.json`. This file survives the end of the session. Opening the report reads the local figures. Selecting **Fetch from OpenRouter** also requests daily, weekly and lifetime totals for the API key. Those totals may include spending from other apps using that key.

## External services and Limited Use

Traccia uses and transfers data from Chrome APIs only to provide and operate the dubbing features described here. This use complies with the [Chrome Web Store User Data Policy and its Limited Use requirements](https://developer.chrome.com/docs/webstore/program-policies/limited-use). Traccia does not sell personal data or use browsing activity for advertising or credit decisions.

OpenRouter and its model providers process requests under their own privacy and retention terms. Those terms can depend on the provider and your account settings. The local 30-second window applies to Traccia’s session on your computer. Consult the [OpenRouter privacy policy](https://openrouter.ai/privacy) and [data collection documentation](https://openrouter.ai/docs/guides/privacy/data-collection) for remote processing.

Links for managing OpenRouter keys and supporting the project through Buy Me a Coffee open those sites when you click. Their own policies apply on those sites.

## Your controls and contact

Choose the source before starting a dub. Use content you have permission to process. You can stop capture, replace the key or change the spending limit in Traccia. To erase local spending history, stop the companion, then remove `.traccia/usage.json`. To remove a local key, stop the companion and remove it from its credential file or environment variable. You can also [revoke the key at OpenRouter](https://openrouter.ai/settings/keys). Removing the extension clears its Chrome extension storage. The companion’s files remain under your control.

For a privacy question, use the developer contact on Traccia’s Chrome Web Store listing or the [project support page](https://github.com/AlessandroSfratta/traccia/issues). Keep API keys out of support requests.
