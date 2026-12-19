"""Write the JSON Schemas of the shared contracts to ../contracts/.

    python -m scada_engine.contract

Generated from the Pydantic models (models.ProjectFile, contracts.*); tests fail if a committed
schema differs from the models.
"""
from __future__ import annotations

import json
from pathlib import Path

from .contracts import CONTRACT_VERSION, SCHEMAS
from .models import ProjectFile

CONTRACTS_DIR = Path(__file__).resolve().parents[2] / "contracts"
ID_BASE = "https://spaceautotech.com/schemas/space-automation-scada/"


def project_schema() -> dict:
    return ProjectFile.model_json_schema()


def contract_schema(rel: str) -> dict:
    schema = SCHEMAS[rel].model_json_schema()
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": f"{ID_BASE}v{CONTRACT_VERSION}/{rel}",
        "x-contract-version": CONTRACT_VERSION,
        **schema,
    }


def render(schema: dict) -> str:
    return json.dumps(schema, indent=2) + "\n"


def all_schemas() -> dict[str, dict]:
    return {"scada-project.schema.json": project_schema(), **{rel: contract_schema(rel) for rel in SCHEMAS}}


if __name__ == "__main__":
    for rel, schema in all_schemas().items():
        out = CONTRACTS_DIR / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(render(schema), encoding="utf-8")
        print(out)
