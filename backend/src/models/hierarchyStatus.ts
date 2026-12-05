/** Status of a Project, Plant or Site (Phase 2B). Inactive nodes cannot receive new controllers. */
export const HIERARCHY_STATUSES = ['active', 'inactive'] as const;
export type HierarchyStatus = (typeof HIERARCHY_STATUSES)[number];
