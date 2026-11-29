"""Download the AI worker's pinned ONNX models and verify them against ai_worker/models.py.

    python tools/fetch-worker-models.py --dest .local/models
    python tools/fetch-worker-models.py --dest /models --base-url https://my-bucket.s3.ap-south-1.amazonaws.com/models
    python tools/fetch-worker-models.py --dest /models --check      # verify only, download nothing

File names and SHA-256 digests come from ai_worker/models.py (the single list the worker trusts).
By default files come from opencv_zoo at the pinned commit; --base-url (or AI_WORKER_MODEL_BASE_URL)
names a mirror that serves the same file names (<base-url>/<file>). A file whose digest differs is
never kept. Used by deploy/docker/ai-worker.Dockerfile to bake the models into the image.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from ai_worker.models import MODELS, download_url  # noqa: E402  (stdlib-only module)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fetch(url: str, target: Path, expected: str, attempts: int = 4) -> None:
    for attempt in range(1, attempts + 1):
        fd, temporary = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.")
        os.close(fd)
        part = Path(temporary)
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "phone-proctor-model-fetch"})
            with urllib.request.urlopen(request, timeout=120) as response, part.open("wb") as out:
                while chunk := response.read(1 << 20):
                    out.write(chunk)
            actual = sha256(part)
            if actual != expected:
                raise ValueError(f"SHA-256 mismatch for {target.name}: got {actual}, expected {expected}")
            part.chmod(0o644)  # mkstemp creates 0600; the worker runs as another user
            part.replace(target)
            return
        except Exception as error:  # network errors and digest mismatches are retried, then fatal
            part.unlink(missing_ok=True)
            if attempt == attempts:
                raise SystemExit(f"error: could not fetch {url}: {error}") from error
            print(f"retrying {target.name} ({attempt}/{attempts}): {error}", file=sys.stderr)
            time.sleep(2 * attempt)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dest", type=Path, required=True, help="directory to place the models in")
    parser.add_argument("--models", default=",".join(MODELS), help=f"comma-separated subset of {', '.join(MODELS)}")
    parser.add_argument("--base-url", default=os.environ.get("AI_WORKER_MODEL_BASE_URL", ""),
                        help="mirror serving <base-url>/<file> (default: opencv_zoo at the pinned commit)")
    parser.add_argument("--check", action="store_true", help="only verify the files already in --dest")
    args = parser.parse_args()
    names = [name.strip() for name in args.models.split(",") if name.strip()]
    unknown = [name for name in names if name not in MODELS]
    if unknown:
        parser.error(f"unknown model(s): {', '.join(unknown)}")
    args.dest.mkdir(parents=True, exist_ok=True)
    failed = False
    for name in names:
        model = MODELS[name]
        target = args.dest / model.file
        if target.is_file() and sha256(target) == model.sha256:
            print(f"ok       {model.file}")
            continue
        if args.check:
            print(f"MISSING  {model.file}" if not target.is_file() else f"BAD      {model.file}")
            failed = True
            continue
        url = f"{args.base_url.rstrip('/')}/{model.file}" if args.base_url else download_url(name)
        fetch(url, target, model.sha256)
        print(f"fetched  {model.file}  {model.sha256}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
