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
exports.logout = exports.updatePassword = exports.updateProfile = exports.login2FA = exports.disable2FA = exports.verify2FA = exports.setup2FA = exports.refreshTokens = exports.resetPassword = exports.forgotPassword = exports.verifyOTP = exports.sendOTP = exports.setupSystem = exports.googleAuth = exports.getMe = exports.login = exports.register = void 0;
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const crypto_1 = __importDefault(require("crypto"));
const speakeasy_1 = __importDefault(require("speakeasy"));
const qrcode_1 = __importDefault(require("qrcode"));
const User_1 = require("../models/User");
const OTP_1 = require("../models/OTP");
const google_auth_library_1 = require("google-auth-library");
const SystemConfig_1 = require("../models/SystemConfig");
const emailService_1 = require("../services/emailService");
// ─── Google OAuth client ──────────────────────────────────────────────────────
const googleClient = new google_auth_library_1.OAuth2Client(process.env.GOOGLE_CLIENT_ID);
// ─── Helpers ──────────────────────────────────────────────────────────────────
const isValidEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const isValidPhone = (phone) => /^\+?[1-9]\d{6,14}$/.test(phone.replace(/[\s\-().]/g, ''));
const User_2 = require("../models/User");
const SUPER_ADMIN_PERMISSIONS = User_2.ROLE_DEFAULT_PERMISSIONS['super_admin'];
/** 7-day access token (keeps backward-compat with existing localStorage clients) */
const generateAccessToken = (userId) => jsonwebtoken_1.default.sign({ _id: userId }, process.env.JWT_SECRET, { expiresIn: '7d' });
/** 30-day rolling refresh token */
const generateRefreshToken = (userId) => jsonwebtoken_1.default.sign({ _id: userId, type: 'refresh' }, process.env.JWT_SECRET, { expiresIn: '30d' });
/** 5-minute temp token issued during 2FA challenge */
const generateTempToken = (userId) => jsonwebtoken_1.default.sign({ _id: userId, type: 'totp_challenge' }, process.env.JWT_SECRET, { expiresIn: '5m' });
/** SHA-256 hash a raw token string for safe DB storage */
const hashToken = (raw) => crypto_1.default.createHash('sha256').update(raw).digest('hex');
/** Password rules — at least 8 chars, 1 upper, 1 lower, 1 digit */
function validatePassword(password) {
    if (password.length < 8)
        return 'Password must be at least 8 characters long';
    if (!/[A-Z]/.test(password))
        return 'Password must contain at least one uppercase letter';
    if (!/[a-z]/.test(password))
        return 'Password must contain at least one lowercase letter';
    if (!/[0-9]/.test(password))
        return 'Password must contain at least one number';
    return null;
}
// ─── Legacy / migration helpers ───────────────────────────────────────────────
function ensureUserDefaults(user) {
    return __awaiter(this, void 0, void 0, function* () {
        let changed = false;
        if (user.isActive === undefined) {
            user.isActive = true;
            changed = true;
        }
        if (!user.role) {
            user.role = user.email === User_1.ADMIN_EMAIL_CONST ? 'super_admin' : 'admin';
            changed = true;
        }
        const roleDefaults = User_2.ROLE_DEFAULT_PERMISSIONS[user.role] || ['dashboard'];
        if (!Array.isArray(user.permissions) ||
            user.permissions.length === 0 ||
            (user.permissions.length === 1 && user.permissions[0] === 'dashboard' && roleDefaults.length > 1)) {
            user.permissions = roleDefaults;
            changed = true;
        }
        if (!Array.isArray(user.subpagePermissions)) {
            user.subpagePermissions = [];
            changed = true;
        }
        if (changed)
            yield user.save();
    });
}
function enforceSuperAdminIfNeeded(user) {
    return __awaiter(this, void 0, void 0, function* () {
        if (user.email !== User_1.ADMIN_EMAIL_CONST)
            return;
        const needsUpdate = user.role !== 'super_admin' ||
            !user.permissions ||
            user.permissions.length < SUPER_ADMIN_PERMISSIONS.length;
        if (needsUpdate) {
            user.role = 'super_admin';
            user.permissions = SUPER_ADMIN_PERMISSIONS;
            yield user.save();
        }
    });
}
/** Attach a new refresh token to the user, evicting the oldest if >5 exist. */
function attachRefreshToken(user, rawToken) {
    return __awaiter(this, void 0, void 0, function* () {
        const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days
        const entry = { token: hashToken(rawToken), expiresAt };
        // Keep only the 5 most-recent tokens (remove expired + oldest if overflow)
        const now = new Date();
        user.refreshTokens = [
            ...user.refreshTokens
                .filter((t) => t.expiresAt > now)
                .slice(-4),
            entry,
        ];
        yield user.save();
    });
}
/** Safe user object sent to clients — never includes secrets. */
const buildUserResponse = (user) => {
    var _a, _b, _c;
    return ({
        _id: user._id,
        email: user.email,
        name: user.name,
        avatar: user.avatar,
        authProvider: user.authProvider,
        role: user.role,
        permissions: user.permissions || [],
        isActive: user.isActive,
        phone: user.phone,
        department: user.department,
        village: user.village,
        project: user.project,
        userType: user.userType || undefined,
        purposeType: user.purposeType,
        purposeDescription: user.purposeDescription,
        subpagePermissions: user.subpagePermissions || [],
        isEmailVerified: (_a = user.isEmailVerified) !== null && _a !== void 0 ? _a : false,
        isPhoneVerified: (_b = user.isPhoneVerified) !== null && _b !== void 0 ? _b : false,
        twoFactorEnabled: (_c = user.twoFactorEnabled) !== null && _c !== void 0 ? _c : false,
        createdAt: user.createdAt,
    });
};
// ─── MAX_ATTEMPTS before lockout ──────────────────────────────────────────────
const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const OTP_EXPIRY_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
// ─── Register ─────────────────────────────────────────────────────────────────
/**
 * POST /api/auth/register
 * Creates a new user, sends email OTP.
 * Returns requireEmailVerification:true (no JWT until verified).
 */
