"""Public YouTube ingestion and local, sample-aligned media rendering."""

import html
import json
import math
import os
import subprocess
import tempfile
import wave
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import httpx
import yt_dlp
from requests import Session
from youtube_transcript_api import YouTubeTranscriptApi

from .jobs import JobError, write_json

RATE = 24000
MAX_SECONDS = 86400
ISO_LANGUAGE = {
    "it": "ita",
    "en": "eng",
    "es": "spa",
    "fr": "fra",
    "de": "deu",
    "pt": "por",
    "hi": "hin",
    "ja": "jpn",
    "zh": "zho",
}


def ffmpeg(*args):
    try:
        subprocess.run(
            ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y", *args],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
        )
    except FileNotFoundError:
        raise JobError("Install FFmpeg and ffprobe for offline exports.") from None
    except subprocess.CalledProcessError:
        raise JobError(
            "FFmpeg could not process the local media. Check the media format and free disk space."
        ) from None


def probe(path):
    try:
        output = subprocess.check_output(
            ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)],
            stderr=subprocess.DEVNULL,
        )
        return json.loads(output)
    except FileNotFoundError:
        raise JobError("Install FFmpeg and ffprobe for offline exports.") from None
    except (subprocess.CalledProcessError, ValueError):
        raise JobError("The downloaded media could not be decoded.") from None


def video_stream(info):
    stream = next(
        (
            s
            for s in info["streams"]
            if s["codec_type"] == "video" and not s.get("disposition", {}).get("attached_pic")
        ),
        None,
    )
    if not stream:
        raise JobError("The selected video has no playable picture.")
    return stream


def known_duration(value):
    try:
        seconds = float(value)
        if math.isfinite(seconds) and 0 < seconds <= MAX_SECONDS:
            return seconds
    except (ValueError, TypeError):
        pass
    return None


def stream_duration(stream):
    seconds = known_duration(stream.get("duration"))
    if seconds is not None:
        return seconds
    # Matroska often stores an end timestamp in DURATION rather than exposing
    # stream.duration. Its audio and picture can legitimately have different ends.
    tag = stream.get("tags", {}).get("DURATION", "")
    try:
        h, m, s = tag.split(":")
        return known_duration(
            3600 * int(h) + 60 * int(m) + float(s) - float(stream.get("start_time") or 0)
        )
    except (TypeError, ValueError):
        return None


def program_duration(info):
    seconds = known_duration(info["format"].get("duration")) or stream_duration(video_stream(info))
    if seconds is None:
        raise JobError("The export needs a recorded video with a known duration of up to 24 hours.")
    return seconds


class _Quiet:
    # Downloader diagnostics can include signed URLs. Surface an actionable local error instead.
    def debug(self, message):
        pass

    warning = error = debug


def _recorded_public(info, *, incomplete=False):
    if info.get("live_status") in {"is_live", "is_upcoming", "post_live"}:
        return "Only completed recordings can be exported."
    if info.get("availability") not in {None, "public", "unlisted"}:
        return "Only accessible videos can be exported."
    if (info.get("duration") or 0) > MAX_SECONDS:
        return "Recording exceeds the supported duration."
    return None


def _yt_options():
    return {
        "quiet": True,
        "logger": _Quiet(),
        "noplaylist": True,
        "cachedir": False,
        "socket_timeout": 25,
        "retries": 2,
        "extractor_retries": 1,
        "fragment_retries": 2,
        "match_filter": _recorded_public,
    }


