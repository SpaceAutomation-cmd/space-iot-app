# Space Automation SCADA

Universal industrial SCADA for SpaceIoT: projects, screens, tag bindings, SCADA alarms and history, for the web app (Next.js) and a desktop client (PySide6). It reuses SpaceIoT Core's users, RBAC, device registry, MQTT and command pipeline. It has no login and no device registry of its own.

Everything for Space Automation SCADA lives in this folder. Phase 0 changes nothing outside it.

| Path | What it is |
|---|---|
| `docs/EXISTING_SYSTEM_AUDIT.md` | Audit of the existing SpaceIoT system: collections, topics, auth, sockets, risks |
| `docs/SPACEIOT_SCADA_ARCHITECTURE.md` | Integration architecture, ownership rules, flows, deployment, phase plan |
| `docs/DATABASE_AND_INDEXES.md`, `docs/SECURITY.md`, `docs/PHASE0_REPORT.md` | Database access and indexes, security controls, Phase 0 final report |
| `engine/` | SCADA Engine: Python 3.11–3.13, FastAPI, Pydantic v2, PyMongo, pytest |
| `contracts/` | Shared project format and the four integration contracts (JSON Schemas, examples, `api/API_CONTRACTS.md`) |
| `desktop/` | Phase 1C local Modbus TCP gateway (`scada_gateway`, read-only FC 01–04) and the virtual Pump House PLC (`scada_gateway.mock_plc`). The PySide6 client comes later. See `desktop/README.md` |
| `web/` | Phase 1B standalone web Pump House HMI (React + TypeScript + Vite, port 5174, read-only supervision). See `web/README.md` |
| `deploy/` | Phase 3B production packaging: `docker-compose.prod.yml` (on-premise), `.env.prod.example` and `DEPLOYMENT_RUNBOOK.md` (Railway + Vercel or on-premise, security and commissioning checklists). Engine: `engine/Dockerfile`, `engine/railway.json`; web: `web/Dockerfile`, `web/nginx.conf`, `web/vercel.json`; site gateway PC: `desktop/deploy/windows/` |

Phase 0 status: foundation only. There is no device or PLC communication and no remote control.

## Naming rule (permanent)

<!-- naming-rule:start -->
Never use "Waarta" or "Waarta Widyut" anywhere: not in code, docs, schemas, topics, UI text or reports. Always brand everything as **SpaceIoT** / **Space Automation SCADA**.
<!-- naming-rule:end -->

- Product and service names: `SpaceIoT`, `Space Automation SCADA`, `space-automation-scada-engine`.
- Topic and identifier prefixes: `spaceiot/...` (for example `spaceiot/internal/v1/telemetry`).
- Future PLC gateway examples (none exist in Phase 0; there is no PLC communication) use topics under `spaceiot/plc/...` and the tag-map format id `spaceiot-plc-tags-v1`.

`engine/tests/test_repo_hygiene.py` fails if either forbidden name appears in any file in this folder. The only exception is the rule text between the `naming-rule` markers above.