const register = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { email, password, name, phone, userType, purposeType, purposeDescription } = req.body;
        if (!email || !password || !name) {
            return res.status(400).json({ error: 'Missing required fields', message: 'Please provide name, email, and password' });
        }
        if (!isValidEmail(email)) {
            return res.status(400).json({ error: 'Invalid email', message: 'Please provide a valid email address' });
        }
        const pwdError = validatePassword(password);
        if (pwdError)
            return res.status(400).json({ error: 'Weak password', message: pwdError });
        if (name.trim().length < 2) {
            return res.status(400).json({ error: 'Invalid name', message: 'Name must be at least 2 characters long' });
        }
        if (phone && !isValidPhone(phone)) {
            return res.status(400).json({ error: 'Invalid phone', message: 'Please provide a valid phone number' });
        }
        const existingUser = yield User_1.User.findOne({ email: email.toLowerCase() });
        if (existingUser) {
            return res.status(400).json({ error: 'Email already registered', message: 'An account with this email already exists' });
        }
        const isAdminEmail = email.toLowerCase() === User_1.ADMIN_EMAIL_CONST;
        const role = isAdminEmail ? 'super_admin' : 'admin';
        const user = new User_1.User({
            email: email.toLowerCase(),
            password,
            name: name.trim(),
            phone: phone ? String(phone).trim() : undefined,
            authProvider: 'local',
            role,
            permissions: User_2.ROLE_DEFAULT_PERMISSIONS[role] || ['dashboard'],
            userType: userType || 'team',
            purposeType: purposeType || undefined,
            purposeDescription: purposeDescription ? purposeDescription.trim().substring(0, 500) : undefined,
            isEmailVerified: false,
        });
        yield user.save();
        // Send email OTP
        yield _sendOTPToEmail(email.toLowerCase());
        console.log(`New user registered (pending verification): ${user.email} (role: ${user.role})`);
        res.status(201).json({
            success: true,
            requireEmailVerification: true,
            email: user.email,
            message: 'Account created. Please check your email for a verification code.',
        });
    }
    catch (error) {
        console.error('Registration error:', error);
        if (error.code === 11000) {
            return res.status(400).json({ error: 'Email already registered', message: 'An account with this email already exists' });
        }
        res.status(500).json({ error: 'Registration failed', message: 'An error occurred while creating your account' });
    }
});
exports.register = register;
// ─── Login ────────────────────────────────────────────────────────────────────
/**
 * POST /api/auth/login
 * Returns JWT + refreshToken on success.
 * If 2FA is enabled: returns { require2FA: true, tempToken } instead.
 */
