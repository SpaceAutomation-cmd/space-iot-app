// Engine REST client. All requests carry the SpaceIoT access token as a Bearer header (never in a URL).
import { API_PREFIX, ENGINE_URL } from './config';
import type {
  Alarm, AlarmEventsResponse, AlarmRule, AlarmRuleInput, AlarmsResponse, EngineHealth, HistoryResponse, LiveSnapshot, Me, MemberRole,
  MembersResponse, PlcDevice, PlcTag, Project, ProjectMember, ReportQuery, RunHoursResponse, ShiftReport, SimulatorFaults,
  TrendsResponse, VidcDemoResult,
} from './types';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

type TokenGetter = () => string | null;

function authHeaders(token: string | null): Record<string, string> {
  return token ? { Authorization: 'Bearer ' + token } : {};
}

async function parseError(res: Response): Promise<ApiError> {
  let code = `HTTP_${res.status}`;
  let message = res.statusText || 'Request failed';
  try {
    const body = await res.json();
    const d = body?.detail;
    if (d && typeof d === 'object' && !Array.isArray(d) && typeof d.code === 'string') {
      code = d.code;
      message = typeof d.message === 'string' ? d.message : message;
    } else if (Array.isArray(d) && d.length) {
      code = 'VALIDATION_ERROR';
      message = d.map((e: { loc?: unknown[]; msg?: string }) => `${(e.loc ?? []).join('.')}: ${e.msg ?? ''}`).join('; ');
    }
  } catch {
    /* non-JSON body */
  }
  return new ApiError(res.status, code, message);
}

export class EngineApi {
  constructor(private getToken: TokenGetter, private baseUrl: string = ENGINE_URL, private fetchImpl: typeof fetch = (...a) => fetch(...a)) {}