def ingest_video(directory, video_id):
    """Publish the video and its identifying metadata together, without retaining media URLs."""
    target = directory / "input"
    if target.exists():
        return target / "source.media", json.loads((target / "source.json").read_text())
    url = "https://www.youtube.com/watch?v=" + video_id
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        stage = Path(tmp) / "download"
        stage.mkdir()
        opts = dict(
            _yt_options(),
            outtmpl=str(stage / "media.%(ext)s"),
            format=(
                "bv[ext=mp4][height<=1080]+ba[ext=m4a]/b[ext=mp4][height<=1080]"
                "/bv[height<=1080]+ba/b[height<=1080]"
            ),
            merge_output_format="mkv",
        )
        try:
            with yt_dlp.YoutubeDL(opts) as downloader:
                entry = downloader.extract_info(url, download=True)
        except yt_dlp.utils.DownloadError:
            raise JobError(
                "YouTube did not provide the video. Check video availability and update yt-dlp."
            ) from None
        files = [
            p for p in stage.glob("media.*") if p.suffix in {".mp4", ".mkv", ".webm", ".mov", ".flv"}
        ]
        if not entry or entry.get("id") != video_id or len(files) != 1:
            raise JobError("A complete, accessible recording up to 1080p is required.")
        info = probe(files[0])
        stream = video_stream(info)
        if not any(s["codec_type"] == "audio" for s in info["streams"]):
            raise JobError("The source video has no audio stream.")
        if stream.get("height", 0) > 1080:
            raise JobError("The downloaded picture exceeds 1080p.")
        meta = {
            "videoId": video_id,
            "title": entry.get("title") or video_id,
            "duration": program_duration(info),
            "language": entry.get("language") or "",
            "width": stream.get("width"),
            "height": stream.get("height"),
            "videoCodec": stream["codec_name"],
        }
        files[0].rename(stage / "source.media")
        write_json(stage / "source.json", meta)
        stage.rename(target)
    return target / "source.media", meta


def _source_tracks(tracks, original):
    """Select a source language once and prefer human captions within it."""
    if not tracks:
        return []
    language = original or next((lang for lang, auto, _ in tracks if auto), tracks[0][0])
    base = language.lower().split("-")[0]
    matches = [t for t in tracks if t[0].lower().split("-")[0] == base]
    return sorted(matches, key=lambda t: (t[1], t[0].lower() != language.lower()))


class _TranscriptSession(Session):
    def request(self, *args, **kwargs):
        kwargs.setdefault("timeout", 25)
        return super().request(*args, **kwargs)


def _api_transcript(video_id, original):
    with _TranscriptSession() as session:
        available = YouTubeTranscriptApi(http_client=session).list(video_id)
        tracks = [(t.language_code, t.is_generated, t) for t in available]
        for lang, _, track in _source_tracks(tracks, original):
            try:
                rows = [
                    {"start": s.start, "end": s.start + s.duration, "text": s.text}
                    for s in track.fetch()
                ]
            except Exception:
                continue
            if rows:
                return rows, lang, "youtube-transcript-api"
    return [], "", ""


def _published_captions(video_id, original):
    # Fallback to the original caption tracks advertised on the same watch page.
    with yt_dlp.YoutubeDL(_yt_options()) as ydl:
        entry = ydl.extract_info("https://www.youtube.com/watch?v=" + video_id, download=False)
    if not entry or entry.get("id") != video_id:
        return [], "", ""
    options = []
    for group in ("subtitles", "automatic_captions"):
        for lang, formats in (entry.get(group) or {}).items():
            for fmt in formats:
                url = urlparse(fmt.get("url") or "")
                params = parse_qs(url.query)
                if (
                    fmt.get("ext") == "json3"
                    and url.scheme == "https"
                    and url.netloc in {"www.youtube.com", "youtube.com"}
                    and url.path == "/api/timedtext"
                    and params.get("v") == [video_id]
                    and "tlang" not in params
                ):
                    options.append((lang, group == "automatic_captions", url.geturl()))
    for lang, _, url in _source_tracks(options, original):
        try:
            with httpx.stream("GET", url, follow_redirects=False, timeout=20) as res:
                res.raise_for_status()
                raw = bytearray()
                for block in res.iter_bytes():
                    if len(raw) + len(block) > 16_000_000:
                        raise JobError("Caption track is too large to export.")
                    raw.extend(block)
            rows = []
            for event in json.loads(raw).get("events", []):
                if not event.get("segs"):
                    continue
                text = "".join(s.get("utf8", "") for s in event["segs"]).strip()
                start = event["tStartMs"] / 1000
                end = start + event.get("dDurationMs", 0) / 1000
                if text and end > start:
                    rows.append(dict(start=start, end=end, text=text))
            if rows:
                return rows, lang.removesuffix("-orig"), "youtube-captions"
        except (httpx.HTTPError, ValueError, KeyError):
            continue
    return [], "", ""