const login = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { email, password } = req.body;
        if (!email || !password) {
            return res.status(400).json({ error: 'Missing credentials', message: 'Please provide email and password' });
        }
        if (!isValidEmail(email)) {
            return res.status(400).json({ error: 'Invalid email', message: 'Please provide a valid email address' });
        }
        const user = yield User_1.User.findOne({ email: email.toLowerCase() });
        if (!user) {
            return res.status(401).json({ error: 'Invalid credentials', message: 'Email or password is incorrect' });
        }
        if (user.authProvider === 'google') {
            return res.status(401).json({ error: 'Invalid login method', message: 'This account uses Google Sign-In. Please login with Google.' });
        }
        if (user.isActive === false) {
            return res.status(403).json({ error: 'Account disabled', message: 'Your account has been disabled. Please contact the administrator.' });
        }
        // ── Brute-force check ──────────────────────────────────────────────────────
        if (user.isLocked()) {
            const msLeft = user.lockUntil.getTime() - Date.now();
            const minsLeft = Math.ceil(msLeft / 60000);
            return res.status(423).json({
                error: 'Account locked',
                message: `Too many failed attempts. Account locked for ${minsLeft} more minute${minsLeft === 1 ? '' : 's'}.`,
                lockUntil: user.lockUntil,
            });
        }
        yield ensureUserDefaults(user);
        const isMatch = yield user.comparePassword(password);
        if (!isMatch) {
            // Increment attempts; lock if threshold reached
            user.loginAttempts = (user.loginAttempts || 0) + 1;
            if (user.loginAttempts >= MAX_LOGIN_ATTEMPTS) {
                user.lockUntil = new Date(Date.now() + LOCK_DURATION_MS);
                user.loginAttempts = 0;
                yield user.save();
                return res.status(423).json({
                    error: 'Account locked',
                    message: `Too many failed attempts. Account locked for ${LOCK_DURATION_MS / 60000} minutes.`,
                    lockUntil: user.lockUntil,
                });
            }
            yield user.save();
            const remaining = MAX_LOGIN_ATTEMPTS - user.loginAttempts;
            return res.status(401).json({
                error: 'Invalid credentials',
                message: `Email or password is incorrect. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
            });
        }
        // Reset lockout on success
        user.loginAttempts = 0;
        user.lockUntil = undefined;
        yield enforceSuperAdminIfNeeded(user);
        // ── 2FA challenge ──────────────────────────────────────────────────────────
        if (user.twoFactorEnabled) {
            yield user.save();
            const tempToken = generateTempToken(user._id.toString());
            console.log(`2FA challenge issued: ${user.email}`);
            return res.json({ success: true, require2FA: true, tempToken });
        }
        // Issue tokens
        const accessToken = generateAccessToken(user._id.toString());
        const rawRefresh = generateRefreshToken(user._id.toString());
        yield attachRefreshToken(user, rawRefresh);
        console.log(`User logged in: ${user.email} (role: ${user.role})`);
        res.json({
            success: true,
            token: accessToken,
            refreshToken: rawRefresh,
            user: buildUserResponse(user),
        });
    }
    catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: 'Login failed', message: 'An error occurred while logging in' });
    }
});
exports.login = login;
// ─── Get current user ─────────────────────────────────────────────────────────
const getMe = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const user = yield User_1.User.findById(req.user._id);
        if (!user) {
            return res.status(404).json({ error: 'User not found', message: 'User account not found' });
        }
        yield ensureUserDefaults(user);
        yield enforceSuperAdminIfNeeded(user);
        res.json({ success: true, user: buildUserResponse(user) });
    }
    catch (error) {
        console.error('Get user error:', error);
        res.status(500).json({ error: 'Failed to get user', message: 'An error occurred while fetching user data' });
    }
});
exports.getMe = getMe;
// ─── Google OAuth ─────────────────────────────────────────────────────────────
const googleAuth = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { credential } = req.body;
        if (!credential) {
            return res.status(400).json({ error: 'Missing credential', message: 'Google ID token is required' });
        }
        let payload;
        try {
            const ticket = yield googleClient.verifyIdToken({
                idToken: credential,
                audience: process.env.GOOGLE_CLIENT_ID,
            });
            payload = ticket.getPayload();
            if (!payload)
                throw new Error('Invalid token payload');
        }
        catch (verifyError) {
            console.error('Google token verification failed:', verifyError.message);
            return res.status(401).json({ error: 'Invalid Google token', message: 'Failed to verify Google authentication. Please try again.' });
        }
        const googleId = payload.sub;
        const email = payload.email;
        const name = payload.name || 'Google User';
        const avatar = payload.picture;
        if (!payload.email_verified) {
            return res.status(400).json({ error: 'Email not verified', message: 'Please verify your email with Google first' });
        }
        let user = yield User_1.User.findOne({ googleId });
        if (!user) {
            user = yield User_1.User.findOne({ email: email.toLowerCase() });
            if (user) {
                if (user.authProvider === 'local') {
                    return res.status(400).json({ error: 'Email already registered', message: 'An account with this email exists. Please login with email and password.' });
                }
                user.googleId = googleId;
                user.avatar = avatar || user.avatar;
                user.name = name || user.name;
                user.isEmailVerified = true; // Google has already verified the email
                yield user.save();
            }
            else {
                let role = 'admin';
                if (email.toLowerCase() === User_1.ADMIN_EMAIL_CONST)
                    role = 'super_admin';
                user = new User_1.User({
                    email: email.toLowerCase(),
                    name,
                    googleId,
                    avatar,
                    authProvider: 'google',
                    role,
                    permissions: User_2.ROLE_DEFAULT_PERMISSIONS[role] || ['dashboard'],
                    isEmailVerified: true, // Google verified
                });
                yield user.save();
                console.log(`New user registered via Google: ${user.email}`);
                yield enforceSuperAdminIfNeeded(user);
                const accessToken = generateAccessToken(user._id.toString());
                const rawRefresh = generateRefreshToken(user._id.toString());
                yield attachRefreshToken(user, rawRefresh);
                console.log(`Google login (new): ${user.email}`);
                return res.json({ success: true, token: accessToken, refreshToken: rawRefresh, isNewUser: true, user: buildUserResponse(user) });
            }
        }
        else {
            if (user.isActive === false) {
                return res.status(403).json({ error: 'Account disabled', message: 'Your account has been disabled. Please contact the administrator.' });
            }
            yield ensureUserDefaults(user);
            user.name = name;
            user.avatar = avatar || user.avatar;
            user.isEmailVerified = true;
            yield user.save();
        }
        yield enforceSuperAdminIfNeeded(user);
        const accessToken = generateAccessToken(user._id.toString());
        const rawRefresh = generateRefreshToken(user._id.toString());
        yield attachRefreshToken(user, rawRefresh);
        console.log(`Google login: ${user.email}`);
        res.json({ success: true, token: accessToken, refreshToken: rawRefresh, isNewUser: false, user: buildUserResponse(user) });
    }
    catch (error) {
        console.error('Google auth error:', error);
        if (error.code === 11000) {
            return res.status(400).json({ error: 'Account already exists', message: 'An account with this Google ID already exists' });
        }
        res.status(500).json({ error: 'Google authentication failed', message: 'An error occurred during Google authentication' });
    }
});
exports.googleAuth = googleAuth;
// ─── Individual mode setup ────────────────────────────────────────────────────
const setupSystem = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { name, email, password, userType, purposeType, purposeDescription } = req.body;
        if (!name || !email || !password) {
            return res.status(400).json({ error: 'Missing required fields', message: 'Please provide name, email, and password' });
        }
        if (!isValidEmail(email)) {
            return res.status(400).json({ error: 'Invalid email', message: 'Please provide a valid email address' });
        }
        const pwdError = validatePassword(password);
        if (pwdError)
            return res.status(400).json({ error: 'Weak password', message: pwdError });
        const adminExists = yield User_1.User.findOne({ role: 'admin' });
        if (adminExists) {
            return res.status(403).json({ error: 'Setup already complete', message: 'An admin already exists. Use the normal registration form.' });
        }
        const existing = yield User_1.User.findOne({ email: email.toLowerCase() });
        if (existing) {
            return res.status(400).json({ error: 'Email already registered', message: 'An account with this email already exists' });
        }
        let cfg = yield SystemConfig_1.SystemConfig.findOne();
        if (!cfg)
            cfg = new SystemConfig_1.SystemConfig({ mode: 'single' });
        cfg.mode = 'single';
        yield cfg.save();
        (0, SystemConfig_1.invalidateSystemModeCache)();
        const firstRole = email.toLowerCase() === User_1.ADMIN_EMAIL_CONST ? 'super_admin' : 'admin';
        const user = new User_1.User({
            email: email.toLowerCase(),
            password,
            name: name.trim(),
            authProvider: 'local',
            role: firstRole,
            permissions: User_2.ROLE_DEFAULT_PERMISSIONS[firstRole] || ['dashboard'],
            userType: 'individual',
            purposeType: purposeType || undefined,
            purposeDescription: purposeDescription ? purposeDescription.trim().substring(0, 500) : undefined,
            isEmailVerified: true, // Admin setup — skip email verification
        });
        yield user.save();
        const accessToken = generateAccessToken(user._id.toString());
        const rawRefresh = generateRefreshToken(user._id.toString());
        yield attachRefreshToken(user, rawRefresh);
        console.log(`System setup complete. First admin: ${user.email}`);
        res.status(201).json({
            success: true,
            token: accessToken,
            refreshToken: rawRefresh,
            user: buildUserResponse(user),
            message: 'Individual mode configured. You are the system administrator.',
        });
    }
    catch (error) {
        console.error('Setup error:', error);
        if (error.code === 11000) {
            return res.status(400).json({ error: 'Email already registered', message: 'An account with this email already exists' });
        }
        res.status(500).json({ error: 'Setup failed', message: 'An error occurred during setup' });
    }
});
exports.setupSystem = setupSystem;
// ─── OTP — send ───────────────────────────────────────────────────────────────
/** Internal helper: create + store + send an email OTP. */
function _sendOTPToEmail(email) {
    return __awaiter(this, void 0, void 0, function* () {
        // Invalidate any existing un-used OTP for this identifier+type
        yield OTP_1.OTPModel.deleteMany({ identifier: email, type: 'email_verification' });
        const otp = (0, OTP_1.generateOTP)();
        const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
        yield OTP_1.OTPModel.create({ identifier: email, type: 'email_verification', otpHash: (0, OTP_1.hashOTP)(otp), expiresAt });
        yield (0, emailService_1.sendOTPEmail)(email, otp, OTP_EXPIRY_MINUTES);
    });
}
/**
 * POST /api/auth/send-otp
 * Sends an OTP to email or phone.
 */
const sendOTP = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { email, phone, type } = req.body;
        const validTypes = ['email_verification', 'phone_verification', 'password_reset'];
        if (!type || !validTypes.includes(type)) {
            return res.status(400).json({ error: 'Invalid type', message: 'OTP type must be email_verification, phone_verification, or password_reset' });
        }
        if (type === 'phone_verification') {
            // Protected endpoint logic — phone verification requires auth (handled at route level)
            if (!phone)
                return res.status(400).json({ error: 'Missing phone', message: 'Phone number is required' });
            if (!isValidPhone(phone))
                return res.status(400).json({ error: 'Invalid phone', message: 'Please provide a valid phone number' });
            yield OTP_1.OTPModel.deleteMany({ identifier: phone, type: 'phone_verification' });
            const otp = (0, OTP_1.generateOTP)();
            const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
            yield OTP_1.OTPModel.create({ identifier: phone, type: 'phone_verification', otpHash: (0, OTP_1.hashOTP)(otp), expiresAt });
            yield (0, emailService_1.sendSMSOTP)(phone, otp);
            return res.json({ success: true, message: 'OTP sent to your phone number' });
        }
        if (!email)
            return res.status(400).json({ error: 'Missing email', message: 'Email is required' });
        if (!isValidEmail(email))
            return res.status(400).json({ error: 'Invalid email', message: 'Please provide a valid email address' });
        const user = yield User_1.User.findOne({ email: email.toLowerCase() });
        if (!user) {
            // Don't reveal whether email exists — always return 200
            return res.json({ success: true, message: 'If an account with that email exists, we sent a code.' });
        }
        if (type === 'email_verification' && user.isEmailVerified) {
            return res.status(400).json({ error: 'Already verified', message: 'Your email is already verified' });
        }
        yield OTP_1.OTPModel.deleteMany({ identifier: email.toLowerCase(), type });
        const otp = (0, OTP_1.generateOTP)();
        const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
        yield OTP_1.OTPModel.create({ identifier: email.toLowerCase(), type, otpHash: (0, OTP_1.hashOTP)(otp), expiresAt });
        yield (0, emailService_1.sendOTPEmail)(email.toLowerCase(), otp, OTP_EXPIRY_MINUTES);
        res.json({ success: true, message: 'Verification code sent to your email' });
    }
    catch (error) {
        console.error('Send OTP error:', error);
        res.status(500).json({ error: 'Failed to send OTP', message: 'An error occurred while sending the verification code' });
    }
});
exports.sendOTP = sendOTP;
// ─── OTP — verify ─────────────────────────────────────────────────────────────
/**
 * POST /api/auth/verify-otp
 * Verifies OTP. On email_verification: issues JWT + user.
 * On phone_verification: marks phone verified (protected).
 */
const verifyOTP = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { identifier, otp, type } = req.body;
        if (!identifier || !otp || !type) {
            return res.status(400).json({ error: 'Missing fields', message: 'identifier, otp, and type are required' });
        }
        if (otp.length !== 6 || !/^\d{6}$/.test(otp)) {
            return res.status(400).json({ error: 'Invalid OTP', message: 'OTP must be a 6-digit number' });
        }
        const record = yield OTP_1.OTPModel.findOne({
            identifier: identifier.toLowerCase(),
            type,
            used: false,
        });
        if (!record) {
            return res.status(400).json({ error: 'Invalid or expired OTP', message: 'The verification code is invalid or has expired. Please request a new one.' });
        }
        if (record.expiresAt < new Date()) {
            yield record.deleteOne();
            return res.status(400).json({ error: 'OTP expired', message: 'The verification code has expired. Please request a new one.' });
        }
        // Brute-force guard
        if (record.attempts >= OTP_MAX_ATTEMPTS) {
            yield record.deleteOne();
            return res.status(429).json({ error: 'Too many attempts', message: 'Too many failed attempts. Please request a new verification code.' });
        }
        if (record.otpHash !== (0, OTP_1.hashOTP)(otp)) {
            record.attempts += 1;
            yield record.save();
            const remaining = OTP_MAX_ATTEMPTS - record.attempts;
            return res.status(400).json({
                error: 'Invalid OTP',
                message: `Incorrect code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
            });
        }
        // Mark OTP as used
        record.used = true;
        yield record.save();
        // ── Email verification ─────────────────────────────────────────────────────
        if (type === 'email_verification') {
            const user = yield User_1.User.findOne({ email: identifier.toLowerCase() });
            if (!user) {
                return res.status(404).json({ error: 'User not found', message: 'Account not found for this email' });
            }
            user.isEmailVerified = true;
            yield ensureUserDefaults(user);
            yield enforceSuperAdminIfNeeded(user);
            yield user.save();
            const accessToken = generateAccessToken(user._id.toString());
            const rawRefresh = generateRefreshToken(user._id.toString());
            yield attachRefreshToken(user, rawRefresh);
            console.log(`Email verified: ${user.email}`);
            return res.json({ success: true, token: accessToken, refreshToken: rawRefresh, user: buildUserResponse(user) });
        }
        // ── Phone verification ─────────────────────────────────────────────────────
        if (type === 'phone_verification') {
            if (!req.user) {
                return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required' });
            }
            const user = yield User_1.User.findById(req.user._id);
            if (!user)
                return res.status(404).json({ error: 'User not found', message: 'Account not found' });
            user.phone = identifier;
            user.isPhoneVerified = true;
            yield user.save();
            console.log(`Phone verified: ${user.email} → ${identifier}`);
            return res.json({ success: true, message: 'Phone number verified successfully', user: buildUserResponse(user) });
        }
        res.status(400).json({ error: 'Invalid type', message: 'Unknown OTP type' });
    }
    catch (error) {
        console.error('Verify OTP error:', error);
        res.status(500).json({ error: 'Verification failed', message: 'An error occurred during verification' });
    }
});
exports.verifyOTP = verifyOTP;
// ─── Forgot password ──────────────────────────────────────────────────────────
/**
 * POST /api/auth/forgot-password
 * Sends a password-reset link to the email (if it exists).
 */
