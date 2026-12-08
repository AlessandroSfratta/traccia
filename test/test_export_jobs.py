import json
import tempfile
import threading
import unittest
from pathlib import Path
from uuid import uuid4

from export_service.jobs import JobError, Jobs, Resume, Start


class JobsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.spec = Start(jobId=uuid4(), videoId="abcdefghijk", targetLanguage="fr", limitUsd=0.1)

    def test_persistent_start_retry_and_restart(self):
        entered = threading.Event()
        release = threading.Event()
        calls = []

        def process(folder, spec, key, report):
            calls.append(key)
            report("ingestion")
            entered.set()
            release.wait(5)
            if len(calls) == 1:
                raise JobError("No captions available.")
            (folder / "export.zip").write_bytes(b"fixture")

        jobs = Jobs(self.root, process)
        self.addCleanup(jobs.executor.shutdown)
        jobs.start(self.spec, "test-secret")
        self.assertTrue(entered.wait(2))
        self.assertEqual(jobs.start(self.spec, "test-secret")["state"], "running")
        with self.assertRaises(JobError):
            jobs.start(self.spec.model_copy(update={"videoId": "bcdefghijkl"}), "test-secret")
        release.set()
        jobs.executor.shutdown()
        self.assertEqual(jobs.status(self.spec.jobId)["error"], "No captions available.")
        self.assertNotIn("test-secret", (self.root / str(self.spec.jobId) / "request.json").read_text())

        recovered = Jobs(self.root, process)
        self.addCleanup(recovered.executor.shutdown)
        self.assertEqual(recovered.start(self.spec, "other-secret")["state"], "failed")
        recovered.start(Resume(jobId=self.spec.jobId), "other-secret", resume=True)
        recovered.executor.shutdown()
        self.assertEqual(recovered.status(self.spec.jobId)["state"], "complete")
        self.assertEqual(recovered.start(self.spec, "other-secret")["state"], "complete")
        self.assertEqual(calls, ["test-secret", "other-secret"])
        status = self.root / str(self.spec.jobId) / "status.json"
        value = json.loads(status.read_text())
        value["state"] = "running"
        status.write_text(json.dumps(value))
        self.assertEqual(recovered.status(self.spec.jobId)["state"], "interrupted")

    def test_rejects_noncanonical_video_and_model(self):
        for updates in (
            {"videoId": "https://example.com"},
            {"limitUsd": -1},
            {"models": {"translation": "../unsafe"}},
            {"apiKey": "test"},
            {"ttsBackend": "mlx"},
        ):
            with self.assertRaises(ValueError):
                Start.model_validate({**self.spec.model_dump(), **updates})


if __name__ == "__main__":
    unittest.main()
