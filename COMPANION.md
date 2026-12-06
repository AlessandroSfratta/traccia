# Set up the Traccia companion

Traccia helps you follow a YouTube lesson in a language you know. The Chrome extension controls playback. This small service runs on your computer and talks to OpenRouter using your own key. You need desktop Chrome 116 or later and [Node.js 22 or later](https://nodejs.org/en/download).

1. [Download the companion ZIP](https://github.com/AlessandroSfratta/traccia/releases/download/companion-v0.3.0/traccia-companion.zip) and extract it to a folder you want to keep. This is the small `traccia-companion.zip` release asset.
2. Open a terminal in the folder containing `package.json`. Run `npm start` and leave the terminal open while you watch. No `npm install` is needed. The service listens only on `127.0.0.1:43187`. Press Ctrl+C to stop it.
3. Open Traccia in Chrome and select **Settings**. Enter your own [OpenRouter API key](https://openrouter.ai/settings/keys) with credits and save it. A session limit of zero blocks paid requests.
4. Open a YouTube watch page. Choose a language, a voice and a source in Traccia. Start the dub. For a long course, try a subtitle file you have permission to use, or select **Tab audio** to process the part you play.

You can always [read the privacy policy](https://github.com/AlessandroSfratta/traccia/blob/main/PRIVACY.md) or [ask for help](https://github.com/AlessandroSfratta/traccia/issues). Keep API keys out of support requests.