const forgotPassword = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { email } = req.body;
        if (!email || !isValidEmail(email)) {
            return res.status(400).json({ error: 'Invalid email', message: 'Please provide a valid email address' });
        }
        // Always 200 to avoid email enumeration
        const user = yield User_1.User.findOne({ email: email.toLowerCase() });
        if (!user || user.authProvider === 'google') {
            return res.json({ success: true, message: 'If an account with that email exists, we sent a reset link.' });
        }
        // Generate a cryptographically random reset token
        const rawToken = crypto_1.default.randomBytes(32).toString('hex');
        user.passwordResetToken = hashToken(rawToken);
        user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
        yield user.save();
        const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:4000';
        const resetLink = `${frontendUrl}/reset-password?token=${rawToken}`;
        yield (0, emailService_1.sendPasswordResetEmail)(user.email, resetLink);
        console.log(`Password reset email sent: ${user.email}`);
        res.json({ success: true, message: 'If an account with that email exists, we sent a reset link.' });
    }
    catch (error) {
        console.error('Forgot password error:', error);
        res.status(500).json({ error: 'Failed', message: 'An error occurred. Please try again.' });
    }
});
exports.forgotPassword = forgotPassword;
// ─── Reset password ───────────────────────────────────────────────────────────
/**
 * POST /api/auth/reset-password
 * Validates token, resets password.
 */
