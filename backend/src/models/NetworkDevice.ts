import mongoose from 'mongoose';
import { CONTROLLER_MODELS, ControllerModel, ControllerIoConfig } from '../services/controllerProtocol';

/** Registration metadata entered by an authorized user (D3.1). Declared, not reported. */
export interface IControllerRegistration {
  communicationType: '4G' | 'GSM';
  project: string;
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
  mqttPasswordHash?: string;            // select:false; absent in AWS (certificate) mode
  credentialsIssuedAt?: Date;           // absent until credentials are issued (registration issues none)
  credentialsRotatedAt?: Date;
  firmwareVersion?: string;             // only when the firmware reports it
  lastTelemetryAt?: Date;
  lastUptimeS?: number;
  lastRebootDetectedAt?: Date;
  state?: { di: boolean[]; do: boolean[]; aiV: number[]; aoV: number[]; uptimeS: number };
  rejectedTelemetryCount: number;
  lastRejectReason?: string;
  lastRejectedAt?: Date;
}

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

const controllerRegistrationSchema = new mongoose.Schema<IControllerRegistration>(
  {
    communicationType: { type: String, enum: ['4G', 'GSM'], required: true },
    project: { type: String, trim: true, required: true, maxlength: 80 },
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

const controllerSchema = new mongoose.Schema<INetworkDeviceController>(
  {
    controllerId: { type: String, required: true, immutable: true },
    model: { type: String, enum: CONTROLLER_MODELS, required: true, immutable: true },
    assetId: { type: String, trim: true, uppercase: true, maxlength: 40 },
    io: { type: controllerIoSchema },
    registration: { type: controllerRegistrationSchema },
    mqttPasswordHash: { type: String, select: false },
    credentialsIssuedAt: { type: Date },
    credentialsRotatedAt: { type: Date },
    firmwareVersion: { type: String, trim: true, maxlength: 32 },
    lastTelemetryAt: { type: Date },
    lastUptimeS: { type: Number },
    lastRebootDetectedAt: { type: Date },
    state: { type: controllerStateSchema },
    rejectedTelemetryCount: { type: Number, default: 0 },
    lastRejectReason: { type: String, maxlength: 120 },
    lastRejectedAt: { type: Date },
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
networkDeviceSchema.index(
  { 'gsm.imei': 1, protocol: 1 },
  { unique: true, partialFilterExpression: { 'controller.assetId': { $type: 'string' }, 'gsm.imei': { $type: 'string' } } }
);

export const NetworkDevice = mongoose.model<INetworkDevice>('NetworkDevice', networkDeviceSchema);
