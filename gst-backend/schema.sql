-- ============================================================
-- GST Desk — PostgreSQL schema (PostgreSQL 10 or newer)
-- ------------------------------------------------------------
-- Creates the tables, constraints and indexes this app needs:
--   npm run db:init        (or: psql -U postgres -d gst_desk -f schema.sql)
--
-- SAFE TO RUN AGAIN: it only creates what is missing. It never changes or
-- deletes tables that already exist, so your data is left alone.
-- ============================================================

BEGIN;

-- ---------- users ----------
CREATE TABLE IF NOT EXISTS users (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username   varchar(50)  NOT NULL UNIQUE,
  password   varchar(100) NOT NULL,              -- bcrypt hash only, never plain text
  name       varchar(100) NOT NULL,
  role       varchar(10)  NOT NULL DEFAULT 'User' CHECK (role IN ('Admin','User')),
  created_at timestamptz  NOT NULL DEFAULT now(),
  security_code varchar(100)                     -- bcrypt hash of the employee's Security Code.
                                                -- NULL for Admins: they use the Supreme Code from .env instead.
);

-- Upgrade for databases created before the Security Code existed: adds the
-- column if it is missing. Existing employees start without a code and get
-- one from the admin in User Management.
ALTER TABLE users ADD COLUMN IF NOT EXISTS security_code varchar(100);

-- Small key/value store for things like the firm name (Settings screen).
CREATE TABLE IF NOT EXISTS app_settings (
  key   varchar(50) PRIMARY KEY,
  value text
);