const resetPassword = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { token, newPassword } = req.body;
        if (!token || !newPassword) {
            return res.status(400).json({ error: 'Missing fields', message: 'Token and new password are required' });
        }
        const pwdError = validatePassword(newPassword);
        if (pwdError)
            return res.status(400).json({ error: 'Weak password', message: pwdError });
        const tokenHash = hashToken(token);
        const user = yield User_1.User.findOne({
            passwordResetToken: tokenHash,
            passwordResetExpires: { $gt: new Date() },
        });
        if (!user) {
            return res.status(400).json({ error: 'Invalid or expired token', message: 'The password reset link is invalid or has expired. Please request a new one.' });
        }
        user.password = newPassword;
        user.passwordResetToken = undefined;
        user.passwordResetExpires = undefined;
        user.loginAttempts = 0;
        user.lockUntil = undefined;
        // Revoke all refresh tokens on password reset
        user.refreshTokens = [];
        yield user.save();
        console.log(`Password reset: ${user.email}`);
        res.json({ success: true, message: 'Password has been reset successfully. You can now log in.' });
    }
    catch (error) {
        console.error('Reset password error:', error);
        res.status(500).json({ error: 'Reset failed', message: 'An error occurred while resetting your password' });
    }
});
exports.resetPassword = resetPassword;
// ─── Token refresh ────────────────────────────────────────────────────────────
/**
 * POST /api/auth/refresh
 * Validates refresh token, issues new access + refresh tokens (rolling).
 */
