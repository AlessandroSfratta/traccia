# Set up the Traccia companion

Traccia helps you follow a YouTube lesson in a language you know. The Chrome extension controls playback. This small service runs on your computer and talks to OpenRouter using your own key. You need desktop Chrome 116 or later and [Node.js 22 or later](https://nodejs.org/en/download).

1. For the 0.4.0 export, extract the [full GitHub source ZIP](https://github.com/AlessandroSfratta/traccia/archive/refs/heads/main.zip) and use the companion included in that folder. For the original 0.3.0 Store submission, [download its matching companion ZIP](https://github.com/AlessandroSfratta/traccia/releases/download/companion-v0.3.0/traccia-companion.zip) and extract it to a folder you want to keep. This is the small `traccia-companion.zip` release asset.
2. Open a terminal in the folder containing `package.json`. Run `npm start` and leave the terminal open while you watch. No `npm install` is needed. The service listens only on `127.0.0.1:43187`. Press Ctrl+C to stop it.
3. Open Traccia in Chrome and select **Settings**. Enter your own [OpenRouter API key](https://openrouter.ai/settings/keys) with credits and save it. A session limit of zero blocks paid requests.
4. Open a YouTube watch page. Choose a language, a voice and a source in Traccia. Start the dub. For a long course, try a subtitle file you have permission to use, or select **Tab audio** to process the part you play.

You can always [read the privacy policy](https://github.com/AlessandroSfratta/traccia/blob/main/PRIVACY.md) or [ask for help](https://github.com/AlessandroSfratta/traccia/issues). Keep API keys out of support requests.

## Offline video export

Use Python 3.11 or later and install FFmpeg with ffprobe on your PATH. In the directory containing `package.json`, create a private environment for FastAPI, yt-dlp and youtube-transcript-api. On macOS or Linux run:

```sh
python3 -m venv .traccia/export-venv
.traccia/export-venv/bin/python -m pip install -r requirements-export.txt
npm start
```

On Windows use `py -3.11 -m venv .traccia/export-venv` and `.traccia\export-venv\Scripts\python.exe -m pip install -r requirements-export.txt`. Set `TRACCIA_EXPORT_PYTHON` to an interpreter path if your environment lives elsewhere.


Choose a recording with accessible timed captions that you have permission to export. The spending limit is an estimate checked before paid calls. The popup distinguishes confirmed usage from estimates. A failed job keeps its completed stages for **Resume export**. Chrome saves the final archive in Downloads as `youtube_video_<language>.zip`; your browser’s download preferences still apply. The local companion keeps checkpoints, source media and the completed ZIP in `.traccia/exports/<job-id>/`. After you have saved your ZIP, stop the companion and remove the corresponding job directory to reclaim disk space.
