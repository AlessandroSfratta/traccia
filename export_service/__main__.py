"""Start the private FastAPI service on a dynamically assigned loopback port."""

import os
import secrets
import socket
import sys
import threading

import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from .jobs import JobError, Jobs, JobRef, Resume, Start
from .pipeline import run_export


def create_app(root, token, pipeline=run_export):
    def authorize(x_traccia_worker: str = Header(default="")):
        if not secrets.compare_digest(x_traccia_worker, token):
            raise HTTPException(403)

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, dependencies=[Depends(authorize)])
    jobs = Jobs(root, pipeline)

    @app.exception_handler(JobError)
    async def job_error(request, exc):
        return JSONResponse({"error": str(exc)}, status_code=400)

    @app.post("/start")
    def start(spec: Start, request: Request):
        return jobs.start(spec, request.headers.get("x-openrouter-key", ""))

    @app.post("/resume")
    def resume(spec: Resume, request: Request):
        return jobs.start(spec, request.headers.get("x-openrouter-key", ""), resume=True)

    @app.post("/status")
    def status(ref: JobRef):
        return jobs.status(ref.jobId)

    return app


if __name__ == "__main__":
    os.umask(0o077)

    # The companion owns stdin. Its exit also ends any outstanding worker.
    def watch_parent():
        sys.stdin.buffer.read()
        os._exit(0)

    threading.Thread(target=watch_parent, daemon=True).start()
    app = create_app(os.environ["TRACCIA_EXPORT_DIR"], os.environ.pop("TRACCIA_WORKER_TOKEN"))
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        print(listener.getsockname()[1], flush=True)
        uvicorn.Server(uvicorn.Config(app, access_log=False, log_level="error")).run(sockets=[listener])
