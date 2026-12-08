# Traccia local companion

This companion connects the Traccia Chrome extension to OpenRouter. It runs on your computer, prepares translated speech and keeps ready audio in memory while you watch YouTube. You need Node.js 22 or later (with npm), the Traccia extension in Chrome, and your own OpenRouter API key with sufficient credit. OpenRouter charges your key for model usage.

## Start the companion

1. Extract the entire `traccia-companion.zip` file into a permanent folder that you can write to.
2. Open a terminal in the folder containing `package.json` and run `npm start`. The companion uses Node's built-in libraries, so you can start it immediately without installing npm dependencies.
3. Keep the terminal open. The companion listens on `127.0.0.1:43187`. You can open `http://127.0.0.1:43187/health` in Chrome to check whether it is running.
4. Open Traccia's **Settings** from the extension popup, enter your OpenRouter API key and save it. The status shows a masked preview. The companion keeps the credential in `.env.local` in this folder.
5. Open a YouTube video, choose your listening language, voice and source. Start dubbing from the extension popup. Press `Ctrl+C` in the terminal when you want to stop the companion.

The companion also reads `OPENROUTER_API_KEY` from the process environment or from `.env` next to `package.json` if you have not saved a key in Settings. `.env.example` contains the empty variable name. Keep `.env.local`, `.env` and `.traccia/` private if you share this folder. The `.traccia/usage.json` file holds daily usage totals.

If the extension shows the service as offline, verify that `npm start` is still running, that the port is available, and that your copy of Traccia is up to date. The companion accepts the Chrome Web Store version of Traccia and the project's unpacked development build.

For the **Translate & Download** export in version 0.4.0, complete the [Python and FFmpeg setup](COMPANION.md#offline-video-export) from this directory.
