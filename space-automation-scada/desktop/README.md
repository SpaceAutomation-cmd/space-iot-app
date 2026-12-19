# Space Automation SCADA Desktop (PySide6), future client

Not implemented in Phase 0. Planned behaviour (see `../docs/SPACEIOT_SCADA_ARCHITECTURE.md`, section 5):

- Signs in through SpaceIoT Core (`/api/auth/*`); the refresh token goes in the OS credential store.
- Opens and edits projects in the shared format (`../contracts/scada-project.schema.json`) and validates them with the engine.
- Reads live values from Core. Commands (a later phase) go through Core's command API only.
- Connects only to the central server over HTTPS, never to MongoDB or MQTT.
