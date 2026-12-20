# Shared contracts

All schemas are generated from the engine's Pydantic models (`cd engine; .venv\Scripts\python -m scada_engine.contract`). Tests fail if a committed schema is stale or an example is invalid.

| File | Purpose |
|---|---|
| `scada-project.schema.json` | Shared project format v1 (Desktop, Web, Engine). Model: `engine/scada_engine/models.py`. |
| `telemetry/telemetry-event.schema.json` | Normalized telemetry event v1 (controller state, ground reading). |
| `tags/tag-binding.schema.json` | Tag binding v1 (project tag → Core device data point). |
| `commands/command-request.schema.json` | Command request v1 (contract only; no control in Phase 0). |
| `events/event-envelope.schema.json` | Event envelope v1 (device presence, command status, engine events). |
| `telemetry/plc-tags-v1.schema.json` | `spaceiot-plc-tags-v1`: PLC tag snapshot pushed by a local SpaceIoT PLC gateway (Phase 1A). |
| `*/examples/*.json`, `examples/pump-station.project.json` | Valid examples. IDs, controller IDs and site topics are placeholders. |
| `api/API_CONTRACTS.md` | Engine API, the Core ↔ Engine field mapping, PENDING items, and the internal-topic evaluation. |

Rules: unknown keys are rejected everywhere. Controller channels follow SpaceIoT Core's limits (DI1–DI16, DO1–DO16, AI1–AI8, AO1–AO2). Ground fields use Core's stored names. No device or MQTT field is invented; mappings that need a Core change are marked PENDING in `api/API_CONTRACTS.md`.
