import mongoose from 'mongoose';

export interface IDevice extends mongoose.Document {
  name: string;
  type: string;
  status: 'online' | 'offline';
  owner?: mongoose.Types.ObjectId;
  mqttTopic: string;
  lastSeen: Date;
  lastData: {
    timestamp: Date;
    value: number;
  };
  settings: {
    [key: string]: any;
  };
  // SCADA / ESP32 fields
  macAddress?: string;
  apiKey?: string;
  firmwareVersion?: string;
  ipAddress?: string;
  relayCount?: number;
  inputCount?: number;
  relayLabels?: string[];
  inputLabels?: string[];
  createdAt: Date;
  updatedAt: Date;
}

const deviceSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  type: {
    type: String,
    required: true,
    enum: ['switch', 'slider', 'sensor', 'chart']
  },
  status: {
    type: String,
    enum: ['online', 'offline'],
    default: 'offline'
  },
  // Optional: a device that registered without a pair code is unowned until claimed with
  // POST /api/devices/claim. Owner-scoped queries never match unowned devices.
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  mqttTopic: {
    type: String,
    required: true,
    unique: true
  },
  lastSeen: {
    type: Date,
    default: Date.now
  },
  lastData: {
    timestamp: {
      type: Date,
      default: Date.now
    },
    value: {
      type: Number,
      default: 0
    }
  },
  settings: {
    type: mongoose.Schema.Types.Mixed,
    default: {
      temperature: 0,
      humidity: 0,
      value: 0
    }
  },
  // SCADA / ESP32 fields
  macAddress:      { type: String, unique: true, sparse: true },
  // "sha256:<hex>" (M4) — or, for devices provisioned earlier, the legacy plaintext key, which is
  // upgraded to the hash on its next successful authentication (utils/apiKeys.ts).
  apiKey:          { type: String, select: false },
  firmwareVersion: { type: String },
  ipAddress:       { type: String },
  relayCount:      { type: Number, default: 8 },
  inputCount:      { type: Number, default: 7 },
  relayLabels:     { type: [String], default: [] },
  inputLabels:     { type: [String], default: [] },
}, {
  timestamps: true
});

// Index for faster queries
deviceSchema.index({ owner: 1 });
// mqttTopic: unique index is declared on the field (duplicate .index() removed, DB-03).
// Offline sweep (services/deviceOfflineSweep.ts): online devices by last contact.
deviceSchema.index({ status: 1, lastSeen: 1 });

export const Device = mongoose.model<IDevice>('Device', deviceSchema); 