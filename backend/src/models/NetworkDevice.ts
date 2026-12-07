import mongoose from 'mongoose';
import {
  CONTROLLER_MODELS, ControllerModel, ControllerIoConfig, ControllerChannels,
  CHANNEL_TAG_MAX, CHANNEL_STATE_TEXT_MAX, CHANNEL_UNIT_MAX, CHANNEL_ALARM_MESSAGE_MAX, DI_ALARM_STATES, DI_ALARM_SEVERITIES,
} from '../services/controllerProtocol';
import {
  AUTH_FAILURE_REASONS, DISCONNECT_REASONS, STORED_PRESENCE_STATES, StoredPresence,
} from '../services/controllerPresence';
import {
  AI_OPERATORS, INTERLOCK_ACTIONS, INTERLOCK_REASON_MAX, INTERLOCK_SOURCES, INTERLOCK_TARGETS, INTERLOCK_TYPES, InterlockRule,
} from '../services/controllerInterlocks';

/** Registration metadata entered by an authorized user (D3.1). Declared, not reported. */
export interface IControllerRegistration {
  communicationType: '4G' | 'GSM';
  /**
   * Phase 2B hierarchy links (optional). When set, the text labels below are synced display
   * names of the linked Project / Plant / Site (updated on rename). Controllers registered before
   * Phase 2B keep only the text labels and continue to work unchanged.
   */
  projectId?: mongoose.Types.ObjectId;
  plantId?: mongoose.Types.ObjectId;
  siteId?: mongoose.Types.ObjectId;
  project?: string;                    // optional; absent = no project assigned
  plantName?: string;
  siteName: string;
  simNumber?: string;
  simProvider?: string;
  hardwareVersion?: string;
  firmwareVersion?: string;            // declared at registration, NOT the firmware-reported value
  installationNotes?: string;
  registeredBy: mongoose.Types.ObjectId;
  registeredAt: Date;
}

/**
 * Controller-specific section, present ONLY on devices provisioned through
 * POST /api/controllers. Identity fields are server-generated and immutable — the
 * generic network-device update endpoint can never change them.
 */
export interface INetworkDeviceController {
  controllerId: string;                 // 'c4g-…' — MQTT client ID, username and topic segment
  model: ControllerModel;
  assetId?: string;                     // human "Controller ID" (e.g. PH-ALPHA-01); never an MQTT identity
  io?: ControllerIoConfig;              // copied from the model catalogue at registration
  registration?: IControllerRegistration;
  /** Per-channel configuration: tags, units, scaling, DO feedback (display) and AI/DI alarm rules (Phase 2A). */
  channels?: ControllerChannels;
  /** DO interlocks & permissives (Phase 2C), evaluated before every DO command is published. */
  interlocks?: InterlockRule[];
  mqttPasswordHash?: string;           // select:false; absent in AWS (certificate) mode
  credentialsIssuedAt?: Date;           // absent until credentials are issued (registration issues none)
  credentialsRotatedAt?: Date;
  firmwareVersion?: string;             // only when the firmware reports it
  protocolVersion?: number;             // firmware wire protocol (`proto`); absent = 1 (text commands, no ACK)
  lastTelemetryAt?: Date;
  lastUptimeS?: number;
  lastRebootDetectedAt?: Date;
  state?: { di: boolean[]; do: boolean[]; aiV: number[]; aoV: number[]; uptimeS: number };
  rejectedTelemetryCount: number;
  lastRejectReason?: string;
  lastRejectedAt?: Date;
  /** MQTT connection presence (D3.3, local broker). Written at most once per 10 s. No IPs, no secrets. */
  presence?: StoredPresence;
  // ── Fleet commissioning ──
  boardProfileId?: mongoose.Types.ObjectId;
  hardwareRevision?: string;
  /** pinoutHash of the assigned board profile; bootstrap refuses a different reported hash. */
  expectedPinoutHash?: string;
  /** Normalized "AA:BB:CC:DD:EE:FF" (ESP32 base MAC). Unique among controllers. */
  macAddress?: string;
  simIccid?: string;
  apn?: string;
  provisioningStatus?: ProvisioningStatus;
  provisioningArmedUntil?: Date | null;
  provisionedAt?: Date | null;
  bootstrapCount?: number;
  /** A provisioned unit asked for credentials again (e.g. NVS lost); needs Reset Provisioning. */
  recoveryRequestedAt?: Date | null;
  lastReportedFirmwareVersion?: string;
  lastReportedPinoutHash?: string;
}

