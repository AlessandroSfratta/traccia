import array
import json
import math
import shutil
import subprocess
import tempfile
import time
import unittest
import uuid
import wave
import zipfile
from pathlib import Path
from unittest.mock import patch

from export_service import media, pipeline
from export_service.jobs import JobError, Jobs, Resume, Start


def voice(path, seconds, amplitude=6400):
    samples = array.array(
        "h",
        (
            round(amplitude * math.sin(i * 2 * math.pi * 440 / media.RATE))
            for i in range(round(media.RATE * seconds))
        ),
    )
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, media.RATE, 0, "NONE", "not compressed"))
        wav.writeframes(samples.tobytes())


def packets(path):
    return subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(path),
            "-map",
            "0:v:0",
            "-c:v",
            "copy",
            "-f",
            "streamhash",
            "-hash",
            "sha256",
            "-",
        ]
    )


class SimulatedAI:
    def __init__(self):
        self.stages = []
        self.calls = []
        self.fail_once = True

    def close(self):
        pass

    def context(self, cues, **source):
        self.stages.append("context")
        return "Preserve npm and Python."

    def text(self, stage, cues, context):
        assert context["video_notes"] == "Preserve npm and Python."
        self.stages.append(stage)
        if stage == "enhance":
            return [c["text"].capitalize() for c in cues]
        if stage == "translate":
            return ["Apri Python." if c["id"] == "000001" else "Esegui npm." for c in cues]
        assert all("enhanced" in c and "translated" in c for c in cues)
        return [c["translated"] for c in cues]

    def speech(self, text, destination, *, seconds, retry=False):
        self.calls.append((text, bool(retry)))
        if text == "Esegui npm." and self.fail_once:
            self.fail_once = False
            raise JobError("Simulated unavailable provider.")
        voice(destination, seconds * (1.25 if retry else 1.8) if text == "Apri Python." else 0.1)


