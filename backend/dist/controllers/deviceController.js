"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.exportDeviceHistory = exports.getDeviceHistory = exports.claimDevice = exports.registerDevice = exports.controlDevice = exports.deleteDevice = exports.updateDevice = exports.getDevice = exports.getDevices = exports.createDevice = exports.generatePairCode = exports.pairCodes = void 0;
const crypto_1 = __importDefault(require("crypto"));
const mongoose_1 = __importDefault(require("mongoose"));
const Device_1 = require("../models/Device");
const DeviceData_1 = require("../models/DeviceData");
// ─── Pair Code Store ──────────────────────────────────────────────────────────
// In-memory map; single-use, 10-minute expiry. Survives restarts poorly —
// acceptable for onboarding UX (user would just generate a new code).
exports.pairCodes = new Map();
const generatePairCode = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const code = Math.random().toString(36).substring(2, 8).toUpperCase();
        exports.pairCodes.set(code, {
            userId: req.user._id.toString(),
            expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutes
        });
        res.json({ code, expiresIn: 600 });
    }
    catch (error) {
        res.status(500).json({ error: 'Error generating pair code' });
    }
});
exports.generatePairCode = generatePairCode;
const createDevice = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        let { name, type, mqttTopic } = req.body;
        // Validate the MQTT topic format
        if (!mqttTopic) {
            return res.status(400).json({ error: 'MQTT topic is required' });
        }
        // If the topic doesn't already start with "devices/", add it
        if (!mqttTopic.startsWith('devices/')) {
            console.log(`Adding 'devices/' prefix to topic: ${mqttTopic}`);
            mqttTopic = `devices/${mqttTopic}`;
        }
        console.log(`Creating device with name: ${name}, type: ${type}, topic: ${mqttTopic}`);
        const device = new Device_1.Device({
            name,
            type,
            mqttTopic,
            owner: req.user._id
        });
        yield device.save();
        console.log(`Device created successfully with ID: ${device._id}`);
        res.status(201).json(device);
    }
    catch (error) {
        console.error('Error creating device:', error);
        res.status(500).json({ error: 'Error creating device' });
    }
});
exports.createDevice = createDevice;
const getDevices = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const devices = yield Device_1.Device.find({ owner: req.user._id }).sort('-lastSeen');
        res.json(devices);
    }
    catch (error) {
        console.error('Error fetching devices:', error);
        res.status(500).json({ error: 'Error fetching devices' });
    }
});
exports.getDevices = getDevices;
const getDevice = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const device = yield Device_1.Device.findOne({ _id: req.params.id, owner: req.user._id });
        if (!device) {
            return res.status(404).json({ error: 'Device not found' });
        }
        res.json(device);
    }
    catch (error) {
        res.status(500).json({ error: 'Error fetching device' });
    }
});
exports.getDevice = getDevice;
const updateDevice = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const device = yield Device_1.Device.findOneAndUpdate({ _id: req.params.id, owner: req.user._id }, req.body, { new: true });
        if (!device) {
            return res.status(404).json({ error: 'Device not found' });
        }
        res.json(device);
    }
    catch (error) {
        res.status(500).json({ error: 'Error updating device' });
    }
});
exports.updateDevice = updateDevice;
const deleteDevice = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const device = yield Device_1.Device.findOneAndDelete({
            _id: req.params.id,
            owner: req.user._id
        });
        if (!device) {
            return res.status(404).json({ error: 'Device not found' });
        }
        res.json({ message: 'Device deleted successfully' });
    }
    catch (error) {
        res.status(500).json({ error: 'Error deleting device' });
    }
});
exports.deleteDevice = deleteDevice;
const controlDevice = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { value, relay, state, setpoint } = req.body;
        const device = yield Device_1.Device.findOne({
            _id: req.params.id,
            owner: req.user._id
        });
        if (!device) {
            return res.status(404).json({ error: 'Device not found' });
        }
        const mqttClient = req.app.get('mqttClient');
        if (!mqttClient) {
            return res.status(503).json({ error: 'MQTT service unavailable' });
        }
        // Build the control payload — support relay toggle, setpoint, and legacy value
        let payload;
        if (relay !== undefined && state !== undefined) {
            payload = { relay, state };
        }
        else if (setpoint !== undefined) {
            payload = { setpoint };
        }
        else {
            payload = { value };
        }
        // Use devices/{deviceId}/control topic pattern for SCADA devices
        const controlTopic = device.macAddress
            ? `devices/${device._id}/control`
            : `${device.mqttTopic}/control`;
        mqttClient.publish(controlTopic, JSON.stringify(payload), { qos: 1 }, (err) => {
            if (err)
                console.error('Error publishing MQTT control message:', err);
        });
        device.lastSeen = new Date();
        if (value !== undefined) {
            device.lastData = { timestamp: new Date(), value: Number(value) || 0 };
            device.settings = Object.assign(Object.assign({}, device.settings), { value: Number(value) || 0 });
        }
        yield device.save();
        const io = req.app.get('io');
        if (io) {
            io.to(`device_${device._id}`).emit('controlAck', { payload });
        }
        res.json({ message: 'Control command sent successfully' });
    }
    catch (error) {
        res.status(500).json({ error: 'Error controlling device' });
    }
});
exports.controlDevice = controlDevice;
// POST /api/devices/register — called by ESP32 on boot (no auth required)
const registerDevice = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { mac, firmwareVersion, ip, relayCount = 8, inputCount = 7, pairCode } = req.body;
        if (!mac) {
            return res.status(400).json({ error: 'MAC address is required' });
        }
        // Strip protocol prefix from MQTT_BROKER_URL to get bare hostname for ESP32
        const rawBrokerUrl = process.env.MQTT_BROKER_URL || '';
        const mqttBroker = rawBrokerUrl.replace(/^mqtts?:\/\//, '')
            || process.env.MQTT_BROKER_HOST
            || process.env.BACKEND_HOST
            || 'localhost';
        const mqttPort = Number(process.env.MQTT_PORT) || 1883;
        const mqttUser = process.env.MQTT_USERNAME || '';
        const mqttPassword = process.env.MQTT_PASSWORD || '';
        let device = yield Device_1.Device.findOne({ macAddress: mac }).select('+apiKey');
        if (device) {
            // Known device — update volatile fields
            device.firmwareVersion = firmwareVersion || device.firmwareVersion;
            device.ipAddress = ip || device.ipAddress;
            device.lastSeen = new Date();
            // Ensure mqttTopic uses _id format (migrate legacy MAC-based topics)
            const expectedTopic = `devices/${device._id}`;
            if (device.mqttTopic !== expectedTopic) {
                device.mqttTopic = expectedTopic;
            }
            // Claim ownership if a valid pair code is provided and device has no real owner
            if (pairCode) {
                const entry = exports.pairCodes.get(String(pairCode).toUpperCase());
                if (entry && entry.expiresAt > Date.now()) {
                    device.owner = new mongoose_1.default.Types.ObjectId(entry.userId);
                    exports.pairCodes.delete(String(pairCode).toUpperCase());
                }
            }
            yield device.save();
            return res.json({
                deviceId: device._id,
                apiKey: device.apiKey,
                mqttBroker,
                mqttPort,
                mqttUser,
                mqttPassword,
            });
        }
        // New device — resolve owner from pair code (single-use, 10-minute expiry)
        let owner;
        if (pairCode) {
            const entry = exports.pairCodes.get(String(pairCode).toUpperCase());
            if (entry && entry.expiresAt > Date.now()) {
                owner = new mongoose_1.default.Types.ObjectId(entry.userId);
                exports.pairCodes.delete(String(pairCode).toUpperCase()); // single-use
            }
        }
        // New device — generate apiKey and create record
        const plainApiKey = crypto_1.default.randomBytes(32).toString('hex');
        const newId = new mongoose_1.default.Types.ObjectId();
        device = new Device_1.Device(Object.assign(Object.assign({ _id: newId, name: `ESP32-${mac.replace(/:/g, '').slice(-6)}`, type: 'sensor', mqttTopic: `devices/${newId}` }, (owner ? { owner } : {})), { macAddress: mac, apiKey: plainApiKey, firmwareVersion: firmwareVersion || '', ipAddress: ip || '', relayCount,
            inputCount, status: 'offline' }));
        yield device.save();
        return res.status(201).json({
            deviceId: device._id,
            apiKey: plainApiKey,
            mqttBroker,
            mqttPort,
            mqttUser,
            mqttPassword,
        });
    }
    catch (error) {
        console.error('Error registering device:', error);
        res.status(500).json({ error: 'Error registering device' });
    }
});
exports.registerDevice = registerDevice;
// POST /api/devices/claim — claim an already-registered unowned device by MAC + pair code
const claimDevice = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { mac, pairCode } = req.body;
        if (!mac || !pairCode) {
            return res.status(400).json({ error: 'mac and pairCode are required' });
        }
        const entry = exports.pairCodes.get(String(pairCode).toUpperCase());
        if (!entry || entry.expiresAt <= Date.now()) {
            return res.status(400).json({ error: 'Invalid or expired pair code' });
        }
        if (entry.userId !== req.user._id.toString()) {
            return res.status(403).json({ error: 'Pair code does not belong to your account' });
        }
        // Try MAC as-is, then uppercase, then flexible separator match
        const normalised = mac.trim().toUpperCase().replace(/[^0-9A-F]/g, '');
        const device = yield Device_1.Device.findOne({
            macAddress: { $regex: new RegExp(normalised.match(/.{1,2}/g).join('[:\\-]?'), 'i') },
        });
        if (!device) {
            return res.status(404).json({ error: 'No device found with that MAC address. Make sure it has connected to WiFi at least once.' });
        }
        device.owner = new mongoose_1.default.Types.ObjectId(entry.userId);
        yield device.save();
        exports.pairCodes.delete(String(pairCode).toUpperCase());
        res.json(device);
    }
    catch (error) {
        res.status(500).json({ error: 'Error claiming device' });
    }
});
exports.claimDevice = claimDevice;
// GET /api/devices/:id/history
const getDeviceHistory = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const device = yield Device_1.Device.findOne({ _id: req.params.id, owner: req.user._id });
        if (!device)
            return res.status(404).json({ error: 'Device not found' });
        const { from, to, limit = '500', field } = req.query;
        const filter = { deviceId: device._id };
        if (from || to) {
            filter.timestamp = {};
            if (from)
                filter.timestamp.$gte = new Date(from);
            if (to)
                filter.timestamp.$lte = new Date(to);
        }
        const projection = field ? { timestamp: 1, [field]: 1 } : undefined;
        const rows = yield DeviceData_1.DeviceData.find(filter, projection)
            .sort({ timestamp: -1 })
            .limit(Math.min(Number(limit), 5000));
        res.json(rows);
    }
    catch (error) {
        res.status(500).json({ error: 'Error fetching device history' });
    }
});
exports.getDeviceHistory = getDeviceHistory;
// GET /api/devices/:id/history/export
const exportDeviceHistory = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const device = yield Device_1.Device.findOne({ _id: req.params.id, owner: req.user._id });
        if (!device)
            return res.status(404).json({ error: 'Device not found' });
        const rows = yield DeviceData_1.DeviceData.find({ deviceId: device._id }).sort({ timestamp: 1 });
        const header = 'timestamp,pressure,setpoint,rssi,relays,inputs\n';
        const csv = rows.map(r => [
            r.timestamp.toISOString(),
            r.pressure,
            r.setpoint,
            r.rssi,
            r.relays.join(';'),
            r.inputs.join(';'),
        ].join(',')).join('\n');
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="device-${device._id}-history.csv"`);
        res.send(header + csv);
    }
    catch (error) {
        res.status(500).json({ error: 'Error exporting device history' });
    }
});
exports.exportDeviceHistory = exportDeviceHistory;
