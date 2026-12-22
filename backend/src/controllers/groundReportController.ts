/**
 * Reports › Groundwater Monitoring (module reports.ground_monitoring).
 *
 *   GET /api/reports/ground-monitoring/sites
 *       Sites that have stored history (GroundTelemetry) merged with the sites the live service has
 *       heard from since start-up: { siteTopic, siteId, displayName, lastSeenAt, live, status, hasHistory }
 *       (displayName from the GroundSite registry, '' when the site is not registered or unnamed).
 *   GET /api/reports/ground-monitoring/telemetry
 *       topic (or siteTopic), from, to (ISO; default the last 24 h; at most 31 days),
 *       format = json | csv | xlsx | pdf (default json), tz = IANA zone (default Asia/Kolkata).
 *       json = on-screen preview (not audited): summary over the whole period + one page of rows,
 *       oldest first: page (1-based, clamped to the last page), pageSize (1..500, default 100);
 *       answers { pagination: { page, pageSize, totalRows, totalPages }, exportLimits } as well.
 *       Times are DD/MM/YYYY HH.MM.SS in tz everywhere (rows, Period, Generated, First / last).
 *
 * Authenticated, module-gated and rate limited in routes/reportRoutes.ts. File exports are audited
 * as REPORT_EXPORTED. Sites are scoped per customer (services/groundSiteAccess.ts): admin /
 * super_admin see every site, everyone else only the sites they own or were granted (allowedUsers) in the GroundSite registry; a
 * site outside the caller's scope answers 404 SITE_NOT_FOUND in every format.
 */
import { Request, Response } from 'express';
import { z } from 'zod';
import {
  DEFAULT_REPORT_TZ, GROUND_PREVIEW_MAX_PAGE_SIZE, GROUND_REPORT_DEFAULT_MS, GROUND_REPORT_FORMATS, GROUND_REPORT_MAX_DAYS, GROUND_ROW_LIMITS, GroundReportError,
  buildGroundReport, historianSites, parseReportTopic, validTimeZone, zonedTime,
} from '../services/reports/groundReports';
import { toCsv, toXlsx } from '../services/reports/reportTable';
import { toPdf } from '../services/reports/pdfWriter';
import { getGroundMonitoringService } from './groundMonitoringController';
import { logActivity } from '../utils/logActivity';
import { accessibleGroundSiteTopics, canAccessGroundSite } from '../services/groundSiteAccess';
import { GroundSite } from '../models/GroundSite';

const CONTENT_TYPES = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
} as const;

const query = z.object({
  topic: z.string().max(200).optional(),
  siteTopic: z.string().max(200).optional(),
  format: z.enum(GROUND_REPORT_FORMATS as [string, ...string[]]).default('json'),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  tz: z.string().max(64).optional(),
  page: z.string().regex(/^\d{1,7}$/, 'must be a positive whole number').transform(Number).refine((n) => n >= 1, 'must be 1 or more').optional(),
  pageSize: z.string().regex(/^\d{1,4}$/, 'must be a positive whole number').transform(Number)
    .refine((n) => n >= 1 && n <= GROUND_PREVIEW_MAX_PAGE_SIZE, `must be 1 to ${GROUND_PREVIEW_MAX_PAGE_SIZE}`).optional(),
}).strict();

const bad = (res: Response, message: string, code = 'VALIDATION_ERROR') => res.status(400).json({ error: 'Invalid request', message, code });

export async function listGroundReportSites(req: Request, res: Response) {
  try {
    const scope = await accessibleGroundSiteTopics(req.user);
    const merged = new Map<string, { siteTopic: string; siteId: string; lastSeenAt: string | null; live: boolean; status: 'online' | 'offline' | null; hasHistory: boolean }>();
    for (const s of await historianSites()) {
      merged.set(s.siteTopic, { siteTopic: s.siteTopic, siteId: s.siteId, lastSeenAt: s.lastSeenAt.toISOString(), live: false, status: null, hasHistory: true });
    }
    for (const s of getGroundMonitoringService().knownSites()) {
      const prev = merged.get(s.siteTopic);
      const seen = [prev?.lastSeenAt, s.telemetryAt].filter((v): v is string => !!v).sort().pop() ?? null;
      merged.set(s.siteTopic, {
        siteTopic: s.siteTopic, siteId: s.siteId, lastSeenAt: seen,
        // Heard from since start-up and not reported offline by its LWT.
        live: s.status !== 'offline', status: s.status, hasHistory: !!prev,
      });
    }
    const visible = [...merged.values()].filter((s) => scope === null || scope.has(s.siteTopic)).sort((a, b) => a.siteId.localeCompare(b.siteId) || a.siteTopic.localeCompare(b.siteTopic));
    const names = new Map<string, string>();
    if (visible.length) {
      const docs = await GroundSite.find({ siteTopic: { $in: visible.map((s) => s.siteTopic) } }).select({ siteTopic: 1, displayName: 1 })
        .lean<Array<{ siteTopic: string; displayName?: string }>>();
      for (const d of docs) if (d.displayName) names.set(d.siteTopic, d.displayName);
    }
    const sites = visible.map((s) => ({ ...s, displayName: names.get(s.siteTopic) ?? '' }));
    res.set('Cache-Control', 'no-store');
    return res.json({ sites });
  } catch (error) {
    console.error('listGroundReportSites error:', error);
    return res.status(500).json({ error: 'Failed to list Ground Monitoring sites' });
  }
}