export const PROVISIONING_STATUSES = ['UNPROVISIONED', 'ARMED', 'PROVISIONED', 'REPROVISION_ARMED', 'REVOKED'] as const;
export type ProvisioningStatus = (typeof PROVISIONING_STATUSES)[number];

export interface INetworkDevice extends mongoose.Document {
  name: string;
  description?: string;
  protocol: 'lorawan' | 'wifi' | 'bluetooth' | 'gsm';
  status: 'online' | 'offline' | 'error' | 'provisioning';
  signalStrength?: number;
  lastSeen?: Date;
  owner: mongoose.Types.ObjectId;
  tags: string[];
  mqttDeviceId?: string;  // Auto-linked MQTT topic segment for Wi-Fi & GSM devices
  lorawan?: {
    devEui?: string;
    appId?: string;
    activationMode?: 'OTAA' | 'ABP';
    deviceClass?: 'A' | 'B' | 'C';
    appKey?: string;
    devAddr?: string;
  };
  wifi?: {
    macAddress?: string;
    ipAddress?: string;
    ssid?: string;
    chipset?: string;
    firmwareVersion?: string;
  };
  bluetooth?: {
    macAddress?: string;
    protocol?: 'BLE' | 'Classic';
    manufacturer?: string;
    firmwareVersion?: string;
    batteryLevel?: number;
    rssi?: number;
  };
  gsm?: {
    imei?: string;
    iccid?: string;
    apn?: string;
    networkType?: '2G' | '3G' | '4G' | 'LTE';
    location?: {
      lat: number;
      lng: number;
      altitude?: number;
    };
  };
  controller?: INetworkDeviceController;
  createdAt: Date;
  updatedAt: Date;
}

const controllerStateSchema = new mongoose.Schema(
  {
    di: { type: [Boolean], default: undefined },
    do: { type: [Boolean], default: undefined },
    aiV: { type: [Number], default: undefined },
    aoV: { type: [Number], default: undefined },
    uptimeS: { type: Number },
  },
  { _id: false }
);

const controllerIoSchema = new mongoose.Schema(
  {
    di: { type: Number, min: 0, max: 64, required: true },
    do: { type: Number, min: 0, max: 64, required: true },
    ai: { type: Number, min: 0, max: 64, required: true },
    ao: { type: Number, min: 0, max: 64, required: true },
  },
  { _id: false }
);

const diChannelSchema = new mongoose.Schema(
  {
    tag: { type: String, trim: true, maxlength: CHANNEL_TAG_MAX },
    onText: { type: String, trim: true, maxlength: CHANNEL_STATE_TEXT_MAX },
    offText: { type: String, trim: true, maxlength: CHANNEL_STATE_TEXT_MAX },
    alarmOnState: { type: String, enum: DI_ALARM_STATES },
    alarmSeverity: { type: String, enum: DI_ALARM_SEVERITIES },
    alarmMessage: { type: String, trim: true, maxlength: CHANNEL_ALARM_MESSAGE_MAX },
  },
  { _id: false }
);

const doChannelSchema = new mongoose.Schema(
  {
    tag: { type: String, trim: true, maxlength: CHANNEL_TAG_MAX },
    feedbackDi: { type: Number, min: 1, max: 64 },
  },
  { _id: false }
);

const aiChannelSchema = new mongoose.Schema(
  {
    tag: { type: String, trim: true, maxlength: CHANNEL_TAG_MAX },
    unit: { type: String, trim: true, maxlength: CHANNEL_UNIT_MAX },
    inMin: { type: Number },
    inMax: { type: Number },
    outMin: { type: Number },
    outMax: { type: Number },
    decimals: { type: Number, min: 0, max: 4 },
    alarmsEnabled: { type: Boolean },
    lowLow: { type: Number },
    low: { type: Number },
    high: { type: Number },
    highHigh: { type: Number },
    deadband: { type: Number, min: 0 },
  },
  { _id: false }
);

const interlockConditionSchema = new mongoose.Schema(
  {
    source: { type: String, enum: INTERLOCK_SOURCES, required: true },
    channel: { type: String, match: /^(DI|AI)([1-9]|[1-5][0-9]|6[0-4])$/ },
    state: { type: String, enum: ['HIGH', 'LOW'] },
    operator: { type: String, enum: AI_OPERATORS },
    value: { type: Number },
  },
  { _id: false }
);

const interlockSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, maxlength: 64 },
    target: { type: String, enum: INTERLOCK_TARGETS, required: true },
    action: { type: String, enum: INTERLOCK_ACTIONS, required: true },
    type: { type: String, enum: INTERLOCK_TYPES, default: 'INTERLOCK' },
    condition: { type: interlockConditionSchema, required: true },
    reason: { type: String, trim: true, required: true, maxlength: INTERLOCK_REASON_MAX },
    enabled: { type: Boolean, default: true },
  },
  { _id: false }
);

const controllerChannelsSchema = new mongoose.Schema(
  {
    di: { type: [diChannelSchema], default: undefined },
    do: { type: [doChannelSchema], default: undefined },
    ai: { type: [aiChannelSchema], default: undefined },
  },
  { _id: false }
);

const controllerRegistrationSchema = new mongoose.Schema<IControllerRegistration>(
  {
    communicationType: { type: String, enum: ['4G', 'GSM'], required: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project' },
    plantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Plant' },
    siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'Site' },
    project: { type: String, trim: true, maxlength: 80 },   // optional: a controller may have no project
    plantName: { type: String, trim: true, maxlength: 80 },
    siteName: { type: String, trim: true, required: true, maxlength: 120 },
    simNumber: { type: String, trim: true, maxlength: 20 },
    simProvider: { type: String, trim: true, maxlength: 60 },
    hardwareVersion: { type: String, trim: true, maxlength: 32 },
    firmwareVersion: { type: String, trim: true, maxlength: 32 },
    installationNotes: { type: String, trim: true, maxlength: 1000 },
    registeredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    registeredAt: { type: Date, required: true },
  },
  { _id: false }
);

const controllerPresenceSchema = new mongoose.Schema(
  {
    state: { type: String, enum: STORED_PRESENCE_STATES },
    lastConnectedAt: { type: Date },
    lastDisconnectedAt: { type: Date },
    lastDisconnectReason: { type: String, enum: DISCONNECT_REASONS },
    lastAuthFailureAt: { type: Date },
    lastAuthFailureReason: { type: String, enum: AUTH_FAILURE_REASONS },
    authFailureCount: { type: Number, min: 0 },
    connectCount: { type: Number, min: 0 },
    takeoverCount: { type: Number, min: 0 },
    lastTakeoverAt: { type: Date },
    flapping: { type: Boolean },
    flappingSince: { type: Date },
  },
  { _id: false }
);

const controllerSchema = new mongoose.Schema<INetworkDeviceController>(
  {
    controllerId: { type: String, required: true, immutable: true },
    model: { type: String, enum: CONTROLLER_MODELS, required: true, immutable: true },
    assetId: { type: String, trim: true, uppercase: true, maxlength: 40 },
    io: { type: controllerIoSchema },
    registration: { type: controllerRegistrationSchema },
    channels: { type: controllerChannelsSchema },
    interlocks: { type: [interlockSchema], default: undefined },
    mqttPasswordHash: { type: String, select: false },
    credentialsIssuedAt: { type: Date },
    credentialsRotatedAt: { type: Date },
    firmwareVersion: { type: String, trim: true, maxlength: 32 },
    protocolVersion: { type: Number, min: 1, max: 9 },
    lastTelemetryAt: { type: Date },
    lastUptimeS: { type: Number },
    lastRebootDetectedAt: { type: Date },
    state: { type: controllerStateSchema },
    rejectedTelemetryCount: { type: Number, default: 0 },
    lastRejectReason: { type: String, maxlength: 120 },
    lastRejectedAt: { type: Date },
    presence: { type: controllerPresenceSchema },
    // Fleet commissioning
    boardProfileId: { type: mongoose.Schema.Types.ObjectId, ref: 'BoardProfile' },
    hardwareRevision: { type: String, trim: true, maxlength: 24 },
    expectedPinoutHash: { type: String, match: /^[0-9a-f]{64}$/ },
    macAddress: { type: String, match: /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/ },
    simIccid: { type: String, match: /^\d{18,22}$/ },
    apn: { type: String, trim: true, maxlength: 63 },
    provisioningStatus: { type: String, enum: PROVISIONING_STATUSES },
    provisioningArmedUntil: { type: Date, default: undefined },
    provisionedAt: { type: Date },
    bootstrapCount: { type: Number, min: 0 },
    recoveryRequestedAt: { type: Date, default: undefined },
    lastReportedFirmwareVersion: { type: String, trim: true, maxlength: 40 },
    lastReportedPinoutHash: { type: String, maxlength: 64 },
  },
  { _id: false }
);

const networkDeviceSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
      trim: true,
    },
    protocol: {
      type: String,
      enum: ['lorawan', 'wifi', 'bluetooth', 'gsm'],
      required: true,
    },
    status: {
      type: String,
      enum: ['online', 'offline', 'error', 'provisioning'],
      default: 'offline',
    },
    signalStrength: {
      type: Number,
      min: 0,
      max: 100,
    },
    lastSeen: {
      type: Date,
    },
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    tags: {
      type: [String],
      default: [],
    },
    mqttDeviceId: {
      type: String,
      trim: true,
      // e.g. 'my-sensor-01' → publishes to devices/my-sensor-01/data
    },
    lorawan: {
      devEui: { type: String, trim: true },
      appId: { type: String, trim: true },
      activationMode: { type: String, enum: ['OTAA', 'ABP'] },
      deviceClass: { type: String, enum: ['A', 'B', 'C'] },
      appKey: { type: String, trim: true },
      devAddr: { type: String, trim: true },
    },
    wifi: {
      macAddress: { type: String, trim: true },
      ipAddress: { type: String, trim: true },
      ssid: { type: String, trim: true },
      chipset: { type: String, trim: true },
      firmwareVersion: { type: String, trim: true },
    },
    bluetooth: {
      macAddress: { type: String, trim: true },
      protocol: { type: String, enum: ['BLE', 'Classic'] },
      manufacturer: { type: String, trim: true },
      firmwareVersion: { type: String, trim: true },
      batteryLevel: { type: Number, min: 0, max: 100 },
      rssi: { type: Number },
    },
    gsm: {
      imei: { type: String, trim: true },
      iccid: { type: String, trim: true },
      apn: { type: String, trim: true },
      networkType: { type: String, enum: ['2G', '3G', '4G', 'LTE'] },
      location: {
        lat: { type: Number },
        lng: { type: Number },
        altitude: { type: Number },
      },
    },
    // Only provisioned 4G controllers have this section (default undefined, so ordinary
    // devices never get an empty object).
    controller: { type: controllerSchema, default: undefined },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: any) => {
        if (ret.controller) delete ret.controller.mqttPasswordHash;
        return ret;
      },
    },
  }
);

// Indexes
networkDeviceSchema.index({ owner: 1 });
networkDeviceSchema.index({ owner: 1, protocol: 1 });
networkDeviceSchema.index({ 'lorawan.devEui': 1 }, { sparse: true });
networkDeviceSchema.index({ 'gsm.imei': 1 }, { sparse: true });
// Unique controller identity. Partial: existing devices (no controller section) are unaffected.
networkDeviceSchema.index(
  { 'controller.controllerId': 1 },
  { unique: true, partialFilterExpression: { 'controller.controllerId': { $type: 'string' } } }
);
// Registered controllers: unique human asset ID, and unique IMEI among registered controllers.
// Partial filters keep legacy devices and pre-registration controllers out of both indexes. The
// API also checks both up front, so users get a clear 409 rather than a raw duplicate-key error.
networkDeviceSchema.index(
  { 'controller.assetId': 1 },
  { unique: true, partialFilterExpression: { 'controller.assetId': { $type: 'string' } } }
);
// Fleet commissioning: unique ESP32 MAC among controllers; profile references (delete guard).
networkDeviceSchema.index(
  { 'controller.macAddress': 1 },
  { unique: true, partialFilterExpression: { 'controller.macAddress': { $type: 'string' } } }
);
networkDeviceSchema.index({ 'controller.boardProfileId': 1 }, { sparse: true });
networkDeviceSchema.index({ 'controller.simIccid': 1 }, { sparse: true });
// Hierarchy filters and delete protection (Phase 2B). Sparse: unlinked controllers are not indexed.
networkDeviceSchema.index({ 'controller.registration.projectId': 1 }, { sparse: true });
networkDeviceSchema.index({ 'controller.registration.plantId': 1 }, { sparse: true });
networkDeviceSchema.index({ 'controller.registration.siteId': 1 }, { sparse: true });
networkDeviceSchema.index(
  { 'gsm.imei': 1, protocol: 1 },
  { unique: true, partialFilterExpression: { 'controller.assetId': { $type: 'string' }, 'gsm.imei': { $type: 'string' } } }
);

export const NetworkDevice = mongoose.model<INetworkDevice>('NetworkDevice', networkDeviceSchema);
