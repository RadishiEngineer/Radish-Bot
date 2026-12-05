# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:22-bookworm-slim
ARG NAPCAT_IMAGE=ghcr.io/napneko/nodenapcat@sha256:43e600211bc1ab273e9b2fc68776359d6cfbf03f99ba0f7cf52f3c99add51316

FROM ${NODE_IMAGE} AS node_runtime
FROM ${NAPCAT_IMAGE}
ARG APP_VERSION=1.2.3
ARG VCS_REF=local
LABEL org.opencontainers.image.title="RadishBot" \
      org.opencontainers.image.version=${APP_VERSION} \
      org.opencontainers.image.revision=${VCS_REF} \
      org.opencontainers.image.licenses="AGPL-3.0-only"

USER root
ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Asia/Shanghai \
    NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DEFAULT_TIMEOUT=30 \
    PIP_RETRIES=2 \
    STREAM_ROBOT_DATA_DIR=/opt/stream-robot/data \
    STREAM_ROBOT_UPDATE_MODE=image \
    LOCAL_OCR_PYTHON=/opt/stream-robot/.venv-ocr/bin/python

# Keep RadishBot's Node and npm separate from the NapCat base image's runtime.
COPY --from=node_runtime /usr/local/ /opt/radishbot-node/
ENV PATH="/opt/radishbot-node/bin:${PATH}"
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates python3 python3-venv libgl1 libglib2.0-0 libgomp1 libatomic1 libstdc++6 tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/stream-robot
COPY package.json package-lock.json ./
RUN node -e "const major=+process.versions.node.split('.')[0]; if(major<22||major>=25)process.exit(1)" \
    && python3 -c "import sys; assert (3, 10) <= sys.version_info[:2] < (3, 14), 'Python 3.10-3.13 required'" \
    && npm ci --omit=dev \
    && node -e "require('@napi-rs/canvas'); require('@node-rs/jieba')" \
    && npm cache clean --force

COPY ocr/ ./ocr/
RUN python3 -m venv .venv-ocr \
    && .venv-ocr/bin/python -m pip install --upgrade pip \
    && .venv-ocr/bin/python -m pip install -r ocr/requirements.txt \
    && .venv-ocr/bin/python ocr/worker.py --prepare

COPY . .
RUN mkdir -p /opt/stream-robot/data /app/napcat/config /app/napcat/plugins /app/.config/QQ \
    && npm run ocr:check

EXPOSE 3001 6099
HEALTHCHECK --interval=30s --timeout=12s --start-period=120s --retries=3 \
    CMD ["python3", "/opt/stream-robot/docker/healthcheck.py"]
ENTRYPOINT ["/usr/bin/tini", "--", "python3", "/opt/stream-robot/docker/supervisor.py"]
