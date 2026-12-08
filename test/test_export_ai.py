import io
import json
import shutil
import stat
import subprocess
import tempfile
import unittest
import uuid
import wave
from pathlib import Path

import httpx

from export_service.ai import AI
from export_service.jobs import JobError, Models, Start


def wav_bytes():
    buf = io.BytesIO()
    with wave.open(buf, "wb") as audio:
        audio.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
        audio.writeframes(b"\x00\x00" * 4800)
    return buf.getvalue()


class FakeRouter:
    def __init__(self):
        self.paid = []
        self.failure = None
        self.invalid = False

    def __call__(self, request):
        path = request.url.path.removeprefix("/api/v1")
        if request.method == "GET":
            if path.endswith("/audio/speech/models/google/gemini-3.8-flash-lite-tts"):
                return httpx.Response(200, json={"output_modalities":[{"type":"speech","supported_parameters":{
                    "voice":{"values":["Charon","Puck"]},"response_format":{"values":["wav"]}}}]})
            if path.startswith("/audio/speech/models/"):
                return httpx.Response(
                    200,
                    json={
                        "id": "fish-audio/drama-3",
                        "output_modalities": [
                            {
                                "type": "speech",
                                "supported_parameters": {
                                    "voice": {"type": "unknown"},
                                    "response_format": {"values": ["mp3", "pcm"]},
                                    "speed": {"min": 0.5, "max": 2},
                                },
                            }
                        ],
                    },
                )
            if path.startswith("/models/"):
                name = path.removeprefix("/models/").removesuffix("/endpoints")
                voice = name in ("fish-audio/drama-3","google/gemini-3.8-flash-lite-tts")
                return httpx.Response(
                    200,
                    json={
                        "data": {
                            "id": name,
                            "architecture": {
                                "input_modalities": ["text"],
                                "output_modalities": ["speech" if voice else "text"],
                            },
                            "endpoints": [
                                {
                                    "context_length": 65536,
                                    "max_completion_tokens": 8192,
                                    "status": 0,
                                    "pricing": {
                                        "prompt": "0.00001",
                                        "completion": "0" if voice else "0.000002",
                                    },
                                    "supported_parameters": [
                                        "structured_outputs",
                                        "response_format",
                                        "max_tokens",
                                    ],
                                }
                            ],
                        }
                    },
                )
            if path == "/generation":
                return httpx.Response(200, json={"data": {"total_cost": 0.004}})
            raise AssertionError(path)
        payload = json.loads(request.content)
        self.paid.append(payload)
        if getattr(self, "finish_reasons", None):
            return httpx.Response(200, json={
                "usage": {"cost": 0.0001},
                "choices": [{"finish_reason": self.finish_reasons.pop(0), "message": {"content": ""}}],
            })
        if self.failure:
            return httpx.Response(
                self.failure, json={"error": {"message": "sensitive raw data"}}
            )
        if path == "/audio/speech" and payload["response_format"] == "wav":
            return httpx.Response(200, content=wav_bytes(), headers={"content-type":"audio/wav"})
        if path == "/audio/speech":
            mp3 = subprocess.run(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-f",
                    "wav",
                    "-i",
                    "pipe:0",
                    "-f",
                    "mp3",
                    "pipe:1",
                ],
                input=wav_bytes(),
                capture_output=True,
                check=True,
            ).stdout
            return httpx.Response(
                200,
                content=mp3,
                headers={"x-generation-id": "gen-audio", "content-type": "audio/mpeg"},
            )
        if "response_format" not in payload:
            text = "Context: Python. Preserve pip."
        else:
            body = json.loads(payload["messages"][1]["content"])
            text = (
                json.dumps(
                    {
                        "lines": [
                            {"id": str(c["id"]), "text": "Verifica Python."}
                            for c in reversed(body["cues"])
                        ]
                    }
                )
                if not self.invalid
                else '{"lines":[]}'
            )
        return httpx.Response(
            200,
            json={
                "usage": {"cost": 0.003},
                "choices": [{"finish_reason": "stop", "message": {"content": text}}],
            },
        )


