# Traccia

I use YouTube to study. When a lesson is in a language I’m still learning, translating every sentence makes it hard to follow the code on screen. I built Traccia so I could listen in my own language, pause to try an example, and pick up where I left off.

— Alessandro Sfratta

## Install

You’ll need **desktop Chrome 116+**, **Node.js 22+**, and **your own OpenRouter API key**. A small service called the companion runs on your computer and prepares the audio. [Get Node.js](https://nodejs.org/en/download) · [Get an OpenRouter key](https://openrouter.ai/settings/keys)

### From GitHub

1. **[Download Traccia for Chrome (.zip)](https://github.com/AlessandroSfratta/traccia/archive/refs/heads/main.zip)** and extract it to a folder you’ll keep. The ZIP includes the extension and the companion. You can also find it on GitHub under **Code → Download ZIP**.
2. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select **`traccia-main/extension`** inside the extracted folder. It contains `manifest.json`. A **Traccia** card should appear. Keep the folder in place while the extension is installed.
4. Open a terminal in **`traccia-main`**, the folder containing `package.json`, and run the command below. Live playback starts without a build. Full-video export also needs the Python and FFmpeg setup below.

```sh
npm start
```

Keep the terminal open while you watch. In Chrome’s **Extensions** menu, open **Traccia → Settings**, enter your OpenRouter key, and save it. The companion listens on `127.0.0.1:43187` and stores your key locally.

### From the Chrome Web Store

Version 0.3.0 has been submitted for review. Until Google publishes it, use the GitHub steps above. Once it’s available, install Traccia from the Store, then download and start the companion using its setup guide. [Chrome Web Store listing](https://chromewebstore.google.com/detail/ngpgkjgiehefmjeppndpncpikhhimmdd) · [Companion download and setup](COMPANION.md)

## Watch a lesson

Open a YouTube video and click Traccia. Pick your listening language and voice, then start dubbing. The default is Italian with the **Charon** voice.

Traccia detects the source language and uses OpenRouter’s API for transcription, translation and speech. Before generating the voice track, it edits the translation for natural speech and pays attention to library names, commands and flags. OpenRouter is currently the only supported API service.

You can change the interface language separately in **Settings**. Choose English, Italian, Spanish, French, German, Japanese, Chinese or Portuguese.

| Speech source | When to use it |
| --- | --- |
| **YouTube video link** | In 0.3.1, Traccia first looks for YouTube captions if the video is longer than 30 minutes. When it finds a usable track, OpenRouter processes the caption text. Otherwise Gemini analyses the entire public video, up to 3 hours. For a longer video without usable captions, choose a subtitle file or tab audio. |
| **Subtitle file** | For an SRT or VTT file up to 2 MB. Traccia follows the supplied timings and skips video analysis. |
| **Tab audio** | To try part of a long lecture. Traccia processes the audio you play in chunks of up to eight seconds. The voice follows with a short delay. |

With links or subtitle files, Traccia starts with 15 seconds of the timeline ready and prepares up to five minutes of dubbing ahead. Whole-video analysis, when used, runs up front and its cost reflects the full video length. Green lines above the YouTube timeline show which sections have been translated and voiced. The dub follows YouTube’s playback controls. Reopening the same video within 30 seconds can recover the session after an accidental tab closure.

## Costs and privacy

OpenRouter bills your key for usage. Set a default spending limit in **Settings**, or override it for one session. A limit of **0 USD** blocks new paid requests. Traccia checks the estimated cost before each request. The final charge can vary. **Usage report** shows daily, weekly and all-time totals recorded locally.

Depending on the source, Traccia sends a public video link, subtitle text or audio clips to OpenRouter and its providers. Use videos you have permission to process. [Privacy policy](https://github.com/AlessandroSfratta/traccia/blob/main/PRIVACY.md)

## Translate & Download

Version 0.4.0 can export a captioned YouTube video for offline study. Install the export dependencies in the companion, open a watch page, choose your listening language and spending limit, then click **Translate & Download**. Keep the companion running. You can close the popup while Chrome waits for the ZIP. [Export setup](COMPANION.md#offline-video-export)

The companion fetches one recording and its timed captions, builds a glossary across the whole transcript, edits the original, translates it and checks the translation against the source. The default speech model receives the complete validated script in a single request when the estimated text and audio fit its published limits. Longer scripts are read in long blocks, with the same voice chosen in the popup for the whole export. Blocks start at their original timestamps, preserving pauses between them. The original subtitle timings remain available; individual words within a block can move relative to those timings. GPT-5.4 mini edits the captions in their original language, translates their meaning using the topic and nearby lines, then checks the result against the original. Settings lets you change the models for each text stage and for speech (Gemini 3.8 Flash Lite TTS). All model inference runs through OpenRouter.

The ZIP contains a dubbed MP4, a WAV track, the original, edited and translated transcripts as TXT, timed SRT, transcript JSON and export metadata. Costs and progress appear in the popup. Resume an interrupted export on the same watch page with the same language and models. A finished job can download its ZIP again without repeating inference.

The downloader selects up to **1080p**. It preserves lower source resolutions. FFmpeg copies compatible video streams into the MP4 and places the translated audio alongside them.

For a future playlist view, we’re looking at how YTDLP Online lets people filter lessons by title, select a range and apply audio and subtitle settings to several videos at once. In Traccia, that could mean choosing just the lessons you need, setting one Italian voice for the group and seeing the estimated dubbing cost before starting. [Playlist interface reference](https://ytdlp.online/it/playlist-downloader)

## Contribute

Got a feature idea or a lecture that’s tricky to dub? Feature proposals and bug reports are welcome in Issues. You can submit a code change through a pull request. For a playback bug, include the speech source, language and steps to reproduce it. Please leave API keys and private video content out of your report. [Open an issue](https://github.com/AlessandroSfratta/traccia/issues) · [Pull requests](https://github.com/AlessandroSfratta/traccia/pulls)

Run `npm test` from the repository root for the extension and Node companion. After installing the export dependencies, run the Python suite with `.traccia/export-venv/bin/python -m unittest discover -s test -p 'test_export*.py'`. Both suites use simulated AI providers.

The optional browser smoke test uses a temporary Chromium profile and a fixture companion. Install Playwright in the test environment, run `python -m playwright install chromium`, then run `python test/browser/export_smoke.py` with that interpreter.

## License

Traccia’s original code is available under the **MIT License**. The Buy Me a Coffee name and cup logo belong to their respective owner. [License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