const refreshTokens = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { refreshToken } = req.body;
        if (!refreshToken) {
            return res.status(401).json({ error: 'Missing token', message: 'Refresh token is required' });
        }
        let payload;
        try {
            payload = jsonwebtoken_1.default.verify(refreshToken, process.env.JWT_SECRET);
        }
        catch (_a) {
            return res.status(401).json({ error: 'Invalid token', message: 'Refresh token is invalid or expired' });
        }
        if (payload.type !== 'refresh') {
            return res.status(401).json({ error: 'Invalid token type', message: 'Not a refresh token' });
        }
        const user = yield User_1.User.findById(payload._id);
        if (!user || user.isActive === false) {
            return res.status(401).json({ error: 'User not found', message: 'Account not found or disabled' });
        }
        const incomingHash = hashToken(refreshToken);
        const now = new Date();
        const storedToken = user.refreshTokens.find(t => t.token === incomingHash && t.expiresAt > now);
        if (!storedToken) {
            return res.status(401).json({ error: 'Token revoked', message: 'Refresh token has been revoked or expired' });
        }
        // Rotate: remove old, issue new
        user.refreshTokens = user.refreshTokens.filter(t => t.token !== incomingHash);
        const newAccess = generateAccessToken(user._id.toString());
        const newRawRefresh = generateRefreshToken(user._id.toString());
        yield attachRefreshToken(user, newRawRefresh);
        res.json({ success: true, token: newAccess, refreshToken: newRawRefresh });
    }
    catch (error) {
        console.error('Refresh token error:', error);
        res.status(500).json({ error: 'Refresh failed', message: 'An error occurred while refreshing your session' });
    }
});
exports.refreshTokens = refreshTokens;
// ─── 2FA — setup ─────────────────────────────────────────────────────────────
/**
 * POST /api/auth/setup-2fa  [protected]
 * Generates TOTP secret + QR code URL. Does NOT enable 2FA yet.
 */
