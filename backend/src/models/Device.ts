import mongoose from 'mongoose';

/**
 * Normalised MQTT topic key (audit M-05): the last segment of `mqttTopic`, lower-cased. The MQTT
 * router looks a device up by `{ mqttTopicKey: segment.toLowerCase() }` (an index hit) instead of
 * a case-insensitive suffix regex, which scanned the whole collection on every message.
 */
export function mqttTopicKeyOf(topic: unknown): string | undefined {
  if (typeof topic !== 'string') return undefined;
  const last = topic.trim().split('/').pop();
  return last ? last.toLowerCase() : undefined;
}

export interface IDevice extends mongoose.Document {
  name: string;
  type: string;
  status: 'online' | 'offline';
  owner?: mongoose.Types.ObjectId;
  mqttTopic: string;
  /** mqttTopicKeyOf(mqttTopic), kept in step by the hooks below. */
  mqttTopicKey?: string;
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
  // Not unique: legacy free-form topics may share a last segment (the router then takes the first).
  mqttTopicKey: {
    type: String,
    index: true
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

// Keep mqttTopicKey in step with mqttTopic on save and on update queries that set the topic.
deviceSchema.pre('validate', function () {
  this.set('mqttTopicKey', mqttTopicKeyOf(this.get('mqttTopic')));
});
/** Query middleware body (exported for tests): add mqttTopicKey when an update sets mqttTopic. */
export function syncTopicKeyOnUpdate(query: { getUpdate(): unknown; setUpdate(u: any): void }): void {
  const update = query.getUpdate() as Record<string, any> | null;
  if (!update || Array.isArray(update)) return;
  const topic = update.$set?.mqttTopic ?? update.mqttTopic;
  if (topic === undefined) return;
  update.$set = { ...(update.$set ?? {}), mqttTopicKey: mqttTopicKeyOf(topic) };
  query.setUpdate(update);
}
deviceSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], function () {
  syncTopicKeyOnUpdate(this);
});

export const Device = mongoose.model<IDevice>('Device', deviceSchema); 