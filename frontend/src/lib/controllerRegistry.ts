/**
 * 4G controller registration (D3.1) — pure helpers shared by the form, the registry list and
 * unit tests. These mirror the backend rules for instant feedback only; the backend
 * (POST/PATCH /api/controllers) is the authority and re-validates everything.
 */

/** Mirrors backend CONTROL_ROLES: roles that may register, edit and unregister controllers. */
export const CONTROLLER_CONTROL_ROLES = ['super_admin', 'admin', 'engineer', 'supervisor', 'ews', 'ows'] as const;
export const canManageControllers = (role: string | null | undefined): boolean =>
  !!role && (CONTROLLER_CONTROL_ROLES as readonly string[]).includes(role);

/** Mirrors backend CONTROLLER_ADMIN_ROLES: only these roles may DELETE a controller. */
export const CONTROLLER_ADMIN_ROLES = ['super_admin', 'admin'] as const;
export const canDeleteControllers = (role: string | null | undefined): boolean =>
  !!role && (CONTROLLER_ADMIN_ROLES as readonly string[]).includes(role);

export const COMMUNICATION_TYPES =['4G', 'GSM'] as const;
export type CommunicationType = (typeof COMMUNICATION_TYPES)[number];

export interface ControllerIoConfig { di: number; do: number; ai: number; ao: number }
export interface ControllerModelOption { id: string; label: string; io: ControllerIoConfig }

/** Human Controller ID (asset ID): 2–40 letters, digits, '-' or '_', starting with a letter/digit. */
export const ASSET_ID_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,39}$/;
export const normalizeAssetId = (v: string): string => v.trim().toUpperCase();

