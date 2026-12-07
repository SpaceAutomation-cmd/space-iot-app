/**
 * /api/provisioning-tokens — scoped provisioning batch tokens (Fleet commissioning).
 *
 * super_admin / admin / engineer only (route-level). A token is shown ONCE at creation; only its
 * SHA-256 is stored. Mandatory expiry (5 min – 7 days), max uses (1–1000), optional scope to a
 * project / plant / site (must be inside the creator's hierarchy scope) and board profile.
 * Admins see and revoke every token; engineers their own. Create and revoke are audited.
 */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { ProvisioningToken } from '../models/ProvisioningToken';
import { BoardProfile } from '../models/BoardProfile';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { Project } from '../models/Project';
import { canSeeProject, seesAllProjects } from '../services/hierarchyScope';
import { TOKEN_MAX_TTL_MS, TOKEN_MAX_USES, TOKEN_MIN_TTL_MS, generateProvisioningToken } from '../services/provisioning';
import { logActivity } from '../utils/logActivity';

const id = (label: string) => z.string().refine((v) => mongoose.isValidObjectId(v), `${label} must be an id`);
const createSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(80),
  expiresAt: z.string().max(40),
  maxUses: z.number().int().min(1).max(TOKEN_MAX_USES),
  projectId: id('projectId').optional(),
  plantId: id('plantId').optional(),
  siteId: id('siteId').optional(),
  boardProfileId: id('boardProfileId').optional(),
}).strict();

const bad = (res: Response, message: string, code = 'VALIDATION_ERROR', status = 400) => res.status(status).json({ error: message, message, code });

export function tokenState(t: any, now = Date.now()): 'active' | 'revoked' | 'expired' | 'exhausted' {
  if (t.revokedAt) return 'revoked';
  if (new Date(t.expiresAt).getTime() <= now) return 'expired';
  if ((t.remainingUses ?? 0) <= 0) return 'exhausted';
  return 'active';
}

const names = async (t: any) => {
  const n = async (model: any, v: unknown) => (v ? ((await model.findById(v)) as any)?.name ?? null : null);
  const bp: any = t.boardProfileId ? await BoardProfile.findById(t.boardProfileId) : null;
  return {
    project: await n(Project, t.projectId), plant: await n(Plant, t.plantId), site: await n(Site, t.siteId),
    boardProfile: bp ? `${bp.code} ${bp.hardwareRevision}` : null,
  };
};

export const publicToken = async (t: any) => ({
  id: String(t._id), name: t.name, tokenPrefix: t.tokenPrefix, state: tokenState(t),
  expiresAt: new Date(t.expiresAt).toISOString(), maxUses: t.maxUses, usedCount: t.usedCount ?? 0,
  revokedAt: t.revokedAt ? new Date(t.revokedAt).toISOString() : null, lastUsedAt: t.lastUsedAt ? new Date(t.lastUsedAt).toISOString() : null,
  scope: {
    projectId: t.projectId ? String(t.projectId) : null, plantId: t.plantId ? String(t.plantId) : null,
    siteId: t.siteId ? String(t.siteId) : null, boardProfileId: t.boardProfileId ? String(t.boardProfileId) : null,
    names: await names(t),
  },
  createdAt: t.createdAt ? new Date(t.createdAt).toISOString() : null,
});

export async function listProvisioningTokens(req: Request, res: Response) {
  try {
    const filter = seesAllProjects(req.user.role) ? {} : { createdBy: req.user._id };
    const rows = await ProvisioningToken.find(filter).sort({ createdAt: -1 }).limit(200) as any[];
    res.json({ tokens: await Promise.all(rows.map(publicToken)) });
  } catch (error) {
    console.error('listProvisioningTokens error:', error);
    res.status(500).json({ error: 'Failed to list tokens' });
  }
}

