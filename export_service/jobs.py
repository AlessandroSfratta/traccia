"""Validated request contract and durable export job lifecycle."""

import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field

Language = Literal["it", "en", "es", "fr", "de", "pt", "hi", "ja", "zh"]
Slug = Annotated[
    str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9._-]*/[a-zA-Z0-9][a-zA-Z0-9._:-]*$", max_length=160)
]
Amount = Annotated[float, Field(ge=0, le=1000000, allow_inf_nan=False)]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Models(Input):
    enhancement: Slug = "google/gemma-4-26b-a4b-it"
    translation: Slug = "qwen/qwen4-35b-a3b"
    validation: Slug = "google/gemma-4-26b-a4b-it"
    tts: Slug = "google/gemini-3.8-flash-lite-tts"


class Start(Input):
    jobId: UUID
    videoId: str = Field(pattern=r"^[A-Za-z0-9_-]{11}$")
    targetLanguage: Language = "it"
    models: Models = Field(default_factory=Models)
    # Older saved jobs lack this field and retain their original per-cue voice policy.
    voice: Annotated[str, Field(pattern=r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")] | None = None
    speechMode: Literal["segments", "continuous"] = "segments"
    ttsBackend: Literal["openrouter"] = "openrouter"
    limitUsd: Amount | None = None


class JobRef(Input):
    jobId: UUID


class Resume(JobRef):
    limitUsd: Amount | None = None


def write_json(path: Path, data):
    temporary = path.with_name(path.name + "." + uuid4().hex + ".tmp")
    try:
        fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(data, output, ensure_ascii=False)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


class JobError(Exception):
    """Message safe to show in the extension."""


class Jobs:
    def __init__(self, root, pipeline):
        self.root = Path(root)
        self.root.mkdir(parents=True, mode=0o700, exist_ok=True)
        self.pipeline = pipeline
        self.lock = threading.RLock()
        self.executor = ThreadPoolExecutor(max_workers=1)
        self.active = set()

    def status(self, job_id):
        with self.lock:
            folder = self.root / str(job_id)
            if not (folder / "status.json").is_file():
                raise JobError("Export job not found.")
            data = json.loads((folder / "status.json").read_text())
            if data["state"] in ("queued", "running") and job_id not in self.active:
                data.update(state="interrupted", error="The companion stopped. Resume this export.")
            ledger = folder / "billing.json"
            if ledger.exists():
                balance = json.loads(ledger.read_text())
                data.update(
                    confirmedUsd=balance["confirmedUsd"],
                    estimatedUsd=balance["estimatedUsd"] + balance.get("reservedUsd", 0),
                )
            return data

    def start(self, spec, key, *, resume=False):
        with self.lock:
            folder = self.root / str(spec.jobId)
            folder.mkdir(mode=0o700, exist_ok=True)
            saved = folder / "request.json"
            if saved.exists():
                previous = Start.model_validate_json(saved.read_text())
                if resume:
                    spec = (
                        previous.model_copy(update={"limitUsd": spec.limitUsd})
                        if "limitUsd" in spec.model_fields_set
                        else previous
                    )
                elif previous != spec:
                    raise JobError("This job ID already belongs to another request.")
                if (folder / "status.json").exists():
                    status = self.status(spec.jobId)
                    if spec.jobId in self.active or status["state"] == "complete" or not resume:
                        return status
            elif resume:
                raise JobError("Export job not found.")
            if not key:
                raise JobError("Save your OpenRouter key in Traccia settings.")
            if len(self.active) >= 8:
                raise JobError("The export queue is full.")
            write_json(saved, spec.model_dump(mode="json"))
            status = dict(
                jobId=str(spec.jobId),
                videoId=spec.videoId,
                targetLanguage=spec.targetLanguage,
                state="queued",
                phase="queued",
                done=0,
                total=0,
                error="",
                confirmedUsd=0,
                estimatedUsd=0,
            )
            write_json(folder / "status.json", status)
            self.active.add(spec.jobId)

            def work():
                def update(**fields):
                    with self.lock:
                        status.update(fields)
                        write_json(folder / "status.json", status)

                try:
                    update(state="running")
                    self.pipeline(
                        folder,
                        spec,
                        key,
                        lambda phase, done=0, total=0: update(phase=phase, done=done, total=total),
                    )
                    if not (folder / "export.zip").is_file():
                        raise JobError("Archive was not produced.")
                    update(state="complete", phase="complete", done=1, total=1)
                except Exception as exc:
                    update(
                        state="failed",
                        error=str(exc)
                        if isinstance(exc, JobError)
                        else "Export failed during " + status["phase"] + ". Resume to retry.",
                    )
                finally:
                    with self.lock:
                        self.active.discard(spec.jobId)

            self.executor.submit(work)
            return self.status(spec.jobId)
