import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { ALL_PAGES as CATALOGUE_PAGES, ROLE_DEFAULT_PAGES, defaultSubpagesForRole, SUBPAGE_CATALOGUE_VERSION } from './modulePermissions';

// Module (sub-section) catalogue, role presets and the access resolver live in ./modulePermissions
// (kept identical to frontend/src/lib/modulePermissions.ts).
export { SUBPAGE_DEFINITIONS } from './modulePermissions';

export type UserRole =
  | 'super_admin'
  | 'admin'
  | 'ews'
  | 'ows'
  | 'wua'
  | 'survey'
  | 'executive_mechanic'
  | 'executive_electrical'
  | 'executive_civil'
  | 'supervisor'
  | 'quality_assurance'
  // Legacy aliases kept for backward compat with existing DB documents
  | 'engineer' | 'operator';

export type UserType = 'individual' | 'team';

export type PurposeType =
  | 'water_management'
  | 'agriculture'
  | 'industrial_iot'
  | 'smart_city'
  | 'research'
  | 'other';

export type PagePermission =
  | 'dashboard'
  | 'devices'
  | 'scada'
  | 'oms'
  | 'reports'
  | 'tickets'
  | 'documents'
  | 'billing_view'
  | 'admin'
  | 'super_admin'
  | 'console';

export const ALL_PAGES = CATALOGUE_PAGES as PagePermission[];

/** Page permissions per role (defined in ./modulePermissions, shared with the frontend). */
export const ROLE_DEFAULT_PERMISSIONS = ROLE_DEFAULT_PAGES as Record<UserRole, PagePermission[]>;

// Full enum for Mongoose schema validation (includes legacy aliases). Custom roles may not reuse these slugs.
export const SCHEMA_ROLES: string[] = [
  'super_admin', 'admin', 'ews', 'ows', 'wua', 'survey',
  'executive_mechanic', 'executive_electrical', 'executive_civil',
  'supervisor', 'quality_assurance',
  // legacy aliases (kept for backward compat with existing DB docs)
  'engineer', 'operator',
];

// Assignable roles shown in admin panel
export const ALL_ROLES: UserRole[] = [
  'admin', 'ews', 'ows', 'wua', 'survey',
  'executive_mechanic', 'executive_electrical', 'executive_civil',
  'supervisor', 'quality_assurance',
];

export const ROLE_LABELS: Record<UserRole, string> = {
  super_admin:           'Super Admin',
  admin:                 'Admin',
  ews:                   'EWS',
  ows:                   'OWS',
  wua:                   'WUA',
  survey:                'Survey',
  executive_mechanic:    'Executive (Mechanic)',
  executive_electrical:  'Executive (Electrical)',
  executive_civil:       'Executive (Civil)',
  supervisor:            'Supervisor',
  quality_assurance:     'Quality Assurance',
  // Legacy aliases
  engineer:              'EWS',
  operator:              'OWS',
};

/**
 * Role given to every self-registered user (email/password and Google sign-up).
 * Least-privileged: read-only, dashboard + reports only. Admins assign real roles
 * afterwards. Must NEVER be 'admin' or 'super_admin'.
 */
export const DEFAULT_SIGNUP_ROLE: UserRole = 'operator';

/**
 * Roles allowed to operate physical outputs (4G controllers) and to provision, rotate
 * credentials for, or delete controllers — always IN ADDITION to device ownership.
 * Matches the frontend write-role list in useRole.ts. 'operator' is view-only.
 */
export const CONTROL_ROLES: UserRole[] = ['super_admin', 'admin', 'engineer', 'supervisor', 'ews', 'ows'];

/**
 * Email verification shipped in commit ad05c2a (2026-04-08 02:23 +05:30).
 * Password accounts created before this moment never had a verification step and are
 * grandfathered. Account age is used instead of "field absent" because Mongoose
 * persists schema defaults on any later save, so older accounts that logged in since
 * already have isEmailVerified=false stored.
 */
export const EMAIL_VERIFICATION_REQUIRED_SINCE = new Date('2026-04-07T20:53:15Z');

/**
 * True when this account must verify its email before it may log in or use the API.
 * Exempt: Google accounts (verified by Google), verified accounts, accounts created
 * before verification existed, and accounts provisioned or role-assigned by an admin.
 */
export function requiresEmailVerification(user: {
  authProvider?: string;
  isEmailVerified?: boolean;
  roleAssignedBy?: unknown;
  createdAt?: Date;
}): boolean {
  if (user.authProvider !== 'local') return false;
  if (user.isEmailVerified === true) return false;
  if (user.roleAssignedBy) return false;
  if (!user.createdAt || user.createdAt < EMAIL_VERIFICATION_REQUIRED_SINCE) return false;
  return true;
}

export interface IRefreshToken {
  token: string;   // SHA-256 hash of the raw token
  expiresAt: Date;
  /** Session family (one per sign-in); rotation keeps it (utils/refreshSession.ts). Absent on legacy entries. */
  familyId?: string;
  createdAt?: Date;
}

