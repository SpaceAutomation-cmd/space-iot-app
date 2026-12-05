import mongoose from 'mongoose';
import { HIERARCHY_STATUSES, HierarchyStatus } from './hierarchyStatus';

/**
 * Top of the asset hierarchy (Phase 2B): Project → Plant → Site → 4G controller.
 * `nameKey` (lower-cased name) keeps names unique case-insensitively, so a project can never be
 * confused with another one or with the legacy free-text `registration.project` label.
 */
export interface IProject extends mongoose.Document {
  code: string;
  name: string;
  nameKey: string;
  organization?: string;
  description?: string;
  status: HierarchyStatus;
  owner: mongoose.Types.ObjectId;     // creator; part of the read scope for non-admin roles
  createdAt: Date;
  updatedAt: Date;
}

const projectSchema = new mongoose.Schema<IProject>(
  {
    code: { type: String, required: true, trim: true, uppercase: true, maxlength: 24 },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    nameKey: { type: String, required: true, maxlength: 80 },
    organization: { type: String, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 500 },
    status: { type: String, enum: HIERARCHY_STATUSES, default: 'active' },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);

projectSchema.index({ code: 1 }, { unique: true });
projectSchema.index({ nameKey: 1 }, { unique: true });
projectSchema.index({ owner: 1 });

export const Project = mongoose.model<IProject>('Project', projectSchema);
