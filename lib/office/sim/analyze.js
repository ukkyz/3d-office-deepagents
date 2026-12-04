// Deterministic request analyzer: request text -> stories, acceptance criteria, components, risks.
// Each acceptance criterion carries a `flow` that the Playwright generator turns into a test.

export function slugify(s) {
  const t = String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (t || 'request').slice(0, 40).replace(/-+$/, '');
}

const ac = (t, given, when, then, flow) => ({ t, given, when, then, flow });

const CAPS = [
  {
    key: 'tax', kw: ['tax', 'faktur', 'ppn', 'pajak', 'vat', 'npwp'],
    story: 'Tax invoice issuance & validation', route: 'tax-invoices',
    comps: ['Tax Rules Service (effective-dated rates)', 'e-Faktur Adapter'],
    tables: ['tax_invoice', 'tax_invoice_line', 'tax_rate_config'],
    risks: ['Tax rates and thresholds change by regulation → keep as effective-dated configuration; Finance sign-off before release.'],
    acs: [
      ac('Issue a tax invoice from a posted sales invoice',
        'a posted sales invoice for a taxable customer with a valid NPWP',
        'the finance user issues the tax invoice',
        'a tax invoice number is allocated and the status shows "Issued"',
        { role: 'finance.user', open: '/tax-invoices/new', fill: [['customer', 'PT Maju Jaya'], ['npwp', '01.234.567.8-901.000'], ['amount', '10000000']], act: 'issue', expect: { kind: 'text', id: 'status', value: 'Issued' } }),
      ac('Block issuance when the customer NPWP is malformed',
        'a customer record whose NPWP has the wrong format',
        'the finance user issues the tax invoice',
        'an inline NPWP validation error is shown and no number is allocated',
        { role: 'finance.user', open: '/tax-invoices/new', fill: [['customer', 'PT Salah Format'], ['npwp', '123'], ['amount', '5000000']], act: 'issue', expect: { kind: 'text', id: 'error', value: 'NPWP' } }),
    ],
  },
  {
    key: 'inventory', kw: ['inventory', 'stock', 'warehouse', 'gudang', 'transfer'],
    story: 'Multi-warehouse stock transfer', route: 'stock-transfers',
    comps: ['Inventory Ledger Service', 'Warehouse Event Publisher'],
    tables: ['stock_transfer', 'stock_transfer_line', 'stock_ledger_entry'],
    risks: ['Concurrent transfers could oversell stock → optimistic locking on ledger rows and idempotent posting.'],
    acs: [
      ac('Create a transfer between two warehouses',
        'sufficient stock of an item in the source warehouse',
        'the warehouse user submits a transfer request',
        'the transfer is saved with status "Pending approval"',
        { role: 'warehouse.user', open: '/stock-transfers/new', fill: [['source', 'WH-JKT'], ['target', 'WH-SBY'], ['item', 'SKU-1001'], ['qty', '20']], act: 'submit', expect: { kind: 'text', id: 'status', value: 'Pending approval' } }),
      ac('Reject a transfer that exceeds available stock',
        'a source warehouse with only 5 units available',
        'the user requests a transfer of 50 units',
        'the request is rejected with an "insufficient stock" message',
        { role: 'warehouse.user', open: '/stock-transfers/new', fill: [['source', 'WH-JKT'], ['target', 'WH-SBY'], ['item', 'SKU-2002'], ['qty', '50']], act: 'submit', expect: { kind: 'text', id: 'error', value: 'insufficient stock' } }),
    ],
  },
  {
    key: 'payroll', kw: ['payroll', 'gaji', 'bpjs', 'pph', 'salary', 'leave', 'cuti', 'employee'],
    story: 'Payroll calculation run', route: 'payroll-runs',
    comps: ['Payroll Rules Engine (configurable rates)', 'Payslip Generator'],
    tables: ['payroll_run', 'payslip', 'payroll_component_config'],
    risks: ['Statutory rates (BPJS, PPh 21) change → rates live in effective-dated config, never in code.'],
    acs: [
      ac('Calculate a monthly payroll run',
        'active employees with approved attendance for the period',
        'the HR user starts a payroll run for the month',
        'payslips are generated and the run status shows "Calculated"',
        { role: 'hr.user', open: '/payroll-runs/new', fill: [['period', '2026-12']], act: 'calculate', expect: { kind: 'text', id: 'status', value: 'Calculated' } }),
      ac('Prevent a duplicate payroll run for the same period',
        'a payroll run that already exists for the period',
        'the HR user starts another run for the same period',
        'the system blocks it with a "duplicate period" error',
        { role: 'hr.user', open: '/payroll-runs/new', fill: [['period', '2026-12']], act: 'calculate', expect: { kind: 'text', id: 'error', value: 'duplicate period' } }),
    ],
  },
  {
    key: 'sales', kw: ['sales', 'quotation', 'customer', 'penjualan'],
    story: 'Sales order capture', route: 'sales-orders',
    comps: ['Pricing & Discount Service', 'Customer Credit Check'],
    tables: ['sales_order', 'sales_order_line', 'price_list'],
    risks: ['Pricing rules diverge between channels → single pricing service consumed by UI and API.'],
    acs: [
      ac('Create a sales order with correct totals',
        'a customer with an active price list',
        'the sales user adds two lines and saves',
        'the order total equals the sum of line totals and status is "Draft"',
        { role: 'sales.user', open: '/sales-orders/new', fill: [['customer', 'PT Sentosa'], ['item', 'SKU-1001'], ['qty', '3']], act: 'save', expect: { kind: 'text', id: 'status', value: 'Draft' } }),
      ac('Warn when the customer credit limit is exceeded',
        'a customer whose open balance is near the credit limit',
        'the sales user confirms a large order',
        'a credit-limit warning blocks confirmation',
        { role: 'sales.user', open: '/sales-orders/new', fill: [['customer', 'PT Limit Tipis'], ['item', 'SKU-9000'], ['qty', '500']], act: 'confirm', expect: { kind: 'text', id: 'error', value: 'credit limit' } }),
    ],
  },
  {
    key: 'procurement', kw: ['purchase', 'vendor', 'supplier', 'procurement', 'pengadaan'],
    story: 'Purchase request to purchase order', route: 'purchase-orders',
    comps: ['Vendor Master Service', 'Three-way Match Engine'],
    tables: ['purchase_request', 'purchase_order', 'goods_receipt'],
    risks: ['Three-way match tolerance disputes → tolerances are configurable per vendor category.'],
    acs: [
      ac('Convert an approved purchase request into a PO',
        'an approved purchase request with a preferred vendor',
        'the buyer converts the request',
        'a purchase order is created with status "Open"',
        { role: 'buyer.user', open: '/purchase-orders/new', fill: [['request', 'PR-0001'], ['vendor', 'CV Pemasok Utama']], act: 'convert', expect: { kind: 'text', id: 'status', value: 'Open' } }),
      ac('Flag a goods receipt that does not match the PO',
        'a PO for 10 units and a goods receipt for 12',
        'the warehouse user posts the receipt',
        'the receipt is flagged "Match exception"',
        { role: 'warehouse.user', open: '/purchase-orders/receipt', fill: [['po', 'PO-0001'], ['qty', '12']], act: 'post', expect: { kind: 'text', id: 'status', value: 'Match exception' } }),
    ],
  },
  {
    key: 'approval', kw: ['approval', 'approve', 'workflow', 'persetujuan'],
    story: 'Multi-level approval workflow', route: 'approvals',
    comps: ['Workflow & Approval Engine', 'Delegation & Escalation Timer'],
    tables: ['approval_flow', 'approval_step', 'approval_decision'],
    risks: ['Approver absence stalls documents → delegation and escalation timers are mandatory.'],
    acs: [
      ac('Route a document through two approval levels',
        'a submitted document that requires manager then director approval',
        'both approvers approve in order',
        'the document status becomes "Approved"',
        { role: 'manager.user', open: '/approvals/DOC-0001', fill: [['comment', 'Looks good']], act: 'approve', expect: { kind: 'text', id: 'status', value: 'Approved' } }),
      ac('Return a document for rework with a mandatory comment',
        'a document awaiting approval',
        'the approver rejects without entering a comment',
        'the system requires a comment before rejecting',
        { role: 'manager.user', open: '/approvals/DOC-0002', fill: [], act: 'reject', expect: { kind: 'text', id: 'error', value: 'comment' } }),
    ],
  },
  {
    key: 'report', kw: ['report', 'dashboard', 'laporan', 'analytics', 'kpi'],
    story: 'Operational reporting & export', route: 'reports',
    comps: ['Reporting Read-Model', 'Export Service (CSV / XLSX)'],
    tables: ['report_snapshot', 'report_definition'],
    risks: ['Heavy reports slow down OLTP → serve from a read model with scheduled refresh.'],
    acs: [
      ac('Filter a report by period and entity',
        'transactions posted across several periods',
        'the user filters by a period and legal entity',
        'only matching rows are listed and the total matches the filter',
        { role: 'finance.user', open: '/reports', fill: [['period', '2026-11'], ['entity', 'PT Contoh']], act: 'run', expect: { kind: 'visible', id: 'report-table' } }),
    ],
  },
  {
    key: 'integration', kw: ['api', 'integration', 'sync', 'webhook', 'sso', 'integrasi'],
    story: 'External system integration', route: 'integrations',
    comps: ['Integration Gateway', 'Retry & Dead-letter Queue'],
    tables: ['integration_job', 'integration_message'],
    risks: ['Downstream outages lose messages → outbox pattern with retry and dead-letter queue.'],
    acs: [
      ac('Sync a record to the external system',
        'a changed record flagged for synchronisation',
        'the integration job runs',
        'the job shows "Synced" and the message id is stored',
        { role: 'admin.user', open: '/integrations/jobs', fill: [['record', 'REC-0001']], act: 'run', expect: { kind: 'text', id: 'status', value: 'Synced' } }),
    ],
  },
];