-- ---------- clients ----------
-- assigned_user is a FK to users(username): the UI assigns one employee per
-- client. Deleting a user must NOT delete their clients, so this is
-- ON DELETE SET NULL (the client stays and simply becomes admin-only).
CREATE TABLE IF NOT EXISTS clients (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name              varchar(200) NOT NULL,
  gstin             varchar(15)  UNIQUE CHECK (gstin IS NULL OR gstin ~ '^[0-9A-Z]{15}$'),
  state             varchar(50),
  category          varchar(20)  NOT NULL DEFAULT 'Regular'
                    CHECK (category IN ('Regular','Composition','SEZ','Non-GST','Unregistered')),
  registration_date date,
  authorized_person varchar(100),
  contact_person    varchar(100),
  email             varchar(150),
  phone             varchar(20),
  notes             text,
  assigned_user     varchar(50) REFERENCES users(username) ON UPDATE CASCADE ON DELETE SET NULL,
  created_at        timestamptz  NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS client_portal_tokens (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id integer NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
  token varchar(64) NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_by varchar(50),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_accessed_at timestamptz,
  access_count integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_portal_tokens_token ON client_portal_tokens(token);

-- ---------- filings ----------
-- Deleting a client removes all of its filings (ON DELETE CASCADE).
-- period holds "2026-11" (monthly), "2026-Q3" (quarterly) or "2026" (annual).
CREATE TABLE IF NOT EXISTS filings (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id      integer     NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  return_type    varchar(30) NOT NULL,
  period         varchar(10) NOT NULL,
  due_date       date,
  status         varchar(10) NOT NULL DEFAULT 'Pending'
                 CHECK (status IN ('Pending','Filed','N/A')),
  filing_date    date,
  payment_status varchar(10) NOT NULL DEFAULT 'Pending'
                 CHECK (payment_status IN ('Pending','Paid','NIL','N/A')),
  amount_payable numeric(14,2) NOT NULL DEFAULT 0,
  challan_no     varchar(50),
  turnover       numeric(14,2),
  prof_fee       numeric(12,2) NOT NULL DEFAULT 0,
  notes          text,
  arn            varchar(50),
  acknowledgment_date date,
  acknowledgment_pdf_path text,
  created_at     timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (client_id, return_type, period)          -- one filing per client + return + period
);

ALTER TABLE filings ADD COLUMN IF NOT EXISTS arn varchar(50);
ALTER TABLE filings ADD COLUMN IF NOT EXISTS acknowledgment_date date;
ALTER TABLE filings ADD COLUMN IF NOT EXISTS acknowledgment_pdf_path text;

-- ---------- gstr3b_data ----------
CREATE TABLE IF NOT EXISTS gstr3b_data (
  filing_id  integer PRIMARY KEY REFERENCES filings(id) ON DELETE CASCADE,
  data       jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- gstr2b_imports ----------
CREATE TABLE IF NOT EXISTS gstr2b_imports (
  filing_id    integer PRIMARY KEY REFERENCES filings(id) ON DELETE CASCADE,
  period       varchar(10),
  imported_at  timestamptz NOT NULL DEFAULT now(),
  raw_json     jsonb NOT NULL DEFAULT '{}'::jsonb,
  itc_summary  jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- Duplicate book invoices must remain importable so reconciliation can report
-- them; matching and duplicate checks are handled by the reconciliation workbench.
CREATE TABLE IF NOT EXISTS purchase_register_entries (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  period varchar(10) NOT NULL,
  supplier_gstin varchar(15),
  supplier_name varchar(200),
  invoice_no varchar(50) NOT NULL,
  invoice_date date,
  doc_type varchar(20) DEFAULT 'Invoice',
  taxable_value numeric(14,2) DEFAULT 0,
  igst numeric(14,2) DEFAULT 0,
  cgst numeric(14,2) DEFAULT 0,
  sgst numeric(14,2) DEFAULT 0,
  cess numeric(14,2) DEFAULT 0,
  itc_eligible boolean DEFAULT true,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- document intake staging ----------
CREATE TABLE IF NOT EXISTS invoice_intake (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  period varchar(10) NOT NULL,
  intake_type varchar(20) NOT NULL CHECK (intake_type IN ('sales','purchase')),
  source_filename varchar(255),
  source_file_path text,
  raw_row jsonb NOT NULL DEFAULT '{}'::jsonb,
  parsed_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  suggested_section varchar(20),
  status varchar(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','needs_clarification','ready','imported','rejected')),
  clarifications jsonb NOT NULL DEFAULT '[]'::jsonb,
  imported_ref_id integer,
  created_by varchar(50),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE invoice_intake ADD COLUMN IF NOT EXISTS source_file_path text;
CREATE INDEX IF NOT EXISTS idx_intake_client_period ON invoice_intake(client_id, period, intake_type);
CREATE INDEX IF NOT EXISTS idx_intake_status ON invoice_intake(status);

CREATE TABLE IF NOT EXISTS reconciliation_items (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  period varchar(10) NOT NULL,
  supplier_gstin varchar(15),
  invoice_no varchar(50),
  doc_type varchar(20) DEFAULT 'Invoice',
  match_key varchar(120),
  category varchar(30) NOT NULL,
  books_data jsonb,
  gstr2b_data jsonb,
  diff_taxable numeric(14,2) DEFAULT 0,
  diff_igst numeric(14,2) DEFAULT 0,
  diff_cgst numeric(14,2) DEFAULT 0,
  diff_sgst numeric(14,2) DEFAULT 0,
  diff_cess numeric(14,2) DEFAULT 0,
  status varchar(20) NOT NULL DEFAULT 'Pending',
  remark text,
  updated_by varchar(50),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, period, match_key, category)
);

CREATE TABLE IF NOT EXISTS client_upload_links (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  period varchar(10) NOT NULL,
  token varchar(64) NOT NULL UNIQUE,
  expires_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  note varchar(200),
  created_by varchar(50),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS client_uploads (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  link_id integer REFERENCES client_upload_links(id) ON DELETE SET NULL,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  period varchar(10) NOT NULL,
  upload_type varchar(30) NOT NULL DEFAULT 'Other',
  original_filename varchar(255) NOT NULL,
  stored_filename varchar(255) NOT NULL,
  stored_path text NOT NULL,
  mime_type varchar(100),
  size_bytes integer,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  status varchar(20) NOT NULL DEFAULT 'Received',
  imported_into varchar(30),
  notes text
);

-- ---------- fee ledger, communications and notices ----------
CREATE TABLE IF NOT EXISTS fee_payments (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  filing_id integer REFERENCES filings(id) ON DELETE SET NULL,
  period varchar(10),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  payment_date date NOT NULL DEFAULT CURRENT_DATE,
  mode varchar(30) NOT NULL DEFAULT 'Cash',
  reference_no varchar(100),
  notes text,
  recorded_by varchar(50),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- fee invoices and period close snapshots ----------
CREATE TABLE IF NOT EXISTS fee_invoices (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_no varchar(50) NOT NULL UNIQUE,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  period varchar(10) NOT NULL,
  invoice_date date NOT NULL DEFAULT CURRENT_DATE,
  place_of_supply_state varchar(50),
  base_amount numeric(14,2) NOT NULL DEFAULT 0,
  cgst numeric(14,2) NOT NULL DEFAULT 0,
  sgst numeric(14,2) NOT NULL DEFAULT 0,
  igst numeric(14,2) NOT NULL DEFAULT 0,
  total_amount numeric(14,2) NOT NULL DEFAULT 0,
  status varchar(20) NOT NULL DEFAULT 'Issued' CHECK (status IN ('Draft','Issued','Paid','Cancelled')),
  notes text,
  created_by varchar(50),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, period)
);
CREATE INDEX IF NOT EXISTS idx_fee_invoices_period ON fee_invoices(period);
CREATE INDEX IF NOT EXISTS idx_fee_invoices_client ON fee_invoices(client_id);

CREATE TABLE IF NOT EXISTS period_closes (
  period varchar(10) PRIMARY KEY,
  closed_at timestamptz NOT NULL DEFAULT now(),
  closed_by varchar(50),
  notes text,
  snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  invoices_generated integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS period_close_exclusions (
  period varchar(10) NOT NULL,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  reason varchar(200),
  created_by varchar(50),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (period, client_id)
);

CREATE TABLE IF NOT EXISTS communication_logs (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  filing_id integer REFERENCES filings(id) ON DELETE SET NULL,
  period varchar(10),
  channel varchar(20) NOT NULL CHECK (channel IN ('WhatsApp','Email','Call','Other','Portal Message')),
  template_key varchar(50),
  message text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  sent_by varchar(50)
);
ALTER TABLE communication_logs DROP CONSTRAINT IF EXISTS communication_logs_channel_check;
ALTER TABLE communication_logs ADD CONSTRAINT communication_logs_channel_check
  CHECK (channel IN ('WhatsApp','Email','Call','Other','Portal Message'));

CREATE TABLE IF NOT EXISTS notices (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  notice_type varchar(100) NOT NULL,
  notice_no varchar(100),
  notice_date date,
  received_date date NOT NULL DEFAULT CURRENT_DATE,
  response_due_date date,
  hearing_date date,
  authority varchar(200),
  section_ref varchar(80),
  related_period varchar(20),
  related_return_type varchar(30),
  demand_tax numeric(14,2) NOT NULL DEFAULT 0,
  demand_interest numeric(14,2) NOT NULL DEFAULT 0,
  demand_penalty numeric(14,2) NOT NULL DEFAULT 0,
  demand_total numeric(14,2) NOT NULL DEFAULT 0,
  status varchar(25) NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','In Progress','Responded','Hearing Scheduled','Closed','Dropped','Appeal')),
  priority varchar(10) NOT NULL DEFAULT 'Medium' CHECK (priority IN ('High','Medium','Low')),
  assigned_user varchar(50),
  response_summary text,
  response_date date,
  notes text,
  created_by varchar(50),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notice_documents (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  notice_id integer NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
  doc_type varchar(30) NOT NULL DEFAULT 'Other',
  original_filename varchar(255) NOT NULL,
  stored_filename varchar(255) NOT NULL,
  stored_path text NOT NULL,
  mime_type varchar(100),
  size_bytes integer,
  uploaded_by varchar(50),
  uploaded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notice_status_history (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  notice_id integer NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
  status_from varchar(25),
  status_to varchar(25) NOT NULL,
  note text,
  changed_by varchar(50),
  changed_at timestamptz NOT NULL DEFAULT now()
);

-- The professional fee is recorded on the GSTR-3B only: it covers both the
-- GSTR-1 and the GSTR-3B of that period. Data from before this rule may carry
-- a fee on the GSTR-1 — add it to the matching GSTR-3B, then clear it, so the
-- total fee on record stays the same. Does nothing once the move has run.
UPDATE filings g3b
   SET prof_fee = g3b.prof_fee + g1.prof_fee
  FROM filings g1
 WHERE g1.return_type = 'GSTR-1' AND g3b.return_type = 'GSTR-3B'
   AND g1.client_id = g3b.client_id AND g1.period = g3b.period
   AND g1.prof_fee > 0;
UPDATE filings g1
   SET prof_fee = 0
  FROM filings g3b
 WHERE g1.return_type = 'GSTR-1' AND g3b.return_type = 'GSTR-3B'
   AND g1.client_id = g3b.client_id AND g1.period = g3b.period
   AND g1.prof_fee > 0;

-- ---------- gstr1_entries ----------
-- One JSONB row per GSTR-1 section item. Sprint 1 uses section 'b2b'; the
-- other official sections use the same table as they are added.
CREATE TABLE IF NOT EXISTS gstr1_entries (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  filing_id  integer NOT NULL REFERENCES filings(id) ON DELETE CASCADE,
  section    varchar(20) NOT NULL,
  data       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- tasks ----------
-- client_id is NULL for general office tasks; otherwise it follows the
-- client (ON DELETE CASCADE).
CREATE TABLE IF NOT EXISTS tasks (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title      varchar(300) NOT NULL,
  client_id  integer REFERENCES clients(id) ON DELETE CASCADE,
  due_date   date,
  priority   varchar(10) NOT NULL DEFAULT 'Medium'
             CHECK (priority IN ('High','Medium','Low')),
  status     varchar(10) NOT NULL DEFAULT 'Open'
             CHECK (status IN ('Open','Done')),
  notes      text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Idempotency records for scheduled compliance tasks and backup mirror syncs.
CREATE TABLE IF NOT EXISTS automation_runs (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_key varchar(150) NOT NULL UNIQUE,
  kind varchar(50) NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_kind ON automation_runs(kind);

-- Report-generation history stores metadata only; report files stay client-side.
CREATE TABLE IF NOT EXISTS mis_reports (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_type varchar(30) NOT NULL,
  client_id integer REFERENCES clients(id) ON DELETE SET NULL,
  period varchar(10),
  generated_at timestamptz NOT NULL DEFAULT now(),
  generated_by varchar(50),
  file_path text,
  file_size integer,
  notes text
);
CREATE INDEX IF NOT EXISTS idx_mis_reports_period ON mis_reports(period);

-- ---------- audit_logs ----------
-- History of security-relevant actions: who marked a return as Filed, when an
-- Admin unlocked a filing with the Supreme Code, etc. user_id becomes NULL if
-- the account is ever deleted, but the username stays as a plain snapshot so
-- the history survives.
CREATE TABLE IF NOT EXISTS audit_logs (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    integer     REFERENCES users(id) ON DELETE SET NULL,
  username   varchar(50),
  action     varchar(60) NOT NULL,             -- e.g. FILE_FILING, SUPREME_UNLOCK
  details    jsonb        NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz  NOT NULL DEFAULT now()
);

-- ---------- indexes ----------
CREATE INDEX IF NOT EXISTS idx_clients_assigned  ON clients(assigned_user);
CREATE INDEX IF NOT EXISTS idx_filings_client    ON filings(client_id);
CREATE INDEX IF NOT EXISTS idx_filings_due_date  ON filings(due_date);
CREATE INDEX IF NOT EXISTS idx_gstr1_entries_filing  ON gstr1_entries(filing_id);
CREATE INDEX IF NOT EXISTS idx_gstr1_entries_section ON gstr1_entries(section);
CREATE INDEX IF NOT EXISTS idx_gstr1_entries_data    ON gstr1_entries USING GIN (data);
CREATE INDEX IF NOT EXISTS idx_tasks_client      ON tasks(client_id);
CREATE INDEX IF NOT EXISTS idx_audit_user        ON audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_time        ON audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_pr_client_period ON purchase_register_entries(client_id, period);
CREATE INDEX IF NOT EXISTS idx_recon_client_period ON reconciliation_items(client_id, period);
CREATE INDEX IF NOT EXISTS idx_upload_links_client_period ON client_upload_links(client_id, period);
CREATE INDEX IF NOT EXISTS idx_client_uploads_client_period ON client_uploads(client_id, period);
CREATE INDEX IF NOT EXISTS idx_fee_payments_client_period ON fee_payments(client_id, period);
CREATE INDEX IF NOT EXISTS idx_comm_logs_client_sent ON communication_logs(client_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_notices_client_due ON notices(client_id, response_due_date);
CREATE INDEX IF NOT EXISTS idx_notice_documents_notice ON notice_documents(notice_id);
CREATE INDEX IF NOT EXISTS idx_notice_history_notice ON notice_status_history(notice_id, changed_at DESC);

COMMIT;

-- ============================================================
-- STARTING OVER FROM SCRATCH (erases every client, filing, task and
-- login). Only if you really want an empty database:
--   1. Run these two lines:
--        DROP TABLE IF EXISTS tasks, filings, clients, app_settings, users CASCADE;
--   2. Run this whole script again.
-- For clearing only the clients/filings/tasks (keeping the logins), use
-- Settings → "Clear All Data" inside the app instead.
-- ============================================================
