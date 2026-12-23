import logging
import sys

import uvicorn
from pydantic import ValidationError

from .config import config_error_lines, load_settings
from .logging_setup import RedactingFilter, install
from .main import create_app


def main() -> int:
    try:
        s = load_settings()
    except ValidationError as e:
        # Fail fast with the reason only: str(e) would echo the settings (secrets included).
        print("Space Automation SCADA Engine: invalid configuration, not starting:", file=sys.stderr)
        for line in config_error_lines(e):
            print(f"  - {line}", file=sys.stderr)
        return 2
    secrets = [s.MONGODB_URI, s.SPACEIOT_INTERNAL_SERVICE_TOKEN or "", s.SPACEIOT_JWT_SECRET or "", s.SCADA_INGEST_SERVICE_TOKEN or ""]
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    install(secrets)
    log_config = uvicorn.config.LOGGING_CONFIG
    log_config = {**log_config, "filters": {"redact": {"()": RedactingFilter, "secrets": secrets}},
                  "handlers": {k: {**v, "filters": ["redact"]} for k, v in log_config["handlers"].items()}}
    uvicorn.run(create_app(s), host=s.SCADA_SERVICE_HOST, port=s.SCADA_SERVICE_PORT, proxy_headers=False,
                access_log=False, log_config=log_config, workers=1)  # live cache is in-process
    return 0


if __name__ == "__main__":
    sys.exit(main())
