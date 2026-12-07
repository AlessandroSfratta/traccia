# Traccia

I use YouTube to study. When a lesson is in a language I’m still learning, translating every sentence makes it hard to follow the code on screen. I built Traccia so I could listen in my own language, pause to try an example, and pick up where I left off.

— Alessandro Sfratta

## Install

You’ll need **desktop Chrome 116+**, **Node.js 22+**, and **your own OpenRouter API key**. Both installation methods use a companion service that runs on your computer.

- **Chrome Web Store.** Version 0.3.0 has been submitted to Google for review. While review is pending, use the manual installation below. Once Google publishes the listing, install Traccia from the store and download the companion ZIP separately. [Chrome Web Store listing](https://chromewebstore.google.com/detail/ngpgkjgiehefmjeppndpncpikhhimmdd) · [Download the companion](https://github.com/AlessandroSfratta/traccia/releases/download/companion-v0.3.0/traccia-companion.zip)
- **Manual installation.** Download and extract the source code, or clone the `main` branch. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the `extension` folder. This download includes the companion. [Download the source ZIP](https://github.com/AlessandroSfratta/traccia/archive/refs/heads/main.zip)

For either method, start the companion from the folder containing `package.json`:

```sh
npm start
```

Keep the terminal open while you watch. Open **Traccia → Settings**, enter your OpenRouter key, and save it. The companion listens on `127.0.0.1:43187` and keeps the key on your computer. [Companion setup guide](https://github.com/AlessandroSfratta/traccia/blob/main/COMPANION.md) · [Get an OpenRouter key](https://openrouter.ai/settings/keys)

## Watch a lesson

Open a YouTube video and click Traccia. Pick your listening language and voice, then start dubbing. Traccia detects the source language and uses OpenRouter’s API for transcription, translation and speech. The default voice is **Charon**, speaking Italian.

| Speech source | When to use it |
| --- | --- |
| **YouTube video link** | For a public video. Gemini analyses the full video up front, so the initial wait and charge reflect its length. |
| **Subtitle file** | For an SRT or VTT file up to 2 MB. Traccia follows the supplied timings and skips video analysis. |
| **Tab audio** | To try part of a long lecture. Traccia processes the audio you play in chunks of up to eight seconds. The voice follows with a short delay. |

With links or subtitle files, Traccia starts with 15 seconds of the timeline ready and prepares up to five minutes ahead. Green lines above the YouTube timeline show which sections have been translated and voiced. The dub follows YouTube’s playback controls. Reopening the same video within 30 seconds can recover the session after an accidental tab closure.

## Costs and privacy

OpenRouter bills your key for usage. Set a default spending limit in **Settings**, or override it for one session. A limit of **0 USD** blocks new paid requests. Traccia checks the estimated cost before each request. The final charge can vary. **Usage report** shows daily, weekly and all-time totals recorded locally.

Depending on the source, Traccia sends a public video link, subtitle text or audio clips to OpenRouter and its providers. Use videos you have permission to process. [Privacy policy](https://github.com/AlessandroSfratta/traccia/blob/main/PRIVACY.md)

## Contribute

Got a feature idea or a lecture that’s tricky to dub? Feature proposals and bug reports are welcome in Issues. You can submit a code change through a pull request. For a playback bug, include the speech source, language and steps to reproduce it. Please leave API keys and private video content out of your report. [Open an issue](https://github.com/AlessandroSfratta/traccia/issues) · [Pull requests](https://github.com/AlessandroSfratta/traccia/pulls)

Run `npm test` from the repository root to test with simulated providers and no API charges.

## License

Traccia’s original code is available under the **MIT License**. The Buy Me a Coffee name and cup logo belong to their respective owner. [License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
