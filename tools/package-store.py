#!/usr/bin/env python3
"""Build Traccia's Chrome Web Store upload using only explicitly listed extension assets."""

import argparse
import hashlib
import json
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "extension"
OUTPUT = ROOT / "release" / "chrome-web-store"
LOCALES = ("de", "en", "es", "fr", "it", "ja", "pt_PT", "zh_CN")
FILES = sorted((
    "manifest.json", "background.js", "capture-worklet.js", "content-strings.js", "i18n.js",
    "export-config.js", "export-jobs.js", "limit.js", "live.js", "offscreen.html", "offscreen.js", "player.js", "popup.css", "popup.html",
    "popup.js", "ranges.js", "report-messages.js", "report.css", "report.html", "report.js", "settings.css",
    "settings.html", "settings.js", "status-messages.js", "timeline.js", "ui-messages.js", "voices.js",
    "youtube-captions.js", "youtube-transcript.js",
    "icons/buy-me-a-coffee.svg", "icons/traccia-16.png", "icons/traccia-32.png", "icons/traccia-48.png",
    "icons/traccia-128.png", *(f"_locales/{locale}/messages.json" for locale in LOCALES),
))
# Local assets referenced by HTML, JS (including worklets and injected scripts), CSS and manifest entries.
REFERENCE = re.compile(r'''["']((?:(?:\.{1,2}|[\w.-]+)/)*[\w.-]+\.(?:m?js|html|css|png|svg))["']''')
PRIVATE_DATA = re.compile(rb"sk-or-[A-Za-z0-9_-]{20,}|-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|/Users/[^/\s]+/")


def contents():
    output = {}
    for name in FILES:
        path = SOURCE / name
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"Missing or symlinked runtime file: {name}")
        data = path.read_bytes()
        if PRIVATE_DATA.search(data):
            raise ValueError(f"Possible credential or personal path in {name}")
        if path.suffix in {".js", ".html", ".css", ".json"}:
            for reference in REFERENCE.findall(data.decode("utf-8")):
                target = (path.parent / reference).resolve().relative_to(SOURCE)
                if target.as_posix() not in FILES:
                    raise ValueError(f"Missing packaged reference: {name} -> {reference}")
        if name == "manifest.json":
            manifest = json.loads(data)
            # This public key pins the unpacked development ID. Google signs the Store item.
            manifest.pop("key", None)
            data = (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        output[name] = data
    return output


def write_zip(destination, files):
    destination.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=destination.parent, suffix=".tmp", delete=False) as tmp:
        name = Path(tmp.name)
    try:
        with ZipFile(name, "w") as archive:
            for path, data in sorted(files.items()):
                entry = ZipInfo(path, date_time=(1980, 1, 1, 0, 0, 0))
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)
        with ZipFile(name) as archive:
            if archive.namelist() != sorted(files) or archive.testzip() is not None:
                raise ValueError("Archive file list or integrity verification failed")
            for path, data in files.items():
                if archive.read(path) != data:
                    raise ValueError(f"Archive contents differ for {path}")
        name.replace(destination)
    finally:
        name.unlink(missing_ok=True)
    digest = hashlib.sha256(destination.read_bytes()).hexdigest()
    print(f"{destination.relative_to(ROOT)}  ({len(files)} files, {destination.stat().st_size} bytes)")
    print(f"SHA-256 {digest}")


def build_companion():
    modules = (
        "server/billing.mjs", "server/credentials.mjs", "server/http.mjs", "server/key-usage.mjs",
        "server/main.mjs", "server/export-bridge.mjs", "server/providers.mjs", "server/sessions.mjs", "server/speech-audio.mjs",
        "server/subtitles.mjs", "server/usage-history.mjs", "extension/voices.js", "extension/ranges.js",
    )
    sources = {name: ROOT / name for name in modules}
    for name in ("__init__.py", "__main__.py", "jobs.py", "ai.py", "media.py", "pipeline.py"):
        sources["export_service/" + name] = ROOT / "export_service" / name
    sources["requirements-export.txt"] = ROOT / "requirements-export.txt"
    sources["COMPANION.md"] = ROOT / "COMPANION.md"
    sources["package.json"] = ROOT / "package.json"
    sources["README.md"] = ROOT / "release" / "companion" / "README.md"
    if (ROOT / "LICENSE").is_file():
        sources["LICENSE"] = ROOT / "LICENSE"
    files = {".env.example": b"OPENROUTER_API_KEY=\n"}
    for name, path in sources.items():
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"Missing or symlinked companion file: {name}")
        data = path.read_bytes()
        if PRIVATE_DATA.search(data):
            raise ValueError(f"Possible credential or personal path in {name}")
        if name == "package.json":
            package = json.loads(data)
            package["scripts"] = {"start": package["scripts"]["start"]}
            data = (json.dumps(package, indent=2) + "\n").encode("utf-8")
        if name in modules:
            for reference in REFERENCE.findall(data.decode("utf-8")):
                # Only module-relative imports are package dependencies; other strings may be browser resources.
                if reference.startswith(("./", "../")):
                    dependency = (path.parent / reference).resolve().relative_to(ROOT).as_posix()
                    if dependency not in sources:
                        raise ValueError(f"Missing companion module: {name} -> {reference}")
        files[name] = data
    write_zip(ROOT / "release" / "companion" / "traccia-companion.zip", files)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--companion", action="store_true", help="Build the standalone local service ZIP")
    if parser.parse_args().companion:
        build_companion()
    else:
        files = contents()
        version = json.loads(files["manifest.json"])["version"]
        if not re.fullmatch(r"\d+(?:\.\d+){0,3}", version):
            raise ValueError("Invalid extension version")
        write_zip(OUTPUT / f"traccia-{version}.zip", files)