  /** GET with the Bearer token; the raw Response (for downloads). Non-2xx throws ApiError. */
  private async raw(path: string): Promise<Response> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'GET', headers: authHeaders(this.getToken()), credentials: 'omit', cache: 'no-store',
    });
    if (!res.ok) throw await parseError(res);
    return res;
  }

  private async request<T>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
    const headers: Record<string, string> = auth ? authHeaders(this.getToken()) : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as T;
  }

  /** Public. Answers 503 with a body when MongoDB is down: that body is still a valid report. */
  async health(): Promise<EngineHealth> {
    const res = await this.fetchImpl(`${this.baseUrl}${API_PREFIX}/health`, { credentials: 'omit', cache: 'no-store' });
    try {
      return (await res.json()) as EngineHealth;
    } catch {
      return { status: res.ok ? 'ok' : 'unavailable' };
    }
  }

  me = () => this.request<Me>('GET', `${API_PREFIX}/me`);
  listProjects = () => this.request<Project[]>('GET', `${API_PREFIX}/projects`);
  createProject = (name: string, description?: string) =>
    this.request<Project>('POST', `${API_PREFIX}/projects`, { name, description: description ?? null });

  listDevices = (pid: string) => this.request<PlcDevice[]>('GET', `${API_PREFIX}/projects/${enc(pid)}/plc-devices`);
  createDevice = (pid: string, body: Record<string, unknown>) =>
    this.request<PlcDevice>('POST', `${API_PREFIX}/projects/${enc(pid)}/plc-devices`, body);
  syncTags = (pid: string, deviceId: string) =>
    this.request<{ created: number; kept: number; tagCount: number; orphaned: string[] }>(
      'POST', `${API_PREFIX}/projects/${enc(pid)}/plc-devices/${enc(deviceId)}/sync-tags`);
  listTags = (pid: string) => this.request<PlcTag[]>('GET', `${API_PREFIX}/projects/${enc(pid)}/plc-tags`);
  updateTag = (pid: string, tagId: string, body: Record<string, unknown>) =>
    this.request<PlcTag>('PUT', `${API_PREFIX}/projects/${enc(pid)}/plc-tags/${enc(tagId)}`, body);

  /** Phase 3A: build (or complete) the caller's VIDC Lift Irrigation Pump House project. Idempotent. */
  createVidcDemo = () => this.request<VidcDemoResult>('POST', `${API_PREFIX}/projects/vidc-demo`);
  startSimulator = (pid: string) =>
    this.request<{ running: boolean }>('POST', `${API_PREFIX}/projects/${enc(pid)}/simulator/start`);
  stopSimulator = (pid: string) =>
    this.request<{ running: boolean }>('POST', `${API_PREFIX}/projects/${enc(pid)}/simulator/stop`);

  live = (pid: string) => this.request<LiveSnapshot>('GET', `${API_PREFIX}/projects/${enc(pid)}/live`);
  history = (pid: string, tagId: string, opts: { from?: string; to?: string; limit?: number } = {}) => {
    const q = new URLSearchParams({ tagId });
    if (opts.from) q.set('from', opts.from);
    if (opts.to) q.set('to', opts.to);
    if (opts.limit) q.set('limit', String(opts.limit));
    return this.request<HistoryResponse>('GET', `${API_PREFIX}/projects/${enc(pid)}/history?${q.toString()}`);
  };

  // ─── Phase 2A alarms ───────────────────────────────────────────────────────
  listAlarms = (pid: string) => this.request<AlarmsResponse>('GET', `${API_PREFIX}/projects/${enc(pid)}/alarms`);
  listAlarmEvents = (pid: string, opts: { limit?: number; offset?: number } = {}) => {
    const q = new URLSearchParams({ limit: String(opts.limit ?? 100), offset: String(opts.offset ?? 0) });
    return this.request<AlarmEventsResponse>('GET', `${API_PREFIX}/projects/${enc(pid)}/alarm-events?${q.toString()}`);
  };
  ackAlarm = (pid: string, alarmId: string, note?: string) =>
    this.request<Alarm>('POST', `${API_PREFIX}/projects/${enc(pid)}/alarms/${enc(alarmId)}/ack`, { note: note || null });
  ackAllAlarms = (pid: string, note?: string) =>
    this.request<{ acknowledged: number; alarms: Alarm[] }>('POST', `${API_PREFIX}/projects/${enc(pid)}/alarms/ack-all`, { note: note || null });
  listAlarmRules = (pid: string) => this.request<AlarmRule[]>('GET', `${API_PREFIX}/projects/${enc(pid)}/alarm-rules`);
  createAlarmRule = (pid: string, body: AlarmRuleInput) =>
    this.request<AlarmRule>('POST', `${API_PREFIX}/projects/${enc(pid)}/alarm-rules`, body);
  updateAlarmRule = (pid: string, ruleId: string, body: Partial<AlarmRuleInput>) =>
    this.request<AlarmRule>('PATCH', `${API_PREFIX}/projects/${enc(pid)}/alarm-rules/${enc(ruleId)}`, body);
  deleteAlarmRule = (pid: string, ruleId: string) =>
    this.request<{ deleted: boolean }>('DELETE', `${API_PREFIX}/projects/${enc(pid)}/alarm-rules/${enc(ruleId)}`);
  applyAlarmTemplate = (pid: string, template = 'pump-house') =>
    this.request<{ template: string; created: string[]; existing: string[]; skipped: string[] }>(
      'POST', `${API_PREFIX}/projects/${enc(pid)}/alarm-rules/defaults`, { template });
  // ─── Batch 2: project members (owner / admin / super_admin) ───────────────
  listMembers = (pid: string) => this.request<MembersResponse>('GET', `${API_PREFIX}/projects/${enc(pid)}/members`);
  addMember = (pid: string, email: string, role: MemberRole) =>
    this.request<{ projectId: string; member: ProjectMember }>('POST', `${API_PREFIX}/projects/${enc(pid)}/members`, { email, role });
  removeMember = (pid: string, userId: string) =>
    this.request<{ removed: boolean }>('DELETE', `${API_PREFIX}/projects/${enc(pid)}/members/${enc(userId)}`);
  // ─── Phase 2B: trends, run-hours, shift / daily reports ───────────────────
  trends = (pid: string, tagIds: string[], opts: { from?: string; to?: string; bucketSeconds?: number } = {}) => {
    const q = new URLSearchParams({ tagIds: tagIds.join(',') });
    if (opts.from) q.set('from', opts.from);
    if (opts.to) q.set('to', opts.to);
    if (opts.bucketSeconds) q.set('bucketSeconds', String(opts.bucketSeconds));
    return this.request<TrendsResponse>('GET', `${API_PREFIX}/projects/${enc(pid)}/trends?${q.toString()}`);
  };
  runHours = (pid: string, opts: { from?: string; to?: string } = {}) => {
    const q = new URLSearchParams();
    if (opts.from) q.set('from', opts.from);
    if (opts.to) q.set('to', opts.to);
    const qs = q.toString();
    return this.request<RunHoursResponse>('GET', `${API_PREFIX}/projects/${enc(pid)}/run-hours${qs ? `?${qs}` : ''}`);
  };
  shiftReport = (pid: string, query: ReportQuery) =>
    this.request<ShiftReport>('GET', `${API_PREFIX}/projects/${enc(pid)}/reports/shift?${reportParams(query, 'json')}`);
  /** CSV export: the file body and the server's file name (Content-Disposition). */
  shiftReportCsv = async (pid: string, query: ReportQuery): Promise<{ blob: Blob; filename: string }> => {
    const res = await this.raw(`${API_PREFIX}/projects/${enc(pid)}/reports/shift?${reportParams(query, 'csv')}`);
    const disposition = res.headers.get('Content-Disposition') ?? '';
    const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `scada-report-${query.mode}-${query.date ?? 'custom'}.csv`;
    return { blob: await res.blob(), filename };
  };
  setSimulatorFaults = (pid: string, faults: SimulatorFaults) =>
    this.request<{ running: boolean; faults: SimulatorFaults }>('POST', `${API_PREFIX}/projects/${enc(pid)}/simulator/faults`, faults);
}

function reportParams(q: ReportQuery, format: 'json' | 'csv'): string {
  const p = new URLSearchParams({ mode: q.mode, format });
  if (q.mode === 'custom') {
    if (q.from) p.set('from', q.from);
    if (q.to) p.set('to', q.to);
  } else if (q.date) {
    p.set('date', q.date);
  }
  if (q.tz) p.set('tz', q.tz);
  return p.toString();
}

function enc(v: string): string {
  return encodeURIComponent(v);
}
