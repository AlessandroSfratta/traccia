"""Resumable export stages. Only completed artifacts are committed to checkpoints."""

import json
import re
from hashlib import sha256
import os
import shutil
import zipfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from . import media
from .ai import AI, IncompleteCueBatch, OutputLimit
from .jobs import JobError, write_json


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def segments_for(cues, duration):
    # Simultaneous lines share one spoken slot. Keep unmodified source timings in the exported JSON.
    result = []
    for cue in cues:
        start = cue["start"]
        end = min(cue["end"], duration)
        if round(start * media.RATE) >= round(end * media.RATE):
            continue
        if result and round(start * media.RATE) == round(result[-1]["start"] * media.RATE):
            prev = result[-1]
            prev["end"] = max(prev["end"], end)
            if prev["text"] != cue["text"]:
                prev["text"] += " " + cue["text"]
        else:
            result.append(dict(id=f"{len(result) + 1:06d}", start=start, end=end, text=cue["text"]))
    if not result:
        raise JobError("No spoken segments fit inside the video timeline.")
    return result


def batches(segments):
    batch = []
    size = 0
    for cue in segments:
        length = max(len(cue.get(k, "")) for k in ("text", "enhanced", "translated"))
        if batch and (len(batch) == 12 or size + length > 5500):
            yield batch
            batch = []
            size = 0
        batch.append(cue)
        size += length
    if batch:
        yield batch


def neighbors(cues):
    return [c["text"][:1500] for c in cues]


def completed_lines(path, batch, method, context, ai):
    if path.exists():
        return read(path)
    split = path.with_suffix(".split")
    if not split.exists():
        try:
            lines = ai.text(method, batch, context)
        except (OutputLimit, IncompleteCueBatch):
            if len(batch) == 1:
                raise
            split.touch()
        else:
            if not isinstance(lines, list) or len(lines) != len(batch) or not all(
                isinstance(line, str) and line.strip() for line in lines
            ):
                raise JobError("An incomplete batch was returned. Resume to retry.")
            write_json(path, lines)
            return lines
    mid = len(batch) // 2
    left_context = {**context, "following": (neighbors(batch[mid:mid+2]) + context.get("following", []))[:2]}
    right_context = {**context, "preceding": (context.get("preceding", []) + neighbors(batch[max(0,mid-2):mid]))[-2:]}
    left = completed_lines(path.with_suffix(".left.json"), batch[:mid], method, left_context, ai)
    right = completed_lines(path.with_suffix(".right.json"), batch[mid:], method, right_context, ai)
    write_json(path, left + right)
    return left + right


def text_stage(folder, segments, phase, method, field, context, ai, progress):
    location = folder / phase
    location.mkdir(exist_ok=True)
    done = 0
    for batch in batches(segments):
        progress(phase, done, len(segments))
        path = location / (batch[0]["id"] + ".json")
        end = done + len(batch)
        surrounding = {**context, "preceding": neighbors(segments[max(0,done-2):done]),
                       "following": neighbors(segments[end:end+2])}
        lines = completed_lines(path, batch, method, surrounding, ai)
        if (
            not isinstance(lines, list)
            or len(lines) != len(batch)
            or any(not isinstance(text, str) or not text.strip() for text in lines)
        ):
            raise JobError(f"An incomplete {phase} batch was returned. Resume to retry.")
        for seg, line in zip(batch, lines, strict=True):
            seg[field] = line.strip()
        done += len(batch)
    progress(phase, done, done)


def voice_clip(folder, cue, seconds, ai):
    target = folder / (cue["id"] + ".wav")
    if media.pcm_info(target) is not None:
        return
    initial = folder / (cue["id"] + ".first.wav")
    if media.pcm_info(initial) is None:
        ai.speech(cue["validated"], initial, seconds=seconds)
    frames = media.pcm_info(initial)
    if frames is None:
        initial.unlink(missing_ok=True)
        raise JobError("The synthesizer did not return a readable 24 kHz mono voice segment.")
    actual = frames / media.RATE
    # Short speech can end naturally before the next cue. Long speech gets one regenerated take.
    if actual > seconds * 1.15 + 0.12:
        alternative = folder / (cue["id"] + ".retry.wav")
        if media.pcm_info(alternative) is None:
            ai.speech(cue["validated"], alternative, seconds=seconds, retry=actual / seconds)
        retry_frames = media.pcm_info(alternative)
        if retry_frames is None:
            alternative.unlink(missing_ok=True)
            raise JobError("The regenerated voice segment could not be decoded.")
        if retry_frames < frames:
            os.replace(alternative, target)
            initial.unlink(missing_ok=True)
            return
        alternative.unlink(missing_ok=True)
    os.replace(initial, target)


