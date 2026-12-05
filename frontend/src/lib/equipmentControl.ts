/**
 * Who may OPERATE or RECONFIGURE field equipment from the UI: valve commands / mode / timers /
 * schedules / alarm settings, relay control (POST /api/devices/:id/control), TTN downlinks and
 * 4G controller outputs. Mirrors backend CONTROL_ROLES (middleware/authorize.ts
 * requireEquipmentControlRole) — keep in sync. Other roles (operator, wua, survey,
 * quality_assurance, executive_*, viewer) can view but get 403 from the backend, so the UI hides
 * or disables those controls instead of letting them fail.
 */
export const EQUIPMENT_CONTROL_ROLES = ['super_admin', 'admin', 'engineer', 'supervisor', 'ews', 'ows'] as const;

export const canControlEquipment = (role: string | null | undefined): boolean =>
  !!role && (EQUIPMENT_CONTROL_ROLES as readonly string[]).includes(role);

/** Tooltip / helper text for disabled controls. */
export const CONTROL_DENIED_HINT = 'Your role can view this equipment but not operate it.';

/**
 * Mirrors backend valveController VALVE_AUTOMATION_ENABLED (audit H3). There is no schedule runner
 * and no firmware AUTO logic yet, so the backend refuses schedules and AUTO mode (409).
 */
export const VALVE_AUTOMATION_ENABLED = false;

/** Shown wherever valve automation (schedules / AUTO mode) would be configured (audit H3). */
export const AUTOMATION_DISABLED_NOTICE =
  'Automated schedule execution is not enabled yet. Schedules and AUTO mode would not run, so they cannot be created or activated. Use manual commands.';
