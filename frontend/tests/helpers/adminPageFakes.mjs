// Stand-ins for the Admin Panel's child components (tests/helpers/adminPageHarness.mjs). The harness
// never calls child components; these exist so a test can find each one in the rendered tree by
// identity (node.type === SuperAdminOverview) and read the props the page passed.
export function SuperAdminOverview() { return null; }
export function GroundSiteAccessPanel() { return null; }
export function CreateUserModal() { return null; }
export function EditUserDrawer() { return null; }