def narrative_unit(group, duration):
    text = "\n".join(c["validated"] for c in group)
    start = group[0]["start"]
    digest = sha256(text.encode("utf-8")).hexdigest()[:16]
    return dict(id=f"narration-{round(start * media.RATE)}-{digest}", validated=text,
                start=start, end=min(duration, max(c["end"] for c in group)))


def divide_narration(cue, source):
    """Prefer a real caption boundary near the middle, retaining its original pause."""
    start, end, text = cue["start"], cue["end"], cue["validated"]
    inside = [c for c in source if start <= c["start"] < end]
    if len(inside) > 1 and "\n".join(c["validated"] for c in inside) == text:
        mid = len(inside) // 2
        return narrative_unit(inside[:mid], end), narrative_unit(inside[mid:], end)
    # A single unusually long caption has only its outer timestamps. Interpolate the internal split.
    if len(text) < 2:
        raise JobError("A single subtitle exceeds the speech model limit.")
    middle = len(text) // 2
    boundaries = [m.end() for m in re.finditer(r"\s+|[。！？]", text) if 0 < m.end() < len(text)]
    cut = min(boundaries, key=lambda offset: abs(middle - offset), default=middle)
    time = start + (end - start) * cut / len(text)
    return (narrative_unit([dict(start=start, end=time, validated=text[:cut].rstrip())], end),
            narrative_unit([dict(start=time, end=end, validated=text[cut:].lstrip())], end))


