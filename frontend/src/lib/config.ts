// API URLs and configuration
// Production: https://api.spaceautotech.com
// Development: http://localhost:5000
//
// NEXT_PUBLIC_API_URL is inlined at build time. The localhost fallback only serves `next dev` and
// local/isolated test builds: `next build` refuses to run without it unless
// ALLOW_LOCALHOST_API_FALLBACK=true (see assertProductionApiUrl in next.config.js), so a deployed
// bundle never silently calls http://localhost:5000. Use this constant; don't repeat the fallback.
export const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

// Check if running in production
export const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// API Endpoints
export const API_ENDPOINTS = {
  // Auth — core
  LOGIN: `${API_BASE_URL}/api/auth/login`,
  REGISTER: `${API_BASE_URL}/api/auth/register`,
  GOOGLE_AUTH: `${API_BASE_URL}/api/auth/google`,
  ME: `${API_BASE_URL}/api/auth/me`,
  LOGOUT: `${API_BASE_URL}/api/auth/logout`,
  SETUP: `${API_BASE_URL}/api/auth/setup`,
  AUTH_PROFILE: `${API_BASE_URL}/api/auth/profile`,
  AUTH_PASSWORD: `${API_BASE_URL}/api/auth/password`,
  AUTH_REFRESH: `${API_BASE_URL}/api/auth/refresh`,
  // Auth — OTP
  SEND_OTP: `${API_BASE_URL}/api/auth/send-otp`,
  VERIFY_OTP: `${API_BASE_URL}/api/auth/verify-otp`,
  SEND_PHONE_OTP: `${API_BASE_URL}/api/auth/send-phone-otp`,
  VERIFY_PHONE_OTP: `${API_BASE_URL}/api/auth/verify-phone-otp`,
  // Auth — Password reset
  FORGOT_PASSWORD: `${API_BASE_URL}/api/auth/forgot-password`,
  RESET_PASSWORD: `${API_BASE_URL}/api/auth/reset-password`,
  // Auth — 2FA
  SETUP_2FA: `${API_BASE_URL}/api/auth/setup-2fa`,
  VERIFY_2FA: `${API_BASE_URL}/api/auth/verify-2fa`,
  DISABLE_2FA: `${API_BASE_URL}/api/auth/disable-2fa`,
  LOGIN_2FA: `${API_BASE_URL}/api/auth/login-2fa`,

  // Devices
  DEVICES: `${API_BASE_URL}/api/devices`,
  DEVICE_REGISTER: `${API_BASE_URL}/api/devices/register`,
  DEVICE_PAIR_GENERATE: `${API_BASE_URL}/api/devices/pair/generate`,
  DEVICE_CLAIM: `${API_BASE_URL}/api/devices/claim`,
  DEVICE_CONTROL: (deviceId: string) => `${API_BASE_URL}/api/devices/${deviceId}/control`,
  DEVICE_DETAIL: (deviceId: string) => `${API_BASE_URL}/api/devices/${deviceId}`,
  DEVICE_HISTORY: (id: string) => `${API_BASE_URL}/api/devices/${id}/history`,
  DEVICE_HISTORY_EXPORT: (id: string) => `${API_BASE_URL}/api/devices/${id}/history/export`,

  // WiFi Config
  WIFI_CONFIG: `${API_BASE_URL}/api/device/wifi`,
  WIFI_CONFIG_LIST: `${API_BASE_URL}/api/device/wifi/list`,
  WIFI_CONFIG_DELETE: (deviceId: string) => `${API_BASE_URL}/api/device/wifi/${deviceId}`,
  // Regenerate a device API key (owner only). The new key is returned once; the old one stops working.
  WIFI_CONFIG_ROTATE_KEY: (deviceId: string) => `${API_BASE_URL}/api/device/wifi/${encodeURIComponent(deviceId)}/rotate-key`,
  WIFI_CONFIG_GET: (deviceId: string) => `${API_BASE_URL}/api/device/${deviceId}/wifi`,

  // Manifolds
  MANIFOLDS: `${API_BASE_URL}/api/manifolds`,
  MANIFOLD_DETAIL: (id: string) => `${API_BASE_URL}/api/manifolds/${id}`,
  MANIFOLD_STATUS: (id: string) => `${API_BASE_URL}/api/manifolds/${id}/status`,
  MANIFOLD_CONFIG: (id: string) => `${API_BASE_URL}/api/manifolds/${id}/config`,
  MANIFOLD_BY_DEVICE: (deviceId: string) => `${API_BASE_URL}/api/manifolds/device/${deviceId}`,

  // Valves
  VALVES: `${API_BASE_URL}/api/valves`,
  VALVE_DETAIL: (id: string) => `${API_BASE_URL}/api/valves/${id}`,
  VALVE_COMMAND: (id: string) => `${API_BASE_URL}/api/valves/${id}/command`,
  VALVE_CONFIRM_CLOSED: (id: string) => `${API_BASE_URL}/api/valves/${id}/confirm-closed`,
  VALVE_STATUS: (id: string) => `${API_BASE_URL}/api/valves/${id}/status`,
  VALVE_HISTORY: (id: string) => `${API_BASE_URL}/api/valves/${id}/history`,
  VALVE_ALARMS: (id: string) => `${API_BASE_URL}/api/valves/${id}/alarms`,
  VALVE_ALARM_ACKNOWLEDGE: (valveId: string, alarmId: string) =>
    `${API_BASE_URL}/api/valves/${valveId}/alarms/${alarmId}/acknowledge`,
  VALVE_ALARM_RESOLVE: (valveId: string, alarmId: string) =>
    `${API_BASE_URL}/api/valves/${valveId}/alarms/${alarmId}/resolve`,
  VALVE_SCHEDULES: (id: string) => `${API_BASE_URL}/api/valves/${id}/schedules`,
  VALVE_SCHEDULE_DETAIL: (valveId: string, scheduleId: string) =>
    `${API_BASE_URL}/api/valves/${valveId}/schedules/${scheduleId}`,
  VALVES_BY_MANIFOLD: (manifoldId: string) => `${API_BASE_URL}/api/valves/manifold/${manifoldId}`,

  // Components
  COMPONENTS: `${API_BASE_URL}/api/components`,
  COMPONENT_DETAIL: (id: string) => `${API_BASE_URL}/api/components/${id}`,
  COMPONENT_MAINTENANCE: (id: string) => `${API_BASE_URL}/api/components/${id}/maintenance`,
  COMPONENTS_BY_MANIFOLD: (manifoldId: string) => `${API_BASE_URL}/api/components/manifold/${manifoldId}`,

  // Network Devices (LoRaWAN, Wi-Fi, Bluetooth, GSM)
  NETWORK_DEVICES: `${API_BASE_URL}/api/network-devices`,
  NETWORK_DEVICE_DETAIL: (id: string) => `${API_BASE_URL}/api/network-devices/${id}`,
  NETWORK_DEVICE_STATUS: (id: string) => `${API_BASE_URL}/api/network-devices/${id}/status`,
  NETWORK_DEVICE_STATS: `${API_BASE_URL}/api/network-devices/stats`,

  // 4G I/O Controllers (backend: /api/controllers — read-only listing used in Stage D1)
  CONTROLLERS: `${API_BASE_URL}/api/controllers`,
  // Read-only detail + sampled history (Stage D2). GET only.
  CONTROLLER_DETAIL: (id: string) => `${API_BASE_URL}/api/controllers/${encodeURIComponent(id)}`,
  CONTROLLER_TELEMETRY: (id: string) => `${API_BASE_URL}/api/controllers/${encodeURIComponent(id)}/telemetry`,
  // Dashboard activity feed: recent events for the caller's own controllers (GET only).
  CONTROLLER_ACTIVITY: `${API_BASE_URL}/api/controllers/activity`,
  // GET: command audit. POST: issue a DO command (control roles; backend-gated by
  // CONTROLLER_COMMANDS_ENABLED and a live link; confirmed only by later telemetry).
  CONTROLLER_COMMANDS: (id: string) => `${API_BASE_URL}/api/controllers/${encodeURIComponent(id)}/commands`,
  // PUT: channel configuration (tags, DI text, DO feedback DI, AI unit/scaling, alarm rules).
  CONTROLLER_CHANNELS: (id: string) => `${API_BASE_URL}/api/controllers/${encodeURIComponent(id)}/channels`,
  // PUT: DO interlocks & permissives (engineer / admin / super_admin). Enforced on every DO command.
  CONTROLLER_INTERLOCKS: (id: string) => `${API_BASE_URL}/api/controllers/${encodeURIComponent(id)}/interlocks`,
  // Phase 2C report exports: GET ?format=csv|xlsx|pdf|json&projectId&plantId&siteId&controllerId&from&to&utcOffset
  REPORT_CONTROLLERS: (type: 'telemetry' | 'alarms' | 'health') => `${API_BASE_URL}/api/reports/controllers/${type}`,
  // Reports › Groundwater Monitoring (module reports.ground_monitoring): GET sites (historian + live),
  // GET telemetry ?topic&from&to&format=json|csv|xlsx|pdf&tz (at most 31 days; JSON = summary + 100 rows).
  REPORT_GROUND_SITES: `${API_BASE_URL}/api/reports/ground-monitoring/sites`,
  REPORT_GROUND_TELEMETRY: `${API_BASE_URL}/api/reports/ground-monitoring/telemetry`,
  // Fleet commissioning: board profiles (read: all; write: engineer/admin), provisioning batch
  // tokens (engineer/admin; shown once), arming / reset / revoke and bulk CSV import.
  BOARD_PROFILES: `${API_BASE_URL}/api/board-profiles`,
  BOARD_PROFILE: (id: string) => `${API_BASE_URL}/api/board-profiles/${encodeURIComponent(id)}`,
  BOARD_PROFILE_CLONE: (id: string) => `${API_BASE_URL}/api/board-profiles/${encodeURIComponent(id)}/clone`,
  PROVISIONING_TOKENS: `${API_BASE_URL}/api/provisioning-tokens`,
  PROVISIONING_TOKEN_REVOKE: (id: string) => `${API_BASE_URL}/api/provisioning-tokens/${encodeURIComponent(id)}/revoke`,
  CONTROLLER_ARM: (id: string) => `${API_BASE_URL}/api/controllers/${encodeURIComponent(id)}/arm-provisioning`,
  CONTROLLER_RESET_PROVISIONING: (id: string) => `${API_BASE_URL}/api/controllers/${encodeURIComponent(id)}/reset-provisioning`,
  CONTROLLER_REVOKE_PROVISIONING: (id: string) => `${API_BASE_URL}/api/controllers/${encodeURIComponent(id)}/revoke-provisioning`,
  CONTROLLER_BULK_IMPORT: `${API_BASE_URL}/api/controllers/bulk-import`,
  // Ground Monitoring GLT500T calibration; siteKey = the site's MQTT topic root (one encoded segment).
  GROUND_CALIBRATION: (siteKey: string) => `${API_BASE_URL}/api/ground-monitoring/calibration/${encodeURIComponent(siteKey)}`,
  GROUND_CALIBRATION_RESTORE: (siteKey: string) => `${API_BASE_URL}/api/ground-monitoring/calibration/${encodeURIComponent(siteKey)}/restore-factory`,
  GROUND_CALIBRATION_AIR: (siteKey: string) => `${API_BASE_URL}/api/ground-monitoring/calibration/${encodeURIComponent(siteKey)}/air-calibration`,
  // Ground Monitoring live data (private HiveMQ broker, via the backend) and WIRE / CORRECTION commands.
  GROUND_STATUS: (topic?: string) => `${API_BASE_URL}/api/ground-monitoring/status${topic ? `?topic=${encodeURIComponent(topic)}` : ''}`,
  GROUND_COMMAND: `${API_BASE_URL}/api/ground-monitoring/command`,
  GROUND_SITES: `${API_BASE_URL}/api/ground-monitoring/sites`,
  GROUND_SITE: (id: string) => `${API_BASE_URL}/api/ground-monitoring/sites/${encodeURIComponent(id)}`,
  // Plug & Approve inbox (engineer / admin / super_admin): devices that bootstrapped with a valid
  // batch token but are not registered yet. Approve registers + arms; reject dismisses.
  CONTROLLER_PENDING: `${API_BASE_URL}/api/controllers/pending`,
  CONTROLLER_PENDING_APPROVE: (id: string) => `${API_BASE_URL}/api/controllers/pending/${encodeURIComponent(id)}/approve`,
  CONTROLLER_PENDING_REJECT: (id: string) => `${API_BASE_URL}/api/controllers/pending/${encodeURIComponent(id)}/reject`,
  // Phase 2A process alarms: GET list (own controllers; ?deviceId&severity&status&from&to&limit),
  // POST acknowledge / resolve (control roles; resolve refused while the condition is active).
  CONTROLLER_ALARMS: `${API_BASE_URL}/api/controllers/alarms`,
  CONTROLLER_ALARM_ACK: (alarmId: string) => `${API_BASE_URL}/api/controllers/alarms/${encodeURIComponent(alarmId)}/acknowledge`,
  CONTROLLER_ALARM_RESOLVE: (alarmId: string) => `${API_BASE_URL}/api/controllers/alarms/${encodeURIComponent(alarmId)}/resolve`,
  // Phase 2B Project → Plant → Site hierarchy. GET: any authenticated user (scoped).
  // POST / PATCH / DELETE: super_admin, admin, engineer (backend-enforced; 409 when not empty).
  HIERARCHY_TREE: `${API_BASE_URL}/api/hierarchy/tree`,
  HIERARCHY_COLLECTION: (kind: 'project' | 'plant' | 'site') => `${API_BASE_URL}/api/hierarchy/${kind}s`,
  HIERARCHY_ITEM: (kind: 'project' | 'plant' | 'site', id: string) => `${API_BASE_URL}/api/hierarchy/${kind}s/${encodeURIComponent(id)}`,
  // Registration (D3.1): POST CONTROLLERS registers, PATCH CONTROLLER_DETAIL edits metadata,
  // unregister uses DELETE NETWORK_DEVICE_DETAIL. No credentials are ever returned.
  CONTROLLER_CATALOG: `${API_BASE_URL}/api/controllers/catalog`,
  CONTROLLER_PROJECTS: `${API_BASE_URL}/api/controllers/projects`,
  // D3.2: issue (first call) or rotate MQTT credentials. One-time password, Cache-Control: no-store.
  CONTROLLER_CREDENTIALS: (id: string) => `${API_BASE_URL}/api/controllers/${encodeURIComponent(id)}/credentials/rotate`,

  // TTN (The Things Network)
  TTN_APPLICATIONS: `${API_BASE_URL}/api/ttn/applications`,
  TTN_APPLICATION_DETAIL: (id: string) => `${API_BASE_URL}/api/ttn/applications/${id}`,
  TTN_SYNC_DEVICES: (appId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/sync`,
  TTN_DEVICES: (appId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/devices`,
  TTN_DEVICE_DETAIL: (appId: string, deviceId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/devices/${deviceId}`,
  TTN_UPDATE_DEVICE: (appId: string, deviceId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/devices/${deviceId}`,
  TTN_UPLINKS: (appId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/uplinks`,
  TTN_DEVICE_UPLINKS: (appId: string, deviceId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/devices/${deviceId}/uplinks`,
  TTN_SEND_DOWNLINK: (appId: string, deviceId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/devices/${deviceId}/downlink`,
  TTN_DOWNLINKS: (appId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/downlinks`,
  TTN_DEVICE_DOWNLINKS: (appId: string, deviceId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/devices/${deviceId}/downlinks`,
  TTN_GATEWAYS: (appId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/gateways`,
  TTN_GATEWAY_DETAIL: (appId: string, gwId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/gateways/${gwId}`,
  TTN_GATEWAY_STATS: (appId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/gateway-stats`,
  TTN_STATS: (appId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/stats`,
  TTN_LOGS: (appId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/logs`,
  TTN_LOGS_EXPORT: (appId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/logs/export`,
  TTN_DEVICES_EXPORT: (appId: string) => `${API_BASE_URL}/api/ttn/applications/${appId}/devices/export`,

  // Tickets
  TICKETS: `${API_BASE_URL}/api/tickets`,
  TICKET_STATS: `${API_BASE_URL}/api/tickets/stats`,
  TICKET_DETAIL: (id: string) => `${API_BASE_URL}/api/tickets/${id}`,
  TICKET_ADVANCE: (id: string) => `${API_BASE_URL}/api/tickets/${id}/advance`,
  TICKET_REJECT: (id: string) => `${API_BASE_URL}/api/tickets/${id}/reject`,
  TICKET_REOPEN: (id: string) => `${API_BASE_URL}/api/tickets/${id}/reopen`,
  TICKET_COMMENT: (id: string) => `${API_BASE_URL}/api/tickets/${id}/comments`,
  TICKET_DOCUMENT: (id: string) => `${API_BASE_URL}/api/tickets/${id}/documents`,
  TICKET_NOTE: (id: string) => `${API_BASE_URL}/api/tickets/${id}/notes`,
  TICKET_ASSIGN: (id: string) => `${API_BASE_URL}/api/tickets/${id}/assign`,

  // Roles
  ROLES: `${API_BASE_URL}/api/roles`,
  ROLE_DETAIL: (slug: string) => `${API_BASE_URL}/api/roles/${slug}`,

  // Teams
  TEAMS: `${API_BASE_URL}/api/teams`,
  TEAM_DETAIL: (id: string) => `${API_BASE_URL}/api/teams/${id}`,
  TEAM_MEMBERS: (id: string) => `${API_BASE_URL}/api/teams/${id}/members`,
  TEAM_MEMBER: (id: string, userId: string) => `${API_BASE_URL}/api/teams/${id}/members/${userId}`,

  // Activity Logs
  ACTIVITY_LOGS: `${API_BASE_URL}/api/activity-logs`,

  // System Config
  SYSTEM_CONFIG: `${API_BASE_URL}/api/admin/config`,

  // Admin (admin only)
  ADMIN_USERS: `${API_BASE_URL}/api/admin/users`,
  ADMIN_CREATE_USER: `${API_BASE_URL}/api/admin/users`,
  ADMIN_USER_ROLE: (id: string) => `${API_BASE_URL}/api/admin/users/${id}/role`,
  ADMIN_USER_PERMISSIONS: (id: string) => `${API_BASE_URL}/api/admin/users/${id}/permissions`,
  ADMIN_USER_PROFILE: (id: string) => `${API_BASE_URL}/api/admin/users/${id}/profile`,
  ADMIN_USER_ACTIVE: (id: string) => `${API_BASE_URL}/api/admin/users/${id}/active`,
  ADMIN_DELETE_USER: (id: string) => `${API_BASE_URL}/api/admin/users/${id}`,
  ADMIN_STATS: `${API_BASE_URL}/api/admin/stats`,
  /** super_admin ONLY (backend: authorize('super_admin')); never requested for other roles. */
  SUPER_OVERVIEW: `${API_BASE_URL}/api/admin/super-overview`,
  // Ground Monitoring site visibility (Admin Panel only): per site and per user.
  ADMIN_GROUND_SITES: `${API_BASE_URL}/api/admin/ground-sites`,
  ADMIN_GROUND_SITE_ACCESS: (id: string) => `${API_BASE_URL}/api/admin/ground-sites/${encodeURIComponent(id)}/access`,
  ADMIN_USER_GROUND_SITES: (id: string) => `${API_BASE_URL}/api/admin/users/${encodeURIComponent(id)}/ground-sites`,

  // Console Dashboards
  CONSOLE_DASHBOARDS: `${API_BASE_URL}/api/console/dashboards`,
  CONSOLE_DASHBOARD: (id: string) => `${API_BASE_URL}/api/console/dashboards/${id}`,
  CONSOLE_DASHBOARD_LAYOUT: (id: string) => `${API_BASE_URL}/api/console/dashboards/${id}/layout`,
  CONSOLE_DASHBOARD_WIDGETS: (id: string) => `${API_BASE_URL}/api/console/dashboards/${id}/widgets`,
  CONSOLE_DASHBOARD_WIDGET: (id: string, wId: string) => `${API_BASE_URL}/api/console/dashboards/${id}/widgets/${wId}`,
  CONSOLE_TEMPLATES: `${API_BASE_URL}/api/console/dashboards/templates`,
  CONSOLE_DASHBOARD_DUPLICATE: (id: string) => `${API_BASE_URL}/api/console/dashboards/${id}/duplicate`,
};

// Socket.io Configuration
export const SOCKET_CONFIG = {
  URL: API_BASE_URL,
  OPTIONS: {
    transports: ['websocket', 'polling'],
    reconnectionAttempts: 10,
    reconnectionDelay: 1000,
    timeout: 10000
  }
};

// Google OAuth Configuration
export const GOOGLE_CLIENT_ID = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID || 'your-google-client-id-here.apps.googleusercontent.com'; 