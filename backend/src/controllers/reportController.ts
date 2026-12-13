/**
 * GET /api/reports/controllers/:type — 4G controller report exports (Phase 2C).
 *
 *   :type    telemetry | alarms | health
 *   format   csv | xlsx | pdf | json (json = on-screen preview, first 100 rows, not audited)
 *   filters  projectId (or "none") | plantId | siteId | controllerId, from, to (ISO dates),
 *            utcOffset (minutes east of UTC, for displayed times; default 0)
 *
 * Authentication + owner scope (only the caller's controllers) + hierarchy filters, rate limited
 * (reportLimiter). Every file export is audited as REPORT_EXPORTED (filters, format, row count).
 */
import { Request, Response } from 'express';
import { z } from 'zod';
import { canSeeProject, controllerHierarchyFilter } from '../services/hierarchyScope';
import {
  MAX_PDF_ROWS, MAX_ROWS, RANGE_RULES, REPORT_FORMATS, REPORT_TYPES, ReportFormat, ReportType, buildControllerReport, controllerIdFilter,
} from '../services/reports/controllerReports';
import { formatTime, toCsv, toXlsx, utcOffsetLabel } from '../services/reports/reportTable';
import { toPdf } from '../services/reports/pdfWriter';
import { Project } from '../models/Project';
import { Plant } from '../models/Plant';
import { Site } from '../models/Site';
import { NetworkDevice } from '../models/NetworkDevice';
import { logActivity } from '../utils/logActivity';

const PREVIEW_ROWS = 100;
const CONTENT_TYPES: Record<Exclude<ReportFormat, 'json'>, string> = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
};

const query = z.object({
  format: z.enum(REPORT_FORMATS).default('csv'),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  utcOffset: z.string().regex(/^-?\d{1,3}$/).optional(),
  projectId: z.string().max(40).optional(),
  plantId: z.string().max(40).optional(),
  siteId: z.string().max(40).optional(),
  controllerId: z.string().max(40).optional(),
}).strict();

const bad = (res: Response, message: string) => res.status(400).json({ error: 'Invalid request', message, code: 'VALIDATION_ERROR' });

/** Human labels for the filters shown in the report header (names only, never ids). */
async function filterLabels(user: any, q: z.infer<typeof query>, controllerFilter: Record<string, unknown>): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = [];
  const ownerId = user._id;
  // Only names inside the caller's hierarchy scope are shown (an id from elsewhere stays unnamed).
  const name = async (model: any, id?: string) => {
    if (!id || !/^[0-9a-fA-F]{24}$/.test(id)) return null;
    const doc: any = await model.findById(id);
    if (!doc) return null;
    return (await canSeeProject(user, model === Project ? doc._id : doc.projectId)) ? doc.name : '(not available)';
  };
  if (q.projectId === 'none') out.push(['Project', 'Not linked to a project']);
  else { const n = await name(Project, q.projectId); if (n) out.push(['Project', n]); }
  const plant = await name(Plant, q.plantId);
  if (plant) out.push(['Plant', plant]);
  const site = await name(Site, q.siteId);
  if (site) out.push(['Site', site]);
  if (Object.keys(controllerFilter).length) {
    const d: any = await NetworkDevice.findOne({ ...controllerFilter, owner: ownerId, 'controller.controllerId': { $exists: true } });
    out.push(['Controller', d ? `${d.name}${d.controller?.assetId ? ` (${d.controller.assetId})` : ''}` : 'Not found']);
  }
  if (!out.length) out.push(['Scope', 'All my controllers']);
  return out;
}

export const exportControllerReport = async (req: Request, res: Response) => {
  try {
    const type = req.params.type as ReportType;
    if (!(REPORT_TYPES as readonly string[]).includes(type)) return res.status(404).json({ error: 'Unknown report', code: 'NOT_FOUND' });
    const parsed = query.safeParse(req.query ?? {});
    if (!parsed.success) return bad(res, parsed.error.issues[0] ? `${parsed.error.issues[0].path.join('.')}: ${parsed.error.issues[0].message}` : 'Invalid query');
    const q = parsed.data;

    const hierarchy = controllerHierarchyFilter(q);
    if (!hierarchy.ok) return bad(res, hierarchy.error);
    const controller = controllerIdFilter(q.controllerId);
    if (!controller.ok) return bad(res, controller.error);

    const utcOffset = q.utcOffset === undefined ? 0 : Number(q.utcOffset);
    if (utcOffset < -720 || utcOffset > 840) return bad(res, 'utcOffset must be between -720 and 840 minutes');
    const rules = RANGE_RULES[type];
    const to = q.to ? new Date(q.to) : new Date();
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - rules.defaultMs);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return bad(res, 'from / to must be valid dates');
    if (from >= to) return bad(res, '"from" must be before "to"');
    if (to.getTime() - from.getTime() > rules.maxMs) {
      return bad(res, `The ${type} report covers at most ${Math.round(rules.maxMs / 86_400_000)} days. Choose a shorter period.`);
    }

    const format = q.format;
    const rowLimit = format === 'pdf' ? MAX_PDF_ROWS : format === 'json' ? PREVIEW_ROWS : MAX_ROWS;
    const deviceFilter = { ...hierarchy.filter, ...controller.filter };
    const table = await buildControllerReport({
      type, ownerId: req.user._id, deviceFilter, from, to, utcOffset, rowLimit,
      filterLabels: await filterLabels(req.user, q, controller.filter),
    });

    if (format === 'json') {
      return res.json({ title: table.title, meta: table.meta, columns: table.columns, rows: table.rows, notes: table.notes, previewLimit: PREVIEW_ROWS });
    }

    const generated = `generated ${formatTime(new Date(), utcOffset)} ${utcOffsetLabel(utcOffset)}`;
    const body = format === 'csv' ? toCsv(table) : format === 'xlsx' ? await toXlsx(table) : toPdf(table, generated);
    void logActivity(req.user, 'REPORT_EXPORTED', 'reports', table.title, undefined, {
      report: type, format, rows: table.rows.length,
      truncated: table.notes.some((n) => n.startsWith('Showing the first')),
      filters: {
        ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.plantId ? { plantId: q.plantId } : {}),
        ...(q.siteId ? { siteId: q.siteId } : {}), ...(q.controllerId ? { controllerId: q.controllerId } : {}),
        from: from.toISOString(), to: to.toISOString(),
      },
    });
    res.set('Content-Type', CONTENT_TYPES[format]);
    res.set('Content-Disposition', `attachment; filename="${table.filename}.${format}"`);
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Report-Rows', String(table.rows.length));
    res.send(body);
  } catch (error) {
    console.error('exportControllerReport error:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to build the report' });
  }
};