export async function exportGroundReport(req: Request, res: Response) {
  try {
    const parsed = query.safeParse(req.query ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return bad(res, issue ? `${issue.path.join('.') || 'query'}: ${issue.message}` : 'Invalid query');
    }
    const q = parsed.data;
    if (q.topic && q.siteTopic && q.topic !== q.siteTopic) return bad(res, 'Give topic or siteTopic, not two different sites.');
    const site = parseReportTopic(q.topic ?? q.siteTopic);
    if (!site) return bad(res, 'topic must be a site topic such as capuf/glt500t/<siteId>.', 'TOPIC_INVALID');
    if (!(await canAccessGroundSite(req.user, site.siteTopic))) {
      return res.status(404).json({ error: 'Site not found', message: 'No such Ground Monitoring site.', code: 'SITE_NOT_FOUND' });
    }
    const tz = q.tz === undefined ? DEFAULT_REPORT_TZ : validTimeZone(q.tz);
    if (!tz) return bad(res, 'tz must be an IANA time zone such as Asia/Kolkata.');

    const to = q.to ? new Date(q.to) : new Date();
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - GROUND_REPORT_DEFAULT_MS);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return bad(res, 'from / to must be valid dates');
    if (from >= to) return bad(res, '"from" must be before "to"');
    if (to.getTime() - from.getTime() > GROUND_REPORT_MAX_DAYS * 86_400_000) {
      return bad(res, `The Groundwater Monitoring report covers at most ${GROUND_REPORT_MAX_DAYS} days. Choose a shorter period.`);
    }

    const format = q.format as keyof typeof CONTENT_TYPES | 'json';
    const now = new Date();
    const report = await buildGroundReport({ ...site, from, to, tz, format, page: q.page, pageSize: q.pageSize, now });
    const { table, summary } = report;

    if (format === 'json') {
      const pagination = report.pagination!;
      res.set('Cache-Control', 'no-store');
      return res.json({
        title: table.title, site, from: from.toISOString(), to: to.toISOString(), tz,
        summary, meta: table.meta, columns: table.columns, rows: table.rows, notes: table.notes,
        pagination,
        // Rows each download lists before it is downsampled (the summary always covers every reading).
        exportLimits: { csv: GROUND_ROW_LIMITS.csv, xlsx: GROUND_ROW_LIMITS.xlsx, pdf: GROUND_ROW_LIMITS.pdf },
        previewLimit: pagination.pageSize,
      });
    }

    const body = format === 'csv' ? toCsv(table) : format === 'xlsx' ? await toXlsx(table, { headerBlock: true }) : toPdf(table, `${zonedTime(now, tz)} ${tz}`);
    void logActivity(req.user, 'REPORT_EXPORTED', 'reports', table.title, undefined, {
      report: 'ground_monitoring', format, rows: table.rows.length, readings: report.total,
      downsampled: report.stride > 1, ...(report.stride > 1 ? { stride: report.stride } : {}),
      filters: { siteTopic: site.siteTopic, from: from.toISOString(), to: to.toISOString(), tz },
    });
    res.set('Content-Type', CONTENT_TYPES[format]);
    res.set('Content-Disposition', `attachment; filename="${table.filename}.${format}"`);
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Report-Rows', String(table.rows.length));
    return res.send(body);
  } catch (error) {
    if (error instanceof GroundReportError) return bad(res, error.message, error.code);
    console.error('exportGroundReport error:', error);
    if (!res.headersSent) return res.status(500).json({ error: 'Failed to build the report' });
  }
}