export async function createProvisioningToken(req: Request, res: Response) {
  try {
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) { const i = parsed.error.issues[0]; return bad(res, i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request'); }
    const b = parsed.data;
    const expiresAt = new Date(b.expiresAt);
    const ttl = expiresAt.getTime() - Date.now();
    if (Number.isNaN(expiresAt.getTime())) return bad(res, 'expiresAt must be a date');
    if (ttl < TOKEN_MIN_TTL_MS || ttl > TOKEN_MAX_TTL_MS) return bad(res, 'Tokens must expire between 5 minutes and 7 days from now.');

    // Scope: the lowest level given defines the levels above it; everything must be in the caller's scope.
    let projectId = b.projectId ?? null;
    let plantId = b.plantId ?? null;
    if (b.siteId) {
      const site: any = await Site.findById(b.siteId);
      if (!site || (plantId && String(site.plantId) !== plantId) || (projectId && String(site.projectId) !== projectId)) return bad(res, 'Unknown site for this scope', 'UNKNOWN_SITE');
      plantId = String(site.plantId); projectId = String(site.projectId);
    }
    if (plantId) {
      const plant: any = await Plant.findById(plantId);
      if (!plant || (projectId && String(plant.projectId) !== projectId)) return bad(res, 'Unknown plant for this scope', 'UNKNOWN_PLANT');
      projectId = String(plant.projectId);
    }
    if (projectId && !(await Project.findById(projectId) && await canSeeProject(req.user, projectId))) return bad(res, 'Unknown project', 'UNKNOWN_PROJECT');
    if (!projectId && !seesAllProjects(req.user.role)) {
      return bad(res, 'Engineers must scope a token to a project (administrators may create fleet-wide tokens).', 'SCOPE_REQUIRED', 403);
    }
    if (b.boardProfileId) {
      const bp: any = await BoardProfile.findById(b.boardProfileId);
      if (!bp || bp.status !== 'active') return bad(res, 'Unknown or archived board profile', 'UNKNOWN_BOARD_PROFILE');
    }

    const { raw, hash, prefix } = generateProvisioningToken();
    const t: any = await ProvisioningToken.create({
      name: b.name, tokenHash: hash, tokenPrefix: prefix, expiresAt, maxUses: b.maxUses, usedCount: 0, remainingUses: b.maxUses,
      ...(projectId ? { projectId } : {}), ...(plantId ? { plantId } : {}), ...(b.siteId ? { siteId: b.siteId } : {}),
      ...(b.boardProfileId ? { boardProfileId: b.boardProfileId } : {}), createdBy: req.user._id,
    });
    const view = await publicToken(t);
    void logActivity(req.user, 'PROVISIONING_TOKEN_CREATED', 'provisioning', t.name, String(t._id), {
      tokenPrefix: prefix, expiresAt: view.expiresAt, maxUses: t.maxUses, scope: view.scope.names,
    }, { after: { name: t.name, expiresAt: view.expiresAt, maxUses: t.maxUses, ...view.scope } });
    res.set('Cache-Control', 'no-store');
    res.status(201).json({ token: view, secret: raw, shownOnce: true });
  } catch (error) {
    console.error('createProvisioningToken error:', error);
    res.status(500).json({ error: 'Failed to create token' });
  }
}

export async function revokeProvisioningToken(req: Request, res: Response) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'Token not found', code: 'NOT_FOUND' });
    const filter: Record<string, unknown> = { _id: req.params.id, ...(seesAllProjects(req.user.role) ? {} : { createdBy: req.user._id }) };
    const t: any = await ProvisioningToken.findOne(filter);
    if (!t) return res.status(404).json({ error: 'Token not found', code: 'NOT_FOUND' });
    if (!t.revokedAt) {
      await ProvisioningToken.updateOne({ _id: t._id }, { $set: { revokedAt: new Date(), revokedBy: req.user._id, remainingUses: 0 } });
      void logActivity(req.user, 'PROVISIONING_TOKEN_REVOKED', 'provisioning', t.name, String(t._id), { tokenPrefix: t.tokenPrefix, usedCount: t.usedCount },
        { before: { state: tokenState(t) }, after: { state: 'revoked' } });
    }
    res.json({ token: await publicToken(await ProvisioningToken.findById(t._id)) });
  } catch (error) {
    console.error('revokeProvisioningToken error:', error);
    res.status(500).json({ error: 'Failed to revoke token' });
  }
}
