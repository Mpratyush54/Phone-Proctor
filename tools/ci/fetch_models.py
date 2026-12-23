#!/usr/bin/env python3
"""CI: download the pinned opencv_zoo ONNX models into <dest> and fail unless every one verifies.

usage: python tools/ci/fetch_models.py [dest]   (default: .local/models in the repository)

The URLs and SHA-256 values come from ai_worker/models.py, so CI always fetches exactly what the
worker pins. Files already present and intact (restored from the Actions cache) are not
downloaded again. Exit status is non-zero if any model is missing or does not match its hash,
so the Tier 1 tests that need the models can never skip silently in CI.
"""

from __future__ import annotations

import hashlib
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from ai_worker.models import MODELS, download_url  # noqa: E402


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fetch(url: str, target: Path) -> None:
    partial = target.with_suffix(target.suffix + ".part")
    for attempt in range(1, 4):
        try:
            with urllib.request.urlopen(url, timeout=120) as response, partial.open("wb") as out:
                while chunk := response.read(1 << 20):
                    out.write(chunk)
            partial.replace(target)
            return
        except OSError as error:
            print(f"  attempt {attempt} failed: {error}", flush=True)
            time.sleep(5 * attempt)
    raise SystemExit(f"could not download {url}")


def main() -> int:
    dest = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / ".local" / "models"
    dest.mkdir(parents=True, exist_ok=True)
    bad = []
    for name, model in MODELS.items():
        target = dest / model.file
        if target.is_file() and sha256(target) == model.sha256:
            print(f"{name}: cached {model.file}")
            continue
        print(f"{name}: downloading {model.file}", flush=True)
        fetch(download_url(name), target)
        actual = sha256(target)
        if actual != model.sha256:
            bad.append(f"{model.file}: sha256 {actual}, expected {model.sha256}")
            target.unlink()
    if bad:
        print("\n".join(bad), file=sys.stderr)
        return 1
    print(f"all {len(MODELS)} models verified in {dest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
