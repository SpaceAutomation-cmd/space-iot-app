/**
 * Names the parallel loads that came back non-OK, e.g. "users (500), roles (403)"; '' when every
 * response was OK. Used by screens that load several lists at once (Admin Panel) so a refused or
 * failing request is reported instead of silently leaving its list empty (audit P3).
 */
export function describeFailedLoads(results: ReadonlyArray<readonly [string, { ok: boolean; status: number }]>): string {
  return results
    .filter(([, res]) => !res.ok)
    .map(([name, res]) => `${name} (${res.status})`)
    .join(', ');
}