const setup2FA = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const user = yield User_1.User.findById(req.user._id);
        if (!user)
            return res.status(404).json({ error: 'User not found', message: 'Account not found' });
        if (user.twoFactorEnabled) {
            return res.status(400).json({ error: '2FA already enabled', message: 'Two-factor authentication is already enabled on your account' });
        }
        // Generate TOTP secret
        const secret = speakeasy_1.default.generateSecret({
            name: `SpaceIoT (${user.email})`,
            length: 20,
        });
        // Persist the pending secret (enabled=false until user confirms with a code)
        user.twoFactorSecret = secret.base32;
        yield user.save();
        // Generate QR code as data URL
        const qrCodeUrl = yield qrcode_1.default.toDataURL(secret.otpauth_url);
        // Generate 8 one-time backup codes
        const backupCodes = Array.from({ length: 8 }, () => `${crypto_1.default.randomBytes(3).toString('hex')}-${crypto_1.default.randomBytes(3).toString('hex')}`);
        res.json({
            success: true,
            secret: secret.base32,
            qrCodeUrl,
            backupCodes, // shown once — frontend must prompt user to save these
        });
    }
    catch (error) {
        console.error('Setup 2FA error:', error);
        res.status(500).json({ error: 'Setup failed', message: 'An error occurred while setting up 2FA' });
    }
});
exports.setup2FA = setup2FA;
// ─── 2FA — verify & enable ────────────────────────────────────────────────────
/**
 * POST /api/auth/verify-2fa  [protected]
 * Verifies TOTP code and enables 2FA on the account.
 */
const verify2FA = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { code, backupCodes } = req.body;
        if (!code)
            return res.status(400).json({ error: 'Missing code', message: '6-digit authenticator code is required' });
        const user = yield User_1.User.findById(req.user._id);
        if (!user)
            return res.status(404).json({ error: 'User not found', message: 'Account not found' });
        if (!user.twoFactorSecret) {
            return res.status(400).json({ error: 'Not set up', message: 'Please start 2FA setup first' });
        }
        const valid = speakeasy_1.default.totp.verify({
            secret: user.twoFactorSecret,
            encoding: 'base32',
            token: code,
            window: 1, // ±30s tolerance
        });
        if (!valid) {
            return res.status(400).json({ error: 'Invalid code', message: 'Incorrect authenticator code. Please try again.' });
        }
        // Hash and store backup codes
        const hashedBackups = (backupCodes || []).map(c => hashToken(c));
        user.twoFactorEnabled = true;
        user.twoFactorBackupCodes = hashedBackups;
        yield user.save();
        console.log(`2FA enabled: ${user.email}`);
        res.json({ success: true, message: 'Two-factor authentication enabled successfully', user: buildUserResponse(user) });
    }
    catch (error) {
        console.error('Verify 2FA error:', error);
        res.status(500).json({ error: 'Verification failed', message: 'An error occurred while enabling 2FA' });
    }
});
exports.verify2FA = verify2FA;
// ─── 2FA — disable ────────────────────────────────────────────────────────────
/**
 * POST /api/auth/disable-2fa  [protected]
 * Disables 2FA. Requires current password confirmation.
 */
const disable2FA = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { password, code } = req.body;
        if (!password)
            return res.status(400).json({ error: 'Missing password', message: 'Current password is required to disable 2FA' });
        const user = yield User_1.User.findById(req.user._id);
        if (!user)
            return res.status(404).json({ error: 'User not found', message: 'Account not found' });
        if (!user.twoFactorEnabled) {
            return res.status(400).json({ error: 'Not enabled', message: 'Two-factor authentication is not enabled on your account' });
        }
        // Confirm password
        if (user.authProvider === 'local') {
            const isMatch = yield user.comparePassword(password);
            if (!isMatch)
                return res.status(401).json({ error: 'Wrong password', message: 'Current password is incorrect' });
        }
        // Optionally verify current TOTP code as second factor
        if (code && user.twoFactorSecret) {
            const valid = speakeasy_1.default.totp.verify({
                secret: user.twoFactorSecret,
                encoding: 'base32',
                token: code,
                window: 1,
            });
            if (!valid) {
                // Also allow backup code
                const codeHash = hashToken(code);
                const backupIdx = user.twoFactorBackupCodes.findIndex(h => h === codeHash);
                if (backupIdx === -1) {
                    return res.status(400).json({ error: 'Invalid code', message: 'Incorrect authenticator or backup code' });
                }
                user.twoFactorBackupCodes.splice(backupIdx, 1);
            }
        }
        user.twoFactorEnabled = false;
        user.twoFactorSecret = undefined;
        user.twoFactorBackupCodes = [];
        yield user.save();
        console.log(`2FA disabled: ${user.email}`);
        res.json({ success: true, message: 'Two-factor authentication disabled', user: buildUserResponse(user) });
    }
    catch (error) {
        console.error('Disable 2FA error:', error);
        res.status(500).json({ error: 'Failed', message: 'An error occurred while disabling 2FA' });
    }
});
exports.disable2FA = disable2FA;
// ─── 2FA — login challenge ────────────────────────────────────────────────────
/**
 * POST /api/auth/login-2fa
 * Validates tempToken + TOTP code, issues full JWT on success.
 */