/** 15 digits with a valid Luhn check digit. */
export function isValidImei(value: string): boolean {
  if (!/^\d{15}$/.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    let d = value.charCodeAt(i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

export const SIM_NUMBER_PATTERN = /^\+?[0-9][0-9 -]{5,18}$/;

export const formatIoSummary = (io: ControllerIoConfig | null | undefined): string | null =>
  io ? `${io.di} DI · ${io.do} DO · ${io.ai} AI · ${io.ao} AO` : null;

/** Case-insensitive match of a search query against any of the given fields. */
export function matchesAnyField(query: string, fields: Array<string | null | undefined>): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return fields.some((f) => (f ?? '').toLowerCase().includes(q));
}

// ─── List identity (D1 monitoring list) ───────────────────────────────────────

/**
 * The ID shown under a controller's name. Registered controllers show their human Controller ID
 * (asset ID); the system MQTT identity is kept only as secondary information. Legacy /
 * unregistered controllers keep the previous behavior (the MQTT identity is their only ID).
 */
export function listIdentity(assetId: string | null | undefined, controllerId: string): { primary: string; mqttIdentity: string | null } {
  const asset = assetId?.trim();
  return asset ? { primary: asset, mqttIdentity: controllerId || null } : { primary: controllerId, mqttIdentity: null };
}

// ─── Credentials (D3.2) ───────────────────────────────────────────────────────

export interface CredentialStatus { issued: boolean; label: string }

/** Credential state from public timestamps only (the hash is never sent to the frontend). */
export function describeCredentials(issuedAt?: string | null, rotatedAt?: string | null): CredentialStatus {
  const fmt = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  if (rotatedAt) return { issued: true, label: `Rotated ${fmt(rotatedAt)}` };
  if (issuedAt) return { issued: true, label: `Issued ${fmt(issuedAt)}` };
  return { issued: false, label: 'Not issued' };
}

/** Masked rendering: the secret is not placed in the DOM until the user reveals it. */
export const maskSecret = (secret: string): string => '•'.repeat(Math.min(Math.max(secret.length, 8), 24));

// ─── Form ─────────────────────────────────────────────────────────────────────

export interface RegistrationFormValues {
  name: string;
  assetId: string;
  model: string;
  communicationType: string;
  imei: string;
  /** Legacy free-text project label (kept for controllers registered before Phase 2B). */
  project: string;
  /** Phase 2B hierarchy links ('' = none). A site implies its plant and project. */
  projectId: string;
  plantId: string;
  siteId: string;
  siteName: string;
  /** Fleet commissioning: board profile revision (id) and hardware identity. */
  boardProfileId: string;
  macAddress: string;
  simIccid: string;
  apn: string;
  simNumber: string;
  simProvider: string;
  description: string;
  latitude: string;
  longitude: string;
  installationNotes: string;
  hardwareVersion: string;
  firmwareVersion: string;
}

export type RegistrationField = keyof RegistrationFormValues;
export type RegistrationErrors = Partial<Record<RegistrationField, string>>;

export const EMPTY_REGISTRATION_FORM: RegistrationFormValues = {
  name: '', assetId: '', model: '', communicationType: '4G', imei: '', project: '', projectId: '', plantId: '', siteId: '', siteName: '',
  boardProfileId: '', macAddress: '', simIccid: '', apn: '',
  simNumber: '', simProvider: '', description: '', latitude: '', longitude: '',
  installationNotes: '', hardwareVersion: '', firmwareVersion: '',
};

const REQUIRED: Array<[RegistrationField, string]> = [
  ['name', 'Controller name is required.'],
  ['assetId', 'Controller ID is required.'],
  ['model', 'Select a controller model.'],
  ['communicationType', 'Select a communication type.'],
  ['imei', 'IMEI is required.'],
  // Project is optional (blank = no project). Site name: required unless a site is chosen.
  ['siteName', 'Site / location name is required.'],
];
const ID_FIELDS = ['projectId', 'plantId', 'siteId'] as const;

const MAX_LENGTH: Partial<Record<RegistrationField, number>> = {
  name: 80, project: 80, siteName: 120, simProvider: 60, description: 300,
  installationNotes: 1000, hardwareVersion: 32, firmwareVersion: 32,
};

const parseCoordinate = (raw: string): number | null => {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : Number.NaN;
};

export function validateRegistrationForm(v: RegistrationFormValues): RegistrationErrors {
  const errors: RegistrationErrors = {};
  for (const [field, message] of REQUIRED) {
    if (field === 'siteName' && v.siteId) continue;   // the chosen site supplies the name
    if (!v[field].trim()) errors[field] = message;
  }
  for (const [field, max] of Object.entries(MAX_LENGTH) as Array<[RegistrationField, number]>) {
    if (!errors[field] && v[field].trim().length > max) errors[field] = `Maximum ${max} characters.`;
  }
  if (!errors.assetId && !ASSET_ID_PATTERN.test(normalizeAssetId(v.assetId))) {
    errors.assetId = '2–40 characters: letters, digits, hyphens or underscores, starting with a letter or digit.';
  }
  if (!errors.communicationType && !(COMMUNICATION_TYPES as readonly string[]).includes(v.communicationType)) {
    errors.communicationType = 'Communication type must be 4G or GSM.';
  }
  if (!errors.imei && !isValidImei(v.imei.trim())) errors.imei = 'IMEI must be 15 digits with a valid check digit.';
  const macHex = v.macAddress.trim().replace(/[:\-.\s]/g, '');
  if (v.macAddress.trim() && (!/^[0-9A-Fa-f]{12}$/.test(macHex) || /^(0{12}|[Ff]{12})$/.test(macHex))) errors.macAddress = 'MAC address like A4:CF:12:34:56:78.';
  if (v.simIccid.trim() && !/^\d{18,22}$/.test(v.simIccid.trim().replace(/\s/g, '').replace(/[Ff]$/, ''))) errors.simIccid = 'ICCID: 18–22 digits.';
  if (v.apn.trim() && !/^[A-Za-z0-9][A-Za-z0-9.\-_]{0,62}$/.test(v.apn.trim())) errors.apn = 'APN: letters, digits, . - _ (max 63).';
  if (v.simNumber.trim() && !SIM_NUMBER_PATTERN.test(v.simNumber.trim())) {
    errors.simNumber = 'SIM number must be 6–19 digits (optional leading +).';
  }
  const lat = parseCoordinate(v.latitude);
  const lng = parseCoordinate(v.longitude);
  if (lat !== null && (Number.isNaN(lat) || lat < -90 || lat > 90)) errors.latitude = 'Latitude must be between -90 and 90.';
  if (lng !== null && (Number.isNaN(lng) || lng < -180 || lng > 180)) errors.longitude = 'Longitude must be between -180 and 180.';
  if (!errors.latitude && !errors.longitude && (lat === null) !== (lng === null)) {
    errors[lat === null ? 'latitude' : 'longitude'] = 'Enter both latitude and longitude, or neither.';
  }
  return errors;
}

const TEXT_FIELDS: RegistrationField[] = [
  'name', 'assetId', 'communicationType', 'imei', 'project', 'siteName', 'boardProfileId', 'macAddress', 'simIccid', 'apn',
  'simNumber', 'simProvider', 'description', 'installationNotes', 'hardwareVersion', 'firmwareVersion',
];

/**
 * Builds the request body. Create: every non-empty field. Edit: only changed fields; a cleared
 * optional field is sent as '' (the backend unsets it). The model is never sent on edit.
 */
export function buildRegistrationPayload(
  v: RegistrationFormValues, initial?: RegistrationFormValues,
): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  const value = (f: RegistrationField) => (f === 'assetId' ? normalizeAssetId(v[f]) : v[f].trim());
  for (const f of TEXT_FIELDS) {
    const now = value(f);
    if (!initial) { if (now) out[f] = now; continue; }
    const before = f === 'assetId' ? normalizeAssetId(initial[f]) : initial[f].trim();
    if (now !== before) out[f] = now;
  }
  if (!initial) out.model = v.model;

  // Phase 2B links. Create: set ids only. Edit: changed ids ('' → null = unlink). A chosen site
  // supplies the site name, so a typed name is sent only without one.
  for (const f of ID_FIELDS) {
    const now = v[f].trim();
    if (!initial) { if (now) out[f] = now; continue; }
    if (now !== initial[f].trim()) out[f] = now || null;
  }
  if (v.siteId.trim()) delete out.siteName;
  if (!initial && (out.projectId || out.plantId || out.siteId)) delete out.project;   // never both

  const lat = parseCoordinate(v.latitude);
  const lng = parseCoordinate(v.longitude);
  if (!initial) {
    if (lat !== null && lng !== null) { out.latitude = lat; out.longitude = lng; }
  } else if (v.latitude.trim() !== initial.latitude.trim() || v.longitude.trim() !== initial.longitude.trim()) {
    out.latitude = lat; out.longitude = lng;   // both null = clear location
  }
  return out;
}