def narration_units(cues, duration, ai):
    """Use one full script when it fits. Otherwise favor pauses and sentence ends near the limit."""
    result = []
    start = 0
    while start < len(cues):
        # Grow exponentially before searching the endpoint, to keep long courses inexpensive.
        width = 1
        while start + width < len(cues) and ai.fits_narration(narrative_unit(cues[start:start+width], duration)["validated"]):
            width *= 2
        lo, hi = start, min(len(cues), start + width)
        while lo < hi:
            end = (lo + hi + 1) // 2
            if ai.fits_narration(narrative_unit(cues[start:end], duration)["validated"]):
                lo = end
            else:
                hi = end - 1
        end = lo
        if end == start:
            parts = divide_narration(narrative_unit(cues[start:start+1], duration), [])
            result.extend(narration_units(list(parts), duration, ai))
            start += 1
            continue
        if end < len(cues):
            candidates = range(start + max(1, (end-start)*2//3), end+1)
            def boundary(i):
                pause = cues[i]["start"] - cues[i-1]["end"]
                sentence_end = bool(re.search(r'[.!?。！？][”’"]?$', cues[i-1]["validated"].rstrip()))
                return (pause >= 1.0, min(pause, 5) if pause >= 1.0 else 0, sentence_end, i)
            end = max(candidates, key=boundary)
        result.append(narrative_unit(cues[start:end], duration))
        start = end
    return result


def narrate_unit(folder, cue, ai):
    path = folder / (cue["id"] + ".wav")
    frames = media.pcm_info(path)
    if frames is None:
        ai.speech(cue["validated"], path, seconds=cue["end"] - cue["start"])
        frames = media.pcm_info(path)
    if not frames:
        raise JobError("The synthesizer did not return a readable 24 kHz mono voice segment.")
    return not (ai.spec.models.tts.startswith("google/gemini-") and
                frames / media.RATE * 25 >= ai.models[ai.spec.models.tts]["output_cap"] - 25)


def srt_stamp(seconds):
    millis = round(seconds * 1000)
    seconds, ms = divmod(millis, 1000)
    minutes, s = divmod(seconds, 60)
    h, m = divmod(minutes, 60)
    return f"{h:02}:{m:02}:{s:02},{ms:03}"


def package(folder, meta, spec, raw, cues, audio, video, units):
    lang = spec.targetLanguage
    files = [video, audio]
    for name, field, rows in (
        ("original", "text", raw["cues"]),
        ("enhanced", "enhanced", cues),
        ("translated", "validated", cues),
    ):
        path = folder / f"transcript_{name}.txt"
        path.write_text("\n".join(c[field] for c in rows) + "\n", encoding="utf-8")
        files.append(path)
    subtitles = folder / f"subtitles_{lang}.srt"
    subtitles.write_text(
        "\n\n".join(
            f"{i}\n{srt_stamp(c['start'])} --> {srt_stamp(c['end'])}\n{c['validated']}"
            for i, c in enumerate(cues, 1)
        )
        + "\n",
        encoding="utf-8",
    )
    transcript = folder / f"transcript_{lang}.json"
    write_json(
        transcript,
        {
            "sourceLanguage": raw["language"],
            "targetLanguage": lang,
            "originalCues": raw["cues"],
            "segments": cues,
        },
    )
    ledger = folder / "billing.json"
    balance = read(ledger) if ledger.exists() else {}
    billing = {field: balance.get(field, 0) for field in ("confirmedUsd", "estimatedUsd", "reservedUsd")}
    metadata = folder / "metadata.json"
    write_json(
        metadata,
        {
            **meta,
            "exportedAt": datetime.now(timezone.utc).isoformat(),
            "url": "https://www.youtube.com/watch?v=" + spec.videoId,
            "sourceLanguage": raw["language"],
            "transcriptSource": raw["method"],
            "targetLanguage": lang,
            "models": spec.models.model_dump(),
            "ttsBackend": spec.ttsBackend,
            "speechMode": spec.speechMode,
            "voice": spec.voice,
            "speechBlocks": len(units),
            "narrationWindows": [{"start": c["start"], "end": c["end"]} for c in units] if spec.speechMode == "continuous" else None,

            "lipSync": False,
            "voiceCloning": False,
            "billing": billing,
            "segments": len(cues),
        },
    )
    files.extend([subtitles, transcript, metadata])
    temp = folder / "export.partial.zip"
    with zipfile.ZipFile(temp, "w", allowZip64=True) as archive:
        for path in files:
            archive.write(
                path,
                path.name,
                compress_type=(
                    zipfile.ZIP_STORED if path.suffix in {".mp4", ".wav"} else zipfile.ZIP_DEFLATED
                ),
            )
    with zipfile.ZipFile(temp) as archive:
        if archive.testzip() is not None:
            raise JobError("The export archive failed its integrity check.")
    os.replace(temp, folder / "export.zip")


def run_export(folder, spec, key, progress):
    folder = Path(folder)
    if (folder / "export.zip").exists():
        return
    for executable in ("ffmpeg", "ffprobe"):
        if not shutil.which(executable):
            raise JobError("Install FFmpeg and ffprobe before exporting a video.")
    progress("ingestion")
    source, meta = media.ingest_video(folder, spec.videoId)
    duration = meta["duration"]
    progress("transcript")
    raw_file = folder / "captions.json"
    if not raw_file.exists():
        rows, lang, method = media.ingest_captions(spec.videoId, meta.get("language", ""), duration)
        write_json(raw_file, {"cues": rows, "language": lang, "method": method})
    raw = read(raw_file)
    cues = segments_for(raw["cues"], duration)
    with closing(AI(folder, spec, key)) as ai:
        progress("context")
        context_file = folder / "context.json"
        if not context_file.exists():
            write_json(context_file, ai.context(cues, title=meta["title"], source_language=raw["language"]))
        context = {"title": meta["title"], "source_language": raw["language"], "video_notes": read(context_file)}
        text_stage(folder, cues, "enhancement", "enhance", "enhanced", context, ai, progress)
        text_stage(folder, cues, "translation", "translate", "translated", context, ai, progress)
        text_stage(folder, cues, "validation", "validate", "validated", context, ai, progress)
        clips = folder / "clips"
        clips.mkdir(exist_ok=True)
        units = cues if spec.speechMode == "segments" else narration_units(cues, duration, ai)
        i = 0
        while i < len(units):
            cue = units[i]
            progress("speech", i, len(units))
            if spec.speechMode == "segments":
                voice_clip(clips, cue, media.slot_end(units, i, duration) - cue["start"], ai)
            elif not narrate_unit(clips, cue, ai):
                # Keep the capped take as a durable marker. A resume reuses the split and its finished children.
                if len(cue["validated"].split()) < 4 and len(cue["validated"]) < 40:
                    raise JobError("The narration reached the speech model output limit.")
                units[i:i+1] = divide_narration(cue, cues)
                continue
            i += 1
        progress("speech", len(units), len(units))
    progress("synchronization")
    audio = media.sync_audio(folder, units, duration)
    progress("integration")
    video = media.mux(folder, source, audio, spec.targetLanguage, duration)
    progress("packaging")
    package(folder, meta, spec, raw, cues, audio, video, units)
