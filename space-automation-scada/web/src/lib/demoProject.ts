// 1-click "Create Demo Pump House" using only the existing Phase 1A engine APIs:
// project -> Modbus TCP PLC profile -> sync-tags -> alias / unit / scaling / 4-20 mA diagnostics
// -> default Pump House alarm rules (Phase 2A, engine template "pump-house").
// Idempotent: re-running reuses the project, device and tags and only fixes what differs; alarm
// rules are matched by ruleKey, so existing (possibly edited) rules are never duplicated or reset.
import { ApiError, type EngineApi } from './api';
import { DEMO_DEVICE, DEMO_PROJECT_DESCRIPTION, DEMO_PROJECT_NAME, DEMO_TAGS, type DemoTagSpec } from './pumpHouse';
import type { PlcTag, Project } from './types';

export type Progress = (step: string) => void;

/** The project plus a one-line summary of the alarm-rule step (null when it did not run). */
export type DemoResult = Project & { alarmRules: string | null };

/**
 * Ensures the default Pump House alarm rules (idempotent, engine-side template). Never throws: a role
 * that may not manage rules (403 ROLE_FORBIDDEN) or an older engine only yields a summary line.
 */
export async function ensureDemoAlarmRules(api: EngineApi, projectId: string): Promise<string> {
  try {
    const r = await api.applyAlarmTemplate(projectId, 'pump-house');
    return `alarm rules: ${r.created.length} created, ${r.existing.length} already present`;
  } catch (e) {
    if (e instanceof ApiError && e.code === 'ROLE_FORBIDDEN') return 'alarm rules not created: an engineer or admin must add them';
    return `alarm rules not created (${e instanceof ApiError ? e.code : 'request failed'})`;
  }
}

function tagIdFor(deviceId: string, spec: DemoTagSpec): string {
  return `modbus:${deviceId}:${spec.area}:${spec.address}`;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The PUT body needed to bring `tag` to `spec`, or null when nothing differs. */
export function tagPatch(tag: PlcTag, spec: DemoTagSpec): Record<string, unknown> | null {
  const body: Record<string, unknown> = {};
  if (tag.alias !== spec.alias) body.alias = spec.alias;
  if ((tag.description ?? null) !== spec.description) body.description = spec.description;
  if ((tag.engineeringUnit ?? null) !== (spec.engineeringUnit ?? null)) body.engineeringUnit = spec.engineeringUnit ?? null;
  if (spec.area === 'ai') {
    if (spec.scaling && !same(tag.scaling, spec.scaling)) body.scaling = spec.scaling;
    if (spec.diagnostics && !same(tag.diagnostics, spec.diagnostics)) body.diagnostics = spec.diagnostics;
  }
  return Object.keys(body).length ? body : null;
}

async function findOrCreateProject(api: EngineApi): Promise<Project> {
  try {
    return await api.createProject(DEMO_PROJECT_NAME, DEMO_PROJECT_DESCRIPTION);
  } catch (e) {
    if (!(e instanceof ApiError && e.code === 'PROJECT_NAME_TAKEN')) throw e;
    const existing = (await api.listProjects()).find((p) => p.name.toLowerCase() === DEMO_PROJECT_NAME.toLowerCase());
    if (!existing) throw e;
    return existing;
  }
}

export async function createDemoPumpHouse(api: EngineApi, progress: Progress = () => {}): Promise<DemoResult> {
  progress('Creating project');
  const project = await findOrCreateProject(api);

  progress('Registering Modbus TCP PLC profile');
  const devices = await api.listDevices(project.id);
  let device = devices.find((d) => d.name.toLowerCase() === DEMO_DEVICE.name.toLowerCase() || d.tagPrefix === DEMO_DEVICE.tagPrefix);
  if (!device) device = await api.createDevice(project.id, { ...DEMO_DEVICE });

  progress('Syncing DI / DO / AI tags');
  await api.syncTags(project.id, device.id);

  progress('Applying aliases, scaling and 4–20 mA diagnostics');
  const tags = new Map((await api.listTags(project.id)).map((t) => [t.tagId, t]));
  for (const spec of DEMO_TAGS) {
    const tag = tags.get(tagIdFor(device.id, spec));
    if (!tag) continue;
    const patch = tagPatch(tag, spec);
    if (patch) await api.updateTag(project.id, tag.tagId, patch);
  }

  progress('Creating default Pump House alarm rules');
  const alarmRules = await ensureDemoAlarmRules(api, project.id);
  progress('Done');
  return { ...project, alarmRules };
}
