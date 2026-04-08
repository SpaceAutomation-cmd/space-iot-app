"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const auth_1 = require("../middleware/auth");
const deviceController_1 = require("../controllers/deviceController");
const router = express_1.default.Router();
// Public — ESP32 auto-registration (no auth)
router.post('/register', deviceController_1.registerDevice);
// Authenticated device routes
router.get('/', auth_1.auth, deviceController_1.getDevices);
router.get('/:id', auth_1.auth, deviceController_1.getDevice);
router.post('/', auth_1.auth, deviceController_1.createDevice);
router.put('/:id', auth_1.auth, deviceController_1.updateDevice);
router.delete('/:id', auth_1.auth, deviceController_1.deleteDevice);
router.post('/:id/control', auth_1.auth, deviceController_1.controlDevice);
router.get('/:id/history/export', auth_1.auth, deviceController_1.exportDeviceHistory);
router.get('/:id/history', auth_1.auth, deviceController_1.getDeviceHistory);
exports.default = router;
