/**
 * Module roles and what they allow.
 *
 * A member holds at most one role per module (member_module_roles), in any
 * number of modules. Routes and pages check capabilities, never role names, so
 * changing what a role may do is one edit here. Admins (allowed_users.is_admin)
 * and super admins (ADMIN_PHONES) hold every capability.
 *
 * Support is the existing Recovery call board under its new name.
 */

export const MODULES = {
  logistics: { label: 'Logistics', roles: ['viewer', 'operator', 'manager'] },
  inventory: { label: 'Inventory', roles: ['viewer', 'operator', 'manager'] },
  support: { label: 'Support', roles: ['agent', 'lead'] },
  hr: { label: 'HR', roles: ['manager'] },
  affiliate: { label: 'Affiliates', roles: ['viewer', 'manager', 'finance'] },
  // Customer POs (B2B buyers' purchase orders): the teams that pack and dispatch them, and that invoice them.
  warehouse: { label: 'Warehouse', roles: ['packer'] },
  accounts: { label: 'Accounts', roles: ['accountant'] },
};
export const MODULE_KEYS = Object.keys(MODULES);
export const ROLE_LABELS = { viewer: 'Viewer', operator: 'Operator', manager: 'Manager', agent: 'Agent', lead: 'Lead', finance: 'Finance', packer: 'Packer', accountant: 'Accountant' };

/**
 * Capabilities. Each names one kind of action, enforced on the server:
 *   logistics.view   Orders, shipments, couriers, destinations: read
 *   logistics.edit   Orders and shipments: create, edit, documents, notes,
 *                    Amazon import, reserve/release stock for a shipment, dispatch
 *   logistics.setup  Courier partners and destinations: create, edit
 *   inventory.view   Inventory pages and data: read
 *   inventory.move   Receive, adjust, transfer stock; edit batches; batch documents
 *   inventory.catalog Master SKUs, platform SKUs, master SKU import, suppliers, warehouses
 *   support.work     The call board: carts, statuses, reasons, cart export
 *   hr.view          Jobs, candidates, applications, resumes: read
 *   hr.manage        Jobs: create, edit, publish, close, archive; application
 *                    status and internal notes
 *   affiliate.view        Affiliates, their rates and activity: read
 *   affiliate.manage      Affiliates: create, edit, status, rates, codes and links
 *   affiliate.verify      Professional verification: review documents, approve/reject
 *   affiliate.commissions Commissions: approve, cancel, reverse
 *   affiliate.payouts     Payouts: create, approve, mark paid
 *   custpo.view      Customer POs (purchase orders from B2B buyers, lib/customer-pos.js): read, open the files
 *   custpo.create    Customer POs: upload a PO for a buyer, cancel one before dispatch
 *   custpo.review    Customer POs: check what was packed against the PO; ready for dispatch, or back to packing
 *   custpo.pack      Customer POs: products, quantities and batches packed; packing complete
 *   custpo.dispatch  Customer POs: courier and AWB, which dispatches the PO and deducts its stock
 *   custpo.invoice   Customer POs: upload the tax invoice
 *   Phase 1C uses affiliate.view (read) and affiliate.manage (create, edit,
 *   status, rates); Phase 1D adds affiliate.manage for professional profiles and
 *   documents and affiliate.verify for verification decisions and opening a
 *   document. Commissions and payouts have no route yet.
 */
export const CAPABILITIES = [
  'logistics.view', 'logistics.edit', 'logistics.setup',
  'inventory.view', 'inventory.move', 'inventory.catalog',
  'support.work',
  'hr.view', 'hr.manage',
  // Marketing (Meta Ads, read-only). No module role grants it: admins only in V1.
  'marketing.view',
  'affiliate.view', 'affiliate.manage', 'affiliate.verify', 'affiliate.commissions', 'affiliate.payouts',
  'custpo.view', 'custpo.create', 'custpo.review', 'custpo.pack', 'custpo.dispatch', 'custpo.invoice',
];

export const GRANTS = {
  logistics: {
    viewer: ['logistics.view'],
    // Operations (logistics operators and managers) raise customer POs and check what was packed.
    operator: ['logistics.view', 'logistics.edit', 'custpo.view', 'custpo.create', 'custpo.review'],
    manager: ['logistics.view', 'logistics.edit', 'logistics.setup', 'custpo.view', 'custpo.create', 'custpo.review'],
  },
  inventory: {
    viewer: ['inventory.view'],
    operator: ['inventory.view', 'inventory.move'],
    manager: ['inventory.view', 'inventory.move', 'inventory.catalog'],
  },
  support: {
    // A lead has no extra powers yet; team reports stay admin-only.
    agent: ['support.work'],
    lead: ['support.work'],
  },
  hr: {
    manager: ['hr.view', 'hr.manage'],
  },
  // Verification sits with managers; money (commissions, payouts) with finance, kept apart.
  affiliate: {
    viewer: ['affiliate.view'],
    manager: ['affiliate.view', 'affiliate.manage', 'affiliate.verify'],
    finance: ['affiliate.view', 'affiliate.commissions', 'affiliate.payouts'],
  },
  // Packs customer POs (choosing batches, so it reads stock) and enters the AWB.
  warehouse: {
    packer: ['inventory.view', 'custpo.view', 'custpo.pack', 'custpo.dispatch'],
  },
  accounts: {
    accountant: ['custpo.view', 'custpo.invoice'],
  },
};

export const isValidAssignment = (module, role) => Boolean(GRANTS[module]?.[role]);

/** Capabilities of a resolved member: { admin, roles: { module: role } }. */
export function capabilitiesOf(access) {
  if (!access?.allowed) return [];
  if (access.admin) return [...CAPABILITIES];
  const caps = new Set();
  for (const [module, role] of Object.entries(access.roles || {})) {
    for (const c of GRANTS[module]?.[role] || []) caps.add(c);
  }
  return CAPABILITIES.filter((c) => caps.has(c));
}

export const can = (caps, cap) => (Array.isArray(cap) ? cap.some((c) => caps.includes(c)) : caps.includes(cap));

/**
 * Where a member lands when a page they asked for is not theirs. Never a page
 * they cannot open, so there is no redirect loop; with nothing at all, the
 * "No module access yet" page.
 */
export function homeFor(caps) {
  if (can(caps, 'support.work')) return '/';
  if (can(caps, 'logistics.view')) return '/orders';
  // A packer also reads stock, but their work is the customer PO queue.
  if (can(caps, 'custpo.pack')) return '/customer-pos';
  if (can(caps, 'inventory.view')) return '/inventory';
  if (can(caps, 'hr.view')) return '/hr/jobs';
  if (can(caps, 'affiliate.view')) return '/affiliates';
  if (can(caps, 'custpo.view')) return '/customer-pos';
  return '/no-access';
}

/**
 * The single job the old code understood, for the compatibility fields of
 * /auth/me and for the legacy allowed_users.role column kept for rollback.
 */
export function legacyRole(access) {
  if (access?.admin) return 'admin';
  return access?.roles?.logistics ? 'logistics' : 'caller';
}
