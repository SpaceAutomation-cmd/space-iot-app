// Engine REST client. All requests carry the SpaceIoT access token as a Bearer header (never in a URL).
import { API_PREFIX, ENGINE_URL } from './config';
import type { EngineHealth, HistoryResponse, LiveSnapshot, Me, PlcDevice, PlcTag, Project } from './types';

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
}

function enc(v: string): string {
  return encodeURIComponent(v);
}
