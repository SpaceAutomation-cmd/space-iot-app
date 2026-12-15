import mongoose from 'mongoose';

/**
 * Ground Monitoring site registry: which customer (User) owns which GLT500T site on the private
 * Ground Monitoring broker. One document per site topic ({prefix}/{siteId}).
 *
 * Isolation (services/groundSiteAccess.ts): admin / super_admin see every site; every other user
 * sees live data, status, ACKs and reports only for the sites they own (`owner`) or were granted
 * (`allowedUsers`), and may send calibration commands (role permitting) only to those sites.
 * Registry managed through /api/ground-monitoring/sites (engineer / admin / super_admin, audited);
 * who may view a site is managed only from the Admin Panel (/api/admin/ground-sites, admin /
 * super_admin, audited). `allowedUsers` grants view access only: editing and deleting a site stay
 * with its owner (engineer) and administrators.
 *
 * Allowlist: with GROUND_REQUIRE_REGISTERED_SITES=true (the production default) the backend drops
 * every message from a site topic that is not registered here or is `enabled: false`.
 *
 * `projectId` / `plantId` / `hierarchySiteId` optionally link the site to the Project → Plant →
 * Site hierarchy (informational; ownership decides access).
 *
 * `coordinates` (optional, WGS-84 decimal degrees) places the well on the GIS Command Area Map;
 * both values or neither (validateGroundCoordinates). Never inferred from anything else.
 */
export interface GroundCoordinates { latitude: number; longitude: number }

/**
 * Coordinates from a request body. null / undefined / {} (both values absent) = clear. Otherwise
 * both latitude (-90..90) and longitude (-180..180) must be finite numbers.
 */
export function validateGroundCoordinates(raw: unknown): { ok: true; value: GroundCoordinates | null } | { ok: false; message: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'coordinates must be { latitude, longitude } or null' };
  const extra = Object.keys(raw).filter((k) => k !== 'latitude' && k !== 'longitude');
  if (extra.length) return { ok: false, message: `coordinates: unexpected field(s) ${extra.join(', ')}` };
  const { latitude, longitude } = raw as Record<string, unknown>;
  const absent = (v: unknown) => v === undefined || v === null;
  if (absent(latitude) && absent(longitude)) return { ok: true, value: null };
  if (absent(latitude) || absent(longitude)) return { ok: false, message: 'coordinates: latitude and longitude are required together' };
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    return { ok: false, message: 'coordinates.latitude must be a number from -90 to 90' };
  }
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return { ok: false, message: 'coordinates.longitude must be a number from -180 to 180' };
  }
  return { ok: true, value: { latitude, longitude } };
}

export interface IGroundSite {
  siteTopic: string;
  siteId: string;
  owner: mongoose.Types.ObjectId;
  /** Users who may also view the site (view only; owner and admins excepted). */
  allowedUsers: mongoose.Types.ObjectId[];
  displayName?: string;
  enabled: boolean;
  projectId?: mongoose.Types.ObjectId | null;
  plantId?: mongoose.Types.ObjectId | null;
  hierarchySiteId?: mongoose.Types.ObjectId | null;
  coordinates?: GroundCoordinates;
  createdBy?: mongoose.Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
}

const groundSiteSchema = new mongoose.Schema<IGroundSite>(
  {
    siteTopic: { type: String, required: true, trim: true, maxlength: 200, immutable: true },
    siteId: { type: String, required: true, trim: true, maxlength: 64, immutable: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    allowedUsers: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], default: [], index: true },
    displayName: { type: String, trim: true, maxlength: 120 },
    enabled: { type: Boolean, default: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
    plantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Plant', default: null },
    hierarchySiteId: { type: mongoose.Schema.Types.ObjectId, ref: 'Site', default: null },
    coordinates: {
      type: new mongoose.Schema(
        { latitude: { type: Number, min: -90, max: 90, required: true }, longitude: { type: Number, min: -180, max: 180, required: true } },
        { _id: false },
      ),
      default: undefined,
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

groundSiteSchema.index({ siteTopic: 1 }, { unique: true });

export const GroundSite = mongoose.model<IGroundSite>('GroundSite', groundSiteSchema);
