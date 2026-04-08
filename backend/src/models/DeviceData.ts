import mongoose from 'mongoose';

export interface IDeviceData extends mongoose.Document {
  deviceId: mongoose.Types.ObjectId;
  timestamp: Date;
  pressure: number;
  relays: boolean[];
  inputs: boolean[];
  setpoint: number;
  rssi: number;
}

const deviceDataSchema = new mongoose.Schema({
  deviceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Device',
    required: true,
  },
  timestamp: {
    type: Date,
    default: Date.now,
    required: true,
  },
  pressure: { type: Number, default: 0 },
  relays:   { type: [Boolean], default: [] },
  inputs:   { type: [Boolean], default: [] },
  setpoint: { type: Number,  default: 0 },
  rssi:     { type: Number,  default: 0 },
});

// Compound index for fast range queries per device
deviceDataSchema.index({ deviceId: 1, timestamp: -1 });

export const DeviceData = mongoose.model<IDeviceData>('DeviceData', deviceDataSchema);
