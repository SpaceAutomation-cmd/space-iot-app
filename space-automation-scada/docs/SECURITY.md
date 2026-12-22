# SCADA Engine security controls (Phase 0, Task 7)

Each control below has its source location and the test that verifies it. "Verified" means a pytest test exercises the control and it passed in the Phase 0 run.

| # | Control | Implementation | Verified by |
|---|---|---|---|
| 1 | **Internal service token.** `X-Internal-Token` is checked with a constant-time comparison. | `auth.require_internal_token` uses `hmac.compare_digest` against `SPACEIOT_INTERNAL_SERVICE_TOKEN`. Missing or shorter than 32 chars → 503 `INTERNAL_AUTH_NOT_CONFIGURED` (fail closed). Wrong or missing header → 401 `INVALID_INTERNAL_TOKEN`. | `test_auth.py` (internal token tests, fail-closed) |
| 2 | **User authentication** reuses SpaceIoT Core's tokens; there is no separate SCADA login. | `auth.verify_access_token`: HS256 only, `exp`/`iss`/`aud` required, `aud=spaceiot:access`, `type=access`, 24-hex `_id`. Refresh, TOTP, legacy and `alg:none` tokens are refused. The user is re-loaded on each request (disabled account → 403, email-verification rule as in Core). | `test_auth.py`; `test_core_parity.py` (tokens minted by Core are accepted, and the reverse) |
| 3 | **Secrets only from the environment.** Production refuses weak values. | `config.Settings` (pydantic-settings, env only, no `.env` committed). Production requires both secrets to be at least 32 chars, at least 10 distinct characters, not placeholder-like, and different from each other. It also requires an explicit Core URL and no `*` CORS. Error messages name the problem, never the value. | `test_config_and_health.py::test_production_*` |
| 4 | **Secure logging.** Tokens, passwords and MongoDB URIs are never logged. | `logging_setup.RedactingFilter` is installed on the root, uvicorn, pymongo and httpx loggers and on uvicorn's handlers. It redacts Bearer tokens, JWTs, credentials in URIs, `X-Internal-Token`, `password=`/`token=` pairs and the exact configured secret values, including in exception text. The uvicorn access log is off. `repr(Settings)` hides `MONGODB_URI` and both secrets. Health errors report only the exception type. | `test_logging.py`; `test_config_and_health.py` (repr) |
| 5 | **RBAC aligned with Core.** | `permissions.py` ports `canAccessPage`, `effectivePages`, `canAccessSubpage`, `effectiveSubpages`, `bypassesPermissions` and `requiresEmailVerification`, with the `systemconfigs` context (`mode`, `adminAccessMode`). Every SCADA route needs the `scada` page. Tag bindings also need `scada.controllers` or `scada.ground_monitoring`, as Core's `requireModule` does. | `test_core_parity.py`: Core's TypeScript is run against more than 3,000 page cases and more than 10,000 module cases; `test_auth.py`; `test_scope_and_tag_bindings.py` |
| 6 | **Tenant, owner and project isolation.** | `scope.TenantScope`: every `scada_*` query carries `owner` (and `projectId` below a project). Controllers are owner-only with no admin bypass (Core `loadOwnedController`). Ground sites use Core's `canAccessGroundSite`. Another tenant's data answers 404, the same as missing data. Server-derived fields (`owner`, `projectId`, `deviceId`, `dataType`, `requestedBy`) are refused from clients (422). | `test_scope_and_tag_bindings.py`, `test_ownership_and_projects.py`, `test_mongo_integration.py` |
| 7 | **Database ownership.** | `db.OwnedDatabase`: writes only to `scada_*`; Core collections are read-only through an allow-list; sensitive collections are unreachable; `users` is read through a safe projection. Indexes are created only on opt-in (`SCADA_ENSURE_INDEXES`) and only on `scada_*`. | `test_ownership_and_projects.py` |
| 8 | **Strict validation.** | Pydantic v2 with `extra="forbid"` on every request model and contract. Cross-field rules are enforced (channel types, read-only ground fields, DO 0/1, timezone-aware expiry, expiry of 5 min or less). Internal MQTT messages are capped at 64 KiB and validated per topic, and malformed ones are dropped. | `test_contracts.py` (36 invalid payloads), `test_ownership_and_projects.py`, `test_integrations.py` |
| 9 | **Network exposure.** | Binds to `127.0.0.1:8001` by default (`SCADA_SERVICE_HOST`); `proxy_headers=False`. Docs and OpenAPI are off in production. CORS is limited to listed origins, without credentials. Security headers are set (`nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on `/api/`). MongoDB is never exposed by the engine. | `test_config_and_health.py` (defaults, docs hidden, CORS) |
| 10 | **No broker credentials anywhere near a browser.** | The engine has no MQTT credentials or connection in Phase 0 (`mqtt: disabled`). No endpoint returns broker URLs, users or passwords. `/capabilities` and `/health` contain no URLs or secrets. | `test_health_and_capabilities.py`, `test_integrations.py` |
| 11 | **No device control in Phase 0.** | `CAPABILITIES.deviceControl=false`; `read_write` tag bindings → 403 `CONTROL_DISABLED`; `SpaceIoTClient.submit_command` raises before any network call. | `test_scope_and_tag_bindings.py`, `test_integrations.py` |
| 12 | **Calls to Core** never widen access. | `SpaceIoTClient` forwards the **user's** token, so Core's own authorization decides. Redirects are not followed, so the Authorization header cannot leak. Tokens are never logged. | `test_integrations.py` |
| 13 | **Ordinary device credentials cannot reach internal topics.** | Evaluated from Core's code: `services/mqttAcl.ts` and the EMQX ACL deny it. See `contracts/api/API_CONTRACTS.md` §5. AWS and HiveMQ ACLs are broker-side and still **pending verification**. | Code review (no Core change in Phase 0) |

## Phase 1A additions (PLC live tag runtime)

| # | Control | Implementation | Verified by |
|---|---|---|---|
| 14 | **Gateway ingestion credential**, compared in constant time | Superseded by #22 (project-bound gateway tokens). The shared `SCADA_INGEST_SERVICE_TOKEN` is now a development-only fallback, checked with `hmac.compare_digest`: never accepted when `SCADA_ENV=production`, and a production engine refuses to start with it set. A wrong credential → 401. It is separate from the Core internal token, grants ingestion only, and user tokens are not accepted on `X-SpaceIoT-Service-Token`. | `test_live_ingest.py::test_ingest_auth`, `test_ingest_without_shared_credential_needs_a_gateway_token`, `test_hardening.py::test_shared_ingest_token_is_development_only` |
| 15 | **Tenant derived on the server** for ingestion | Owner and project come from the registered `scada_plc_devices` document. The payload's `deviceId` must belong to its `projectId`, and an `owner` field in the payload is rejected (422). | `test_live_ingest.py` |
| 16 | **Owner and project isolation** for the registry, live values, history and the stream | Every query carries owner + projectId, after the project is loaded with `{owner: caller}`. Another user's project answers 404, the same as a missing one. | `test_plc_registry.py`, `test_live_ingest.py::test_live_is_owner_isolated`, `test_live_stream_and_history.py` |
| 17 | **WebSocket authentication** | A Core access token, in the header or the first message within 5 s, never in the URL. The `Origin` must be allowed. The `scada` page and project ownership are checked. The stream closes with 4401 when the token expires. | `test_live_stream_and_history.py::test_ws_*` |
| 18 | **Strict ingest validation and size limits** | `extra="forbid"`; DI/DO must be bool or 0/1 and AI a number; duplicate points are rejected; at most 4096 points and 1 MiB; `capturedAt` must have a timezone and be no more than 5 min ahead. | `test_live_ingest.py::test_ingest_schema_validation` |
| 19 | **Read-only supervision** | `control: false` and `plcDirectPoll: false`. No code path writes to a PLC; coils (`do`) are read-only tags. The simulator only generates values in memory and flags them `simulation: true`. | `test_health_and_capabilities.py`, `test_live_stream_and_history.py` |
| 20 | **Resource limits** | 64 devices and 10,000 tags per project; 20 simulators per engine; history queries of at most 31 days and 5000 points. | tests above |
| 21 | **Log redaction** of the gateway header | `RedactingFilter` also covers `X-SpaceIoT-Service-Token`, and `__main__` adds `SCADA_INGEST_SERVICE_TOKEN` to the exact-value list. | `test_logging.py::test_gateway_token_header_redacted` |

Known Phase 1A limits:
- ~~There is one gateway credential per engine~~: fixed in Phase 2A hardening (#22).
- Ingestion has no rate limit; put the engine behind the reverse proxy.

## Phase 2A hardening (Batch 1)

| # | Control | Implementation | Verified by |
|---|---|---|---|
| 22 | **Per-gateway, project-bound credentials** | `scada_gateways`: one token per gateway PC, created by an engineer / admin for one project. It is shown once and stored only as a SHA-256 hash, compared in constant time (also when the id is unknown). It opens only its own project's ingest and profile routes (403 `GATEWAY_PROJECT_MISMATCH` otherwise), never user routes, and revocation is immediate (401 `GATEWAY_REVOKED`). | `test_hardening.py::test_gateway_*`, `test_tampered_unknown_and_revoked_gateway_tokens_are_401` |
| 23 | **No short-lived user tokens on gateways** | The desktop gateway refuses to start when `SCADA_GATEWAY_TOKEN` is a JWT (exit code 2; the token is not echoed). | `desktop/tests/test_hardening.py::test_user_jwt_is_refused_at_startup`, `test_jwt_refusal_via_cli` |
| 24 | **Gateway tokens redacted from logs** | `RedactingFilter` masks `sgw_<id>_<secret>` values. | `test_logging.py::test_project_bound_gateway_token_redacted` |
| 25 | **Simulated and live data never mix** | `simulator/start` → 409 `LIVE_INGEST_ACTIVE` while gateway data is fresh; ingest → 409 `SIMULATOR_RUNNING` while the simulator runs. | `test_hardening.py::test_simulator_*`, `test_live_ingest_refused_while_simulator_runs` |
| 26 | **Strict-JSON values** | `raw` must be finite and within ±4 294 967 296 (422 otherwise, with a valid JSON body). The runtime never stores or streams a non-JSON value, and scaling errors give `BAD invalid_raw`. | `test_hardening.py::test_non_finite_*`, `test_runtime_never_stores_or_streams_non_json_values` |
| 27 | **Loss of data is alarmed** | A periodic sweep raises COMM_LOSS for a silent PLC with no incoming data. The HMI shows every tag STALE when the stream is not connected, has a no-message watchdog, and blocks the screen on 4401. | `test_hardening.py::test_sweep_*`, `web/tests/hardening.test.tsx` |

## Phase 2A hardening (Batch 2)

| # | Control | Implementation | Verified by |
|---|---|---|---|
| 28 | **Project membership with least privilege** | `scada_projects.members[]` (viewer / operator / engineer). The project role, not the Core role, decides inside a project: viewer read-only, operator + ack, engineer + configuration; owner / admin / super_admin members full. Non-members get 404, too low a role 403 `ROLE_FORBIDDEN`. Members still need Core's `scada` page and an active account. Only the owner role manages members. Tag bindings to Core devices stay owner-only. The stream re-checks access every 30 s. | `test_batch2.py::test_member_management_rules`, `test_shared_project_visibility_and_role_matrix`, `test_alarms_api.py`, `test_hardening.py` |
| 29 | **No silent loss of acknowledgements** | Acks are stored before they are applied (503 `ALARM_PERSISTENCE_FAILED` otherwise); other alarm writes go through a bounded, retried outbox and are counted in `/health`. | `test_batch2.py::test_failed_ack_write_changes_nothing`, `test_api_ack_503_when_not_stored_and_health_counters`, `test_outbox_queues_retries_and_bounds` |
| 30 | **Bounded data retention** | TTL indexes on history, alarm events and archived alarms (configurable, 0 = off); production refuses to start without its indexes. | `test_batch2.py::test_ttl_indexes_and_retention_changes`, `test_production_refuses_to_start_without_indexes` |

## Not covered in Phase 0 (Phase 1 work)

- **Rate limiting** on engine endpoints. The engine must run behind the reverse proxy (as Core does) before it is exposed.
- **Engine broker identity** (subscribe-only on `spaceiot/internal/v1/#`). Needs a Core change.
- **Token revocation.** Like Core, the engine relies on the 15-minute access-token TTL and re-checks `isActive` on each request. Refresh-token revocation is Core's responsibility.
- **Audit log** of engine writes (`scada_events`).
- **TLS** is terminated by the reverse proxy; the engine itself serves plain HTTP on loopback only.
