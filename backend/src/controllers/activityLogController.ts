import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { ActivityLog } from '../models/ActivityLog';
import { containsText, pageParams, queryText } from '../utils/queryParams';

/** A from / to query value as a valid Date, or undefined. */
const queryDate = (value: unknown): Date | undefined => {
  const text = queryText(value, 40);
  const date = text ? new Date(text) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date : undefined;
};

// ── GET /api/activity-logs ──────────────────────────────────────────────────

export const getLogs = async (req: Request, res: Response) => {
  try {
    // Plain strings only (no query objects), escaped regex text, limit clamped (audit P2-8).
    const module = queryText(req.query.module, 40);
    const action = queryText(req.query.action);
    const userId = queryText(req.query.userId, 40);
    const from = queryDate(req.query.from);
    const to = queryDate(req.query.to);
    const { page, limit, skip } = pageParams(req.query, 50);

    if (userId && !mongoose.isValidObjectId(userId)) {
      return res.status(400).json({ error: 'Invalid userId' });
    }

    const filter: any = {};
    if (module) filter.module = module;
    if (action) filter.action = containsText(action);
    if (userId) filter.user = userId;
    if (from || to) {
      filter.timestamp = {};
      if (from) filter.timestamp.$gte = from;
      if (to) filter.timestamp.$lte = to;
    }

    const [logs, total] = await Promise.all([
      ActivityLog.find(filter)
        .sort({ timestamp: -1 })
        .skip(skip)
        .limit(limit),
      ActivityLog.countDocuments(filter),
    ]);

    res.json({
      success: true,
      logs,
      pagination: { total, page, limit, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch activity logs' });
  }
};
