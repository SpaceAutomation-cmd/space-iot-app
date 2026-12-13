# Ground Monitoring: moving off the public broker

Audit finding GM-01 (CRITICAL). This plan describes how the groundwater controllers and the Ground Monitoring dashboard move from `broker.emqx.io` onto the authenticated SpaceIoT broker.

## Where things stand

The Groundwater Monitor V2 dashboard (`frontend/public/ground-monitoring/index.html`) and its field controllers use `wss://broker.emqx.io:8084` (WebSocket) on the topic root `<root>/…` (for example `spaceauto/gw/bw3`). That broker is public and unauthenticated:

- anyone who knows or guesses a topic root can read the readings;
- anyone can publish to `<root>/calibration/cmd`: calibration, configuration, `REBOOT`, OTA;
- nothing is audited, and nothing is tied to a SpaceIoT user.

Batch B put these stopgaps in place. None of them is a fix.

| Stopgap | Where |
|---|---|
| A warning banner on the dashboard whenever it uses the public broker | `index.html`, `#brokerWarning` |
| Calibration, configuration, `REBOOT`, `ATM_PA` and OTA commands refused by default; only `READ_NOW` is sent | `index.html`, `send()` / `commandAllowed()` |
| These commands can be turned on for dev/demo only: a `localhost` dev server, or `NEXT_PUBLIC_GROUND_MONITORING_CONTROLS=true`, which adds `?controls=demo` to the dashboard URL | `app/scada/ground-monitoring/page.tsx` |
| The dashboard is sandboxed, without `allow-same-origin`, in the iframe and in a new tab, so it cannot read app tokens (GM-02) | `page.tsx`, `next.config.js`, `vercel.json` |

The lock is in the dashboard only. Anyone with an MQTT client can still publish to the public broker. Only the migration below removes that risk.

## Target

- **Devices:** each groundwater controller connects to the SpaceIoT broker over TLS. It uses its own credentials, like the 4G controllers do. Its ACL allows publishing only its own telemetry and status topics and subscribing only to its own command topic. The model is `backend/src/services/mqttAcl.ts` and `docs/controllers-4g.md`.
- **Browser:** the browser never talks MQTT. The backend subscribes, stores readings and forwards them over Socket.IO to the authenticated room of the site's owner. This is the same path used by `deviceTelemetry`.
- **Commands:** calibration, configuration, `REBOOT` and OTA go through authenticated API routes.
  - Each route uses `auth` and `requirePage`/`requireModule('scada.ground_monitoring')` and checks a control role.
  - Each command is recorded in `ActivityLog`.
  - The backend publishes the command and waits for the device's acknowledgement, as for valve commands.
- **Last will:** a broker-side last will on `<root>/status` = `offline` keeps working. The dashboard's liveness logic already understands it.

## Steps

1. **Register devices.**
   - Add a groundwater device type, either a `NetworkDevice` protocol or a controller profile.
   - Generate per-device credentials (stored hashed) and a topic namespace such as `groundwater/{deviceId}/…`.
   - Extend the MQTT ACL for that namespace.
   - Tests: add an ACL case that refuses publishing to another device's topics.
2. **Backend ingest.**
   - Subscribe to `groundwater/+/telemetry|status|ack`.
   - Validate the payloads (the dashboard's telemetry fields).
   - Store the readings. They can replace the Google Sheets history, or be mirrored to it during the transition.
   - Emit to the owner's room.
3. **Command API.**
   - Add `POST /api/groundwater/:id/command` with a whitelist: `READ_NOW`, `AIR_CAL`, `WIRE`, `CORR`, `INTERVAL`, `ATM_PA`, `REBOOT`, `OTA_*`.
   - Rate-limit it and audit it.
   - OTA images are uploaded to the backend. The backend checks the size and SHA-256 and streams the image over the device's own topic.
4. **Firmware.**
   - Switch from `broker.emqx.io` to the SpaceIoT broker host over TLS, with the CA pinned (`setCACert`, as in `esp32/scada_device.ino`).
   - Add the per-device username and password.
   - Set the MQTT last will on the device's status topic.
   - Make the topic root configurable so the field units can be moved one by one.
5. **Dashboard.**
   - Replace the Paho connection with the app's authenticated Socket.IO client and the command API.
   - Move it into the React app as a page under `RoleGuard`, and retire `public/ground-monitoring/`. That also fixes the second half of GM-01: the static page is reachable without login.
6. **Cut-over, site by site.** Flash the firmware and confirm telemetry arrives through the backend. Then remove the site's profile from the old dashboard.
7. **Decommission.** When no site is left on `broker.emqx.io`:
   - delete the public-broker code path and `connect-src wss://broker.emqx.io:8084` from the dashboard CSP (`next.config.js`, `vercel.json`);
   - delete the `controls=demo` switch.

## Until then

- Keep `NEXT_PUBLIC_GROUND_MONITORING_CONTROLS` unset in Vercel Production.
- Treat every topic root as public, and never reuse one for a production site after it has appeared in a demo.
- Field changes (calibration, OTA) are done on site or from a dev build pointed at test devices.
