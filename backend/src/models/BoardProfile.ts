import mongoose from 'mongoose';
import type { BoardPins } from '../services/boardProfiles';

/**
 * One hardware revision of a controller PCB (Fleet commissioning). `code` + `hardwareRevision`
 * are immutable and unique; `pins` are immutable once any controller references the profile
 * (create a new revision with POST /api/board-profiles/:id/clone). `pinoutHash` is always
 * computed by the server from `pins` (services/boardProfiles.ts).
 */
export interface IBoardProfile extends mongoose.Document {
  code: string;
  hardwareRevision: string;
  name: string;
  mcu: 'ESP32';
  modem: 'EC200U-CN';
  description?: string;
  status: 'active' | 'archived';
  isDefault: boolean;
  pinoutHash: string;
  pins: BoardPins;
  clonedFrom?: mongoose.Types.ObjectId;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const gpio = { type: Number, min: 0, max: 39, required: true };
const diPin = new mongoose.Schema({ channel: { type: String, required: true }, gpio, activeLow: Boolean, pullup: Boolean, pulldown: Boolean }, { _id: false });
const doPin = new mongoose.Schema({ channel: { type: String, required: true }, gpio, activeLow: Boolean }, { _id: false });
const anPin = new mongoose.Schema({ channel: { type: String, required: true }, gpio }, { _id: false });

const boardProfileSchema = new mongoose.Schema<IBoardProfile>(
  {
    code: { type: String, required: true, trim: true, uppercase: true, maxlength: 40, immutable: true },
    hardwareRevision: { type: String, required: true, trim: true, maxlength: 24, immutable: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    mcu: { type: String, enum: ['ESP32'], default: 'ESP32' },
    modem: { type: String, enum: ['EC200U-CN'], default: 'EC200U-CN' },
    description: { type: String, trim: true, maxlength: 500 },
    status: { type: String, enum: ['active', 'archived'], default: 'active' },
    isDefault: { type: Boolean, default: false },
    pinoutHash: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
    pins: {
      di: { type: [diPin], default: [] },
      do: { type: [doPin], default: [] },
      ai: { type: [anPin], default: [] },
      ao: { type: [anPin], default: [] },
      modem: {
        rxGpio: gpio, txGpio: gpio,
        pwrKeyGpio: { type: Number, min: 0, max: 39 },
        statusGpio: { type: Number, min: 0, max: 39 },
      },
    },
    clonedFrom: { type: mongoose.Schema.Types.ObjectId, ref: 'BoardProfile' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

boardProfileSchema.index({ code: 1, hardwareRevision: 1 }, { unique: true });
boardProfileSchema.index({ status: 1 });

export const BoardProfile = mongoose.model<IBoardProfile>('BoardProfile', boardProfileSchema);
