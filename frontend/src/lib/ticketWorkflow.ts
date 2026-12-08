/**
 * Ticket workflow rules: stage order, who may advance / reject at each stage, which stages each role
 * sees, and which document links may be rendered.
 *
 * The shared section is a verbatim copy of backend/src/models/ticketWorkflow.ts, which the API uses
 * to decide the same questions; frontend/tests/ticketWorkflow.test.mjs fails if the two disagree. So
 * the Advance / Reject buttons a user sees are exactly the actions the API accepts.
 */

// ─── Shared with backend/src/models/ticketWorkflow.ts (keep identical) ────────────────────────────

export type TicketStage =
  | 'draft' | 'manager' | 'executive' | 'supervisor' | 'billing' | 'final_review' | 'completed' | 'rejected';

export const TICKET_STAGES: readonly TicketStage[] = [
  'draft', 'manager', 'executive', 'supervisor', 'billing', 'final_review', 'completed', 'rejected',
];

/** Stages that accept no advance or reject (a rejected ticket is reopened by an administrator). */
export const TERMINAL_STAGES: readonly TicketStage[] = ['completed', 'rejected'];

/** The stage a ticket moves to when it is advanced. */
export const NEXT_STAGE: Readonly<Partial<Record<TicketStage, TicketStage>>> = {
  draft:        'manager',
  manager:      'executive',
  executive:    'supervisor',
  supervisor:   'billing',
  billing:      'final_review',
  final_review: 'completed',
};

/** Roles that may advance or reject a ticket at each stage. super_admin may act wherever admin may. */
export const STAGE_ACTION_ROLES: Readonly<Record<TicketStage, readonly string[]>> = {
  draft:        ['admin'],
  manager:      ['admin', 'manager', 'ews', 'ows'],
  executive:    ['admin', 'executive_mechanic', 'executive_electrical', 'executive_civil'],
  supervisor:   ['admin', 'supervisor'],
  billing:      ['admin', 'billing'],
  final_review: ['admin'],
  completed:    [],
  rejected:     [],
};

/**
 * Stages each role sees, besides the tickets it created or is assigned to. admin and super_admin see
 * every stage; a role that is not listed sees only its own and assigned tickets.
 */
export const ROLE_VISIBLE_STAGES: Readonly<Record<string, readonly TicketStage[]>> = {
  manager:               ['manager', 'executive', 'supervisor', 'billing', 'final_review', 'completed', 'rejected'],
  ews:                   ['manager', 'executive', 'supervisor', 'billing', 'final_review', 'completed', 'rejected'],
  ows:                   ['manager', 'executive', 'supervisor', 'billing', 'final_review', 'completed', 'rejected'],
  executive_mechanic:    ['executive', 'supervisor', 'billing', 'final_review', 'completed', 'rejected'],
  executive_electrical:  ['executive', 'supervisor', 'billing', 'final_review', 'completed', 'rejected'],
  executive_civil:       ['executive', 'supervisor', 'billing', 'final_review', 'completed', 'rejected'],
  supervisor:            ['supervisor', 'billing', 'final_review', 'completed', 'rejected'],
  billing:               ['billing', 'final_review', 'completed', 'rejected'],
  quality_assurance:     ['supervisor', 'billing', 'final_review', 'completed', 'rejected'],
  communication:         ['draft', 'manager', 'executive', 'supervisor', 'billing', 'final_review', 'completed', 'rejected'],
  dfm:                   ['final_review', 'completed', 'rejected'],
  survey:                ['draft', 'manager', 'completed', 'rejected'],
  ground_executive:      ['executive', 'supervisor', 'completed', 'rejected'],
  document_verification: ['billing', 'final_review', 'completed', 'rejected'],
};

/** admin or super_admin: sees every ticket; creates, edits, assigns, reopens and deletes tickets. */
export const isTicketAdmin = (role: string | null | undefined): boolean => role === 'admin' || role === 'super_admin';

/** True if `role` may advance or reject a ticket that is at `stage`. */
export function canActAtStage(role: string | null | undefined, stage: string | null | undefined): boolean {
  if (!role || !stage || (TERMINAL_STAGES as readonly string[]).includes(stage)) return false;
  const allowed = STAGE_ACTION_ROLES[stage as TicketStage] ?? [];
  return allowed.includes(role) || (role === 'super_admin' && allowed.includes('admin'));
}

/** Stages whose tickets `role` sees (besides its own and assigned tickets). */
export function visibleStagesFor(role: string | null | undefined): readonly TicketStage[] {
  if (isTicketAdmin(role)) return TICKET_STAGES;
  return ROLE_VISIBLE_STAGES[role ?? ''] ?? [];
}

/** Longest document / attachment URL accepted. */
export const MAX_DOCUMENT_URL_LENGTH = 2048;

/**
 * True for an absolute http: or https: URL with a host. Anything else (javascript:, data:, vbscript:,
 * file:, relative paths) is refused when stored and never rendered as a link.
 */
export function isSafeDocumentUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const value = url.trim();
  if (!value || value.length > MAX_DOCUMENT_URL_LENGTH) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

// ─── Frontend only ─────────────────────────────────────────────────────────────────────────────

/** The URL to put in an href, or null when it must be shown as plain text (not http / https). */
export const safeDocumentHref = (url: unknown): string | null => (isSafeDocumentUrl(url) ? url.trim() : null);
