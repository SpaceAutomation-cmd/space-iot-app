# Space Automation SCADA Engine (SpaceIoT): production container.
#
#   docker build -t spaceiot-scada-engine ./space-automation-scada/engine
#   docker run --env-file .env.prod -p 8001:8001 spaceiot-scada-engine
#
# Configuration comes ONLY from the environment (Railway variables, docker --env-file, compose
# env_file). Nothing secret is baked into the image. SCADA_ENV defaults to production here, so the
# engine refuses to start without an explicit MONGODB_URI, strong SPACEIOT_JWT_SECRET /
# SPACEIOT_INTERNAL_SERVICE_TOKEN, SPACEIOT_API_BASE_URL and a CORS list without *.
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    SCADA_ENV=production \
    SCADA_SERVICE_HOST=0.0.0.0 \
    PORT=8001

WORKDIR /app

# Unprivileged runtime user (no shell, no home outside /app).
RUN groupadd --system scada \
 && useradd --system --gid scada --home-dir /app --no-create-home --shell /usr/sbin/nologin scada

# Pinned production dependencies only (requirements.txt; no test tools).
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY scada_engine ./scada_engine

USER scada

# Railway sets PORT at run time; locally it is 8001.
EXPOSE ${PORT:-8001}

# GET /health: 200 when MongoDB answers, 503 otherwise (stdlib only: no curl in the slim image).
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["python", "-c", "import os, sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:%s/health' % os.environ.get('PORT', '8001'), timeout=4).status == 200 else 1)"]

# python -m scada_engine runs uvicorn with secret redaction in the logs and a single worker (the live
# tag cache is in-process). It listens on PORT, which Railway assigns dynamically.
CMD ["sh", "-c", "SCADA_SERVICE_PORT=\"${PORT:-8001}\" exec python -m scada_engine"]
