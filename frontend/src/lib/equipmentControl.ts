/**
 * Who may OPERATE or RECONFIGURE field equipment from the UI: relay control (POST /api/devices/:id/control), TTN downlinks and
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
