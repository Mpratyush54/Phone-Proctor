# syntax=docker/dockerfile:1.7
# Phone-Proctor AI worker (python -m ai_worker), with OpenCV and the pinned models (ONNX, one TFLite) baked in.
# Build from the repository root:
#
#   docker build -f deploy/docker/ai-worker.Dockerfile --build-arg VERSION=$(cat VERSION) -t phone-proctor/ai-worker .
#
# Models: tools/fetch-worker-models.py downloads every model listed in ai_worker/models.py and keeps
# a file only if its SHA-256 matches the digest pinned there, so the image is reproducible, starts
# offline and can never run an unverified model. MODEL_BASE_URL points the build at a mirror (for
# example an S3 bucket in ap-south-1) instead of opencv_zoo. To ship models separately instead,
# build with --build-arg MODELS=none and mount a directory at AI_WORKER_MODEL_DIR at run time
# (fill it with `python tools/fetch-worker-models.py --dest <dir>`); the worker verifies digests
# again when it loads each file. See docs/releasing.md.
#
# Run one container per shard and exam:
#   docker run -d --restart unless-stopped -e PROCTOR_API_URL=https://exam.example.edu \
#     -e WORKER_SERVICE_TOKEN=... -e AI_WORKER_SHARD=0/8 <image> --exam <exam id>

ARG PYTHON_VERSION=3.12

# ---- models ------------------------------------------------------------------------------------
FROM python:${PYTHON_VERSION}-slim-bookworm AS models
ARG MODELS=yunet,sface,nanodet,yolox,facemesh
ARG MODEL_BASE_URL=
WORKDIR /src
COPY ai_worker/__init__.py ai_worker/models.py ai_worker/
COPY tools/fetch-worker-models.py tools/
RUN mkdir -p /models \
 && if [ "$MODELS" != "none" ]; then \
      python tools/fetch-worker-models.py --dest /models --models "$MODELS" --base-url "$MODEL_BASE_URL"; \
    fi

# ---- Python dependencies -----------------------------------------------------------------------
FROM python:${PYTHON_VERSION}-slim-bookworm AS deps
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1
COPY requirements-worker.txt /tmp/requirements-worker.txt
RUN python -m venv /opt/venv \
 && /opt/venv/bin/pip install --only-binary=:all: -r /tmp/requirements-worker.txt

# ---- runtime -----------------------------------------------------------------------------------
FROM python:${PYTHON_VERSION}-slim-bookworm AS runtime
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
ARG SOURCE=https://github.com/Mpratyush54/Phone-Proctor
LABEL org.opencontainers.image.title="phone-proctor-ai-worker" \
      org.opencontainers.image.description="Phone-Proctor server-side AI worker (LiveKit subscriber, OpenCV detectors)" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.source="${SOURCE}"

RUN groupadd --system --gid 10001 worker \
 && useradd --system --uid 10001 --gid worker --home-dir /var/lib/ai-worker --shell /usr/sbin/nologin worker \
 && mkdir -p /var/lib/ai-worker \
 && chown worker:worker /var/lib/ai-worker

COPY --from=deps /opt/venv /opt/venv
COPY --from=models /models /opt/phone-proctor/models
COPY ai_worker /app/ai_worker

ENV PATH=/opt/venv/bin:$PATH \
    PYTHONPATH=/app \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    AI_WORKER_MODEL_DIR=/opt/phone-proctor/models \
    AI_WORKER_CV_THREADS=1 \
    PHONE_PROCTOR_VERSION=${VERSION}

# The outbox (undelivered findings, .local/ai-worker/outbox-<exam>.sqlite) is relative to the
# working directory: keep it on a volume so a restarted container still delivers them.
WORKDIR /var/lib/ai-worker
VOLUME ["/var/lib/ai-worker"]
USER worker

# The worker has no HTTP port: it polls the control plane. Healthy = the process is running and
# its pinned models load; staff see "automatic checks stopped" when it stops polling.
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD ["python", "-c", "from ai_worker.models import find; raise SystemExit(0 if find('yunet') else 1)"]

STOPSIGNAL SIGTERM
ENTRYPOINT ["python", "-m", "ai_worker"]
CMD ["--help"]