/** A refresh token already rotated away: presenting it again revokes its family (reuse detection). */
export interface IUsedRefreshToken {
  token: string;   // SHA-256 hash
  familyId: string;
  rotatedAt: Date;
  expiresAt: Date;
}

export interface IUser extends mongoose.Document {
  email: string;
  password?: string;
  name: string;
  googleId?: string;
  avatar?: string;
  authProvider: 'local' | 'google';
  role: UserRole;
  permissions: PagePermission[];
  isActive: boolean;
  roleAssignedBy?: mongoose.Types.ObjectId;
  roleAssignedAt?: Date;
  phone?: string;
  department?: string;
  village?: string;
  project?: string;
  userType?: UserType;
  purposeType?: PurposeType;
  purposeDescription?: string;
  subpagePermissions: string[];
  /** true: subpagePermissions is the complete module grant list (see ./modulePermissions). */
  subpagePermissionsExplicit: boolean;
  /** Module catalogue version the list was last saved at (missing = 1; see SUBPAGE_CATALOGUE_VERSION). */
  subpagePermissionsVersion?: number;
  /**
   * Slug of a custom (non-system) Role whose matrix sets this user's pages and modules. The base
   * `role` still decides what the user may DO (controls, engineering actions, admin bypass).
   */
  customRole?: string | null;
  /** true: an admin set this user's pages / modules by hand; role matrix changes leave them alone. */
  permissionsOverride: boolean;
  // ── Email / phone verification ──────────────────────────────────────────
  isEmailVerified: boolean;
  isPhoneVerified: boolean;
  // ── Two-factor authentication (TOTP) ────────────────────────────────────
  twoFactorEnabled: boolean;
  twoFactorSecret?: string;       // TOTP secret (never sent to client)
  twoFactorBackupCodes: string[]; // hashed backup codes (never sent to client)
  // ── Password reset ───────────────────────────────────────────────────────
  passwordResetToken?: string;    // SHA-256 hash of raw token
  passwordResetExpires?: Date;
  // ── Refresh tokens (max 5 rolling) ──────────────────────────────────────
  refreshTokens: IRefreshToken[];
  usedRefreshTokens: IUsedRefreshToken[];
  // ── Brute-force lockout ──────────────────────────────────────────────────
  loginAttempts: number;
  lockUntil?: Date;
  // ── Last successful sign-in (utils/requestMeta.ts; shown to super_admin only) ─
  lastLoginAt?: Date;
  lastLoginIp?: string;
  lastLoginLocation?: string;
  lastLoginUserAgent?: string;
  createdAt: Date;
  updatedAt: Date;
  comparePassword(candidatePassword: string): Promise<boolean>;
  isLocked(): boolean;
  toJSON(): any;
}

const ADMIN_EMAIL = 'spaceautomation29@gmail.com';

const userSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    lowercase: true
  },
  password: {
    type: String,
    required: function (this: IUser) {
      return this.authProvider === 'local';
    },
    minlength: 8
  },
  name: {
    type: String,
    required: true,
    trim: true
  },
  googleId: {
    type: String,
    unique: true,
    sparse: true
  },
  avatar: {
    type: String
  },
  authProvider: {
    type: String,
    enum: ['local', 'google'],
    default: 'local'
  },
  role: {
    type: String,
    enum: SCHEMA_ROLES,
    // Read-time default only, kept for legacy documents that predate the role field
    // (they have been treated as 'admin' since 2026-03-28; changing this would silently
    // demote them). NEW documents never get this default: the pre-save hook below
    // replaces an unset role with DEFAULT_SIGNUP_ROLE.
    default: 'admin'
  },
  permissions: {
    type: [String],
    default: []
  },
  isActive: {
    type: Boolean,
    default: true
  },
  roleAssignedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  roleAssignedAt: {
    type: Date
  },
  phone: {
    type: String,
    trim: true
  },
  department: {
    type: String,
    trim: true
  },
  village: {
    type: String,
    trim: true
  },
  project: {
    type: String,
    trim: true
  },
  userType: {
    type: String,
    enum: ['individual', 'team'],
    // No default — deliberately undefined for new Google users so onboarding can detect them
  },
  purposeType: {
    type: String,
    enum: ['water_management', 'agriculture', 'industrial_iot', 'smart_city', 'research', 'other']
  },
  purposeDescription: {
    type: String,
    trim: true,
    maxlength: 500
  },
  subpagePermissions: {
    type: [String],
    default: []
  },
  // false on legacy documents: per-page "no keys = every module of that page" (./modulePermissions).
  subpagePermissionsExplicit: {
    type: Boolean,
    default: false
  },
  // No default on purpose: a document saved before a module existed (missing = 1) keeps the role
  // default for that module until its list is saved again (./modulePermissions SUBPAGE_ADDED_IN).
  subpagePermissionsVersion: {
    type: Number
  },
  // Custom role (Role.slug, isSystem false) that sets pages and modules; null = none.
  customRole: {
    type: String,
    default: null,
    trim: true
  },
  // Per-user edit in the Admin Panel: role matrix changes no longer overwrite this user's lists.
  permissionsOverride: {
    type: Boolean,
    default: false
  },
  // ── Email / phone verification ─────────────────────────────────────────
  isEmailVerified: {
    type: Boolean,
    default: false,
  },
  isPhoneVerified: {
    type: Boolean,
    default: false,
  },
  // ── Two-factor authentication ──────────────────────────────────────────
  twoFactorEnabled: {
    type: Boolean,
    default: false,
  },
  twoFactorSecret: {
    type: String,
  },
  twoFactorBackupCodes: {
    type: [String],
    default: [],
  },
  // ── Password reset ─────────────────────────────────────────────────────
  passwordResetToken: {
    type: String,
  },
  passwordResetExpires: {
    type: Date,
  },
  // ── JWT refresh tokens (max 5) ─────────────────────────────────────────
  refreshTokens: {
    type: [
      {
        token: { type: String, required: true },
        expiresAt: { type: Date, required: true },
        familyId: { type: String },
        createdAt: { type: Date },
      }
    ],
    default: [],
  },
  // ── Rotated refresh tokens (last 50; reuse detection, utils/refreshSession.ts) ──
  usedRefreshTokens: {
    type: [
      {
        _id: false,
        token: { type: String, required: true },
        familyId: { type: String, required: true },
        rotatedAt: { type: Date, required: true },
        expiresAt: { type: Date, required: true },
      }
    ],
    default: [],
  },
  // ── Brute-force lockout ────────────────────────────────────────────────
  loginAttempts: {
    type: Number,
    default: 0,
  },
  lockUntil: {
    type: Date,
  },
  // ── Last successful sign-in (optional; older documents simply lack them) ─
  lastLoginAt:        { type: Date },
  lastLoginIp:        { type: String, maxlength: 64 },
  lastLoginLocation:  { type: String, maxlength: 120 },
  lastLoginUserAgent: { type: String, maxlength: 300 },
}, {
  timestamps: true
});

// Auto-assign super_admin role + permissions for the designated super admin email
// Mongoose 9: middleware is promise-based (no next callback); a thrown error aborts the operation.
userSchema.pre('save', async function () {
  // New users created without an explicit role must never fall back to the legacy
  // 'admin' schema default — use the least-privileged signup role instead.
  if (this.isNew && this.$isDefault('role')) {
    this.role = DEFAULT_SIGNUP_ROLE;
  }

  if (this.isModified('email') || this.isNew) {
    if (this.email === ADMIN_EMAIL) {
      this.role = 'super_admin';
    }
  }

  // Set default permissions for new users if not explicitly provided
  if (this.isNew && (!this.permissions || this.permissions.length === 0)) {
    this.permissions = ROLE_DEFAULT_PERMISSIONS[this.role as UserRole] || ['dashboard'];
  }

  // Module permissions: new accounts are explicit from the start, with the role's preset unless the
  // creator already set an explicit list (Admin Panel). Legacy documents keep the per-page fallback.
  if (this.isNew && !this.subpagePermissionsExplicit) {
    if (!this.subpagePermissions || this.subpagePermissions.length === 0) {
      this.subpagePermissions = defaultSubpagesForRole(this.role);
    }
    this.subpagePermissionsExplicit = true;
  }
  // A new account's list is written against today's module catalogue.
  if (this.isNew && this.subpagePermissionsVersion == null) this.subpagePermissionsVersion = SUBPAGE_CATALOGUE_VERSION;

  // Hash password before saving (only for local auth, and only if not already hashed)
  if (!this.isModified('password') || !this.password) return;
  // Guard against accidental double-hashing (bcrypt hashes always start with $2)
  if (this.password.startsWith('$2')) return;

  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
});

userSchema.methods.comparePassword = async function (candidatePassword: string): Promise<boolean> {
  if (!this.password) return false;
  return bcrypt.compare(candidatePassword, this.password);
};

userSchema.methods.isLocked = function (): boolean {
  return !!(this.lockUntil && this.lockUntil > new Date());
};

userSchema.methods.toJSON = function () {
  const obj = this.toObject();
  // Never expose secrets to the client
  delete obj.password;
  delete obj.__v;
  delete obj.googleId;
  delete obj.twoFactorSecret;
  delete obj.twoFactorBackupCodes;
  delete obj.passwordResetToken;
  delete obj.passwordResetExpires;
  delete obj.refreshTokens;
  delete obj.usedRefreshTokens;
  // Sign-in metadata is personal data: only GET /api/admin/super-overview (super_admin) reads it.
  delete obj.lastLoginIp;
  delete obj.lastLoginLocation;
  delete obj.lastLoginUserAgent;
  return obj;
};

export const ADMIN_EMAIL_CONST = ADMIN_EMAIL;
export const User = mongoose.model<IUser>('User', userSchema);