class PipelineTests(unittest.TestCase):
    def test_continuous_export_uses_the_whole_validated_script_and_caches_the_take(self):
        class Voice:
            def __init__(self):
                self.calls = []
                self.spec = Start(jobId=uuid.uuid4(), videoId="abcdefghijk", voice="Puck", speechMode="continuous")
                self.models = {self.spec.models.tts: {"output_cap": 16384}}
            def fits_narration(self, text):
                return True
            def speech(self, text, dest, *, seconds):
                self.calls.append(text)
                voice(dest, 1)
        ai = Voice()
        cues = [dict(start=0.25, end=0.9, validated="Apri Python."),
                dict(start=1.2, end=2, validated="Controlla il risultato.")]
        units = pipeline.narration_units(cues, 2, ai)
        self.assertEqual(len(units), 1)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/"clips").mkdir()
            for _ in range(2):
                self.assertTrue(pipeline.narrate_unit(root/"clips", units[0], ai))
            audio = media.sync_audio(root, units, 2)
            self.assertEqual(media.pcm_info(audio), 48000)
        self.assertEqual(ai.calls, ["Apri Python.\nControlla il risultato."])

    def test_long_narration_retains_every_cue_and_pause_at_block_boundaries(self):
        class Voice:
            def fits_narration(self, text): return len(text.splitlines()) <= 3 and len(text) <= 64
        cues = [dict(start=i*10, end=i*10+5, validated=f"Lezione {i}.") for i in range(8)]
        units = pipeline.narration_units(cues, 80, Voice())
        self.assertEqual(len(units), 3)
        self.assertEqual("\n".join(x["validated"] for x in units), "\n".join(x["validated"] for x in cues))
        self.assertEqual([(x["start"], x["end"]) for x in units], [(0,25),(30,55),(60,75)])
        huge = [dict(start=0, end=180, validated=" ".join(["Python"]*100))]
        parts=pipeline.narration_units(huge,180,Voice())
        self.assertEqual(" ".join(x["validated"] for x in parts),huge[0]["validated"])
        self.assertEqual((parts[0]["start"],parts[-1]["end"]), (0,180))
        self.assertTrue(all(Voice().fits_narration(x["validated"]) for x in parts))

    def test_adjacent_original_captions_cross_batch_boundaries_as_context_only(self):
        calls = []
        class Translator:
            def text(self, method, batch, context):
                calls.append((len(batch), context))
                return [c["text"] for c in batch]
        cues = [dict(id=str(n), text="At the zoo.") for n in range(13)]
        cues[11]["text"], cues[12]["text"] = "Look at the elephants.", "Their trunks are long."
        with tempfile.TemporaryDirectory() as tmp:
            pipeline.text_stage(Path(tmp), cues, "translation", "translate", "translated",
                                {"source_language":"en"}, Translator(), lambda *args: None)
        self.assertEqual([n for n, _ in calls], [12, 1])
        self.assertEqual(calls[0][1]["following"], ["Their trunks are long."])
        self.assertEqual(calls[1][1]["preceding"][-1], "Look at the elephants.")
        self.assertEqual(len([c for c in cues if c.get("translated")]), 13)

    def test_truncated_batch_resumes_only_the_unfinished_half(self):
        class Translator:
            def __init__(self):
                self.calls = []
                self.fail_once = True

            def text(self, method, batch, context):
                ids = tuple(c["id"] for c in batch)
                self.calls.append(ids)
                if len(ids) == 7:
                    raise pipeline.OutputLimit("length")
                if len(ids) == 4 and self.fail_once:
                    self.fail_once = False
                    raise JobError("provider temporarily unavailable")
                return ["Voce " + k for k in ids]

        batch = [dict(id=str(n), text="Try this.") for n in range(7)]
        ai = Translator()
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "000001.json"
            with self.assertRaises(JobError):
                pipeline.completed_lines(target, batch, "translate", {}, ai)
            ai.calls.clear()
            lines = pipeline.completed_lines(target, batch, "translate", {}, ai)
            self.assertEqual(lines, ["Voce " + str(i) for i in range(7)])
            self.assertEqual(ai.calls, [("3", "4", "5", "6")])


    def test_caption_selection_uses_original_language_and_keeps_raw_timestamps(self):
        from types import SimpleNamespace

        def track(lang, auto):
            return SimpleNamespace(
                language_code=lang,
                is_generated=auto,
                fetch=lambda: [SimpleNamespace(start=0.25, duration=2, text="Git &amp; Python")],
            )

        tracks = [track("es", False), track("en", True), track("en", False)]
        with patch.object(media, "YouTubeTranscriptApi") as api:
            api.return_value.list.return_value = tracks
            rows, lang, method = media.ingest_captions("abcdefghijk", "en", 3)
        self.assertEqual((lang, method), ("en", "youtube-transcript-api"))
        self.assertEqual(rows, [{"start": 0.25, "end": 2.25, "text": "Git & Python"}])
        with (
            patch.object(media, "_api_transcript", side_effect=ValueError()),
            patch.object(media, "_published_captions", return_value=(rows, "en", "youtube-captions")),
        ):
            self.assertEqual(media.ingest_captions("abcdefghijk", "", 3)[2], "youtube-captions")

    def test_inaccessible_captions_report_actionable_error(self):
        with (
            patch.object(media, "_api_transcript", side_effect=ValueError()),
            patch.object(media, "_published_captions", return_value=([], "", "")),
        ):
            with self.assertRaisesRegex(JobError, "No accessible timed transcript"):
                media.ingest_captions("abcdefghijk", "en", 5)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg is required")
    def test_matroska_audio_tail_does_not_change_the_expected_picture_length(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "example.mkv"
            media.ffmpeg(
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=128x72:rate=15:duration=1",
                "-f",
                "lavfi",
                "-i",
                "sine=duration=1.5",
                "-c:v",
                "libx264",
                "-c:a",
                "pcm_s16le",
                source,
            )
            original = media.probe(source)
            self.assertNotIn("duration", media.video_stream(original))
            self.assertEqual(float(original["format"]["duration"]), 1.5)
            dub = root / "dub.wav"
            voice(dub, 1.5)
            output = media.mux(root, source, dub, "it", 1.5)
            self.assertEqual(packets(output), packets(source))
            result = media.probe(output)
            self.assertAlmostEqual(float(media.video_stream(result)["duration"]), 1, places=2)
            self.assertAlmostEqual(float(result["format"]["duration"]), 1.5, places=2)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg is required")
    def test_ingestion_uses_one_canonical_video_and_reuses_the_download(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            downloaded = root / "player.mp4"
            media.ffmpeg(
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=128x72:duration=1",
                "-f",
                "lavfi",
                "-i",
                "sine=duration=1",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
                downloaded,
            )
            seen = []

            class Download:
                def __init__(self, opts):
                    self.opts = opts

                def __enter__(self):
                    return self

                def __exit__(self, *exc):
                    pass

                def extract_info(self, url, download):
                    seen.append((url, download, self.opts))
                    shutil.copyfile(downloaded, self.opts["outtmpl"] % {"ext": "mp4"})
                    return {
                        "id": "abcdefghijk",
                        "title": "Study",
                        "language": "en",
                        "unwantedUserField": "private fixture",
                        "url": "signed fixture",
                    }

            with patch.object(media.yt_dlp, "YoutubeDL", Download):
                source, meta = media.ingest_video(root, "abcdefghijk")
                self.assertEqual(media.ingest_video(root, "abcdefghijk"), (source, meta))
            self.assertEqual(len(seen), 1)
            url, download, opts = seen[0]
            self.assertEqual(url, "https://www.youtube.com/watch?v=abcdefghijk")
            self.assertTrue(download and opts["noplaylist"])
            self.assertIn("height<=1080", opts["format"])
            self.assertEqual(meta["width"], 128)
            self.assertNotIn("fixture", json.dumps(meta))
            self.assertEqual(source.read_bytes(), downloaded.read_bytes())

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg is required")
    def test_job_failure_resume_and_export_content_and_timing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "example.mp4"
            media.ffmpeg(
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=128x72:rate=25:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=250:duration=2",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
                source,
            )
            spec = Start(jobId=uuid.uuid4(), videoId="abcdefghijk")
            ai = SimulatedAI()
            data = [
                dict(start=0.2, end=0.6, text="open Python"),
                dict(start=1.5, end=1.8, text="run npm"),
            ]
            metadata = dict(videoId=spec.videoId, duration=2.0, title="Study", language="en")
            folder = root / str(spec.jobId)
            jobs = Jobs(root, pipeline.run_export)

            def wait_terminal():
                end = time.monotonic() + 15
                while time.monotonic() < end:
                    if spec.jobId not in jobs.active:
                        return jobs.status(spec.jobId)
                    time.sleep(0.02)
                self.fail("Job failed to finish")

            with (
                patch.object(pipeline, "AI", return_value=ai),
                patch.object(media, "ingest_video", return_value=(source, metadata)),
                patch.object(media, "ingest_captions", return_value=(data, "en", "fixture")) as fetch,
            ):
                jobs.start(spec, "fixture")
                status = wait_terminal()
                self.assertEqual(status["error"], "Simulated unavailable provider.", status)
                self.assertFalse((folder / "export.zip").exists())
                self.assertTrue((folder / "clips/000001.wav").exists())
                (folder / "billing.json").write_text(
                    json.dumps(
                        {
                            "confirmedUsd": 0.001,
                            "estimatedUsd": 0.002,
                            "reservedUsd": 0,
                            "pending": {"internal-fixture-id": 0.002},
                        }
                    )
                )
                jobs.start(Resume(jobId=spec.jobId), "fixture", resume=True)
                self.assertEqual(wait_terminal()["state"], "complete")
                self.assertEqual(fetch.call_count, 1)
            jobs.executor.shutdown()
            self.assertEqual(ai.stages, ["context", "enhance", "translate", "validate"])
            self.assertEqual(
                ai.calls,
                [
                    ("Apri Python.", False),
                    ("Apri Python.", True),
                    ("Esegui npm.", False),
                    ("Esegui npm.", False),
                ],
            )
            with zipfile.ZipFile(folder / "export.zip") as archive:
                self.assertIsNone(archive.testzip())
                self.assertEqual(
                    set(archive.namelist()),
                    {
                        "audio_translated.wav",
                        "video_translated.mp4",
                        "subtitles_it.srt",
                        "metadata.json",
                        "transcript_it.json",
                        "transcript_original.txt",
                        "transcript_enhanced.txt",
                        "transcript_translated.txt",
                    },
                )
                text = archive.read("transcript_translated.txt").decode()
                self.assertEqual(text, "Apri Python.\nEsegui npm.\n")
                self.assertIn("00:00:01,500 --> 00:00:01,800", archive.read("subtitles_it.srt").decode())
                self.assertEqual(json.loads(archive.read("transcript_it.json"))["originalCues"], data)
                manifest = json.loads(archive.read("metadata.json"))
                self.assertFalse(manifest["lipSync"])
                self.assertEqual(
                    manifest["billing"], {"confirmedUsd": 0.001, "estimatedUsd": 0.002, "reservedUsd": 0}
                )
            self.assertEqual(packets(source), packets(folder / "video_translated.mp4"))
            with wave.open(str(folder / "audio_translated.wav"), "rb") as wav:
                self.assertEqual(wav.getnframes(), 2 * media.RATE)
                for pos, silent in (
                    (0.05, True),
                    (0.25, False),
                    (0.65, True),
                    (1.52, False),
                    (1.65, True),
                ):
                    wav.setpos(round(pos * media.RATE))
                    self.assertEqual(not any(wav.readframes(300)), silent)
