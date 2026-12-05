import mongoose from 'mongoose';
import { HIERARCHY_STATUSES, HierarchyStatus } from './hierarchyStatus';

/** A plant (pump house, treatment plant, …) inside a Project. `projectId` is immutable. */
export interface IPlant extends mongoose.Document {
  projectId: mongoose.Types.ObjectId;
  code: string;
  name: string;
  description?: string;
  status: HierarchyStatus;
  createdAt: Date;
  updatedAt: Date;
}

const plantSchema = new mongoose.Schema<IPlant>(
  {
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, immutable: true },
    code: { type: String, required: true, trim: true, uppercase: true, maxlength: 24 },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 500 },
    status: { type: String, enum: HIERARCHY_STATUSES, default: 'active' },
  },
  { timestamps: true },
);

// Codes are unique within a project.
plantSchema.index({ projectId: 1, code: 1 }, { unique: true });

export const Plant = mongoose.model<IPlant>('Plant', plantSchema);
