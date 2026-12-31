# SCADA Device — Local Test Setup

## Step 1 — PC Hotspot

Enable **Windows Mobile Hotspot**:
`Settings → Network & Internet → Mobile Hotspot → Turn ON`

Note down (keep these local — never commit real credentials):
```
Hotspot SSID     : <your-hotspot-ssid>
Hotspot Password : <your-hotspot-password>
Your PC IP       : 192.168.137.1
```

---

## Step 2 — Firmware Config (copy-paste into scada_device.ino)

### Lines 36–37 — Backend URLs
```cpp
#define BACKEND_URL   "http://192.168.137.1:5000"
#define MQTT_BROKER   "192.168.137.1"
```

A plain `http://` backend is refused by default: the registration reply carries the device API key (audit M-09, `spaceiot_secure_transport.h`). For this bench test only, create a git-ignored `device_secrets.h` next to the sketch with:
```cpp
#define SPACEIOT_ALLOW_PLAINTEXT_DEV_ONLY 1   // bench only: never ship this build
```

### Hardcoded WiFi (bypass portal — for testing only)
Add after `#define MQTT_BACKOFF_MAX`:
```cpp
#define TEST_SSID   "YOUR_HOTSPOT_NAME"
#define TEST_PASS   "YOUR_HOTSPOT_PASSWORD"
```

Replace the prefs block in `setup()`:
```cpp
  prefs.begin("wifi", true);
  storedSSID = prefs.getString("ssid", "");
  storedPass = prefs.getString("pass", "");
  prefs.end();

  // Hardcode for testing — bypass portal
  if (storedSSID.length() == 0) {
    storedSSID = TEST_SSID;
    storedPass = TEST_PASS;
  }
```

---

## Step 3 — Firewall (run PowerShell as Administrator)

```powershell
netsh advfirewall firewall add rule name="SpaceIoT Backend" dir=in action=allow protocol=TCP localport=5000
netsh advfirewall firewall add rule name="SpaceIoT MQTT" dir=in action=allow protocol=TCP localport=1883
```

---

## Step 4 — Start Backend

```bash
cd backend
npm run dev
```

Watch for:
```
MongoDB connected
MQTT broker listening on port 1883
Server running on port 5000
```

---

## Step 5 — Expected Serial Monitor Output (115200 baud)

```
=== SpaceIoT SCADA Device v2.2.0 ===
[WiFi] Connecting to YOUR_HOTSPOT...
[WiFi] Connected: 192.168.137.xxx
[REG] Registering with backend...
[REG] Registered: deviceId = 6xxxxxxxxxxxxxxxxxxxxxxx
[MQTT] Connecting...
[MQTT] Connected
Publishing data...
```

---

## Step 6 — Open SCADA Page

Copy the `deviceId` from Serial Monitor, then open:
```
http://localhost:4000/devices/PASTE_DEVICE_ID_HERE
```

---

## Reset ESP32 (clear stored WiFi/device creds)

Hold GPIO 13 HIGH for 10 seconds → device wipes NVS and restarts. (3 seconds and release only opens the setup network; the details are kept.)

Or add this temporarily at the top of `setup()` and re-flash:
```cpp
  Preferences p;
  p.begin("wifi", false);   p.clear(); p.end();
  p.begin("device", false); p.clear(); p.end();
```

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| ESP32 can't reach backend | Check PC hotspot is ON, firewall rules added |
| MQTT won't connect | Backend must be running with `npm run dev` |
| `[REG] Failed (HTTP -1)` | Backend not running or wrong IP in BACKEND_URL |
| No data on SCADA page | Check deviceId in URL matches Serial Monitor output |
| Garbled Serial output | Change Serial Monitor baud to match `Serial.begin()` value |