def ingest_captions(video_id, original, duration):
    for reader in (_api_transcript, _published_captions):
        try:
            rows, lang, method = reader(video_id, original)
        except JobError:
            raise
        except Exception:
            continue
        clean = []
        for row in rows:
            a, b = row["start"], row["end"]
            text = html.unescape(" ".join(row["text"].split()))
            if text and math.isfinite(a) and math.isfinite(b) and 0 <= a < b and a < duration:
                clean.append(dict(start=a, end=b, text=text))
        if clean:
            return sorted(clean, key=lambda c: c["start"]), lang, method
    raise JobError(
        "No accessible timed transcript was found for this video. Choose a captioned recording."
    )


def pcm_info(path):
    try:
        with wave.open(str(path), "rb") as wav:
            if (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) != (RATE, 2, 1):
                return None
            frames = wav.getnframes()
            if frames < 1:
                return None
            wav.setpos(frames - 1)
            if len(wav.readframes(1)) != 2:
                return None
            return frames
    except (OSError, EOFError, wave.Error):
        return None


def sync_audio(folder, segments, duration):
    target = folder / "audio_translated.wav"
    total = round(RATE * duration)
    if pcm_info(target) == total:
        return target
    silence = bytes(RATE * 2)
    temp = target.with_suffix(".partial.wav")
    with wave.open(str(temp), "wb") as track:
        track.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        pos = 0

        def pad(until):
            nonlocal pos
            while pos < until:
                count = min(until - pos, RATE)
                track.writeframesraw(silence[: count * 2])
                pos += count

        for i, cue in enumerate(segments):
            start = round(cue["start"] * RATE)
            limit = round(slot_end(segments, i, duration) * RATE)
            pad(start)
            source = folder / "clips" / (cue["id"] + ".wav")
            size = pcm_info(source)
            if size is None:
                raise JobError("A saved voice segment is unreadable.")
            allowed = limit - start
            if size > allowed:
                # Chained atempo filters retain pitch; exact sample boundaries prevent accumulated drift.
                factor = size / allowed
                filters = []
                while factor > 2:
                    filters.append("atempo=2")
                    factor /= 2
                filters.extend([f"atempo={factor:.12f}", f"atrim=end_sample={allowed}"])
                fitted = folder / "fitted.wav"
                ffmpeg("-i", source, "-af", ",".join(filters), "-c:a", "pcm_s16le", fitted)
                source = fitted
            with wave.open(str(source), "rb") as clip:
                while data := clip.readframes(min(RATE, max(0, limit - pos))):
                    track.writeframesraw(data)
                    pos += len(data) // 2
        pad(total)
    if pcm_info(temp) != total:
        raise JobError("The finished narration does not match the video timeline.")
    os.replace(temp, target)
    (folder / "fitted.wav").unlink(missing_ok=True)
    return target


def slot_end(segments, index, duration):
    next_start = segments[index + 1]["start"] if index + 1 < len(segments) else duration
    return min(duration, segments[index]["end"], next_start)


def mux(folder, source, audio, lang, duration):
    output = folder / "video_translated.mp4"
    if output.exists():
        return output
    temp = folder / "video_translated.partial.mp4"
    info = probe(source)
    video = video_stream(info)
    codec = "copy" if video["codec_name"] in {"h264", "hevc", "av1", "vp9", "mpeg4"} else "libx264"
    ffmpeg(
        "-i",
        source,
        "-i",
        audio,
        "-map",
        f"0:{video['index']}",
        "-map",
        "1:a:0",
        "-map_metadata",
        "0",
        "-map_chapters",
        "0",
        "-c:v",
        codec,
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-metadata:s:a:0",
        f"language={ISO_LANGUAGE[lang]}",
        "-disposition:a:0",
        "default",
        "-movflags",
        "+faststart",
        temp,
    )
    result = probe(temp)
    streams = result["streams"]
    new_video = video_stream(result)
    tracks = [s for s in streams if s["codec_type"] == "audio"]
    expected_picture = stream_duration(video)
    output_picture = stream_duration(new_video)
    if (
        len(tracks) != 1
        or tracks[0].get("tags", {}).get("language") != ISO_LANGUAGE[lang]
        or (
            expected_picture is not None
            and (output_picture is None or abs(output_picture - expected_picture) > 0.12)
        )
        or abs((stream_duration(tracks[0]) or 0) - duration) > 0.12
    ):
        raise JobError("The finished MP4 failed its stream or duration checks.")
    os.replace(temp, output)
    return output
