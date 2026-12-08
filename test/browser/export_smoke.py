"""Opt-in browser smoke: python test/browser/export_smoke.py
Requires Playwright and its Chromium build. No API key, account or external media required.
The popup, settings, worker, alarms, downloads API and download file are real.
The YouTube watch page and local companion are fixtures.
"""

import io
import json
import shutil
import threading
import time
import wave
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright


VIDEO_ID = "abcdefghijk"
TICKET_PATH = "/export-download/" + "a" * 64
ARCHIVE = io.BytesIO()
with zipfile.ZipFile(ARCHIVE, "w") as archive:
    archive.writestr(
        "metadata.json", json.dumps({"fixture": True, "videoId": VIDEO_ID})
    )
ZIP = ARCHIVE.getvalue()


class Companion(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def send(self, code, payload, mime="application/json"):
        data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", mime)
        if mime == "application/zip":
            self.send_header(
                "Content-Disposition", 'attachment; filename="youtube_video_fr.zip"'
            )
        self.send_header("Content-Length", str(len(data)))
        self.send_header(
            "Access-Control-Allow-Origin", self.headers.get("Origin", "null")
        )
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.end_headers()
        if data:
            self.wfile.write(data)

    def do_OPTIONS(self):
        self.send(204, b"")

    def do_GET(self):
        if self.path == TICKET_PATH and self.server.finished.is_set():
            self.server.download_count += 1
            self.send(200, ZIP, "application/zip")
        else:
            self.send(404, {})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/api/connect":
            self.send(200, {"token": "browser-fixture", "configured": True})
            return
        if self.headers.get("Authorization") != "Bearer browser-fixture":
            self.send(401, {})
            return
        if self.path == "/api/settings/status":
            self.send(200, {"configured": True, "keyPreview": None})
            return
        if self.path == "/api/restore":
            self.send(200, {"restored": False})
            return
        if self.path == "/api/start":
            self.server.playback_starts.append(body)
            self.send(200, {"mode": "video"})
            return
        if self.path in ("/api/poll", "/api/stop", "/api/detach"):
            self.send(200, {"phase": "preparing", "segments": []})
            return
        if self.path == "/api/export/start":
            self.server.starts.append(body)
        elif self.path not in ("/api/export/status", "/api/export/ticket"):
            self.send(404, {})
            return
        if not self.server.starts or body["jobId"] != self.server.starts[0]["jobId"]:
            self.send(400, {})
            return
        if self.path.endswith("/ticket"):
            self.send(
                200,
                {
                    "url": f"http://127.0.0.1:{self.server.server_port}{TICKET_PATH}",
                    "filename": "youtube_video_fr.zip",
                },
            )
        else:
            self.send(
                200,
                {
                    "jobId": body["jobId"],
                    "videoId": VIDEO_ID,
                    "targetLanguage": "fr",
                    "phase": "translation",
                    "state": "complete" if self.server.finished.is_set() else "running",
                    "done": 1,
                    "total": 3,
                    "confirmedUsd": 0,
                    "estimatedUsd": 0,
                    "error": "",
                },
            )


class Popup:
    """Chrome action popups are CDP targets rather than Playwright pages."""

    def __init__(self, context, page, worker):
        self.page = page
        self.cdp = context.new_cdp_session(page)
        worker.evaluate("chrome.action.openPopup()")
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            targets = self.cdp.send("Target.getTargets")["targetInfos"]
            target = next(
                (t for t in targets if t["url"].endswith("/popup.html")), None
            )
            if target:
                break
            page.wait_for_timeout(100)
        else:
            raise TimeoutError("Chrome action popup did not appear")
        self.target = target["targetId"]
        self.session = self.cdp.send(
            "Target.attachToTarget", {"targetId": self.target}
        )["sessionId"]
        self.replies = {}
        self.sequence = 0

        def received(event):
            msg = json.loads(event["message"])
            if event["sessionId"] == self.session and "id" in msg:
                self.replies[msg["id"]] = msg

        self.cdp.on("Target.receivedMessageFromTarget", received)

    def evaluate(self, expression):
        self.sequence += 1
        command = {
            "id": self.sequence,
            "method": "Runtime.evaluate",
            "params": {
                "expression": expression,
                "returnByValue": True,
                "awaitPromise": True,
            },
        }
        self.cdp.send(
            "Target.sendMessageToTarget",
            {"sessionId": self.session, "message": json.dumps(command)},
        )
        deadline = time.monotonic() + 5
        while self.sequence not in self.replies and time.monotonic() < deadline:
            self.page.wait_for_timeout(30)
        reply = self.replies.pop(self.sequence)["result"]
        assert "exceptionDetails" not in reply, reply.get("exceptionDetails")
        return reply["result"].get("value")

    def close(self):
        self.cdp.send("Target.closeTarget", {"targetId": self.target})
        self.cdp.detach()


def run():
    repo = Path(__file__).resolve().parents[2]
    with (
        TemporaryDirectory(prefix="traccia-browser-") as tmp,
        ThreadingHTTPServer(("127.0.0.1", 0), Companion) as srv,
    ):
        srv.finished = threading.Event()
        srv.starts = []
        srv.playback_starts = []
        srv.download_count = 0
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        folder = Path(tmp)
        ext = folder / "extension"
        shutil.copytree(repo / "extension", ext)
        for name in ("background.js", "export-jobs.js"):
            path = ext / name
            original = path.read_text()
            assert "127.0.0.1:43187" in original
            path.write_text(
                original.replace("127.0.0.1:43187", f"127.0.0.1:{srv.server_port}")
            )
        downloads = folder / "downloads"
        downloads.mkdir()
        try:
            with sync_playwright() as pw:
                context = pw.chromium.launch_persistent_context(
                    str(folder / "profile"),
                    channel="chromium",
                    headless=True,
                    args=[
                        f"--disable-extensions-except={ext}",
                        f"--load-extension={ext}",
                        "--no-first-run",
                        "--disable-background-networking",
                    ],
                )
                try:
                    page = context.pages[0]
                    worker = (
                        context.service_workers[0]
                        if context.service_workers
                        else context.wait_for_event("serviceworker")
                    )
                    extension_origin = worker.url.rsplit("/", 1)[0]
                    page.goto(extension_origin + "/settings.html")
                    page.select_option("#ui-language", "en")
                    page.fill("#model-translation", "fixture/translation")
                    page.click("#save-export")
                    page.get_by_text("Models saved.", exact=True).wait_for()
                    page.reload()
                    page.wait_for_function(
                        "document.querySelector('#model-translation')?.value === 'fixture/translation'"
                    )
                    audio = io.BytesIO()
                    with wave.open(audio, "wb") as wav:
                        wav.setparams((1, 2, 8000, 0, "NONE", "NONE"))
                        wav.writeframes(bytes(32000))
                    def youtube(route):
                        if route.request.url.endswith("/short.wav"):
                            route.fulfill(body=audio.getvalue(), content_type="audio/wav")
                        else:
                            route.fulfill(body='<title>Fixture</title><div id="movie_player"><video class="html5-main-video" preload="auto" src="/short.wav"></video></div>', content_type="text/html")
                    page.route("https://www.youtube.com/**", youtube)
                    page.goto("https://www.youtube.com/watch?v=first000001")
                    page.wait_for_function("document.querySelector('video').duration === 2")
                    page.bring_to_front()
                    cdp = context.new_cdp_session(page)
                    cdp.send(
                        "Browser.setDownloadBehavior",
                        {"behavior": "allow", "downloadPath": str(downloads)},
                    )
                    popup = Popup(context, page, worker)
                    deadline = time.monotonic() + 15
                    while time.monotonic() < deadline:
                        if popup.evaluate(
                            "document.querySelector('#export-action')?.disabled === false"
                        ):
                            break
                        page.wait_for_timeout(100)
                    copy = """['#export-heading', '.export-hint', '#export-action'].map(selector => {
                        const element = document.querySelector(selector);
                        return element?.getClientRects().length ? element.textContent.trim() : null;
                    })"""
                    assert popup.evaluate(copy) == [
                        "Translate and download video",
                        "Export the whole video using YouTube captions. The ZIP includes the dubbed video, audio and transcripts.",
                        "Translate & Download",
                    ]
                    worker.evaluate("chrome.storage.local.set({uiLanguage:'it'})")
                    italian_copy = [
                        "Traduci e scarica video",
                        "Esporta l’intero video con i sottotitoli di YouTube. Lo ZIP contiene il video doppiato, l’audio e i testi.",
                        "Traduci e scarica",
                    ]
                    deadline = time.monotonic() + 5
                    while popup.evaluate(copy) != italian_copy and time.monotonic() < deadline:
                        page.wait_for_timeout(50)
                    assert popup.evaluate(copy) == italian_copy
                    # YouTube uses the same document when advancing through a playlist.
                    page.evaluate("""id => {history.pushState({}, "", "/watch?v="+id+"&list=course");
                        document.dispatchEvent(new Event("yt-navigate-finish"));}""", VIDEO_ID)
                    deadline = time.monotonic() + 8
                    while time.monotonic() < deadline:
                        if popup.evaluate("!document.querySelector('#action').disabled"):
                            break
                        page.wait_for_timeout(100)
                    popup.evaluate("document.querySelector('#action').click()")
                    deadline = time.monotonic() + 6
                    while not srv.playback_starts and time.monotonic() < deadline:
                        page.wait_for_timeout(100)
                    assert [s["videoId"] for s in srv.playback_starts] == [VIDEO_ID], popup.evaluate("document.querySelector('#notice').textContent")
                    rejected = worker.evaluate("""async () => {
                        const [tab] = await chrome.tabs.query({url: 'https://www.youtube.com/watch*'});
                        const [frame] = await chrome.scripting.executeScript({target: {tabId:tab.id},
                            func: () => chrome.runtime.sendMessage({type:'api',op:'start',videoId:'first000001',
                                sessionId:crypto.randomUUID(),duration:2,limitUsd:0})});
                        return frame.result;
                    }""")
                    assert rejected["ok"] is False and "Il video è cambiato" in rejected["error"]
                    assert len(srv.playback_starts) == 1
                    popup.evaluate("document.querySelector('#action').click()")
                    popup.evaluate("""(() => {
                        const lang=document.querySelector('#language'); lang.value='fr'; lang.dispatchEvent(new Event('change'));
                        const voice=document.querySelector('#voice'); voice.value='Puck'; voice.dispatchEvent(new Event('change'));
                        const limit=document.querySelector('#limit-usd'); limit.value='0.1'; limit.dispatchEvent(new Event('input'));
                        document.querySelector('#export-action').click();
                    })()""")
                    deadline = time.monotonic() + 10
                    while not srv.starts and time.monotonic() < deadline:
                        page.wait_for_timeout(50)
                    assert len(srv.starts) == 1
                    spec = srv.starts[0]
                    assert (
                        spec["videoId"],
                        spec["targetLanguage"],
                        spec["limitUsd"],
                    ) == (VIDEO_ID, "fr", 0.1)
                    assert spec["voice"] == "Puck" and spec["speechMode"] == "continuous"
                    assert spec["models"]["tts"] == "google/gemini-3.8-flash-lite-tts"
                    assert spec["models"]["translation"] == "fixture/translation"
                    popup.close()
                    assert not any(
                        t["url"].endswith("/popup.html")
                        for t in cdp.send("Target.getTargets")["targetInfos"]
                    )
                    srv.finished.set()
                    path = downloads / "youtube_video_fr.zip"
                    deadline = time.monotonic() + 100
                    while not path.exists() and time.monotonic() < deadline:
                        page.wait_for_timeout(400)
                    assert path.is_file() and path.read_bytes() == ZIP, (
                        "ZIP missing or different after popup closed"
                    )
                    assert len(srv.starts) == srv.download_count == 1
                    with zipfile.ZipFile(path) as archive:
                        assert (
                            json.loads(archive.read("metadata.json"))["videoId"]
                            == VIDEO_ID
                        )
                    print(
                        "PASS: persisted model selection, live Chrome popup, background completion and one verified ZIP."
                    )
                finally:
                    context.close()
        finally:
            srv.shutdown()
            thread.join(3)


if __name__ == "__main__":
    run()