function genericCap(title, slug) {
  return {
    key: 'core', story: `${title} — core record lifecycle`, route: slug,
    comps: ['Domain Service', 'Lifecycle Status Engine'],
    tables: [slug.replace(/-/g, '_'), `${slug.replace(/-/g, '_')}_line`],
    risks: ['Scope ambiguity → requirements baseline is frozen at gate G1 and changes go through the playbook change log.'],
    acs: [
      ac('Create a record in Draft', 'an authorised user on the create screen', 'the user fills the mandatory fields and saves', 'the record is stored with status "Draft"',
        { role: 'app.user', open: `/${slug}/new`, fill: [['name', 'Sample record'], ['amount', '1000000']], act: 'save', expect: { kind: 'text', id: 'status', value: 'Draft' } }),
      ac('Submit a record for processing', 'a saved Draft record', 'the user submits it', 'the status changes to "Submitted"',
        { role: 'app.user', open: `/${slug}/new`, fill: [['name', 'Sample record'], ['amount', '1000000']], act: 'submit', expect: { kind: 'text', id: 'status', value: 'Submitted' } }),
    ],
  };
}

export function analyze({ type, title, details }, rng) {
  const slug = slugify(title);
  const text = `${title} ${details || ''}`.toLowerCase();
  let caps = CAPS.filter((c) => c.kw.some((k) => text.includes(k))).slice(0, 4);
  if (!caps.length) caps = [genericCap(title, slug)];
  const mainRoute = caps[0].route;

  const stories = [];
  let sn = 0;
  const addStory = (title2, prio, cap, acs, role = 'Business owner') => {
    sn++;
    stories.push({ id: `US-${String(sn).padStart(2, '0')}`, title: title2, cap, prio, role, acs: acs.map((a) => ({ ...a })) });
  };
  caps.forEach((c) => addStory(c.story, 'Must', c.key, c.acs));
  addStory('Role-based access control', 'Must', 'rbac', [
    ac('Authorised role can open the module', 'a user holding the module role', 'the user opens the module', 'the list page is displayed',
      { role: 'app.user', open: `/${mainRoute}`, fill: [], act: null, expect: { kind: 'visible', id: 'list-page' } }),
    ac('Unauthorised role is denied', 'a user without the module role', 'the user opens the module URL', 'a 403 "Forbidden" page is displayed',
      { role: 'viewer.noaccess', open: `/${mainRoute}`, fill: [], act: null, expect: { kind: 'visible', id: 'forbidden' } }),
  ], 'Security officer');
  addStory('Audit trail for every change', 'Should', 'audit', [
    ac('A change creates an audit entry', 'a record that was just modified', 'the auditor opens the audit log',
      'an entry shows who, what, before/after values and timestamp',
      { role: 'auditor.user', open: '/audit-log', fill: [['entity', mainRoute]], act: 'search', expect: { kind: 'visible', id: 'audit-row' } }),
  ], 'Internal auditor');
  if (type === 'enhancement') {
    addStory('Regression safety for existing flows', 'Must', 'regression', [
      ac('Existing list still loads legacy records', 'legacy records created before this change', 'the user opens the existing list',
        'legacy records are listed unchanged',
        { role: 'app.user', open: `/${mainRoute}`, fill: [], act: null, expect: { kind: 'visible', id: 'list-page' } }),
    ], 'Existing users');
    addStory('Backward-compatible data migration', 'Must', 'migration', [
      ac('Migrated records get safe defaults', 'records migrated by the expand/contract script', 'the user opens a migrated record',
        'new fields show their default values',
        { role: 'app.user', open: `/${mainRoute}/LEGACY-0001`, fill: [], act: null, expect: { kind: 'visible', id: 'detail-page' } }),
    ], 'Data owner');
  } else {
    addStory('Master data & configuration', 'Should', 'config', [
      ac('Admin maintains configuration values', 'an administrator on the settings page', 'the admin changes a configuration value and saves',
        'the new value is stored with an effective date',
        { role: 'admin.user', open: '/settings', fill: [['key', 'default-currency'], ['value', 'IDR']], act: 'save', expect: { kind: 'text', id: 'status', value: 'Saved' } }),
    ], 'System administrator');
  }

  // IDs for ACs and test cases
  let an = 0;
  stories.forEach((s) => {
    s.points = [2, 3, 5, 8][Math.floor(rng() * 4)];
    s.acs.forEach((a) => {
      an++;
      a.id = `AC-${String(an).padStart(2, '0')}`;
      a.tc = `TC-${String(an).padStart(2, '0')}`;
      a.story = s.id;
    });
  });

  const base = ['Web UI module', 'Domain API service', 'Workflow & status engine', 'RBAC & Audit service', 'ERP core adapter'];
  const isEnh = type === 'enhancement';
  return {
    slug, mainRoute, stories,
    modules: caps.map((c) => c.key),
    components: [...base, ...caps.flatMap((c) => c.comps)],
    tables: caps.flatMap((c) => c.tables),
    risks: [
      ...caps.flatMap((c) => c.risks),
      'Late scope change → frozen at G1; change requests recorded in the playbook change log.',
      isEnh ? 'Regression in existing ERP flows → regression story is mandatory and runs in every iteration.' : 'Unknown legacy data quality → data profiling before any import.',
      'Flaky UI tests → data-testid contract owned by Frontend; Playwright auto-wait only, no fixed sleeps.',
    ],
    nfrs: [
      'p95 response time < 400 ms for list and detail views',
      'Availability 99.5 % during business hours (06:00–22:00 WIB)',
      'All changes audited; audit retention ≥ 5 years',
      'UI available in id-ID and en-US; WCAG 2.1 AA for core forms',
      'Secrets in vault; PII masked in logs',
    ],
    adrs: [
      ['ADR-001', isEnh ? 'Extend the existing ERP core as a bounded module' : 'Deliver as a modular monolith first, extractable later', 'Lowest integration risk and a single transaction boundary.'],
      ['ADR-002', 'Business rules and statutory rates are effective-dated configuration', 'Regulatory change must not require a deployment.'],
      ['ADR-003', 'Playwright is the E2E contract; tests are written before code (TDD)', 'Acceptance criteria stay executable and traceable.'],
      ['ADR-004', 'Feature-flagged canary rollout (10 % → 100 %)', 'Fast rollback without redeploy.'],
      ...(isEnh ? [['ADR-005', 'Expand/contract migrations with versioned API', 'Existing consumers keep working during rollout.']] : []),
    ],
  };
}