class ExportAI(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)
        self.router = FakeRouter()
        self.spec = Start(jobId=uuid.uuid4(), videoId="0123456789A", limitUsd=1, models=Models(tts="fish-audio/drama-3"))
        self.cues = [
            {"id": "aa", "start": 0, "end": 2, "text": "Check Python."},
            {"id": "bb", "start": 2, "end": 4, "text": "Check pip."},
        ]

    def ai(self):
        ai = AI(
            self.folder, self.spec, "fake", transport=httpx.MockTransport(self.router)
        )
        self.addCleanup(ai.close)
        return ai

    def ledger(self):
        return json.loads((self.folder / "billing.json").read_text())

    def test_seven_cue_translation_recovers_from_token_exhaustion(self):
        self.router.finish_reasons = ["length"]
        cues = [dict(id=str(n), start=n, end=n+1, text="Try this.", enhanced="Try this.") for n in range(7)]
        self.assertEqual(self.ai().text("translate", cues, "Python"), ["Verifica Python."] * 7)
        first, retry = self.router.paid
        self.assertLess(first["max_tokens"], retry["max_tokens"])
        self.assertEqual(first["model"], retry["model"])
        self.assertEqual(first["messages"], retry["messages"])
        self.assertAlmostEqual(self.ledger()["confirmedUsd"], 0.0031)
        diag = json.loads((self.folder / "last-text-error.json").read_text())
        self.assertEqual(diag["finish_reason"], "length")
        self.assertEqual(diag["max_tokens"], first["max_tokens"])
        self.assertNotIn("messages", diag)

    def test_retry_respects_remaining_budget(self):
        self.spec.limitUsd = 0.003
        self.router.finish_reasons = ["length"]
        ai = self.ai()
        ai.models[self.spec.models.translation]["prompt"] = 0.0
        # Leave enough headroom for the first reservation, but not the larger retry.
        with self.assertRaisesRegex(JobError, "spending limit"):
            ai.text("translate", self.cues, "Python")
        self.assertEqual(len(self.router.paid), 1)


    def test_content_filter_is_not_retried(self):
        self.router.finish_reasons = ["content_filter"]
        with self.assertRaises(JobError):
            self.ai().text("translate", self.cues, "Python")
        self.assertEqual(len(self.router.paid), 1)

    def test_gemini_uses_the_selected_voice_for_each_request_and_retry(self):
        self.spec.models = Models()
        self.spec.voice = "Puck"
        ai = self.ai()
        for retry in (False, True):
            ai.speech("Una frase. E la successiva.", self.folder / "clip.wav", seconds=3, retry=retry)
        self.assertEqual([p["voice"] for p in self.router.paid], ["Puck", "Puck"])
        self.assertTrue(all(p["model"] == "google/gemini-3.8-flash-lite-tts" for p in self.router.paid))

    def test_unknown_voice_is_rejected_before_billing(self):
        self.spec.models = Models()
        self.spec.voice = "Unknown"
        with self.assertRaisesRegex(JobError, "selected voice"):
            self.ai()
        self.assertEqual(self.router.paid, [])

    def test_revision_and_translation_have_distinct_language_contracts(self):
        ai = self.ai()
        cues = [dict(id="13", start=20, end=23, text="Their trunks are long.")]
        context = dict(title="Zoo visit", source_language="en", video_notes="Animals",
                       preceding=["Look at the elephants."], following=[])
        ai.text("enhance", cues, context)
        ai.text("translate", cues, context)
        ai.text("validate", [dict(cues[0], enhanced=cues[0]["text"], translated="Le loro trombe.")], context)
        enhancement, translation, validation = self.router.paid
        self.assertNotIn("target_language", json.loads(enhancement["messages"][1]["content"]))
        for request in (translation, validation):
            body = json.loads(request["messages"][1]["content"])
            self.assertEqual(request["model"], "openai/gpt-5.4-mini")
            self.assertEqual(body["target_language"], "Italian")
            self.assertEqual(body["global_context"]["preceding"], ["Look at the elephants."])
            self.assertEqual(body["cues"][0]["text"], "Their trunks are long.")
        self.assertIn("Le loro trombe.", validation["messages"][1]["content"])

    def test_pipeline_contract_and_cost(self):
        ai = self.ai()
        context = ai.context(self.cues)
        cues = [
            dict(c, enhanced=c["text"], translated="Verifica Python.")
            for c in self.cues
        ]
        for stage in ["enhance", "translate", "validate"]:
            self.assertEqual(ai.text(stage, cues, context), ["Verifica Python."] * 2)
        dest = self.folder / "clip.wav"
        ai.speech("Verifica Python.", dest, seconds=2, retry=1.6)
        payload = self.router.paid[-1]
        self.assertEqual(payload["response_format"], "mp3")
        self.assertEqual(payload["speed"], 1.6)
        self.assertNotIn("references", payload)
        self.assertNotIn("voice", payload)
        with wave.open(str(dest)) as f:
            self.assertEqual(f.getframerate(), 24000)
        ai.reconcile()
        self.assertAlmostEqual(self.ledger()["confirmedUsd"], 0.016)
        self.assertAlmostEqual(
            sum(x["confirmedUsd"] for x in self.ledger()["days"].values()), 0.016
        )

    def test_resume_budget_and_missing_lines(self):
        self.router.invalid = True
        with self.assertRaises(JobError):
            self.ai().text("enhance", self.cues, "context")
        self.assertEqual(self.ledger()["confirmedUsd"], 0.003)
        self.spec.limitUsd = 0.003
        with self.assertRaises(JobError):
            self.ai().text("enhance", self.cues, "context")
        self.assertEqual(len(self.router.paid), 1)

    def test_bad_request_is_free_and_ambiguous_request_is_estimated(self):
        ai = self.ai()
        self.router.failure = 400
        with self.assertRaises(JobError) as err:
            ai.text("enhance", self.cues, "")
        self.assertNotIn("sensitive raw data", str(err.exception))
        self.assertEqual(self.ledger()["estimatedUsd"], 0)
        self.router.failure = 503
        with self.assertRaises(JobError):
            ai.text("enhance", self.cues, "")
        self.assertGreater(self.ledger()["estimatedUsd"], 0)

    def test_context_is_checkpointed_and_uses_the_whole_transcript(self):
        ai = self.ai()
        cues = [{"text": "a" * 34000}, {"text": "final chapter"}]
        self.assertEqual(ai.context(cues), "Context: Python. Preserve pip.")
        materials = [json.loads(p["messages"][1]["content"]) for p in self.router.paid]
        self.assertEqual(
            "".join(m["chapter"] for m in materials), "\n".join(c["text"] for c in cues)
        )
        self.assertIn("Preserve pip.", materials[-1]["previous_notes"])
        before = len(self.router.paid)
        ai.context(cues)
        self.assertEqual(len(self.router.paid), before)

    def test_orphan_reservation_is_charged_to_its_original_day_on_resume(self):
        old = "2026-01-19"
        (self.folder / "billing.json").write_text(
            json.dumps(
                {
                    "confirmedUsd": 0,
                    "estimatedUsd": 0,
                    "reservedUsd": 0.1,
                    "day": old,
                    "days": {},
                    "pending": {},
                }
            )
        )
        self.spec.limitUsd = 0.1
        ai = self.ai()
        with self.assertRaises(JobError):
            ai.text("enhance", self.cues, "context")
        ledger = self.ledger()
        self.assertEqual(ledger["estimatedUsd"], 0.1)
        self.assertEqual(ledger["days"][old]["estimatedUsd"], 0.1)
        self.assertEqual(ledger["reservedUsd"], 0)
        self.assertEqual(self.router.paid, [])

    def test_daily_totals_survive_media_cleanup_without_generation_identifiers(self):
        root = self.folder
        self.folder = root / str(self.spec.jobId)
        self.folder.mkdir()
        ai = self.ai()
        snapshot = root / ".usage" / (str(self.spec.jobId) + ".json")
        ai.text("enhance", self.cues, "")
        ai.speech("Ciao.", self.folder / "clip.wav")
        initial = json.loads(snapshot.read_text())
        self.assertGreater(
            sum(day["estimatedUsd"] for day in initial["days"].values()), 0
        )
        ai.reconcile()
        expected = {"days": self.ledger()["days"]}
        shutil.rmtree(self.folder)
        self.assertEqual(json.loads(snapshot.read_text()), expected)
        self.assertAlmostEqual(
            sum(day["confirmedUsd"] for day in expected["days"].values()), 0.007
        )
        self.assertEqual(stat.S_IMODE(snapshot.stat().st_mode), 0o600)
