import mongoose from 'mongoose';
import { HIERARCHY_STATUSES, HierarchyStatus } from './hierarchyStatus';

/**
 * A site (installation location) inside a Plant. `projectId` is denormalised from the plant for
 * scoping and is immutable together with `plantId`. Coordinates are WGS-84 decimal degrees
 * (ready for the Phase 3 GIS map); both or neither.
 */
export interface ISite extends mongoose.Document {
  projectId: mongoose.Types.ObjectId;
  plantId: mongoose.Types.ObjectId;
  code: string;
  name: string;
  address?: string;
  coordinates?: { latitude: number; longitude: number };
  status: HierarchyStatus;
  createdAt: Date;
  updatedAt: Date;
}

const siteSchema = new mongoose.Schema<ISite>(
  {
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, immutable: true },
    plantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Plant', required: true, immutable: true },
    code: { type: String, required: true, trim: true, uppercase: true, maxlength: 24 },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    address: { type: String, trim: true, maxlength: 300 },
    coordinates: {
      type: new mongoose.Schema(
        { latitude: { type: Number, min: -90, max: 90, required: true }, longitude: { type: Number, min: -180, max: 180, required: true } },
        { _id: false },
      ),
      default: undefined,
    },
    status: { type: String, enum: HIERARCHY_STATUSES, default: 'active' },
  },
  { timestamps: true },
);

// Codes are unique within a project (across its plants).
siteSchema.index({ projectId: 1, code: 1 }, { unique: true });
siteSchema.index({ plantId: 1 });

export const Site = mongoose.model<ISite>('Site', siteSchema);
