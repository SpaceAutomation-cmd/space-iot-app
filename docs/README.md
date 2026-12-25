# SpaceIoT Documentation

Technical documentation for the SpaceIoT platform.

## Documentation Index

### Getting started

1. [Setup Guide](./setup.md)
2. [Architecture](./architecture.md)
3. [API Reference](./api-reference.md) (the endpoint table is generated from the routers)

### Deployment

4. [Deployment (Production)](./DEPLOYMENT.md)
5. [Deployment (Free Tier)](./DEPLOYMENT-FREE.md)
6. [Ground Monitoring broker migration](./ground-monitoring-broker-migration.md)

### Devices and data

7. [4G I/O controllers](./controllers-4g.md)
8. [GLT500T groundwater calibration](./glt500t-calibration.md)
9. [Device data retention](./device-data-retention.md)
10. ESP32 firmware: [esp32/README.md](../esp32/README.md)

### Audits

11. [Full project audit](./audit/FULL_PROJECT_AUDIT.md)
12. [Theme audit (D2)](./audit-theme-d2.md)

### Templates

- [TTN end-devices CSV import template](./templates/tts-end-devices-csv-template.xlsx)

## Repository

- Source code: https://github.com/SpaceAutomation-cmd/space-iot-app
- Issues: https://github.com/SpaceAutomation-cmd/space-iot-app/issues

## Quick Start

```bash
git clone https://github.com/SpaceAutomation-cmd/space-iot-app.git
cd space-iot-app

cd backend && npm install
cd ../frontend && npm install
```

Then follow the full setup flow in [setup.md](./setup.md).
