#!/usr/bin/env bash
# Smoke-test a built AI worker image: dependencies import, every pinned model is present and
# verified, OpenCV runs YuNet and NanoDet on a frame, the CLI parses, and it runs as non-root.
#   deploy/scripts/smoke-ai-worker.sh <image> <version>
set -Eeuo pipefail
IMAGE="${1:?usage: smoke-ai-worker.sh <image> <version>}"
VERSION="${2:?usage: smoke-ai-worker.sh <image> <version>}"
fail() { printf 'AI WORKER SMOKE TEST FAILED: %s\n' "$*" >&2; exit 1; }

label="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$IMAGE")"
[[ "$label" == "$VERSION" ]] || fail "image label version '$label' != '$VERSION'"

docker run --rm "$IMAGE" --help | grep -q -- "--exam" || fail "python -m ai_worker --help did not print usage"

# Without credentials the CLI must refuse to start (argparse error, exit 2) instead of running.
set +e
out="$(docker run --rm "$IMAGE" --exam smoke 2>&1)"; code=$?
set -e
[[ $code -eq 2 && "$out" == *WORKER_SERVICE_TOKEN* ]] || fail "expected a missing-credential error (exit 2), got $code: $out"

docker run --rm -i --entrypoint python "$IMAGE" - <<'PY' || fail "dependency / model check failed"
import os
import cv2, numpy as np
import livekit.rtc  # noqa: F401  (native livekit_ffi must load)
import requests     # noqa: F401
from ai_worker.models import MODELS, find
assert os.getuid() != 0, "runs as root"
missing = [name for name in MODELS if find(name) is None]
assert not missing, f"models missing or failing their SHA-256 check: {missing}"
frame = np.zeros((480, 640, 3), np.uint8)
yunet = cv2.FaceDetectorYN.create(str(find("yunet")), "", (640, 480))
yunet.detect(frame)
cv2.FaceRecognizerSF.create(str(find("sface")), "")
net = cv2.dnn.readNet(str(find("nanodet")))
net.setInput(cv2.dnn.blobFromImage(cv2.resize(frame, (416, 416))))
net.forward()
from ai_worker import service, tier1  # noqa: F401  (the whole worker imports)
print(f"ok: OpenCV {cv2.__version__}, numpy {np.__version__}, models {', '.join(MODELS)}, uid {os.getuid()}")
PY

docker run --rm --entrypoint python "$IMAGE" -c "from ai_worker.models import find; raise SystemExit(0 if find('yunet') else 1)" \
  || fail "the image HEALTHCHECK command fails"
echo "AI worker smoke test passed: $IMAGE"