const login2FA = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const { tempToken, code } = req.body;
        if (!tempToken || !code) {
            return res.status(400).json({ error: 'Missing fields', message: 'tempToken and code are required' });
        }
        let payload;
        try {
            payload = jsonwebtoken_1.default.verify(tempToken, process.env.JWT_SECRET);
        }
        catch (_a) {
            return res.status(401).json({ error: 'Invalid or expired token', message: 'The authentication session has expired. Please log in again.' });
        }
        if (payload.type !== 'totp_challenge') {
            return res.status(401).json({ error: 'Invalid token type', message: 'Invalid authentication token' });
        }
        const user = yield User_1.User.findById(payload._id);
        if (!user || user.isActive === false) {
            return res.status(401).json({ error: 'User not found', message: 'Account not found or disabled' });
        }
        if (!user.twoFactorEnabled || !user.twoFactorSecret) {
            return res.status(400).json({ error: '2FA not enabled', message: '2FA is not enabled on this account' });
        }
        // Verify TOTP
        const valid = speakeasy_1.default.totp.verify({
            secret: user.twoFactorSecret,
            encoding: 'base32',
            token: code,
            window: 1,
        });
        if (!valid) {
            // Try backup code
            const codeHash = hashToken(code);
            const backupIdx = user.twoFactorBackupCodes.findIndex(h => h === codeHash);
            if (backupIdx === -1) {
                return res.status(401).json({ error: 'Invalid code', message: 'Incorrect authenticator code. Please try again.' });
            }
            // Consume the backup code (one-time use)
            user.twoFactorBackupCodes.splice(backupIdx, 1);
            yield user.save();
        }
        const accessToken = generateAccessToken(user._id.toString());
        const rawRefresh = generateRefreshToken(user._id.toString());
        yield attachRefreshToken(user, rawRefresh);
        console.log(`2FA verified, logged in: ${user.email}`);
        res.json({ success: true, token: accessToken, refreshToken: rawRefresh, user: buildUserResponse(user) });
    }
    catch (error) {
        console.error('Login 2FA error:', error);
        res.status(500).json({ error: 'Authentication failed', message: 'An error occurred during 2FA verification' });
    }
});
exports.login2FA = login2FA;
// ─── Update profile ───────────────────────────────────────────────────────────
const updateProfile = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const user = yield User_1.User.findById(req.user._id);
        if (!user)
            return res.status(404).json({ error: 'User not found', message: 'User account not found' });
        const { name, phone, department, village, project, userType, purposeType, purposeDescription } = req.body;
        if (name !== undefined) {
            if (typeof name !== 'string' || name.trim().length < 2) {
                return res.status(400).json({ error: 'Invalid name', message: 'Name must be at least 2 characters long' });
            }
            user.name = name.trim();
        }
        if (phone !== undefined)
            user.phone = phone ? String(phone).trim() : undefined;
        if (department !== undefined)
            user.department = department ? String(department).trim() : undefined;
        if (village !== undefined)
            user.village = village ? String(village).trim() : undefined;
        if (project !== undefined)
            user.project = project ? String(project).trim() : undefined;
        if (userType !== undefined && ['individual', 'team'].includes(userType))
            user.userType = userType;
        if (purposeType !== undefined) {
            const valid = ['water_management', 'agriculture', 'industrial_iot', 'smart_city', 'research', 'other'];
            if (valid.includes(purposeType))
                user.purposeType = purposeType;
        }
        if (purposeDescription !== undefined) {
            user.purposeDescription = purposeDescription ? String(purposeDescription).trim().substring(0, 500) : undefined;
        }
        yield user.save();
        const token = generateAccessToken(user._id.toString());
        res.json({ success: true, token, user: buildUserResponse(user) });
    }
    catch (error) {
        console.error('Update profile error:', error);
        res.status(500).json({ error: 'Update failed', message: 'An error occurred while updating your profile' });
    }
});
exports.updateProfile = updateProfile;
// ─── Update password ──────────────────────────────────────────────────────────
const updatePassword = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        const user = yield User_1.User.findById(req.user._id);
        if (!user)
            return res.status(404).json({ error: 'User not found', message: 'User account not found' });
        if (user.authProvider === 'google') {
            return res.status(400).json({ error: 'Not supported', message: 'Password change is not available for Google Sign-In accounts' });
        }
        const { currentPassword, newPassword } = req.body;
        if (!currentPassword || !newPassword) {
            return res.status(400).json({ error: 'Missing fields', message: 'Both current and new password are required' });
        }
        const isMatch = yield user.comparePassword(currentPassword);
        if (!isMatch)
            return res.status(401).json({ error: 'Wrong password', message: 'Current password is incorrect' });
        const pwdError = validatePassword(newPassword);
        if (pwdError)
            return res.status(400).json({ error: 'Weak password', message: pwdError });
        user.password = newPassword;
        // Revoke all refresh tokens on password change
        user.refreshTokens = [];
        yield user.save();
        res.json({ success: true, message: 'Password updated successfully' });
    }
    catch (error) {
        console.error('Update password error:', error);
        res.status(500).json({ error: 'Update failed', message: 'An error occurred while updating your password' });
    }
});
exports.updatePassword = updatePassword;
// ─── Logout ───────────────────────────────────────────────────────────────────
const logout = (req, res) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        // Optionally revoke the specific refresh token if sent
        const { refreshToken } = req.body;
        if (refreshToken) {
            const user = yield User_1.User.findById(req.user._id);
            if (user) {
                const incomingHash = hashToken(refreshToken);
                user.refreshTokens = user.refreshTokens.filter(t => t.token !== incomingHash);
                yield user.save();
            }
        }
        res.json({ success: true, message: 'Logged out successfully' });
    }
    catch (error) {
        res.status(500).json({ error: 'Logout failed', message: 'An error occurred while logging out' });
    }
});
exports.logout = logout;
