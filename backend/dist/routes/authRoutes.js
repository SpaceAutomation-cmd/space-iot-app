"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const authController_1 = require("../controllers/authController");
const auth_1 = require("../middleware/auth");
const rateLimiter_1 = require("../middleware/rateLimiter");
const router = express_1.default.Router();
// ── Public — standard auth ────────────────────────────────────────────────────
router.post('/register', rateLimiter_1.authLimiter, authController_1.register);
router.post('/login', rateLimiter_1.authLimiter, authController_1.login);
router.post('/google', rateLimiter_1.authLimiter, authController_1.googleAuth);
router.post('/setup', rateLimiter_1.authLimiter, authController_1.setupSystem); // First-time individual setup
// ── Public — OTP ──────────────────────────────────────────────────────────────
router.post('/send-otp', rateLimiter_1.authLimiter, authController_1.sendOTP); // email_verification or resend
router.post('/verify-otp', rateLimiter_1.authLimiter, authController_1.verifyOTP); // verify email OTP → issues JWT
// ── Public — Password reset ───────────────────────────────────────────────────
router.post('/forgot-password', rateLimiter_1.strictAuthLimiter, authController_1.forgotPassword);
router.post('/reset-password', rateLimiter_1.strictAuthLimiter, authController_1.resetPassword);
// ── Public — Token refresh ────────────────────────────────────────────────────
router.post('/refresh', rateLimiter_1.authLimiter, authController_1.refreshTokens);
// ── Public — 2FA login challenge ──────────────────────────────────────────────
router.post('/login-2fa', rateLimiter_1.authLimiter, authController_1.login2FA);
// ── Protected ─────────────────────────────────────────────────────────────────
router.get('/me', auth_1.auth, authController_1.getMe);
router.put('/profile', auth_1.auth, authController_1.updateProfile);
router.put('/password', auth_1.auth, authController_1.updatePassword);
router.post('/logout', auth_1.auth, authController_1.logout);
// Protected — phone OTP (requires JWT so we know which user to update)
router.post('/send-phone-otp', auth_1.auth, rateLimiter_1.authLimiter, authController_1.sendOTP);
router.post('/verify-phone-otp', auth_1.auth, rateLimiter_1.authLimiter, authController_1.verifyOTP);
// Protected — 2FA management
router.post('/setup-2fa', auth_1.auth, authController_1.setup2FA);
router.post('/verify-2fa', auth_1.auth, authController_1.verify2FA);
router.post('/disable-2fa', auth_1.auth, authController_1.disable2FA);
exports.default = router;
