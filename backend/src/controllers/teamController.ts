import { Request, Response } from 'express';
import { Team } from '../models/Team';
import { User } from '../models/User';
import { logActivity } from '../utils/logActivity';
import { equalsText } from '../utils/queryParams';

const MAX_TEAM_NAME_LENGTH = 100;

/** A submitted team name, trimmed; undefined when it is not a non-empty string. */
const teamName = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, MAX_TEAM_NAME_LENGTH) : undefined;

// ── GET /api/teams ──────────────────────────────────────────────────────────
// SEC-06: admins see every team with member details; everyone else sees only
// the teams they belong to, with a minimal shape (no member e-mail/phone/role).

const TEAM_ADMIN_ROLES = new Set(['admin', 'super_admin']);
const isTeamAdmin = (req: Request): boolean => TEAM_ADMIN_ROLES.has(String(req.user?.role));
const MINIMAL_TEAM_FIELDS = 'name description color icon members createdAt updatedAt';

export const getTeams = async (req: Request, res: Response) => {
  try {
    if (isTeamAdmin(req)) {
      const teams = await Team.find()
        .populate('members', 'name email role isActive avatar')
        .populate('createdBy', 'name email')
        .sort({ createdAt: -1 });
      return res.json({ success: true, teams });
    }

    const teams = await Team.find({ members: req.user?._id })
      .select(MINIMAL_TEAM_FIELDS)
      .populate('members', 'name avatar')
      .sort({ createdAt: -1 });
    res.json({ success: true, teams });
  } catch {
    res.status(500).json({ error: 'Failed to fetch teams' });
  }
};

// ── GET /api/teams/:id ──────────────────────────────────────────────────────

export const getTeam = async (req: Request, res: Response) => {
  try {
    if (isTeamAdmin(req)) {
      const team = await Team.findById(req.params.id)
        .populate('members', 'name email role isActive avatar phone department')
        .populate('createdBy', 'name email');
      if (!team) return res.status(404).json({ error: 'Team not found' });
      return res.json({ success: true, team });
    }

    // A team the caller is not in looks the same as one that does not exist.
    const team = await Team.findOne({ _id: req.params.id, members: req.user?._id })
      .select(MINIMAL_TEAM_FIELDS)
      .populate('members', 'name avatar');
    if (!team) return res.status(404).json({ error: 'Team not found' });
    res.json({ success: true, team });
  } catch {
    res.status(500).json({ error: 'Failed to fetch team' });
  }
};

// ── POST /api/teams ─────────────────────────────────────────────────────────

export const createTeam = async (req: Request, res: Response) => {
  try {
    const { description, color, icon, members } = req.body;
    const name = teamName(req.body?.name);

    if (!name) return res.status(400).json({ error: 'Team name is required' });

    // Case-insensitive exact match on the escaped name ("Crew (" is not an invalid pattern).
    const existing = await Team.findOne({ name: equalsText(name) });
    if (existing) return res.status(409).json({ error: 'A team with this name already exists' });

    // Validate members exist
    const memberIds: string[] = Array.isArray(members) ? members : [];

    const team = await Team.create({
      name,
      description: description?.trim(),
      color: color || '#6366f1',
      icon: icon?.trim(),
      members: memberIds,
      createdBy: req.user._id,
    });

    await team.populate('members', 'name email role');
    await logActivity(req.user, 'CREATE_TEAM', 'teams', team.name, team._id.toString(), { memberCount: memberIds.length });

    res.status(201).json({ success: true, team });
  } catch (error) {
    res.status(500).json({ error: 'Failed to create team' });
  }
};

// ── PATCH /api/teams/:id ────────────────────────────────────────────────────

export const updateTeam = async (req: Request, res: Response) => {
  try {
    const team = await Team.findById(req.params.id);
    if (!team) return res.status(404).json({ error: 'Team not found' });

    const { description, color, icon } = req.body;
    if (req.body?.name !== undefined) {
      const name = teamName(req.body.name);
      if (!name) return res.status(400).json({ error: 'Team name must be non-empty text' });
      if (name.toLowerCase() !== String(team.name).toLowerCase()) {
        const clash = await Team.findOne({ name: equalsText(name), _id: { $ne: team._id } });
        if (clash) return res.status(409).json({ error: 'A team with this name already exists' });
      }
      team.name = name;
    }
    if (description !== undefined) team.description = description?.trim();
    if (color) team.color = color;
    if (icon !== undefined) team.icon = icon?.trim();

    await team.save();
    await logActivity(req.user, 'UPDATE_TEAM', 'teams', team.name, team._id.toString());

    res.json({ success: true, team });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update team' });
  }
};

// ── POST /api/teams/:id/members ─────────────────────────────────────────────

export const addTeamMember = async (req: Request, res: Response) => {
  try {
    const { userId } = req.body;
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const [team, user] = await Promise.all([
      Team.findById(req.params.id),
      User.findById(userId),
    ]);

    if (!team) return res.status(404).json({ error: 'Team not found' });
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (!team.members.map(String).includes(userId)) {
      team.members.push(user._id as any);
      await team.save();
    }

    await team.populate('members', 'name email role isActive');
    await logActivity(req.user, 'ADD_TEAM_MEMBER', 'teams', team.name, team._id.toString(), { addedUser: user.name });

    res.json({ success: true, team });
  } catch (error) {
    res.status(500).json({ error: 'Failed to add member' });
  }
};

// ── DELETE /api/teams/:id/members/:userId ───────────────────────────────────

export const removeTeamMember = async (req: Request, res: Response) => {
  try {
    const team = await Team.findById(req.params.id);
    if (!team) return res.status(404).json({ error: 'Team not found' });

    const user = await User.findById(req.params.userId);
    team.members = team.members.filter(m => m.toString() !== req.params.userId) as any;
    await team.save();

    await team.populate('members', 'name email role isActive');
    await logActivity(req.user, 'REMOVE_TEAM_MEMBER', 'teams', team.name, team._id.toString(), { removedUser: user?.name });

    res.json({ success: true, team });
  } catch (error) {
    res.status(500).json({ error: 'Failed to remove member' });
  }
};

// ── DELETE /api/teams/:id ───────────────────────────────────────────────────

export const deleteTeam = async (req: Request, res: Response) => {
  try {
    const team = await Team.findById(req.params.id);
    if (!team) return res.status(404).json({ error: 'Team not found' });

    await Team.deleteOne({ _id: team._id });
    await logActivity(req.user, 'DELETE_TEAM', 'teams', team.name, team._id.toString());

    res.json({ success: true, message: `Team "${team.name}" deleted` });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete team' });
  }
};
