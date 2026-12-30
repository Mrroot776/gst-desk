/* ============================================================
   GST Desk — backend API  (Express 5 + PostgreSQL)
   ------------------------------------------------------------
   One-time setup (inside this folder):
     1. npm install              download the packages
     2. npm run db:init          create the tables (safe to repeat; it
                                never touches existing data)
     3. Copy .env.example to .env and fill in your PGPASSWORD.
        Also set there: JWT_SECRET (the file shows how to generate one) and
        SUPREME_CODE — the code an Admin types to edit or correct a filing.
   Start the server:
     npm start
   Run the automated tests (uses a throwaway database):
     npm test
   The first start on an empty users table seeds an "admin" account
   (password taken from SEED_ADMIN_PASSWORD in .env, default admin123).
   Then open:  http://localhost:3000/gst-desk.html
   ============================================================ */
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const cron = require('node-cron');
const multer = require('multer');
const { extractInvoiceFromFile } = require('./ai-vision');
const { buildGstr1Json, fpFromPeriod, supplierStateCode } = require('./gstr1-json-builder');
const { mapGstr1Json, gstr1ImportKey, periodFromFp } = require('./gstr1-json-import');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const JWT_SECRET = process.env.JWT_SECRET || '';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '12h';
const BCRYPT_ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);
/* The Supreme Code: what an Admin must enter to edit, correct or delete a
   filing. Lives only in .env — never in the database, never sent to the page. */
const SUPREME_CODE = process.env.SUPREME_CODE || '';
/* Bumped whenever the API changes in a way the page depends on, so a page
   served by a newer file but talking to an older running server says so. */
const API_VERSION = 22;

function lanUrls() {
  const urls = new Set();
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (!address.internal && (address.family === 'IPv4' || address.family === 4))
        urls.add(`http://${address.address}:${PORT}/gst-desk.html`);
    }
  }
  return [...urls].sort();
}

function databaseName() {
  if (process.env.PGDATABASE) return process.env.PGDATABASE;
  if (process.env.DATABASE_URL) {
    try { return decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.replace(/^\/+/, '')); }
    catch { /* use the local default below */ }
  }
  return 'gst_desk';
}

if (!JWT_SECRET) {
  console.error('✖ JWT_SECRET is missing. Copy .env.example to .env and set it (instructions inside).');
  process.exit(1);
}
if (!/^[A-Za-z0-9]{6,64}$/.test(SUPREME_CODE)) {
  console.error('✖ SUPREME_CODE is missing or invalid in .env.');
  console.error('  Set it to 6–64 letters/digits: it is the code an Admin enters to edit or correct a filing.');
  process.exit(1);
}
const SUPREME_BUF = Buffer.from(SUPREME_CODE);

/* ---------- database ---------- */
/* Locally (and on most hosts) the five PG* variables are used. Cloud databases
   such as Neon or Supabase hand you one connection string instead — set it as
   DATABASE_URL and it takes priority automatically. Their certificates need
   SSL; set PGSSL=disable to turn that off for a local DATABASE_URL. */
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false },
    })
  : new Pool({
      host: process.env.PGHOST || 'localhost',
      port: Number(process.env.PGPORT || 5432),
      database: process.env.PGDATABASE || 'gst_desk',
      user: process.env.PGUSER || 'postgres',
      password: process.env.PGPASSWORD || '',
    });

const CATEGORIES = ['Regular', 'Composition', 'SEZ', 'Non-GST', 'Unregistered'];
const FILING_STATUSES = ['Pending', 'Filed', 'N/A'];
const PAYMENT_STATUSES = ['Pending', 'Paid', 'NIL', 'N/A'];
const PRIORITIES = ['High', 'Medium', 'Low'];
const ROLES = ['Admin', 'User'];
const MIN_PASSWORD = 4;
/* Security Codes (employees): letters and digits only. Compared and stored in
   upper case, so they are not case-sensitive when typed. */
const CODE_RE = /^[A-Za-z0-9]{6,32}$/;
const CODE_MAX_TRIES = 5;                    // wrong attempts before a short lockout
const CODE_LOCK_MS = 10 * 60 * 1000;         // 10 minutes
const NO_PAYMENT = ['GSTR-1', 'ITC-04', 'GSTR-9', 'GSTR-9C'];   // return types that never carry a tax payment
/* GSTR-1 sections kept in gstr1_entries. */
const GSTR1_SECTION_KEYS = [
  'b2b', 'b2cl', 'b2cs', 'cdnr', 'cdnur', 'exp', 'at', 'atadj', 'exemp', 'hsn', 'docs', 'eco',
  'ecoab2b', 'ecob2b', 'ecob2c', 'ecourp2b', 'ecourp2c',
  'b2ba', 'b2cla', 'b2csa', 'cdra', 'cdnura', 'expa', 'ata', 'atadja', 'ecoa',
];
const GSTR3B_JSON_VERSION = 'GST3.2.1';
const GSTR3B_DEFAULTS = {
  outward: {
    taxable: { taxable_value: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 },
    zero_rated: { taxable_value: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 },
    nil_exempt: { taxable_value: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 },
    rcm_inward: { taxable_value: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 },
    nongst: { taxable_value: 0 },
  },
  itc_available: {
    import_goods: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
    import_services: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
    inward_registered: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
    inward_unregistered: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
    reversal: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
    net_itc: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
  },
  exempt_inward: {
    inter_state: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
    intra_state: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
  },
  payment: {
    igst: { payable: 0, itc_used: 0, cash_paid: 0, interest: 0, late_fee: 0 },
    cgst: { payable: 0, itc_used: 0, cash_paid: 0, interest: 0, late_fee: 0 },
    sgst: { payable: 0, itc_used: 0, cash_paid: 0, interest: 0, late_fee: 0 },
    cess: { payable: 0, itc_used: 0, cash_paid: 0, interest: 0, late_fee: 0 },
  },
  tds_tcs: { tds: 0, tcs: 0 },
};
/* Used only by the legacy-invoice migration to infer a place of supply from
   the first two characters of the buyer's GSTIN. */
const GST_STATE_NAMES = {
  '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh',
  '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur',
  '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '26': 'Dadra & Nagar Haveli and Daman & Diu', '27': 'Maharashtra', '29': 'Karnataka',
  '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman & Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
  '97': 'Other Territory',
};
/* The professional fee belongs to the GSTR-3B (it covers GSTR-1 + GSTR-3B).
   Older data may still carry it on the GSTR-1: add it to the matching GSTR-3B,
   then clear it, so the total fee on record stays the same. Safe to repeat. */
const MOVE_G1_FEES = [
  `UPDATE filings g3b SET prof_fee = g3b.prof_fee + g1.prof_fee
      FROM filings g1
     WHERE g1.return_type = 'GSTR-1' AND g3b.return_type = 'GSTR-3B'
       AND g1.client_id = g3b.client_id AND g1.period = g3b.period AND g1.prof_fee > 0`,
  `UPDATE filings g1 SET prof_fee = 0
      FROM filings g3b
     WHERE g1.return_type = 'GSTR-1' AND g3b.return_type = 'GSTR-3B'
       AND g1.client_id = g3b.client_id AND g1.period = g3b.period AND g1.prof_fee > 0`,
];
/* Statements that bring a database created by an older version up to date. */
const UPGRADE_SQL = [
  'ALTER TABLE users ADD COLUMN IF NOT EXISTS security_code varchar(100)',
  'ALTER TABLE filings ADD COLUMN IF NOT EXISTS arn varchar(50)',
  'ALTER TABLE filings ADD COLUMN IF NOT EXISTS acknowledgment_date date',
  'ALTER TABLE filings ADD COLUMN IF NOT EXISTS acknowledgment_pdf_path text',
  `CREATE TABLE IF NOT EXISTS gstr3b_data (
     filing_id integer PRIMARY KEY REFERENCES filings(id) ON DELETE CASCADE,
     data jsonb NOT NULL DEFAULT '{}'::jsonb,
     updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS gstr2b_imports (
     filing_id integer PRIMARY KEY REFERENCES filings(id) ON DELETE CASCADE,
     period varchar(10), imported_at timestamptz NOT NULL DEFAULT now(),
     raw_json jsonb NOT NULL DEFAULT '{}'::jsonb,
     itc_summary jsonb NOT NULL DEFAULT '{}'::jsonb)`,
  `CREATE TABLE IF NOT EXISTS purchase_register_entries (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     period varchar(10) NOT NULL, supplier_gstin varchar(15), supplier_name varchar(200),
     invoice_no varchar(50) NOT NULL, invoice_date date, doc_type varchar(20) DEFAULT 'Invoice',
     taxable_value numeric(14,2) DEFAULT 0, igst numeric(14,2) DEFAULT 0,
     cgst numeric(14,2) DEFAULT 0, sgst numeric(14,2) DEFAULT 0, cess numeric(14,2) DEFAULT 0,
     itc_eligible boolean DEFAULT true, notes text, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS invoice_intake (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     period varchar(10) NOT NULL,
     intake_type varchar(20) NOT NULL CHECK (intake_type IN ('sales','purchase')),
     source_filename varchar(255), raw_row jsonb NOT NULL DEFAULT '{}'::jsonb,
     parsed_data jsonb NOT NULL DEFAULT '{}'::jsonb, suggested_section varchar(20),
     status varchar(20) NOT NULL DEFAULT 'pending'
       CHECK (status IN ('pending','needs_clarification','ready','imported','rejected')),
     clarifications jsonb NOT NULL DEFAULT '[]'::jsonb, imported_ref_id integer,
     created_by varchar(50), created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now())`,
  'ALTER TABLE invoice_intake ADD COLUMN IF NOT EXISTS source_file_path text',
  'CREATE INDEX IF NOT EXISTS idx_intake_client_period ON invoice_intake(client_id, period, intake_type)',
  'CREATE INDEX IF NOT EXISTS idx_intake_status ON invoice_intake(status)',
  // An older schema may have installed a unique key; duplicates are data the
  // reconciliation workbench must retain and report, not reject.
  `DO $$ DECLARE constraint_name text; BEGIN
     FOR constraint_name IN SELECT conname FROM pg_constraint
       WHERE conrelid='purchase_register_entries'::regclass AND contype='u'
     LOOP EXECUTE format('ALTER TABLE purchase_register_entries DROP CONSTRAINT %I', constraint_name); END LOOP;
   END $$`,
  `CREATE TABLE IF NOT EXISTS reconciliation_items (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     period varchar(10) NOT NULL, supplier_gstin varchar(15), invoice_no varchar(50),
     doc_type varchar(20) DEFAULT 'Invoice', match_key varchar(120), category varchar(30) NOT NULL,
     books_data jsonb, gstr2b_data jsonb, diff_taxable numeric(14,2) DEFAULT 0,
     diff_igst numeric(14,2) DEFAULT 0, diff_cgst numeric(14,2) DEFAULT 0,
     diff_sgst numeric(14,2) DEFAULT 0, diff_cess numeric(14,2) DEFAULT 0,
     status varchar(20) NOT NULL DEFAULT 'Pending', remark text, updated_by varchar(50),
     updated_at timestamptz NOT NULL DEFAULT now(),
     UNIQUE (client_id, period, match_key, category))`,
  'CREATE INDEX IF NOT EXISTS idx_pr_client_period ON purchase_register_entries(client_id, period)',
  'CREATE INDEX IF NOT EXISTS idx_recon_client_period ON reconciliation_items(client_id, period)',
  `CREATE TABLE IF NOT EXISTS client_upload_links (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     period varchar(10) NOT NULL, token varchar(64) NOT NULL UNIQUE,
     expires_at timestamptz, active boolean NOT NULL DEFAULT true,
     note varchar(200), created_by varchar(50), created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS client_uploads (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     link_id integer REFERENCES client_upload_links(id) ON DELETE SET NULL,
     client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     period varchar(10) NOT NULL, upload_type varchar(30) NOT NULL DEFAULT 'Other',
     original_filename varchar(255) NOT NULL, stored_filename varchar(255) NOT NULL,
     stored_path text NOT NULL, mime_type varchar(100), size_bytes integer,
     uploaded_at timestamptz NOT NULL DEFAULT now(), status varchar(20) NOT NULL DEFAULT 'Received',
     imported_into varchar(30), notes text)`,
  `CREATE TABLE IF NOT EXISTS client_portal_tokens (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     client_id integer NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
     token varchar(64) NOT NULL UNIQUE, active boolean NOT NULL DEFAULT true,
     created_by varchar(50), created_at timestamptz NOT NULL DEFAULT now(),
     last_accessed_at timestamptz, access_count integer NOT NULL DEFAULT 0)`,
  'CREATE INDEX IF NOT EXISTS idx_portal_tokens_token ON client_portal_tokens(token)',
  `CREATE TABLE IF NOT EXISTS fee_payments (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     filing_id integer REFERENCES filings(id) ON DELETE SET NULL,
     period varchar(10), amount numeric(12,2) NOT NULL CHECK (amount > 0),
     payment_date date NOT NULL DEFAULT CURRENT_DATE, mode varchar(30) NOT NULL DEFAULT 'Cash',
     reference_no varchar(100), notes text, recorded_by varchar(50),
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS fee_invoices (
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
     UNIQUE (client_id, period))`,
  'CREATE INDEX IF NOT EXISTS idx_fee_invoices_period ON fee_invoices(period)',
  'CREATE INDEX IF NOT EXISTS idx_fee_invoices_client ON fee_invoices(client_id)',
  `CREATE TABLE IF NOT EXISTS period_closes (
     period varchar(10) PRIMARY KEY,
     closed_at timestamptz NOT NULL DEFAULT now(),
     closed_by varchar(50),
     notes text,
     snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
     invoices_generated integer NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS period_close_exclusions (
     period varchar(10) NOT NULL,
     client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     reason varchar(200),
     created_by varchar(50),
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (period, client_id))`,
  `CREATE TABLE IF NOT EXISTS communication_logs (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     filing_id integer REFERENCES filings(id) ON DELETE SET NULL,
     period varchar(10), channel varchar(20) NOT NULL CHECK (channel IN ('WhatsApp','Email','Call','Other','Portal Message')),
     template_key varchar(50), message text NOT NULL, sent_at timestamptz NOT NULL DEFAULT now(),
     sent_by varchar(50))`,
  'ALTER TABLE communication_logs DROP CONSTRAINT IF EXISTS communication_logs_channel_check',
  `ALTER TABLE communication_logs ADD CONSTRAINT communication_logs_channel_check
     CHECK (channel IN ('WhatsApp','Email','Call','Other','Portal Message'))`,
  `CREATE TABLE IF NOT EXISTS notices (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     notice_type varchar(100) NOT NULL, notice_no varchar(100), notice_date date,
     received_date date NOT NULL DEFAULT CURRENT_DATE, response_due_date date, hearing_date date,
     authority varchar(200), section_ref varchar(80), related_period varchar(20), related_return_type varchar(30),
     demand_tax numeric(14,2) NOT NULL DEFAULT 0, demand_interest numeric(14,2) NOT NULL DEFAULT 0,
     demand_penalty numeric(14,2) NOT NULL DEFAULT 0, demand_total numeric(14,2) NOT NULL DEFAULT 0,
     status varchar(25) NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','In Progress','Responded','Hearing Scheduled','Closed','Dropped','Appeal')),
     priority varchar(10) NOT NULL DEFAULT 'Medium' CHECK (priority IN ('High','Medium','Low')),
     assigned_user varchar(50), response_summary text, response_date date, notes text,
     created_by varchar(50), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS notice_documents (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     notice_id integer NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
     doc_type varchar(30) NOT NULL DEFAULT 'Other', original_filename varchar(255) NOT NULL,
     stored_filename varchar(255) NOT NULL, stored_path text NOT NULL, mime_type varchar(100),
     size_bytes integer, uploaded_by varchar(50), uploaded_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS notice_status_history (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     notice_id integer NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
     status_from varchar(25), status_to varchar(25) NOT NULL, note text, changed_by varchar(50),
     changed_at timestamptz NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS idx_upload_links_client_period ON client_upload_links(client_id, period)',
  'CREATE INDEX IF NOT EXISTS idx_client_uploads_client_period ON client_uploads(client_id, period)',
  'CREATE INDEX IF NOT EXISTS idx_fee_payments_client_period ON fee_payments(client_id, period)',
  'CREATE INDEX IF NOT EXISTS idx_comm_logs_client_sent ON communication_logs(client_id, sent_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_notices_client_due ON notices(client_id, response_due_date)',
  'CREATE INDEX IF NOT EXISTS idx_notice_documents_notice ON notice_documents(notice_id)',
  'CREATE INDEX IF NOT EXISTS idx_notice_history_notice ON notice_status_history(notice_id, changed_at DESC)',
  `CREATE TABLE IF NOT EXISTS automation_runs (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     run_key varchar(150) NOT NULL UNIQUE,
     kind varchar(50) NOT NULL,
     details jsonb NOT NULL DEFAULT '{}'::jsonb,
     created_at timestamptz NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS idx_automation_runs_kind ON automation_runs(kind)',
  `CREATE TABLE IF NOT EXISTS mis_reports (
     id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     report_type varchar(30) NOT NULL,
     client_id integer REFERENCES clients(id) ON DELETE SET NULL,
     period varchar(10),
     generated_at timestamptz NOT NULL DEFAULT now(),
     generated_by varchar(50),
     file_path text,
     file_size integer,
     notes text)`,
  'CREATE INDEX IF NOT EXISTS idx_mis_reports_period ON mis_reports(period)',
  ...MOVE_G1_FEES,
  `CREATE TABLE IF NOT EXISTS gstr1_entries (
     id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     filing_id  integer NOT NULL REFERENCES filings(id) ON DELETE CASCADE,
     section    varchar(20) NOT NULL,
     data       jsonb NOT NULL DEFAULT '{}'::jsonb,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS idx_gstr1_entries_filing  ON gstr1_entries(filing_id)',
  'CREATE INDEX IF NOT EXISTS idx_gstr1_entries_section ON gstr1_entries(section)',
  'CREATE INDEX IF NOT EXISTS idx_gstr1_entries_data    ON gstr1_entries USING GIN (data)',
  `CREATE TABLE IF NOT EXISTS audit_logs (
     id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     user_id    integer     REFERENCES users(id) ON DELETE SET NULL,
     username   varchar(50),
     action     varchar(60) NOT NULL,
     details    jsonb        NOT NULL DEFAULT '{}'::jsonb,
     created_at timestamptz  NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_logs(created_at)',
];
// Fields an employee may update on a filing (everything else is admin-only).
const USER_FILING_FIELDS = ['status', 'filingDate', 'paymentStatus', 'amount', 'amountPayable', 'challanNo', 'turnover', 'profFee', 'notes'];

/* ---------- small helpers ---------- */
const httpError = (status, message, body = null) => { const e = new Error(message); e.status = status; e.body = body; return e; };
const str = (v) => (v === undefined || v === null ? '' : String(v)).trim();
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const nullIfEmpty = (v) => { const s = str(v); return s === '' ? null : s; };
const numOrNull = (v) => {
  const s = str(v);
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) throw httpError(400, `"${s}" is not a valid amount`);
  return n;
};
const isoLocal = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const dateOrNull = (v, label) => {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return isoLocal(v);
  const s = str(v);
  if (s === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw httpError(400, `${label} must be YYYY-MM-DD (got "${s}")`);
  return s;
};
/* For backups: never throws — accepts Date objects, ISO dates and dd/mm/yyyy text. */
function parseAnyDate(v) {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return isoLocal(v);
  const s = String(v).trim();
  if (!s) return null;
  const m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
  if (m) return m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0');
  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(s)) return s.slice(0, 10);   // "2020-04-01 00:00:00"
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
const safeNum = (v) => { const s = str(v); if (s === '') return null; const n = Number(s); return Number.isFinite(n) && n >= 0 ? n : null; };

/* Column lists — dates are returned as "YYYY-MM-DD" text so the frontend
   keeps working with plain strings. */
const CLIENT_COLS = `id, name, gstin, state, category,
  to_char(registration_date,'YYYY-MM-DD') AS registration_date,
  authorized_person, contact_person, email, phone, notes, assigned_user`;
const FILING_COLS = (p = '') => `${p}id, ${p}client_id, ${p}return_type, ${p}period,
  to_char(${p}due_date,'YYYY-MM-DD') AS due_date, ${p}status,
  to_char(${p}filing_date,'YYYY-MM-DD') AS filing_date, ${p}payment_status,
  ${p}amount_payable, ${p}challan_no, ${p}turnover, ${p}prof_fee, ${p}notes,
  ${p}arn, to_char(${p}acknowledgment_date,'YYYY-MM-DD') AS acknowledgment_date,
  ${p}acknowledgment_pdf_path`;
const TASK_COLS = (p = '') => `${p}id, ${p}title, ${p}client_id,
  to_char(${p}due_date,'YYYY-MM-DD') AS due_date, ${p}priority, ${p}status, ${p}notes`;

/* Rows leave the API in exactly the camelCase shapes gst-desk.html already
   uses: ids as strings, amount_payable as `amount`, assignedUsers as a
   one-element array. */
const mapClient = (r) => ({
  id: String(r.id), name: r.name, gstin: r.gstin || '', state: r.state || '',
  category: r.category, registrationDate: r.registration_date || '',
  authorizedPerson: r.authorized_person || '', contactName: r.contact_person || '',
  email: r.email || '', phone: r.phone || '', notes: r.notes || '',
  assignedUsers: r.assigned_user ? [r.assigned_user] : [],
});
const mapFiling = (r) => ({
  id: String(r.id), clientId: String(r.client_id), returnType: r.return_type,
  period: r.period, dueDate: r.due_date || '', status: r.status,
  filingDate: r.filing_date || '', paymentStatus: r.payment_status,
  amount: r.amount_payable == null ? '' : String(r.amount_payable),
  challanNo: r.challan_no || '',
  turnover: r.turnover == null ? '' : String(r.turnover),
  profFee: r.prof_fee == null ? '' : String(r.prof_fee),
  notes: r.notes || '',
  arn: r.arn || '', acknowledgmentDate: r.acknowledgment_date || '',
  hasAcknowledgmentPdf: !!r.acknowledgment_pdf_path,
  hasGstr2b: !!r.has_gstr2b,
});
const mapTask = (r) => ({
  id: String(r.id), title: r.title,
  clientId: r.client_id == null ? '' : String(r.client_id),
  dueDate: r.due_date || '', priority: r.priority, status: r.status, notes: r.notes || '',
});
const mapGstr1Entry = (r) => ({
  id: String(r.id),
  filingId: String(r.filing_id),
  section: r.section,
  data: r.data || {},
  updatedAt: r.updated_at ? r.updated_at.toISOString() : null,
});

/* ---------- auth ---------- */
function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not signed in' });
  try { req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch { return res.status(401).json({ error: 'Session expired — please sign in again' }); }
}
function adminOnly(req, res, next) {
  if (req.user.role !== 'Admin') return res.status(403).json({ error: 'Admin access only' });
  next();
}

/* ---------- Security Code (employees) and Supreme Code (admin) ---------- */
/* These codes authorise changes to a filing, so every check below runs on the
   server, inside the route that makes the change — not only in the page. */

/* Brute-force guard: N wrong codes for one account → a short lockout. */
const codeAttempts = new Map();   // "username:kind" -> { count, resetAt }
function codeLocked(key) {
  const a = codeAttempts.get(key);
  if (!a) return false;
  if (Date.now() >= a.resetAt) { codeAttempts.delete(key); return false; }
  return a.count >= CODE_MAX_TRIES;
}
function noteCodeAttempt(key, ok) {
  if (ok) { codeAttempts.delete(key); return; }
  const a = codeAttempts.get(key) || { count: 0, resetAt: Date.now() + CODE_LOCK_MS };
  a.count += 1;
  codeAttempts.set(key, a);
}

function isSupremeCode(code) {
  // Letters/digits only, so equal text length means equal byte length and the
  // constant-time compare below can never throw.
  if (typeof code !== 'string' || !/^[A-Za-z0-9]+$/.test(code)) return false;
  const buf = Buffer.from(code);
  return buf.length === SUPREME_BUF.length && crypto.timingSafeEqual(buf, SUPREME_BUF);
}

/* A User's Security Code is checked only against their own stored hash.
   Returns 'missing' when the account has no code yet. */
async function securityCodeMatches(username, code) {
  const { rows } = await pool.query('SELECT security_code FROM users WHERE username=$1', [username]);
  const hash = rows.length ? rows[0].security_code : null;
  if (!hash) return 'missing';
  if (typeof code !== 'string' || !code.trim()) return false;
  return bcrypt.compare(code.trim().toUpperCase(), hash);
}

/* Check a code for the signed-in account. Returns { ok, empty, missing } so the
   caller can say "enter a code", "no code set yet" or "wrong code". Counts
   failed attempts. */
async function checkCode(user, kind, code) {
  const key = user.username + ':' + kind;
  if (codeLocked(key)) throw httpError(429, 'Too many wrong codes. Try again in a few minutes.');
  const empty = !str(code);
  const res = kind === 'supreme' ? isSupremeCode(code) : await securityCodeMatches(user.username, code);
  const missing = res === 'missing';     // the employee has not been given a code
  const ok = res === true;
  if (!empty) noteCodeAttempt(key, ok);   // a missing code is not a guess; only wrong ones count
  return { ok, empty, missing };
}
const NO_CODE_MSG = 'You have no Security Code yet. Ask your Admin to set one in User Management.';

/* Admins are read-only on filings unless they present the Supreme Code. */
async function requireSupreme(req, what) {
  const { ok, empty } = await checkCode(req.user, 'supreme', req.body.supremeCode);
  if (!ok) throw httpError(403, empty ? 'Enter the Supreme Code ' + what + '.' : 'Wrong Supreme Code.');
}

/* Validate a Security Code for a User account and return its hash.
   Rules: 6–32 letters/digits, and not already used by another user. */
async function prepareSecurityCode(code, username) {
  if (!code) throw httpError(400, 'Security Code is required for a User (6–32 letters or digits)');
  if (!CODE_RE.test(code)) throw httpError(400, 'Security Code must be 6–32 letters or digits (no spaces or symbols)');
  const others = await pool.query('SELECT username, security_code FROM users WHERE security_code IS NOT NULL');
  for (const row of others.rows) {
    if (row.username === username) continue;
    if (await bcrypt.compare(code.toUpperCase(), row.security_code))
      throw httpError(400, 'That Security Code is already used by another user');
  }
  return bcrypt.hash(code.toUpperCase(), BCRYPT_ROUNDS);
}

/* The route itself (POST /api/verify-code) is registered further down, below
   the sign-in check, so it is only reachable with a valid session. */

/* ---------- payload validation ---------- */
async function clientPayload(m) {
  const name = str(m.name);
  if (!name) throw httpError(400, 'Client name is required');
  if (name.length > 200) throw httpError(400, 'Client name is too long');
  const gstin = str(m.gstin).toUpperCase();
  if (gstin && !/^[0-9A-Z]{15}$/.test(gstin)) throw httpError(400, 'GSTIN must be 15 letters/digits (got "' + gstin + '")');
  const category = str(m.category) || 'Regular';
  if (!CATEGORIES.includes(category)) throw httpError(400, 'Unknown category: ' + category);
  const email = str(m.email);
  if (email && !email.includes('@')) throw httpError(400, 'Email address looks invalid');
  let assignedUser;
  if (Array.isArray(m.assignedUsers)) assignedUser = str(m.assignedUsers[0]);
  else assignedUser = str(m.assigned_user);
  if (assignedUser) {
    const u = await pool.query('SELECT 1 FROM users WHERE username=$1', [assignedUser]);
    if (!u.rowCount) throw httpError(400, `User "${assignedUser}" does not exist`);
  }
  return {
    name,
    gstin: gstin || null,
    state: nullIfEmpty(m.state),
    category,
    registration_date: dateOrNull(m.registrationDate ?? m.registration_date, 'Registration date'),
    authorized_person: nullIfEmpty(m.authorizedPerson ?? m.authorized_person),
    contact_person: nullIfEmpty(m.contactName ?? m.contact_person),
    email: email || null,
    phone: nullIfEmpty(m.phone),
    notes: nullIfEmpty(m.notes),
    assigned_user: assignedUser || null,
  };
}

async function insertClient(c) {
  const { rows } = await pool.query(
    `INSERT INTO clients (name, gstin, state, category, registration_date, authorized_person,
                          contact_person, email, phone, notes, assigned_user)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${CLIENT_COLS}`,
    [c.name, c.gstin, c.state, c.category, c.registration_date, c.authorized_person,
     c.contact_person, c.email, c.phone, c.notes, c.assigned_user]);
  return rows[0];
}

async function filingPayload(m, selfId) {
  const clientId = str(m.clientId ?? m.client_id);
  if (!/^\d+$/.test(clientId)) throw httpError(400, 'Select a valid client');
  const client = await pool.query('SELECT id FROM clients WHERE id=$1', [clientId]);
  if (!client.rowCount) throw httpError(400, 'Select a valid client');

  const returnType = str(m.returnType ?? m.return_type);
  if (!returnType || returnType.length > 30) throw httpError(400, 'Return type is required');
  const period = str(m.period);
  if (!period || period.length > 10) throw httpError(400, 'Period is required (e.g. 2026-11)');

  const status = str(m.status) || 'Pending';
  if (!FILING_STATUSES.includes(status)) throw httpError(400, 'Unknown status: ' + status);
  // Returns without a tax payment always show N/A, whatever the client sends.
  const noPayment = NO_PAYMENT.includes(returnType);
  const paymentStatus = noPayment ? 'N/A' : (str(m.paymentStatus ?? m.payment_status) || 'Pending');
  if (!PAYMENT_STATUSES.includes(paymentStatus)) throw httpError(400, 'Unknown payment status: ' + paymentStatus);

  const amount = noPayment ? 0 : (numOrNull(m.amount ?? m.amount_payable) ?? 0);
  const challanNo = noPayment ? '' : str(m.challanNo ?? m.challan_no);
  const turnover = numOrNull(m.turnover);
  // The professional fee is recorded on the GSTR-3B only: it covers both the
  // GSTR-1 and the GSTR-3B of that period. Other return types keep whatever
  // fee they already had and ignore anything sent for them.
  const profFee = returnType === 'GSTR-3B'
    ? (numOrNull(m.profFee ?? m.prof_fee) ?? 0)
    : (numOrNull(m.prof_fee) ?? 0);

  /* Business rules — the same checks the UI used to do in the browser,
     now enforced on the server for every client. */
  if (paymentStatus === 'Paid' && !challanNo)
    throw httpError(400, 'Challan / Reference No. is mandatory when Payment Status is Paid.');
  if (returnType === 'GSTR-3B' && status === 'Filed') {
    if (Number(amount) > 0 && paymentStatus !== 'Paid')
      throw httpError(400, 'Amount Payable is > 0. Please mark Payment Status as "Paid" to file.');
    if (Number(amount) === 0 && paymentStatus !== 'NIL')
      throw httpError(400, 'Amount Payable is 0. Please mark Payment Status as "NIL" to file.');
    const g1 = await pool.query(
      'SELECT status FROM filings WHERE client_id=$1 AND period=$2 AND return_type=$3' + (selfId ? ' AND id<>$4' : ''),
      selfId ? [clientId, period, 'GSTR-1', selfId] : [clientId, period, 'GSTR-1']);
    if (!g1.rowCount || g1.rows[0].status !== 'Filed')
      throw httpError(400, 'Cannot file GSTR-3B: GSTR-1 is not marked as Filed for this period.');
  }

  return {
    client_id: Number(clientId), return_type: returnType, period, status,
    due_date: dateOrNull(m.dueDate ?? m.due_date, 'Due date'),
    filing_date: dateOrNull(m.filingDate ?? m.filing_date, 'Filing date'),
    payment_status: paymentStatus,
    amount_payable: amount,
    challan_no: challanNo || null,
    turnover,
    prof_fee: profFee,
    notes: nullIfEmpty(m.notes),
  };
}

function taskPayload(m) {
  const title = str(m.title);
  if (!title) throw httpError(400, 'Task title is required');
  if (title.length > 300) throw httpError(400, 'Task title is too long');
  const priority = str(m.priority) || 'Medium';
  if (!PRIORITIES.includes(priority)) throw httpError(400, 'Unknown priority: ' + priority);
  const status = str(m.status) || 'Open';
  if (!['Open', 'Done'].includes(status))
    throw httpError(400, 'Task status must be Open or Done');
  const clientId = str(m.clientId ?? m.client_id);
  return {
    title,
    client_id: clientId === '' ? null : Number(clientId),
    due_date: dateOrNull(m.dueDate ?? m.due_date, 'Due date'),
    priority,
    status,
    notes: nullIfEmpty(m.notes),
  };
}

/* ---------- app setup ---------- */
const app = express();
const ACKNOWLEDGMENT_DIR = path.join(__dirname, 'acknowledgments');
const CLIENT_UPLOAD_ROOT = path.resolve(__dirname, 'uploads', 'client_uploads');
const NOTICE_ROOT = path.resolve(__dirname, 'uploads', 'notices');
fs.mkdirSync(ACKNOWLEDGMENT_DIR, { recursive: true });
fs.mkdirSync(NOTICE_ROOT, { recursive: true });
const acknowledgmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});
const CLIENT_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
const CLIENT_UPLOAD_TYPES = ['Sales Register', 'Purchase Register', 'Other'];
const CLIENT_UPLOAD_EXTENSIONS = new Set(['.csv', '.xlsx', '.xls', '.pdf', '.png', '.jpg', '.jpeg']);
const clientUploadParser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CLIENT_UPLOAD_MAX_BYTES, files: 1, fields: 4, fieldSize: 10000 },
});
const noticeUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 2, fieldSize: 1000 },
});
const visionUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 2, fieldSize: 1000 },
});
const INTAKE_UPLOAD_ROOT = path.resolve(__dirname, 'uploads', 'intake');
const VISION_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const VISION_MIME_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const AI_VISION_PROVIDERS = new Set(['openai', 'openai_compatible', 'openrouter', 'gemini', 'anthropic']);
const AI_VISION_CONFIG_KEY = 'ai_vision_config';
const aiVisionDailyUsage = new Map();
function sanitizeUploadFilename(value) {
  const basename = path.posix.basename(String(value || '').replace(/\\/g, '/'));
  const safe = basename.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[^A-Za-z0-9._ -]/g, '_').trim().slice(0, 255);
  return safe || 'client-upload';
}
function cleanClientName(value) {
  return String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}
function validClientUploadContent(extension, buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return false;
  if (extension === '.pdf') return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  if (extension === '.png') return buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (extension === '.jpg' || extension === '.jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (extension === '.xlsx') return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
  if (extension === '.xls') return buffer.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
  return extension === '.csv' && !buffer.includes(0) && buffer.toString('utf8').trim().length > 0;
}
app.disable('x-powered-by');
app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1d' }));
app.use(express.json({ limit: '2mb' }));   // bulk client imports can be large
// Express 5 leaves req.body undefined when no JSON was sent (e.g. a DELETE
// without a body). Every route may then read fields from it safely.
app.use((req, res, next) => { if (req.body === undefined) req.body = {}; next(); });

const loginLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,   // 10 minutes
  limit: 20,
  message: { error: 'Too many sign-in attempts — try again in a few minutes' },
});

/* ---------- public routes ---------- */
app.get('/api/health', (req, res) => res.json({ ok: true, apiVersion: API_VERSION }));

app.get('/api/public-info', async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT value FROM app_settings WHERE key='firmName'");
    res.json({
      appName: 'GST Desk',
      firmName: rows.length && rows[0].value ? rows[0].value : 'My Audit Firm',
      apiVersion: API_VERSION,
      lanUrls: lanUrls(),
    });
  } catch (e) {
    res.json({ appName: 'GST Desk', firmName: 'My Audit Firm', apiVersion: API_VERSION, lanUrls: lanUrls() });
  }
});

function uploadPeriod(value) {
  const period = str(value);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw httpError(400, 'Period must be YYYY-MM');
  return period;
}

function uploadExpiry(value) {
  if (value === undefined || value === null || str(value) === '') return null;
  const raw = str(value);
  const dateParts = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  if (!dateParts) throw httpError(400, 'Expiry must be a valid ISO date or date-time');
  const checkedDate = new Date(Date.UTC(Number(dateParts[1]), Number(dateParts[2]) - 1, Number(dateParts[3])));
  if (checkedDate.getUTCFullYear() !== Number(dateParts[1]) || checkedDate.getUTCMonth() !== Number(dateParts[2]) - 1 || checkedDate.getUTCDate() !== Number(dateParts[3]))
    throw httpError(400, 'Expiry must be a valid ISO date or date-time');
  const date = dateOnly ? new Date(`${raw}T23:59:59.999Z`) : new Date(raw);
  if (Number.isNaN(date.getTime()))
    throw httpError(400, 'Expiry must be a valid ISO date or date-time');
  if (date.getTime() <= Date.now()) throw httpError(400, 'Expiry must be in the future');
  return date.toISOString();
}

async function findPublicUploadLink(token) {
  if (!/^[a-f0-9]{48}$/.test(str(token))) return { error: 'invalid' };
  const { rows } = await pool.query(
    `SELECT l.id, l.client_id, l.period, l.token, l.expires_at, l.active, c.name AS client_name
       FROM client_upload_links l JOIN clients c ON c.id=l.client_id WHERE l.token=$1`, [token]);
  if (!rows.length) return { error: 'invalid' };
  const link = rows[0];
  if (!link.active || (link.expires_at && new Date(link.expires_at).getTime() <= Date.now()))
    return { error: 'expired' };
  return { link };
}

const publicUploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many upload attempts. Please wait a few minutes and try again.' },
});

app.get('/upload/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'upload.html'), { dotfiles: 'allow' });
});

app.get('/portal/:token', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(__dirname, 'public', 'client-portal.html'), { dotfiles: 'allow' });
});

app.get('/api/public/upload-info/:token', async (req, res) => {
  const result = await findPublicUploadLink(req.params.token);
  if (!result.link) {
    const message = 'This upload link is invalid or has expired.';
    return res.status(result.error === 'expired' ? 410 : 404).json({ valid: false, message });
  }
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key='firmName'");
  res.json({ valid: true, firmName: rows[0]?.value || 'My Audit Firm',
    clientName: cleanClientName(result.link.client_name), period: result.link.period,
    expiresAt: result.link.expires_at || null });
});

app.post('/api/public/upload/:token', publicUploadLimiter, async (req, res, next) => {
  let linkResult;
  try { linkResult = await findPublicUploadLink(req.params.token); }
  catch (error) { next(error); return; }
  if (!linkResult.link) {
    res.status(linkResult.error === 'expired' ? 410 : 404).json({ error: 'This upload link is invalid or has expired.' });
    return;
  }
  clientUploadParser.single('file')(req, res, async (error) => {
    if (error) { next(error); return; }
    try {
      if (!req.file) throw httpError(400, 'Choose a file to upload.');
      const uploadType = str(req.body?.upload_type) || 'Other';
      if (!CLIENT_UPLOAD_TYPES.includes(uploadType)) throw httpError(400, 'Choose Sales Register, Purchase Register or Other.');
      const extension = path.extname(path.basename(req.file.originalname.replace(/\\/g, '/'))).toLowerCase();
      if (!CLIENT_UPLOAD_EXTENSIONS.has(extension))
        throw httpError(400, 'Allowed files: CSV, Excel, PDF, PNG or JPG (maximum 10 MB).');
      if (!validClientUploadContent(extension, req.file.buffer))
        throw httpError(400, 'The file contents do not match the selected file type.');
      const originalFilename = sanitizeUploadFilename(req.file.originalname);
      const storedFilename = `${Date.now()}-${crypto.randomBytes(12).toString('hex')}${extension}`;
      const directory = path.join(CLIENT_UPLOAD_ROOT, String(linkResult.link.client_id), linkResult.link.period);
      const storedPath = path.join(directory, storedFilename);
      await fs.promises.mkdir(directory, { recursive: true });
      await fs.promises.writeFile(storedPath, req.file.buffer, { flag: 'wx' });
      try {
        const { rows } = await pool.query(
          `INSERT INTO client_uploads (link_id, client_id, period, upload_type, original_filename,
             stored_filename, stored_path, mime_type, size_bytes, notes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, uploaded_at`,
          [linkResult.link.id, linkResult.link.client_id, linkResult.link.period, uploadType, originalFilename,
            storedFilename, storedPath, str(req.file.mimetype).slice(0, 100), req.file.size,
            str(req.body?.notes).slice(0, 5000) || null]);
        res.status(201).json({ ok: true, id: String(rows[0].id), filename: originalFilename,
          uploadedAt: rows[0].uploaded_at, message: 'File uploaded successfully.' });
      } catch (dbError) {
        await fs.promises.unlink(storedPath).catch(() => {});
        throw dbError;
      }
    } catch (uploadError) { next(uploadError); }
  });
});

/* The portal token carries 192 bits of randomness, so guessing it is not a
   practical threat. Keep the read ceiling generous enough for a whole office
   behind one NAT (and for a client switching between all the tabs); only the
   write routes need a tighter bucket. */
app.use('/api/public/portal', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});
const publicPortalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, message: 'Too many portal requests. Please wait a few minutes and try again.' },
});
const publicPortalMessageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, message: 'Too many messages sent. Please wait a few minutes and try again.' },
});

async function findPublicPortalClient(token, touch = false) {
  if (!/^[a-f0-9]{48}$/.test(str(token))) return { error: 'invalid' };
  if (touch) {
    const { rows } = await pool.query(`UPDATE client_portal_tokens t
      SET last_accessed_at=now(), access_count=access_count+1
      FROM clients c WHERE t.client_id=c.id AND t.token=$1 AND t.active=true
      RETURNING t.client_id,c.name AS client_name,c.gstin,c.state`, [token]);
    if (rows.length) return { client: rows[0] };
  }
  const { rows } = await pool.query(`SELECT t.client_id,t.active,c.name AS client_name,c.gstin,c.state
    FROM client_portal_tokens t JOIN clients c ON c.id=t.client_id WHERE t.token=$1`, [token]);
  if (!rows.length) return { error: 'invalid' };
  if (!rows[0].active) return { error: 'disabled' };
  return { client: rows[0] };
}

function sendInvalidPortal(res, result) {
  const message = 'This portal link is invalid or has been disabled.';
  return res.status(result.error === 'disabled' ? 410 : 404).json({ ok: false, message });
}

async function publicPortalClientOrResponse(token, res) {
  const result = await findPublicPortalClient(token);
  if (!result.client) sendInvalidPortal(res, result);
  return result.client || null;
}

function publicPortalFiling(row, token) {
  const rawPath = String(row.acknowledgment_pdf_path || '');
  const filename = path.basename(rawPath);
  const hasAcknowledgment = !!filename && filename === rawPath && fs.existsSync(path.join(ACKNOWLEDGMENT_DIR, filename));
  return {
    id: String(row.id), returnType: row.return_type, period: row.period, status: row.status,
    arn: row.arn || '', filingDate: row.filing_date || '', dueDate: row.due_date || '',
    acknowledgmentAvailable: hasAcknowledgment,
    acknowledgmentUrl: hasAcknowledgment ? `/api/public/portal/${encodeURIComponent(token)}/filings/${row.id}/acknowledgment` : null,
  };
}

app.get('/api/public/portal/:token', publicPortalLimiter, async (req, res) => {
  const result = await findPublicPortalClient(req.params.token, true);
  if (!result.client) return sendInvalidPortal(res, result);
  const client = result.client;
  const clientId = client.client_id;
  const [firmResult, filingsResult, invoicesResult, billedResult, paidResult, lastPaymentResult, noticesResult] = await Promise.all([
    pool.query("SELECT value FROM app_settings WHERE key='firmName'"),
    pool.query(`SELECT id,return_type,period,status,arn,to_char(filing_date,'YYYY-MM-DD') AS filing_date,
        to_char(due_date,'YYYY-MM-DD') AS due_date,acknowledgment_pdf_path
      FROM filings WHERE client_id=$1 ORDER BY period DESC,due_date DESC NULLS LAST,id DESC LIMIT 12`, [clientId]),
    pool.query(`SELECT id,invoice_no,to_char(invoice_date,'YYYY-MM-DD') AS invoice_date,period,total_amount,status
      FROM fee_invoices WHERE client_id=$1 ORDER BY invoice_date DESC,id DESC LIMIT 12`, [clientId]),
    pool.query(`SELECT COALESCE(SUM(f.prof_fee),0) AS billed,
        COALESCE(SUM(GREATEST(0::numeric,f.prof_fee-COALESCE(p.paid,0))),0) AS outstanding
      FROM filings f LEFT JOIN (
        SELECT client_id,period,SUM(amount) AS paid FROM fee_payments WHERE client_id=$1 GROUP BY client_id,period
      ) p ON p.client_id=f.client_id AND p.period=f.period
      WHERE f.client_id=$1 AND f.return_type='GSTR-3B' AND f.status='Filed'`, [clientId]),
    pool.query('SELECT COALESCE(SUM(amount),0) AS paid FROM fee_payments WHERE client_id=$1', [clientId]),
    pool.query(`SELECT to_char(payment_date,'YYYY-MM-DD') AS payment_date,amount,mode
      FROM fee_payments WHERE client_id=$1 ORDER BY payment_date DESC,id DESC LIMIT 1`, [clientId]),
    pool.query(`SELECT id,notice_type,notice_no,to_char(response_due_date,'YYYY-MM-DD') AS response_due_date,
        to_char(hearing_date,'YYYY-MM-DD') AS hearing_date,status,priority,demand_total,count(*) OVER() AS total_count
      FROM notices WHERE client_id=$1 AND status NOT IN ('Closed','Dropped')
      ORDER BY created_at DESC,id DESC LIMIT 10`, [clientId]),
  ]);
  const filingSummary = await pool.query(`SELECT
      count(*) FILTER (WHERE return_type='GSTR-1' AND status='Pending') AS gstr1_pending,
      count(*) FILTER (WHERE return_type='GSTR-3B' AND status='Pending') AS gstr3b_pending,
      count(*) FILTER (WHERE status NOT IN ('Filed','N/A') AND due_date<CURRENT_DATE) AS overdue,
      count(*) FILTER (WHERE status='Filed') AS filed
    FROM filings WHERE client_id=$1`, [clientId]);
  const lastFiledResult = await pool.query(`SELECT return_type,period,arn,to_char(filing_date,'YYYY-MM-DD') AS filing_date
    FROM filings WHERE client_id=$1 AND status='Filed'
    ORDER BY filing_date DESC NULLS LAST,period DESC,id DESC LIMIT 1`, [clientId]);
  const billedTotal = Number(billedResult.rows[0]?.billed || 0);
  const paidTotal = Number(paidResult.rows[0]?.paid || 0);
  const feeOutstanding = Number(billedResult.rows[0]?.outstanding || 0);
  const totalFiled = Number(filingSummary.rows[0]?.filed || 0);
  const recentFilings = filingsResult.rows.map((row) => publicPortalFiling(row, req.params.token));
  res.json({
    ok: true,
    firmName: firmResult.rows[0]?.value || 'My Audit Firm',
    client: { name: cleanClientName(client.client_name), gstin: client.gstin || '', state: client.state || '' },
    summary: {
      gstr1Pending: Number(filingSummary.rows[0]?.gstr1_pending || 0),
      gstr3bPending: Number(filingSummary.rows[0]?.gstr3b_pending || 0),
      overdueReturns: Number(filingSummary.rows[0]?.overdue || 0),
      filedReturns: totalFiled, totalFiled,
      feeOutstanding: roundTax(feeOutstanding),
      noticesOpen: Number(noticesResult.rows[0]?.total_count || 0),
      lastFiled: lastFiledResult.rows.length ? {
        returnType: lastFiledResult.rows[0].return_type, period: lastFiledResult.rows[0].period,
        arn: lastFiledResult.rows[0].arn || '', filingDate: lastFiledResult.rows[0].filing_date || '',
      } : null,
    },
    recentFilings,
    recentInvoices: invoicesResult.rows.map((row) => ({ id: String(row.id), invoiceNo: row.invoice_no, invoiceDate: row.invoice_date,
      period: row.period, totalAmount: Number(row.total_amount || 0), status: row.status })),
    noticesSummary: noticesResult.rows.slice(0, 10).map((row) => ({ id: String(row.id), noticeType: row.notice_type,
      noticeNo: row.notice_no || '', responseDueDate: row.response_due_date || '', hearingDate: row.hearing_date || '',
      status: row.status, priority: row.priority, demandTotal: Number(row.demand_total || 0) })),
    fees: {
      billedTotal: roundTax(billedTotal), paidTotal: roundTax(paidTotal),
      outstanding: roundTax(feeOutstanding),
      lastPayment: lastPaymentResult.rows.length ? {
        date: lastPaymentResult.rows[0].payment_date,
        amount: Number(lastPaymentResult.rows[0].amount), mode: lastPaymentResult.rows[0].mode,
      } : null,
    },
  });
});

app.get('/api/public/portal/:token/filings', publicPortalLimiter, async (req, res) => {
  const client = await publicPortalClientOrResponse(req.params.token, res);
  if (!client) return;
  const params = [client.client_id], where = ['client_id=$1'];
  if (req.query.period) { where.push(`period=$${params.push(uploadPeriod(req.query.period))}`); }
  if (req.query.returnType) {
    const returnType = str(req.query.returnType);
    if (returnType.length > 30) throw httpError(400, 'Unknown return type filter');
    where.push(`return_type=$${params.push(returnType)}`);
  }
  const { rows } = await pool.query(`SELECT id,return_type,period,status,arn,
      to_char(filing_date,'YYYY-MM-DD') AS filing_date,to_char(due_date,'YYYY-MM-DD') AS due_date,acknowledgment_pdf_path
    FROM filings WHERE ${where.join(' AND ')} ORDER BY period DESC,due_date DESC NULLS LAST,id DESC`, params);
  const filings = rows.map((row) => publicPortalFiling(row, req.params.token));
  res.json({ ok: true, rows: filings, filings });
});

app.get('/api/public/portal/:token/filings/:filingId/acknowledgment', publicPortalLimiter, async (req, res) => {
  const client = await publicPortalClientOrResponse(req.params.token, res);
  if (!client) return;
  const filingId = numericIdParam(req.params.filingId);
  const { rows } = await pool.query('SELECT id,client_id,acknowledgment_pdf_path FROM filings WHERE id=$1 AND client_id=$2', [filingId, client.client_id]);
  if (!rows.length) throw httpError(404, 'Acknowledgment PDF not found');
  const filename = path.basename(String(rows[0].acknowledgment_pdf_path || ''));
  if (!filename || filename !== rows[0].acknowledgment_pdf_path) throw httpError(404, 'Acknowledgment PDF not found');
  const fullPath = path.resolve(ACKNOWLEDGMENT_DIR, filename);
  if (path.dirname(fullPath) !== ACKNOWLEDGMENT_DIR || !fs.existsSync(fullPath)) throw httpError(404, 'Acknowledgment PDF not found');
  res.download(fullPath, `GSTR_Acknowledgment_${filingId}.pdf`);
});

app.get('/api/public/portal/:token/invoices', publicPortalLimiter, async (req, res) => {
  const client = await publicPortalClientOrResponse(req.params.token, res);
  if (!client) return;
  const { rows } = await pool.query(`SELECT id,invoice_no,to_char(invoice_date,'YYYY-MM-DD') AS invoice_date,period,
      base_amount,cgst,sgst,igst,total_amount,status FROM fee_invoices WHERE client_id=$1 ORDER BY invoice_date DESC,id DESC`, [client.client_id]);
  const firmResult = await pool.query("SELECT value FROM app_settings WHERE key='firmName'");
  const invoices = rows.map((row) => ({ id: String(row.id), invoiceNo: row.invoice_no, invoiceDate: row.invoice_date,
    period: row.period, baseAmount: Number(row.base_amount || 0), cgst: Number(row.cgst || 0), sgst: Number(row.sgst || 0),
    igst: Number(row.igst || 0), totalAmount: Number(row.total_amount || 0), status: row.status }));
  res.json({ ok: true, firmName: firmResult.rows[0]?.value || 'My Audit Firm',
    client: { name: cleanClientName(client.client_name), gstin: client.gstin || '', state: client.state || '' },
    rows: invoices, invoices });
});

app.get('/api/public/portal/:token/notices', publicPortalLimiter, async (req, res) => {
  const client = await publicPortalClientOrResponse(req.params.token, res);
  if (!client) return;
  const { rows } = await pool.query(`SELECT n.id,n.notice_type,n.notice_no,to_char(n.notice_date,'YYYY-MM-DD') AS notice_date,
      to_char(n.received_date,'YYYY-MM-DD') AS received_date,to_char(n.response_due_date,'YYYY-MM-DD') AS response_due_date,
      to_char(n.hearing_date,'YYYY-MM-DD') AS hearing_date,n.authority,n.section_ref,n.related_period,n.status,n.priority,
      to_char(n.response_date,'YYYY-MM-DD') AS response_date,n.response_summary,n.demand_total
    FROM notices n WHERE n.client_id=$1 ORDER BY n.response_due_date NULLS LAST,n.id DESC`, [client.client_id]);
  const noticeIds = rows.map((row) => row.id);
  const [{ rows: documents }, { rows: history }] = noticeIds.length ? await Promise.all([
    pool.query(`SELECT id,notice_id,doc_type,original_filename,uploaded_at,size_bytes FROM notice_documents
      WHERE notice_id=ANY($1::integer[]) ORDER BY uploaded_at DESC,id DESC`, [noticeIds]),
    pool.query(`SELECT id,notice_id,status_from,status_to,changed_at FROM (
      SELECT id,notice_id,status_from,status_to,changed_at,
        row_number() OVER (PARTITION BY notice_id ORDER BY changed_at DESC,id DESC) AS position
      FROM notice_status_history WHERE notice_id=ANY($1::integer[])
    ) recent_history WHERE position<=3 ORDER BY notice_id,changed_at DESC,id DESC`, [noticeIds]),
  ]) : [{ rows: [] }, { rows: [] }];
  const docsByNotice = new Map(), historyByNotice = new Map();
  for (const doc of documents) {
    const list = docsByNotice.get(Number(doc.notice_id)) || [];
    list.push({ id: String(doc.id), docType: doc.doc_type, originalFilename: doc.original_filename,
      uploadedAt: doc.uploaded_at, sizeBytes: Number(doc.size_bytes || 0),
      downloadUrl: `/api/public/portal/${encodeURIComponent(req.params.token)}/notices/${doc.notice_id}/documents/${doc.id}` });
    docsByNotice.set(Number(doc.notice_id), list);
  }
  for (const item of history) {
    const list = historyByNotice.get(Number(item.notice_id)) || [];
    list.push({ statusFrom: item.status_from || '', statusTo: item.status_to, changedAt: item.changed_at });
    historyByNotice.set(Number(item.notice_id), list);
  }
  const notices = rows.map((row) => ({ id: String(row.id), noticeType: row.notice_type, noticeNo: row.notice_no || '',
    noticeDate: row.notice_date || '', receivedDate: row.received_date || '', responseDueDate: row.response_due_date || '',
    hearingDate: row.hearing_date || '', authority: row.authority || '', sectionRef: row.section_ref || '',
    relatedPeriod: row.related_period || '', status: row.status, priority: row.priority, responseDate: row.response_date || '',
    responseSummary: row.response_summary || '', demandTotal: Number(row.demand_total || 0),
    documents: docsByNotice.get(Number(row.id)) || [], statusHistory: historyByNotice.get(Number(row.id)) || [] }));
  res.json({ ok: true, rows: notices, notices });
});

app.get('/api/public/portal/:token/notices/:noticeId/documents/:docId', publicPortalLimiter, async (req, res) => {
  const client = await publicPortalClientOrResponse(req.params.token, res);
  if (!client) return;
  const noticeId = numericIdParam(req.params.noticeId), docId = numericIdParam(req.params.docId);
  const { rows } = await pool.query(`SELECT d.* FROM notice_documents d JOIN notices n ON n.id=d.notice_id
    WHERE d.id=$1 AND d.notice_id=$2 AND n.client_id=$3`, [docId, noticeId, client.client_id]);
  if (!rows.length) throw httpError(404, 'Notice document not found');
  const fullPath = safeNoticeDocumentPath(rows[0]);
  let realPath;
  try { realPath = await fs.promises.realpath(fullPath); } catch { throw httpError(404, 'Notice document not found'); }
  const relative = path.relative(NOTICE_ROOT, realPath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw httpError(404, 'Notice document not found');
  res.download(realPath, sanitizeUploadFilename(rows[0].original_filename));
});

app.get('/api/public/portal/:token/uploads', publicPortalLimiter, async (req, res) => {
  const client = await publicPortalClientOrResponse(req.params.token, res);
  if (!client) return;
  const { rows } = await pool.query(`SELECT id,period,upload_type,original_filename,mime_type,size_bytes,uploaded_at,status
    FROM client_uploads WHERE client_id=$1 ORDER BY uploaded_at DESC,id DESC LIMIT 100`, [client.client_id]);
  const uploads = rows.map((row) => ({ id: String(row.id), period: row.period, uploadType: row.upload_type,
    filename: row.original_filename, originalFilename: row.original_filename,
    mimeType: row.mime_type || '', sizeBytes: Number(row.size_bytes || 0),
    uploadedAt: row.uploaded_at, status: row.status }));
  res.json({ ok: true, rows: uploads, uploads });
});

/* Active per-period upload links for this client, so the portal can offer the
   original upload page next to the direct portal upload form. */
app.get('/api/public/portal/:token/upload-links', publicPortalLimiter, async (req, res) => {
  const client = await publicPortalClientOrResponse(req.params.token, res);
  if (!client) return;
  const { rows } = await pool.query(`SELECT period,token,expires_at FROM client_upload_links
    WHERE client_id=$1 AND active=true AND (expires_at IS NULL OR expires_at>now())
    ORDER BY period DESC,created_at DESC`, [client.client_id]);
  const base = uploadLinkBase(req);
  const links = rows.map((row) => ({ period: row.period,
    url: `${base}/upload/${encodeURIComponent(row.token)}`, expiresAt: row.expires_at || null }));
  res.json({ ok: true, rows: links, uploadLinks: links });
});

app.post('/api/public/portal/:token/upload', publicPortalLimiter, async (req, res, next) => {
  const client = await publicPortalClientOrResponse(req.params.token, res);
  if (!client) return;
  clientUploadParser.single('file')(req, res, async (error) => {
    if (error) { next(error); return; }
    let storedPath = '';
    try {
      if (!req.file) throw httpError(400, 'Choose a file to upload.');
      const period = uploadPeriod(req.body?.period);
      const uploadType = str(req.body?.upload_type) || 'Other';
      if (!CLIENT_UPLOAD_TYPES.includes(uploadType)) throw httpError(400, 'Choose Sales Register, Purchase Register or Other.');
      const extension = path.extname(path.basename(req.file.originalname.replace(/\\/g, '/'))).toLowerCase();
      if (!CLIENT_UPLOAD_EXTENSIONS.has(extension) || !validClientUploadContent(extension, req.file.buffer))
        throw httpError(400, 'Allowed files: CSV, Excel, PDF, PNG or JPG (maximum 10 MB).');
      const originalFilename = sanitizeUploadFilename(req.file.originalname);
      const storedFilename = `${Date.now()}-${crypto.randomBytes(12).toString('hex')}${extension}`;
      const directory = path.join(CLIENT_UPLOAD_ROOT, String(client.client_id), period);
      storedPath = path.join(directory, storedFilename);
      await fs.promises.mkdir(directory, { recursive: true });
      await fs.promises.writeFile(storedPath, req.file.buffer, { flag: 'wx' });
      const submittedNotes = str(req.body?.notes).slice(0, 4800);
      const notes = ['via portal', submittedNotes].filter(Boolean).join(' · ');
      try {
        const { rows } = await pool.query(`INSERT INTO client_uploads (link_id,client_id,period,upload_type,original_filename,
            stored_filename,stored_path,mime_type,size_bytes,notes)
          VALUES (NULL,$1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,uploaded_at`,
        [client.client_id, period, uploadType, originalFilename, storedFilename, storedPath,
          str(req.file.mimetype).slice(0, 100), req.file.size, notes]);
        res.status(201).json({ ok: true, id: String(rows[0].id), filename: originalFilename,
          uploadedAt: rows[0].uploaded_at, message: 'File uploaded successfully.' });
      } catch (dbError) {
        await fs.promises.unlink(storedPath).catch(() => {});
        throw dbError;
      }
    } catch (uploadError) { next(uploadError); }
  });
});

app.post('/api/public/portal/:token/message', publicPortalMessageLimiter, async (req, res) => {
  const client = await publicPortalClientOrResponse(req.params.token, res);
  if (!client) return;
  const message = String(req.body?.message || '').trim();
  const subject = String(req.body?.subject || '').trim().replace(/[\r\n\[\]]/g, ' ').slice(0, 150);
  if (!message) throw httpError(400, 'Enter a message for the firm.');
  if (message.length > 2000) throw httpError(400, 'Message must be 2,000 characters or fewer.');
  await pool.query(`INSERT INTO communication_logs (client_id,filing_id,period,channel,template_key,message,sent_by)
    VALUES ($1,NULL,NULL,'Portal Message','client_portal_message',$2,'Client (Portal)')`,
  [client.client_id, `[Subject: ${subject || '(none)'}] ${message}`]);
  res.json({ ok: true, message: 'Message sent to the firm.' });
});

app.post('/api/login', loginLimiter, async (req, res) => {
  const username = str(req.body.username).toLowerCase();
  const password = String(req.body.password || '');
  const { rows } = await pool.query('SELECT * FROM users WHERE username=$1', [username]);
  const u = rows[0];
  // Compare against a dummy hash when the user does not exist so response
  // timing does not reveal which usernames are real.
  const ok = u
    ? await bcrypt.compare(password, u.password)
    : await bcrypt.compare(password, DUMMY_HASH);
  if (!u || !ok) return res.status(401).json({ error: 'Invalid username or password' });
  const token = jwt.sign({ id: u.id, username: u.username, name: u.name, role: u.role }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
  res.json({ token, user: { username: u.username, name: u.name, role: u.role } });
});
const DUMMY_HASH = bcrypt.hashSync('timing-equalizer', BCRYPT_ROUNDS);

/* ---------- everything below requires a token ---------- */
app.use('/api', auth);

app.get('/api/system-info', adminOnly, async (req, res) => {
  const lastBackup = lastBackupInfo();
  const mirrorConfig = await getBackupMirrorConfig();
  res.json({
    host: HOST,
    port: PORT,
    lanUrls: lanUrls(),
    db: databaseName(),
    backupDir: BACKUP_DIR,
    backupMirrorDir: mirrorConfig.enabled ? mirrorConfig.mirror_path : null,
    lastBackupFile: lastBackup ? lastBackup.file : null,
    lastBackupAt: lastBackup ? lastBackup.modifiedAt : null,
    apiVersion: API_VERSION,
    nodeVersion: process.version,
    uptimeSec: Math.floor(process.uptime()),
  });
});

/* POST /api/verify-code  { code }
   A User is checked against their own Security Code, an Admin against the
   Supreme Code. Returns { valid: true, as } or 403 with the reason. The same
   checks also run inside every route that changes a filing. */
app.post('/api/verify-code', async (req, res) => {
  const isAdmin = req.user.role === 'Admin';
  const { ok, empty, missing } = await checkCode(req.user, isAdmin ? 'supreme' : 'security', req.body.code);
  if (!ok) {
    if (isAdmin) throw httpError(403, empty ? 'Enter the Supreme Code.' : 'Wrong Supreme Code.');
    throw httpError(403, empty ? 'Enter your Security Code.' : missing ? NO_CODE_MSG : 'Wrong Security Code.');
  }
  res.json({ valid: true, as: isAdmin ? 'admin' : 'user' });
});

/* ---------- audit trail ---------- */
/* The page calls POST /api/audit at the moments that matter (a return marked
   Filed, an Admin editing with the Supreme Code). The server stamps the entry
   with the signed-in account from the token, so entries cannot be attributed
   to somebody else; the action names are restricted to a fixed list. */
const AUDIT_ACTIONS = ['FILE_FILING', 'SUPREME_UNLOCK', 'SUPREME_EDIT_FILING', 'SUPREME_DELETE_FILING', 'SUPREME_CREATE_FILED', 'AI_VISION_EXTRACT'];

async function auditWrite(userId, username, action, details) {
  await pool.query('INSERT INTO audit_logs (user_id, username, action, details) VALUES ($1,$2,$3,$4)',
    [userId || null, username || null, action, details && typeof details === 'object' ? details : {}]);
}

app.post('/api/audit', async (req, res) => {
  const action = str(req.body.action);
  if (!AUDIT_ACTIONS.includes(action)) throw httpError(400, 'Unknown audit action');
  let uid = Number.isInteger(req.user.id) ? req.user.id : null;
  if (!uid) {   // tokens issued before the id was added to the payload
    const { rows } = await pool.query('SELECT id FROM users WHERE username=$1', [req.user.username]);
    uid = rows.length ? rows[0].id : null;
  }
  await auditWrite(uid, req.user.username, action, req.body.details);
  res.json({ ok: true });
});

app.get('/api/audit', adminOnly, async (req, res) => {
  const lim = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 1000);
  const { rows } = await pool.query(
    'SELECT id, username, action, details, created_at FROM audit_logs ORDER BY id DESC LIMIT $1', [lim]);
  res.json(rows.map((r) => ({ id: String(r.id), username: r.username || '', action: r.action, details: r.details || {}, at: r.created_at.toISOString() })));
});

/* ---------- clients ---------- */
app.get('/api/clients', async (req, res) => {
  const params = [];
  let where = '';
  if (req.user.role !== 'Admin') { params.push(req.user.username); where = 'WHERE assigned_user = $1'; }
  const { rows } = req.user.role === 'Admin'
    ? await pool.query(`SELECT c.id,c.name,c.gstin,c.state,c.category,
        to_char(c.registration_date,'YYYY-MM-DD') AS registration_date,c.authorized_person,c.contact_person,
        c.email,c.phone,c.notes,c.assigned_user,p.active AS portal_active,p.token AS portal_token,
        p.last_accessed_at AS portal_last_accessed_at,p.access_count AS portal_access_count,
        p.created_at AS portal_created_at FROM clients c
        LEFT JOIN client_portal_tokens p ON p.client_id=c.id ORDER BY lower(c.name)`)
    : await pool.query(`SELECT ${CLIENT_COLS} FROM clients ${where} ORDER BY lower(name)`, params);
  res.json(rows.map((row) => ({ ...mapClient(row), ...(req.user.role === 'Admin' ? {
    portalToken: row.portal_token ? { active: !!row.portal_active,
      url: `${uploadLinkBase(req)}/portal/${encodeURIComponent(row.portal_token)}`,
      lastAccessedAt: row.portal_last_accessed_at || null,
      last_accessed_at: row.portal_last_accessed_at || null,
      accessCount: Number(row.portal_access_count || 0),
      createdAt: row.portal_created_at || null } : null,
  } : {}) })));
});

function clientPortalTokenPayload(row, req) {
  return {
    ok: true,
    hasToken: !!row,
    active: !!row?.active,
    token: row?.token || null,
    url: row?.token ? `${uploadLinkBase(req)}/portal/${encodeURIComponent(row.token)}` : null,
    createdAt: row?.created_at || null,
    lastAccessedAt: row?.last_accessed_at || null,
    accessCount: Number(row?.access_count || 0),
    created_at: row?.created_at || null,
    last_accessed_at: row?.last_accessed_at || null,
    access_count: Number(row?.access_count || 0),
    createdBy: row?.created_by || '',
  };
}

app.get('/api/clients/:clientId/portal-token', adminOnly, async (req, res) => {
  const clientId = numericIdParam(req.params.clientId);
  const client = await pool.query('SELECT id FROM clients WHERE id=$1', [clientId]);
  if (!client.rowCount) throw httpError(404, 'Client not found');
  const { rows } = await pool.query('SELECT * FROM client_portal_tokens WHERE client_id=$1', [clientId]);
  res.json(clientPortalTokenPayload(rows[0] || null, req));
});

app.post('/api/clients/:clientId/portal-token', adminOnly, async (req, res) => {
  const clientId = numericIdParam(req.params.clientId);
  const client = await pool.query('SELECT id FROM clients WHERE id=$1', [clientId]);
  if (!client.rowCount) throw httpError(404, 'Client not found');
  const { rows: current } = await pool.query('SELECT * FROM client_portal_tokens WHERE client_id=$1', [clientId]);
  if (current[0]?.active && req.body.regenerate !== true) return res.json(clientPortalTokenPayload(current[0], req));
  const token = crypto.randomBytes(24).toString('hex');
  const { rows } = await pool.query(`INSERT INTO client_portal_tokens (client_id,token,active,created_by,created_at,last_accessed_at,access_count)
    VALUES ($1,$2,true,$3,now(),NULL,0)
    ON CONFLICT (client_id) DO UPDATE SET token=EXCLUDED.token,active=true,created_by=EXCLUDED.created_by,
      created_at=now(),last_accessed_at=NULL,access_count=0 RETURNING *`, [clientId, token, req.user.username]);
  res.status(current.length ? 200 : 201).json(clientPortalTokenPayload(rows[0], req));
});

app.put('/api/clients/:clientId/portal-token', adminOnly, async (req, res) => {
  const clientId = numericIdParam(req.params.clientId);
  if (typeof req.body.active !== 'boolean') throw httpError(400, 'Active must be true or false');
  const { rows } = await pool.query('UPDATE client_portal_tokens SET active=$1 WHERE client_id=$2 RETURNING *', [req.body.active, clientId]);
  if (!rows.length) throw httpError(404, 'Client portal link not found');
  res.json(clientPortalTokenPayload(rows[0], req));
});

app.delete('/api/clients/:clientId/portal-token', adminOnly, async (req, res) => {
  const clientId = numericIdParam(req.params.clientId);
  const { rowCount } = await pool.query('DELETE FROM client_portal_tokens WHERE client_id=$1', [clientId]);
  if (!rowCount) throw httpError(404, 'Client portal link not found');
  res.json({ ok: true });
});

app.post('/api/clients', adminOnly, async (req, res) => {
  const c = await clientPayload(req.body);
  res.status(201).json(mapClient(await insertClient(c)));
});

app.put('/api/clients/:id', adminOnly, async (req, res) => {
  const cur = await pool.query('SELECT * FROM clients WHERE id=$1', [req.params.id]);
  if (!cur.rowCount) throw httpError(404, 'Client not found');
  const c = await clientPayload({ ...cur.rows[0], ...req.body });
  const { rows } = await pool.query(
    `UPDATE clients SET name=$1, gstin=$2, state=$3, category=$4, registration_date=$5,
            authorized_person=$6, contact_person=$7, email=$8, phone=$9, notes=$10, assigned_user=$11
      WHERE id=$12 RETURNING ${CLIENT_COLS}`,
    [c.name, c.gstin, c.state, c.category, c.registration_date, c.authorized_person,
     c.contact_person, c.email, c.phone, c.notes, c.assigned_user, req.params.id]);
  res.json(mapClient(rows[0]));
});

app.delete('/api/clients/:id', adminOnly, async (req, res) => {
  const { rows } = await pool.query('DELETE FROM clients WHERE id=$1 RETURNING name', [req.params.id]);
  if (!rows.length) throw httpError(404, 'Client not found');
  res.json({ ok: true, deleted: rows[0].name });   // filings & tasks go too (ON DELETE CASCADE)
});

/* Bulk import is forgiving: a bad date, email or category in one column must
   not make the whole client row fail — the bad value is simply dropped. */
function lenientClient(item) {
  const gstin = str(item.gstin).toUpperCase();
  const category = str(item.category);
  const email = str(item.email);
  return {
    ...item,
    gstin: /^[0-9A-Z]{15}$/.test(gstin) ? gstin : '',
    category: CATEGORIES.includes(category) ? category : 'Regular',
    registrationDate: parseAnyDate(item.registrationDate ?? item.registration_date),
    email: email.includes('@') ? email : '',
    assignedUsers: [], assigned_user: '',
  };
}

/* Bulk insert used by CSV import / Load Sample. Existing clients (same GSTIN,
   or same name when there is no GSTIN) are skipped, not duplicated. */
app.post('/api/clients/bulk', adminOnly, async (req, res) => {
  const list = Array.isArray(req.body.clients) ? req.body.clients : [];
  if (!list.length) throw httpError(400, 'Provide a "clients" array');
  const have = new Set((await pool.query('SELECT lower(name) AS n, gstin FROM clients')).rows
    .flatMap((r) => (r.gstin ? ['g:' + r.gstin, 'n:' + r.n] : ['n:' + r.n])));
  let added = 0, skipped = 0;
  for (const item of list) {
    try {
      const c = await clientPayload(lenientClient(item));
      const key = c.gstin ? 'g:' + c.gstin : 'n:' + c.name.toLowerCase();
      if (have.has(key)) { skipped++; continue; }
      have.add(key);
      await insertClient(c);
      added++;
    } catch { skipped++; }
  }
  res.json({ ok: true, added, skipped });
});

/* ---------- filings ---------- */
app.get('/api/filings', async (req, res) => {
  const params = [];
  let where = '';
  if (req.user.role !== 'Admin') { params.push(req.user.username); where = 'WHERE c.assigned_user = $1'; }
  const { rows } = await pool.query(
    `SELECT ${FILING_COLS('f.')} FROM filings f JOIN clients c ON c.id = f.client_id ${where}
      ORDER BY f.period DESC, f.id`, params);
  const importedRows = rows.length
    ? await pool.query('SELECT filing_id FROM gstr2b_imports WHERE filing_id=ANY($1::integer[])', [rows.map((row) => row.id)])
    : { rows: [] };
  const importedIds = new Set(importedRows.rows.map((row) => Number(row.filing_id)));
  res.json(rows.map((row) => mapFiling({ ...row, has_gstr2b: importedIds.has(Number(row.id)) })));
});

app.get('/api/filings/:id', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  const { rows } = await pool.query(
    `SELECT ${FILING_COLS('f.')}, c.assigned_user,
            EXISTS(SELECT 1 FROM gstr2b_imports i WHERE i.filing_id=f.id) AS has_gstr2b
       FROM filings f JOIN clients c ON c.id=f.client_id WHERE f.id=$1`, [filingId]);
  if (!rows.length) throw httpError(404, 'Filing not found');
  if (req.user.role !== 'Admin' && rows[0].assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  res.json(mapFiling(rows[0]));
});

app.post('/api/filings', adminOnly, async (req, res) => {
  const f = await filingPayload(req.body, null);
  // Creating a return straight away as "Filed" is an admin correction too.
  if (f.status === 'Filed') await requireSupreme(req, 'to create a filing as Filed');
  const dup = await pool.query(
    'SELECT 1 FROM filings WHERE client_id=$1 AND return_type=$2 AND period=$3',
    [f.client_id, f.return_type, f.period]);
  if (dup.rowCount) throw httpError(409, 'A filing for this client, return type and period already exists');
  const { rows } = await pool.query(
    `INSERT INTO filings (client_id, return_type, period, due_date, status, filing_date,
                          payment_status, amount_payable, challan_no, turnover, prof_fee, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${FILING_COLS()}`,
    [f.client_id, f.return_type, f.period, f.due_date, f.status, f.filing_date,
     f.payment_status, f.amount_payable, f.challan_no, f.turnover, f.prof_fee, f.notes]);
  res.status(201).json(mapFiling(rows[0]));
});

app.put('/api/filings/:id', async (req, res) => {
  const cur = await pool.query(
    `SELECT ${FILING_COLS('f.')}, c.assigned_user FROM filings f JOIN clients c ON c.id = f.client_id WHERE f.id=$1`,
    [req.params.id]);
  if (!cur.rowCount) throw httpError(404, 'Filing not found');
  const current = cur.rows[0];
    // 🚨 LOCK CHECK: If the filing is already Filed, block edits unless Supreme Code is valid
  const isAdmin = req.user.role === 'Admin';
  const body = req.body || {};
  let patch = { ...body };
  delete patch.supremeCode;
  delete patch.securityCode;
  if (isAdmin) {
    // Admins are read-only on filings: any change needs the Supreme Code.
    // A Filed return is an admin correction, so the code is still mandatory.
    await requireSupreme(req, current.status === 'Filed' ? 'to correct a Filed return' : 'to edit a filing');
  } else {
    if (current.assigned_user !== req.user.username)
      throw httpError(403, 'This client is not assigned to you');
    // Once Filed, a return is locked for employees.
    if (current.status === 'Filed')
      throw httpError(403, 'This return is locked. Contact Admin for corrections.');
    // Employees may only update the day-to-day details (status, dates, amounts,
    // payment, notes) — never which client, return type or period it is.
    const locked = Object.keys(patch).filter((k) => !USER_FILING_FIELDS.includes(k));
    if (locked.length) throw httpError(403, 'Only an admin can change ' + locked[0]);
    patch = Object.fromEntries(USER_FILING_FIELDS.filter((k) => k in patch).map((k) => [k, patch[k]]));
  }
  const f = await filingPayload({ ...current, ...patch }, current.id);
  if (current.return_type === 'GSTR-3B') {
    const { rows: gstr3bRows } = await pool.query('SELECT data FROM gstr3b_data WHERE filing_id=$1', [current.id]);
    if (gstr3bRows.length) {
      const totals = deriveGstr3bTotals(validateGstr3bData(gstr3bRows[0].data));
      f.turnover = totals.turnover;
      f.amount_payable = totals.amount;
    }
  }
  // A User may move a return to "Filed" only with their own Security Code.
  if (!isAdmin && f.status === 'Filed') {
    const { ok, empty, missing } = await checkCode(req.user, 'security', body.securityCode);
    if (!ok) throw httpError(403, empty ? 'Enter your Security Code to mark this return as Filed.' : missing ? NO_CODE_MSG : 'Wrong Security Code.');
  }
  const { rows } = await pool.query(
    `UPDATE filings SET client_id=$1, return_type=$2, period=$3, due_date=$4, status=$5,
            filing_date=$6, payment_status=$7, amount_payable=$8, challan_no=$9, turnover=$10,
            prof_fee=$11, notes=$12
      WHERE id=$13 RETURNING ${FILING_COLS()}`,
    [f.client_id, f.return_type, f.period, f.due_date, f.status, f.filing_date,
     f.payment_status, f.amount_payable, f.challan_no, f.turnover, f.prof_fee, f.notes, req.params.id]);
  res.json(mapFiling(rows[0]));
});

app.delete('/api/filings/:id', adminOnly, async (req, res) => {
  const cur = await pool.query('SELECT status FROM filings WHERE id=$1', [req.params.id]);
  if (!cur.rowCount) throw httpError(404, 'Filing not found');
  // A Filed return is locked, so removing it is a correction: it needs the
  // Supreme Code, otherwise the lock could be bypassed by delete-and-recreate.
  if (cur.rows[0].status === 'Filed') await requireSupreme(req, 'to delete a Filed return');
  await pool.query('DELETE FROM filings WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

/* ---------- gstr1 invoices ---------- */
/* Invoice changes obey the same lock as their filing: an assigned User may
   change a GSTR-1 only while it is not Filed, and an Admin only with the
   Supreme Code. The page hides the buttons, but the server is the real gate. */
async function invoiceAccess(req, filingId, returnType = 'GSTR-1') {
  const { rows } = await pool.query(
    `SELECT f.status, f.return_type, f.client_id, f.period, c.assigned_user
       FROM filings f JOIN clients c ON c.id = f.client_id
      WHERE f.id = $1`,
    [filingId]
  );
  if (!rows.length) throw httpError(404, 'Filing not found');
  if (rows[0].return_type !== returnType)
    throw httpError(400, `This filing is not a ${returnType} return`);
  const filing = rows[0];
  if (req.user.role === 'Admin') {
    await requireSupreme(req, filing.status === 'Filed' ? 'to edit a Filed return' : 'to edit this return');
    return filing;
  }
  if (filing.assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  if (filing.status === 'Filed')
    throw httpError(403, 'This return is locked. Contact Admin for corrections.');
  return filing;
}

/* Read access for a GSTR-1 workspace: employees only see their own clients. */
async function gstr1ReadAccess(req, filingId) {
  const { rows } = await pool.query(
    `SELECT f.status, f.return_type, f.client_id, f.period, c.assigned_user
       FROM filings f JOIN clients c ON c.id = f.client_id
      WHERE f.id = $1`,
    [filingId]
  );
  if (!rows.length) throw httpError(404, 'Filing not found');
  if (rows[0].return_type !== 'GSTR-1')
    throw httpError(400, 'This filing is not a GSTR-1 return');
  if (req.user.role !== 'Admin' && rows[0].assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  return rows[0];
}

async function gstr3bReadAccess(req, filingId) {
  const { rows } = await pool.query(
    `SELECT f.id, f.status, f.return_type, f.client_id, f.period, c.assigned_user
       FROM filings f JOIN clients c ON c.id=f.client_id WHERE f.id=$1`, [filingId]);
  if (!rows.length) throw httpError(404, 'Filing not found');
  if (rows[0].return_type !== 'GSTR-3B') throw httpError(400, 'This filing is not a GSTR-3B return');
  if (req.user.role !== 'Admin' && rows[0].assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  return rows[0];
}

function gstr3bDefaults() {
  return JSON.parse(JSON.stringify(GSTR3B_DEFAULTS));
}

const GSTR2B_INVALID_JSON = 'Invalid GSTR-2B JSON file. Please download fresh file from GST portal → Returns → GSTR-2B → Download JSON.';
const GSTR2B_HEADS = ['igst', 'cgst', 'sgst', 'cess'];
const GSTR2B_JSON_HEADS = { iamt: 'igst', camt: 'cgst', samt: 'sgst', csamt: 'cess' };

function normalizeGstr2bPeriod(value) {
  const period = str(value);
  if (/^\d{6}$/.test(period)) {
    const month = Number(period.slice(0, 2));
    if (month < 1 || month > 12) return null;
    return `${period.slice(2)}-${period.slice(0, 2)}`;
  }
  if (/^\d{8}$/.test(period)) {
    const day = Number(period.slice(0, 2));
    const month = Number(period.slice(2, 4));
    const year = Number(period.slice(4));
    const date = new Date(Date.UTC(year, month - 1, day));
    if (month < 1 || month > 12 || date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    return `${period.slice(4)}-${period.slice(2, 4)}`;
  }
  return null;
}

function gstr2bAmount(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  if (typeof value === 'string' && !value.trim()) return 0;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

function gstr2bTaxAmounts(source = {}) {
  const result = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  for (const [gstnHead, head] of Object.entries(GSTR2B_JSON_HEADS)) result[head] = gstr2bAmount(source[gstnHead]);
  return result;
}

function addGstr2bTaxAmounts(target, source) {
  const values = gstr2bTaxAmounts(source);
  for (const head of GSTR2B_HEADS) target[head] += values[head];
}

function emptyGstr2bSummary() {
  const taxGroup = () => ({ igst: 0, cgst: 0, sgst: 0, cess: 0 });
  return {
    itc_avl: { impg: taxGroup(), imps: taxGroup(), isrc: taxGroup(), isd: taxGroup(), oth: taxGroup() },
    itc_net: taxGroup(),
    itc_inelg: { rul: taxGroup(), oth: taxGroup() },
    inward_sup: { gst_inter: 0, gst_intra: 0, nongst_inter: 0, nongst_intra: 0 },
    supplier_count: 0, invoice_count: 0, doc_count: 0,
  };
}

function gstr2bDocumentsInOtherSection(sectionRows) {
  const documentArrays = new Set(['doc', 'docs', 'inv', 'nt', 'boe', 'invoice', 'invoices', 'bill', 'bills', 'record', 'records']);
  const countEntry = (entry) => {
    if (!isPlainObject(entry)) return 1;
    let nestedCount = 0;
    for (const [key, value] of Object.entries(entry)) {
      if (documentArrays.has(key.toLowerCase()) && Array.isArray(value)) nestedCount += value.length;
    }
    return nestedCount || 1;
  };
  return (Array.isArray(sectionRows) ? sectionRows : []).reduce((count, row) => count + countEntry(row), 0);
}

function parseGstr2bJson(json) {
  const summary = emptyGstr2bSummary();
  const warnings = [];
  const availableTypes = { IMPG: 'impg', IMPS: 'imps', ISRC: 'isrc', ISD: 'isd', OTH: 'oth' };
  const ineligibleTypes = { RUL: 'rul', OTH: 'oth' };
  if (!Array.isArray(json.itc_avl)) warnings.push('GSTR-2B JSON has no itc_avl array; available ITC defaults to zero.');
  else for (const row of json.itc_avl) {
    const target = availableTypes[String(row?.ty || '').toUpperCase()];
    if (target) addGstr2bTaxAmounts(summary.itc_avl[target], row);
  }
  if (!isPlainObject(json.itc_net)) warnings.push('GSTR-2B JSON has no itc_net object; Net ITC defaults to zero.');
  else summary.itc_net = gstr2bTaxAmounts(json.itc_net);
  if (!Array.isArray(json.itc_inelg)) warnings.push('GSTR-2B JSON has no itc_inelg array; ineligible ITC defaults to zero.');
  else for (const row of json.itc_inelg) {
    const target = ineligibleTypes[String(row?.ty || '').toUpperCase()];
    if (target) addGstr2bTaxAmounts(summary.itc_inelg[target], row);
  }
  const inwardRows = json.inward_sup?.isup_details;
  if (!Array.isArray(inwardRows)) warnings.push('GSTR-2B JSON has no inward_sup.isup_details array.');
  else for (const row of inwardRows) {
    const type = String(row?.ty || '').toUpperCase();
    if (type === 'GST') {
      summary.inward_sup.gst_inter += gstr2bAmount(row.inter);
      summary.inward_sup.gst_intra += gstr2bAmount(row.intra);
    } else if (type === 'NONGST') {
      summary.inward_sup.nongst_inter += gstr2bAmount(row.inter);
      summary.inward_sup.nongst_intra += gstr2bAmount(row.intra);
    }
  }
  for (const key of Object.keys(summary.inward_sup)) summary.inward_sup[key] = roundTax(summary.inward_sup[key]);

  const docdata = isPlainObject(json.docdata) ? json.docdata : {};
  if (!isPlainObject(json.docdata)) warnings.push('GSTR-2B JSON has no docdata object; supplier and document counts are zero.');
  const suppliers = new Set();
  const visitSuppliers = (value) => {
    if (Array.isArray(value)) { value.forEach(visitSuppliers); return; }
    if (!isPlainObject(value)) return;
    for (const [key, item] of Object.entries(value)) {
      if (['ctin', 'gstin', 'supplier_gstin'].includes(key.toLowerCase())) {
        const gstin = String(item || '').trim().toUpperCase();
        if (/^[0-9A-Z]{15}$/.test(gstin)) suppliers.add(gstin);
      }
      if (item && typeof item === 'object') visitSuppliers(item);
    }
  };
  visitSuppliers(docdata);
  summary.supplier_count = suppliers.size;
  for (const [section, rows] of Object.entries(docdata)) {
    if (!Array.isArray(rows)) continue;
    summary.doc_count += rows.length;
    const normalizedSection = section.toLowerCase();
    if (normalizedSection === 'b2b') {
      summary.invoice_count += rows.reduce((count, row) => count + (Array.isArray(row?.inv) ? row.inv.length : 0), 0);
    } else if (normalizedSection === 'cdnr') {
      summary.invoice_count += rows.reduce((count, row) => count + (Array.isArray(row?.nt) ? row.nt.length : 0), 0);
    } else {
      summary.invoice_count += gstr2bDocumentsInOtherSection(rows);
    }
  }
  for (const group of [...Object.values(summary.itc_avl), ...Object.values(summary.itc_inelg), summary.itc_net]) {
    for (const head of GSTR2B_HEADS) group[head] = roundTax(group[head]);
  }
  return { itc_summary: summary, warnings };
}

function validateGstr3bData(input) {
  if (!isPlainObject(input)) throw httpError(400, 'GSTR-3B data must be a JSON object');
  const normalized = gstr3bDefaults();
  const visit = (template, source, target, prefix) => {
    for (const [key, defaultValue] of Object.entries(template)) {
      const field = prefix ? `${prefix}.${key}` : key;
      const value = source[key];
      if (typeof defaultValue === 'number') {
        if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) continue;
        if (!['number', 'string'].includes(typeof value) || !/^(?:\d+)(?:\.\d{1,2})?$/.test(String(value).trim()))
          throw httpError(400, `${field} must be a non-negative number with no more than two decimal places`);
        const number = Number(value);
        if (!Number.isFinite(number) || number < 0)
          throw httpError(400, `${field} must be a non-negative number with no more than two decimal places`);
        target[key] = roundTax(number);
      } else {
        if (value !== undefined && !isPlainObject(value)) throw httpError(400, `${field} must be an object`);
        visit(defaultValue, value || {}, target[key], field);
      }
    }
  };
  visit(GSTR3B_DEFAULTS, input, normalized, '');
  recomputeNetItc(normalized);
  return normalized;
}

function recomputeNetItc(data) {
  const itc = data.itc_available;
  for (const head of ['igst', 'cgst', 'sgst', 'cess']) {
    const available = ['import_goods', 'import_services', 'inward_registered', 'inward_unregistered']
      .reduce((sum, type) => sum + Number(itc[type][head] || 0), 0);
    itc.net_itc[head] = roundTax(available - Number(itc.reversal[head] || 0));
  }
  return data;
}

function deriveGstr3bTotals(data) {
  const amount = Math.max(0, ['igst', 'cgst', 'sgst', 'cess']
    .reduce((sum, head) => sum + data.payment[head].payable + data.payment[head].interest +
      data.payment[head].late_fee - data.payment[head].itc_used, 0));
  return { turnover: data.outward.taxable.taxable_value, amount: roundTax(amount) };
}

/* Route params reach PostgreSQL, so refuse anything that is not an id first. */
function numericIdParam(v) {
  if (!/^\d+$/.test(String(v))) throw httpError(400, 'Invalid id');
  return String(v);
}

const GSTR1_SYNC_LABELS = {
  b2b: 'B2B — 4A/4B/6B/6C', b2cl: 'B2C Large — 5', b2cs: 'B2C Small — 7',
  cdnr: 'Credit/Debit Notes (Registered) — 9B', cdnur: 'Credit/Debit Notes (Unregistered) — 9B',
  exp: 'Exports — 6A', at: 'Advances — 11A', atadj: 'Advance Adjustments — 11B',
  exemp: 'Nil/Exempt/Non-GST — 8', eco: 'E-Commerce — 14/15',
  b2ba: 'Amended B2B — 9A', b2cla: 'Amended B2C Large — 9A', b2csa: 'Amended B2C Small — 10',
  cdra: 'Amended Registered Notes — 9C', cdnura: 'Amended Unregistered Notes — 9C',
  expa: 'Amended Exports — 9A', ata: 'Amended Advances — 11A', atadja: 'Amended Advance Adjustments — 11B',
  ecoa: 'Amended E-Commerce — 14A/15A', hsn: 'HSN Summary — 12', docs: 'Documents Issued — 13',
};
const GSTR1_SYNC_AMENDMENTS = ['b2ba', 'b2cla', 'b2csa', 'cdra', 'cdnura', 'expa', 'ata', 'atadja', 'ecoa'];
const GSTR1_SYNC_TAX_FIELDS = ['igst', 'cgst', 'sgst', 'cess'];

function syncAmount(data, keys) {
  for (const key of keys) {
    const value = data[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      const number = Number(value);
      return Number.isFinite(number) ? roundTax(number) : 0;
    }
  }
  return 0;
}

function syncAdd(total, amount) {
  return roundTax(total + amount);
}

function computeGstr1Sync(entries, gstr1FilingId, gstr1Status) {
  const rows = new Map();
  const turnoverTaxes = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  const advance = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  let turnover = 0;
  let hasExemptEntries = false;
  let hasAmendments = false;

  const rowFor = (section) => {
    if (!rows.has(section)) rows.set(section, {
      section, label: GSTR1_SYNC_LABELS[section], entryCount: 0,
      taxable: 0, igst: 0, cgst: 0, sgst: 0, cess: 0, sign: '+',
    });
    return rows.get(section);
  };

  const addEntry = (row, data, { taxableKeys, factor = 1, taxBucket = 'turnover', includeTaxes = true }) => {
    const taxable = syncAmount(data, taxableKeys);
    row.taxable = syncAdd(row.taxable, factor * taxable);
    if (taxBucket === 'turnover') turnover = syncAdd(turnover, factor * taxable);
    for (const field of GSTR1_SYNC_TAX_FIELDS) {
      const amount = includeTaxes ? syncAmount(data, field === 'cess' ? ['cess_amount', 'cess'] : [field]) : 0;
      row[field] = syncAdd(row[field], factor * amount);
      if (taxBucket === 'turnover') turnoverTaxes[field] = syncAdd(turnoverTaxes[field], factor * amount);
      if (taxBucket === 'advance') advance[field] = syncAdd(advance[field], factor * amount);
    }
  };

  for (const entry of entries) {
    const section = entry.section;
    if (!GSTR1_SYNC_LABELS[section]) continue;
    const row = rowFor(section);
    row.entryCount++;
    const data = entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data) ? entry.data : {};

    if (GSTR1_SYNC_AMENDMENTS.includes(section)) {
      hasAmendments = true;
    } else if (section === 'b2b') {
      addEntry(row, data, { taxableKeys: ['taxable_value', 'taxableValue'] });
    } else if (section === 'b2cl' || section === 'b2cs') {
      addEntry(row, data, { taxableKeys: ['taxable_value'] });
    } else if (section === 'cdnr' || section === 'cdnur') {
      const noteType = String(data.note_type || '').toUpperCase();
      if (noteType === 'D' || noteType === 'C') addEntry(row, data, {
        taxableKeys: ['taxable_value'], factor: noteType === 'C' ? -1 : 1,
      });
    } else if (section === 'exp') {
      const withPayment = String(data.export_type || '').toUpperCase() === 'WPAY';
      addEntry(row, data, { taxableKeys: ['taxable_value'], includeTaxes: withPayment });
    } else if (section === 'at') {
      addEntry(row, data, { taxableKeys: ['gross_advance'], taxBucket: 'advance' });
    } else if (section === 'atadj') {
      addEntry(row, data, { taxableKeys: ['gross_advance_adj'], factor: -1, taxBucket: 'advance' });
    } else if (section === 'exemp') {
      hasExemptEntries = true;
    }
  }

  for (const row of rows.values()) {
    if (row.section === 'atadj') row.sign = '-';
    if (row.section === 'cdnr' || row.section === 'cdnur') row.sign = row.taxable < 0 ? '-' : '+';
  }
  const advanceTotal = GSTR1_SYNC_TAX_FIELDS.reduce((sum, field) => syncAdd(sum, advance[field]), 0);
  const liability = { ...turnoverTaxes };
  for (const field of GSTR1_SYNC_TAX_FIELDS) liability[field] = syncAdd(liability[field], advance[field]);
  liability.total = GSTR1_SYNC_TAX_FIELDS.reduce((sum, field) => syncAdd(sum, liability[field]), 0);

  const warnings = [];
  if (gstr1Status !== 'Filed') warnings.push('GSTR-1 is not yet Filed — numbers may change');
  if (hasAmendments) warnings.push('Amendments are not included in this computation — please verify manually');
  if (hasExemptEntries) warnings.push('Nil/Exempt/Non-GST supplies are not included in turnover (separate table in actual GSTR-3B)');

  return {
    found: true,
    gstr1FilingId: String(gstr1FilingId),
    gstr1Status,
    turnover,
    liability,
    advance: { ...advance, total: advanceTotal },
    breakdown: Object.keys(GSTR1_SYNC_LABELS).filter((section) => rows.has(section)).map((section) => rows.get(section)),
    warnings,
  };
}

app.get('/api/filings/:id/sync-from-gstr1', async (req, res) => {
  const gstr3bId = numericIdParam(req.params.id);
  const { rows: filingRows } = await pool.query(
    `SELECT f.id, f.client_id, f.return_type, f.period, c.assigned_user
       FROM filings f JOIN clients c ON c.id=f.client_id WHERE f.id=$1`, [gstr3bId]);
  if (!filingRows.length) throw httpError(404, 'Filing not found');
  const gstr3b = filingRows[0];
  if (gstr3b.return_type !== 'GSTR-3B') throw httpError(400, 'This filing is not a GSTR-3B return');
  if (req.user.role !== 'Admin' && gstr3b.assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');

  const { rows: gstr1Rows } = await pool.query(
    `SELECT id, status FROM filings
      WHERE client_id=$1 AND period=$2 AND return_type='GSTR-1' LIMIT 1`, [gstr3b.client_id, gstr3b.period]);
  if (!gstr1Rows.length) {
    res.json({ found: false, message: 'No GSTR-1 filing exists for this client and period.' });
    return;
  }
  const gstr1 = gstr1Rows[0];
  const { rows: entries } = await pool.query(
    'SELECT section, data FROM gstr1_entries WHERE filing_id=$1 ORDER BY id', [gstr1.id]);
  res.json(computeGstr1Sync(entries, gstr1.id, gstr1.status || 'N/A'));
});

function addGstr3bOutward(target, data, factor = 1, includeTaxes = true) {
  target.taxable_value = syncAdd(target.taxable_value, factor * syncAmount(data, ['taxable_value', 'taxableValue']));
  for (const head of ['igst', 'cgst', 'sgst', 'cess']) {
    const amount = includeTaxes ? syncAmount(data, head === 'cess' ? ['cess_amount', 'cess'] : [head]) : 0;
    target[head] = syncAdd(target[head], factor * amount);
  }
}

function computeGstr3bOutward(entries, gstr1Status) {
  const outward = gstr3bDefaults().outward;
  let hasAmendments = false;
  for (const entry of entries) {
    const section = entry.section;
    const data = isPlainObject(entry.data) ? entry.data : {};
    if (GSTR1_SYNC_AMENDMENTS.includes(section)) {
      hasAmendments = true;
      continue;
    }
    if (['b2b', 'b2cl', 'b2cs'].includes(section)) addGstr3bOutward(outward.taxable, data);
    else if (section === 'exp') {
      const exportType = String(data.export_type || '').toUpperCase();
      if (exportType === 'WOPAY') addGstr3bOutward(outward.zero_rated, data, 1, false);
      else if (exportType === 'WPAY') addGstr3bOutward(outward.taxable, data);
    } else if (section === 'cdnr' || section === 'cdnur') {
      const noteType = String(data.note_type || '').toUpperCase();
      if (noteType === 'D' || noteType === 'C')
        addGstr3bOutward(outward.taxable, data, noteType === 'C' ? -1 : 1);
    } else if (section === 'exemp') {
      const exemptValue = ['nil_rated', 'exempted', 'non_gst']
        .reduce((sum, field) => sum + syncAmount(data, [field]), 0);
      outward.nil_exempt.taxable_value = syncAdd(outward.nil_exempt.taxable_value, exemptValue);
      outward.nongst.taxable_value = syncAdd(outward.nongst.taxable_value, syncAmount(data, ['non_gst']));
    }
  }
  const warnings = [];
  if (gstr1Status !== 'Filed') warnings.push('GSTR-1 is not yet Filed — numbers may change.');
  if (hasAmendments) warnings.push('GSTR-1 amendments exist and are excluded from this sync; review them manually.');
  return { outward, warnings };
}

app.get('/api/filings/:id/gstr3b', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  await gstr3bReadAccess(req, filingId);
  const [{ rows: filingRows }, { rows: dataRows }] = await Promise.all([
    pool.query(`SELECT ${FILING_COLS('f.')}, c.assigned_user,
                       EXISTS(SELECT 1 FROM gstr2b_imports i WHERE i.filing_id=f.id) AS has_gstr2b
                  FROM filings f JOIN clients c ON c.id=f.client_id WHERE f.id=$1`, [filingId]),
    pool.query('SELECT data FROM gstr3b_data WHERE filing_id=$1', [filingId]),
  ]);
  const gstr3b = dataRows.length ? validateGstr3bData(dataRows[0].data) : gstr3bDefaults();
  res.json({ filing: mapFiling(filingRows[0]), gstr3b });
});

app.post('/api/filings/:id/gstr2b/import', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  const filing = await gstr3bReadAccess(req, filingId);
  const json = req.body?.json;
  const rawPeriod = isPlainObject(json) ? (str(json.rtnprd) || str(json.fp)) : '';
  if (!isPlainObject(json) || !/^[0-9A-Z]{15}$/.test(str(json.gstin).toUpperCase()) ||
      !rawPeriod) throw httpError(400, GSTR2B_INVALID_JSON);

  const { rows: clientRows } = await pool.query('SELECT gstin FROM clients WHERE id=$1', [filing.client_id]);
  if (str(json.gstin).toUpperCase() !== str(clientRows[0]?.gstin).toUpperCase())
    throw httpError(400, "GSTR-2B GSTIN does not match this client's GSTIN.");
  const importedPeriod = normalizeGstr2bPeriod(rawPeriod);
  if (!importedPeriod) throw httpError(400, GSTR2B_INVALID_JSON);
  if (importedPeriod !== filing.period) {
    const periodLabel = (period) => {
      const match = String(period || '').match(/^(\d{4})-(\d{2})$/);
      if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) return String(period || 'unknown');
      return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1))
        .toLocaleDateString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    };
    throw httpError(400, `GSTR-2B period (${periodLabel(importedPeriod)}) does not match filing period (${periodLabel(filing.period)}).`);
  }

  const { itc_summary, warnings } = parseGstr2bJson(json);
  const { rows } = await pool.query(
    `INSERT INTO gstr2b_imports (filing_id, period, raw_json, itc_summary, imported_at)
     VALUES ($1,$2,$3,$4,now())
     ON CONFLICT (filing_id) DO UPDATE SET period=EXCLUDED.period, raw_json=EXCLUDED.raw_json,
       itc_summary=EXCLUDED.itc_summary, imported_at=now()
     RETURNING imported_at`, [filingId, importedPeriod, json, itc_summary]);
  res.json({ ok: true, itc_summary, period: importedPeriod, imported_at: rows[0].imported_at, warnings });
});

app.get('/api/filings/:id/gstr2b', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  await gstr3bReadAccess(req, filingId);
  const { rows } = await pool.query(
    'SELECT imported_at, period, itc_summary FROM gstr2b_imports WHERE filing_id=$1', [filingId]);
  if (!rows.length) { res.json({ imported: false }); return; }
  res.json({ imported: true, imported_at: rows[0].imported_at, period: rows[0].period, itc_summary: rows[0].itc_summary });
});

app.post('/api/filings/:id/gstr2b/apply', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  await invoiceAccess(req, filingId, 'GSTR-3B');
  const mode = str(req.body?.mode);
  if (!['replace', 'merge'].includes(mode)) throw httpError(400, "Mode must be 'replace' or 'merge'.");
  const [{ rows: importRows }, { rows: dataRows }] = await Promise.all([
    pool.query('SELECT itc_summary FROM gstr2b_imports WHERE filing_id=$1', [filingId]),
    pool.query('SELECT data FROM gstr3b_data WHERE filing_id=$1', [filingId]),
  ]);
  if (!importRows.length) throw httpError(400, 'No GSTR-2B data imported for this filing.');

  const data = dataRows.length ? validateGstr3bData(dataRows[0].data) : gstr3bDefaults();
  const summary = importRows[0].itc_summary || emptyGstr2bSummary();
  const heads = GSTR2B_HEADS;
  const sourceFor = (key) => summary.itc_avl?.[key] || { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  const addSources = (...sources) => Object.fromEntries(heads.map((head) => [
    head, roundTax(sources.reduce((sum, source) => sum + gstr2bAmount(source?.[head]), 0)),
  ]));
  const mapped = {
    import_goods: sourceFor('impg'),
    import_services: sourceFor('imps'),
    inward_registered: addSources(sourceFor('isrc'), sourceFor('isd'), sourceFor('oth')),
    reversal: addSources(summary.itc_inelg?.rul, summary.itc_inelg?.oth),
  };
  for (const key of Object.keys(mapped)) {
    for (const head of heads) {
      data.itc_available[key][head] = mode === 'merge'
        ? roundTax(data.itc_available[key][head] + gstr2bAmount(mapped[key][head]))
        : roundTax(gstr2bAmount(mapped[key][head]));
    }
  }
  if (mode === 'replace') data.itc_available.inward_unregistered = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  recomputeNetItc(data);
  const validated = validateGstr3bData(data);
  const { turnover, amount } = deriveGstr3bTotals(validated);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO gstr3b_data (filing_id, data, updated_at) VALUES ($1,$2,now())
       ON CONFLICT (filing_id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`, [filingId, validated]);
    await client.query('UPDATE filings SET turnover=$1, amount_payable=$2 WHERE id=$3', [turnover, amount, filingId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  res.json({ ok: true, applied: validated.itc_available });
});

/* ---------- ITC reconciliation ---------- */
const RECON_CATEGORIES = ['MATCHED', 'VALUE_MISMATCH', 'MISSING_IN_2B', 'MISSING_IN_BOOKS', 'DUPLICATE'];
const RECON_STATUSES = ['Pending', 'Accepted', 'Disputed', 'Follow-up'];
const RECON_HEADS = ['taxable_value', 'igst', 'cgst', 'sgst', 'cess'];
const RECON_TOLERANCE = 1;

function reconPeriod(value) {
  const period = str(value);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw httpError(400, 'Period must be YYYY-MM');
  return period;
}

async function reconClientAccess(req, clientId) {
  const id = numericIdParam(clientId);
  const { rows } = await pool.query('SELECT id, name, state, gstin, assigned_user FROM clients WHERE id=$1', [id]);
  if (!rows.length) throw httpError(404, 'Client not found');
  if (req.user.role !== 'Admin' && rows[0].assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  return rows[0];
}

function reconDate(value, label) {
  const raw = str(value);
  if (!raw) return null;
  const date = parseAnyDate(raw);
  if (!date) throw httpError(400, `${label} must be YYYY-MM-DD, DD-MM-YYYY or DD/MM/YYYY`);
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const checked = match && new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (!checked || checked.getUTCFullYear() !== Number(match[1]) || checked.getUTCMonth() !== Number(match[2]) - 1 || checked.getUTCDate() !== Number(match[3]))
    throw httpError(400, `${label} is not a valid date`);
  return date;
}

function reconAmount(value, label) {
  if (value === undefined || value === null || str(value) === '') return 0;
  const raw = typeof value === 'string' ? value.replace(/,/g, '').trim() : value;
  const number = Number(raw);
  if (!Number.isFinite(number) || number < 0 || number > 999999999999.99)
    throw httpError(400, `${label} must be a non-negative amount`);
  return roundTax(number);
}

function reconDocType(value) {
  const type = str(value).toLowerCase().replace(/[ _-]+/g, ' ');
  if (!type || ['invoice', 'tax invoice', 'regular'].includes(type)) return 'Invoice';
  if (['credit', 'credit note', 'cn'].includes(type)) return 'Credit Note';
  if (['debit', 'debit note', 'dn'].includes(type)) return 'Debit Note';
  throw httpError(400, `Unknown document type: ${str(value)}`);
}

function normalizePurchaseEntry(row) {
  if (!isPlainObject(row)) throw httpError(400, 'Each Purchase Register row must be an object');
  const supplierGstin = str(row.supplier_gstin ?? row.supplierGstin).toUpperCase();
  if (supplierGstin && !/^[0-9A-Z]{15}$/.test(supplierGstin))
    throw httpError(400, `Supplier GSTIN must be 15 letters/digits (got "${supplierGstin}")`);
  const supplierName = str(row.supplier_name ?? row.supplierName);
  const invoiceNo = str(row.invoice_no ?? row.invoiceNo);
  if (!invoiceNo) throw httpError(400, 'Invoice No is required for every Purchase Register row');
  if (invoiceNo.length > 50) throw httpError(400, 'Invoice No must be 50 characters or fewer');
  if (supplierName.length > 200) throw httpError(400, 'Supplier Name must be 200 characters or fewer');
  const eligible = row.itc_eligible ?? row.itcEligible;
  const itcEligible = eligible === undefined || eligible === null || eligible === ''
    ? true : ![false, 0, '0', 'false', 'no', 'n'].includes(typeof eligible === 'string' ? eligible.trim().toLowerCase() : eligible);
  return {
    supplier_gstin: supplierGstin || null,
    supplier_name: supplierName || null,
    invoice_no: invoiceNo,
    invoice_date: reconDate(row.invoice_date ?? row.invoiceDate, 'Invoice Date'),
    doc_type: reconDocType(row.doc_type ?? row.docType),
    taxable_value: reconAmount(row.taxable_value ?? row.taxableValue, 'Taxable Value'),
    igst: reconAmount(row.igst, 'IGST'), cgst: reconAmount(row.cgst, 'CGST'),
    sgst: reconAmount(row.sgst, 'SGST'), cess: reconAmount(row.cess, 'Cess'),
    itc_eligible: itcEligible,
    notes: str(row.notes) || null,
  };
}

function reconMatchKey(gstin, invoiceNo, docType) {
  return [str(gstin).toUpperCase(), str(invoiceNo).toUpperCase().replace(/\s+/g, ' '), docType].join('|');
}

function reconTaxAmounts(source = {}) {
  const read = (...keys) => {
    for (const key of keys) {
      const value = source[key];
      if (value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value))) return Number(value);
    }
    return 0;
  };
  return {
    taxable_value: read('txval', 'taxable_value', 'taxableValue'),
    igst: read('iamt', 'igst'), cgst: read('camt', 'cgst'),
    sgst: read('samt', 'sgst'), cess: read('csamt', 'cess', 'cess_amount'),
  };
}

function extractGstr2bInvoices(rawJson) {
  const root = isPlainObject(rawJson?.docdata) ? rawJson.docdata : (isPlainObject(rawJson) ? rawJson : {});
  const invoices = [];
  const sections = {
    b2b: 'Invoice', b2ba: 'Invoice', cdnr: 'note', cdnra: 'note',
  };
  for (const [section, sectionType] of Object.entries(sections)) {
    const suppliers = Array.isArray(root[section]) ? root[section] : [];
    for (const supplier of suppliers) {
      if (!isPlainObject(supplier)) continue;
      const gstin = str(supplier.ctin ?? supplier.gstin ?? supplier.supplier_gstin).toUpperCase();
      const supplierName = str(supplier.trdnm ?? supplier.supplier_name ?? supplier.name);
      const childKey = sectionType === 'note' ? 'nt' : 'inv';
      const documents = Array.isArray(supplier[childKey]) ? supplier[childKey] :
        (Array.isArray(supplier.inv) ? supplier.inv : (Array.isArray(supplier.nt) ? supplier.nt : []));
      for (const document of documents) {
        if (!isPlainObject(document)) continue;
        const invoiceNo = str(document.inum ?? document.nt_num ?? document.ntnum ?? document.invoice_no ?? document.ninum);
        if (!invoiceNo) continue;
        const rawNoteType = str(document.ntty ?? document.note_type ?? document.typ).toUpperCase();
        const docType = sectionType !== 'note' ? 'Invoice' :
          (['D', 'DEBIT', 'DEBIT NOTE'].includes(rawNoteType) ? 'Debit Note' : 'Credit Note');
        const totals = { taxable_value: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 };
        if (Array.isArray(document.itms) && document.itms.length) {
          for (const item of document.itms) {
            const amounts = reconTaxAmounts(isPlainObject(item?.itm_det) ? item.itm_det : item || {});
            for (const head of RECON_HEADS) totals[head] += amounts[head];
          }
        } else {
          Object.assign(totals, reconTaxAmounts(document));
        }
        invoices.push({
          supplier_gstin: gstin || null, supplier_name: supplierName || null, invoice_no: invoiceNo,
          invoice_date: reconDate(document.idt ?? document.nt_dt ?? document.ndt ?? document.invoice_date, 'GSTR-2B invoice date'),
          doc_type: docType, ...Object.fromEntries(RECON_HEADS.map((head) => [head, roundTax(totals[head])])),
        });
      }
    }
  }
  return invoices;
}

function reconSnapshot(records, source) {
  const first = records[0] || {};
  const result = {
    supplier_gstin: first.supplier_gstin || null, supplier_name: first.supplier_name || null,
    invoice_no: first.invoice_no || '', invoice_date: first.invoice_date || null, doc_type: first.doc_type || 'Invoice',
  };
  for (const head of RECON_HEADS) result[head] = roundTax(records.reduce((sum, record) => sum + Number(record[head] || 0), 0));
  if (source === 'books') {
    result.itc_eligible = records.every((record) => record.itc_eligible !== false);
    result.notes = first.notes || null;
  }
  if (records.length > 1) result.duplicate_count = records.length;
  return result;
}

function groupReconRecords(records) {
  const groups = new Map();
  for (const record of records) {
    const key = reconMatchKey(record.supplier_gstin, record.invoice_no, record.doc_type);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return groups;
}

function compareReconRecords(books, gstr2b) {
  const booksGroups = groupReconRecords(books);
  const gstrGroups = groupReconRecords(gstr2b);
  const keys = new Set([...booksGroups.keys(), ...gstrGroups.keys()]);
  const result = [];
  for (const matchKey of keys) {
    const bookGroup = booksGroups.get(matchKey) || [];
    const gstrGroup = gstrGroups.get(matchKey) || [];
    const bookData = bookGroup.length ? reconSnapshot(bookGroup, 'books') : null;
    const gstrData = gstrGroup.length ? reconSnapshot(gstrGroup, 'gstr2b') : null;
    const primary = bookData || gstrData;
    const diffs = Object.fromEntries(RECON_HEADS.map((head) => [head,
      roundTax(Number(bookData?.[head] || 0) - Number(gstrData?.[head] || 0))]));
    let category;
    if (bookGroup.length > 1 || gstrGroup.length > 1) category = 'DUPLICATE';
    else if (!gstrGroup.length) category = 'MISSING_IN_2B';
    else if (!bookGroup.length) category = 'MISSING_IN_BOOKS';
    else category = RECON_HEADS.some((head) => Math.abs(diffs[head]) > RECON_TOLERANCE) ? 'VALUE_MISMATCH' : 'MATCHED';
    result.push({
      match_key: matchKey, supplier_gstin: primary.supplier_gstin, invoice_no: primary.invoice_no,
      doc_type: primary.doc_type, category, books_data: bookData, gstr2b_data: gstrData,
      diff_taxable: diffs.taxable_value, diff_igst: diffs.igst, diff_cgst: diffs.cgst,
      diff_sgst: diffs.sgst, diff_cess: diffs.cess,
    });
  }
  return result;
}

function summarizeReconItems(items) {
  const counts = Object.fromEntries(RECON_CATEGORIES.map((category) => [category, 0]));
  const totalBooks = Object.fromEntries(RECON_HEADS.map((head) => [head, 0]));
  const totalGstr2b = Object.fromEntries(RECON_HEADS.map((head) => [head, 0]));
  let totalMismatch = 0;
  for (const item of items) {
    if (counts[item.category] !== undefined) counts[item.category]++;
    for (const head of RECON_HEADS) {
      totalBooks[head] += Number(item.books_data?.[head] || 0);
      totalGstr2b[head] += Number(item.gstr2b_data?.[head] || 0);
      totalMismatch += Math.abs(Number(item[`diff_${head === 'taxable_value' ? 'taxable' : head}`] || 0));
    }
  }
  for (const head of RECON_HEADS) {
    totalBooks[head] = roundTax(totalBooks[head]);
    totalGstr2b[head] = roundTax(totalGstr2b[head]);
  }
  const netDifference = Object.fromEntries(RECON_HEADS.map((head) => [head, roundTax(totalBooks[head] - totalGstr2b[head])]));
  return { counts, totalBooks, totalGstr2b, netDifference, totalMismatch: roundTax(totalMismatch), tolerance: RECON_TOLERANCE };
}

const RECON_ITEM_SELECT = `SELECT id, client_id, period, supplier_gstin, invoice_no, doc_type, match_key, category,
  books_data, gstr2b_data, diff_taxable, diff_igst, diff_cgst, diff_sgst, diff_cess,
  status, remark, updated_by, updated_at FROM reconciliation_items`;
const RECON_ORDER = `ORDER BY CASE category WHEN 'VALUE_MISMATCH' THEN 1 WHEN 'MISSING_IN_2B' THEN 2
  WHEN 'MISSING_IN_BOOKS' THEN 3 WHEN 'DUPLICATE' THEN 4 WHEN 'MATCHED' THEN 5 ELSE 6 END, lower(invoice_no)`;

function csvEscape(value) {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function savePurchaseEntries(clientId, period, entries, mode = 'replace') {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (mode === 'replace') await client.query('DELETE FROM purchase_register_entries WHERE client_id=$1 AND period=$2', [clientId, period]);
    for (const entry of entries) {
      await client.query(
        `INSERT INTO purchase_register_entries (client_id, period, supplier_gstin, supplier_name, invoice_no,
          invoice_date, doc_type, taxable_value, igst, cgst, sgst, cess, itc_eligible, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [clientId, period, entry.supplier_gstin, entry.supplier_name, entry.invoice_no, entry.invoice_date,
          entry.doc_type, entry.taxable_value, entry.igst, entry.cgst, entry.sgst, entry.cess, entry.itc_eligible, entry.notes]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

function parseClientUploadCsv(text) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const firstLine = source.split(/\r?\n/, 1)[0] || '';
  const delimiter = (firstLine.match(/\t/g) || []).length > (firstLine.match(/,/g) || []).length ? '\t' : ',';
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (quoted) {
      if (character === '"' && source[index + 1] === '"') { cell += '"'; index++; }
      else if (character === '"') quoted = false;
      else cell += character;
    } else if (character === '"') quoted = true;
    else if (character === delimiter) { row.push(cell); cell = ''; }
    else if (character === '\n') {
      row.push(cell.replace(/\r$/, '')); cell = '';
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
    } else cell += character;
  }
  if (quoted) throw httpError(400, 'Purchase Register CSV contains an unclosed quoted field');
  if (cell.length || row.length) {
    row.push(cell.replace(/\r$/, ''));
    if (row.some((value) => value.trim())) rows.push(row);
  }
  if (rows.length < 2) throw httpError(400, 'Purchase Register CSV has no data rows');
  const headers = rows[0].map((header) => String(header || '').trim().toLowerCase().replace(/[^a-z0-9]/g, ''));
  const find = (...names) => headers.findIndex((header) => names.includes(header));
  const columns = {
    gstin: find('suppliergstin', 'gstin'), supplier: find('suppliername', 'supplier'),
    invoice: find('invoiceno', 'invoicenumber', 'invoice'), date: find('invoicedate', 'invoicedateyyyymmdd'),
    type: find('doctype', 'documenttype'), taxable: find('taxablevalue'), igst: find('igst'),
    cgst: find('cgst'), sgst: find('sgst'), cess: find('cess'), eligible: find('itceligible'),
    notes: find('notes', 'remark'),
  };
  if (columns.gstin < 0 || columns.invoice < 0 || columns.taxable < 0)
    throw httpError(400, 'CSV needs Supplier GSTIN, Invoice No and Taxable Value columns');
  const rowsToImport = [], warnings = [];
  let skipped = 0;
  for (let index = 1; index < rows.length; index++) {
    const values = rows[index];
    const get = (column) => column < 0 ? '' : String(values[column] || '').trim();
    if (!get(columns.invoice)) { skipped++; continue; }
    try {
      rowsToImport.push(normalizePurchaseEntry({
        supplier_gstin: get(columns.gstin), supplier_name: get(columns.supplier), invoice_no: get(columns.invoice),
        invoice_date: get(columns.date), doc_type: get(columns.type), taxable_value: get(columns.taxable),
        igst: get(columns.igst), cgst: get(columns.cgst), sgst: get(columns.sgst), cess: get(columns.cess),
        itc_eligible: get(columns.eligible), notes: get(columns.notes),
      }));
    } catch (error) {
      skipped++;
      if (warnings.length < 10) warnings.push(`Row ${index + 1}: ${error.message}`);
    }
  }
  if (rowsToImport.length > 10000) throw httpError(400, 'Import is limited to 10,000 rows at a time');
  if (!rowsToImport.length) throw httpError(400, 'No valid Purchase Register rows found; no data was replaced');
  return { entries: rowsToImport, skipped, warnings };
}

app.get('/api/recon/:clientId/:period/status', async (req, res) => {
  const client = await reconClientAccess(req, req.params.clientId);
  const period = reconPeriod(req.params.period);
  const { rows } = await pool.query(
    `SELECT f.id AS filing_id, i.imported_at FROM filings f
       LEFT JOIN gstr2b_imports i ON i.filing_id=f.id
      WHERE f.client_id=$1 AND f.period=$2 AND f.return_type='GSTR-3B' LIMIT 1`, [client.id, period]);
  res.json({ clientId: String(client.id), period, filingFound: !!rows.length,
    filingId: rows.length ? String(rows[0].filing_id) : null, imported: !!rows[0]?.imported_at,
    importedAt: rows[0]?.imported_at || null });
});

app.post('/api/recon/:clientId/:period/import-books', async (req, res) => {
  const clientRow = await reconClientAccess(req, req.params.clientId);
  const period = reconPeriod(req.params.period);
  const rows = req.body?.rows;
  const mode = str(req.body?.mode || 'replace').toLowerCase();
  if (!['replace', 'append'].includes(mode)) throw httpError(400, "Mode must be 'replace' or 'append'");
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, 'Provide a non-empty rows array');
  if (rows.length > 10000) throw httpError(400, 'Import is limited to 10,000 rows at a time');
  const entries = rows.map(normalizePurchaseEntry);
  await savePurchaseEntries(clientRow.id, period, entries, mode);
  res.json({ ok: true, inserted: entries.length, mode });
});

app.get('/api/recon/:clientId/:period/books', async (req, res) => {
  const client = await reconClientAccess(req, req.params.clientId);
  const period = reconPeriod(req.params.period);
  const { rows } = await pool.query(
    `SELECT id, client_id, period, supplier_gstin, supplier_name, invoice_no,
       to_char(invoice_date,'YYYY-MM-DD') AS invoice_date, doc_type, taxable_value,
       igst, cgst, sgst, cess, itc_eligible, notes, created_at
       FROM purchase_register_entries WHERE client_id=$1 AND period=$2 ORDER BY id`, [client.id, period]);
  res.json(rows.map((row) => ({ ...row, id: String(row.id), client_id: String(row.client_id) })));
});

app.post('/api/recon/:clientId/:period/run', async (req, res) => {
  const clientRow = await reconClientAccess(req, req.params.clientId);
  const period = reconPeriod(req.params.period);
  const { rows: books } = await pool.query(
    'SELECT supplier_gstin, supplier_name, invoice_no, to_char(invoice_date,\'YYYY-MM-DD\') AS invoice_date, doc_type, taxable_value, igst, cgst, sgst, cess, itc_eligible, notes FROM purchase_register_entries WHERE client_id=$1 AND period=$2 ORDER BY id',
    [clientRow.id, period]);
  if (!books.length) throw httpError(400, 'Import Purchase Register first');
  const { rows: filings } = await pool.query(
    `SELECT f.id, i.raw_json FROM filings f LEFT JOIN gstr2b_imports i ON i.filing_id=f.id
      WHERE f.client_id=$1 AND f.period=$2 AND f.return_type='GSTR-3B' LIMIT 1`, [clientRow.id, period]);
  if (!filings.length) throw httpError(400, 'GSTR-3B filing not found for this client/period. Create GSTR-3B filing and import GSTR-2B first.');
  if (!filings[0].raw_json) throw httpError(400, 'Import GSTR-2B JSON in GSTR-3B (Table 4) for this client/period first.');
  const gstr2b = extractGstr2bInvoices(filings[0].raw_json);
  const items = compareReconRecords(books, gstr2b);
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    for (const item of items) {
      await db.query(
        `INSERT INTO reconciliation_items (client_id, period, supplier_gstin, invoice_no, doc_type, match_key,
          category, books_data, gstr2b_data, diff_taxable, diff_igst, diff_cgst, diff_sgst, diff_cess)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (client_id, period, match_key, category) DO UPDATE SET
           supplier_gstin=EXCLUDED.supplier_gstin, invoice_no=EXCLUDED.invoice_no, doc_type=EXCLUDED.doc_type,
           books_data=EXCLUDED.books_data, gstr2b_data=EXCLUDED.gstr2b_data,
           diff_taxable=EXCLUDED.diff_taxable, diff_igst=EXCLUDED.diff_igst, diff_cgst=EXCLUDED.diff_cgst,
           diff_sgst=EXCLUDED.diff_sgst, diff_cess=EXCLUDED.diff_cess, updated_at=now()`,
        [clientRow.id, period, item.supplier_gstin, item.invoice_no, item.doc_type, item.match_key, item.category,
          item.books_data, item.gstr2b_data, item.diff_taxable, item.diff_igst, item.diff_cgst, item.diff_sgst, item.diff_cess]);
    }
    await db.query(
      'DELETE FROM reconciliation_items WHERE client_id=$1 AND period=$2 AND NOT ((match_key || \'|\' || category)=ANY($3::text[]))',
      [clientRow.id, period, items.map((item) => `${item.match_key}|${item.category}`)]);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    db.release();
  }
  const { rows: saved } = await pool.query(`${RECON_ITEM_SELECT} WHERE client_id=$1 AND period=$2 ${RECON_ORDER}`, [clientRow.id, period]);
  res.json({ ok: true, summary: summarizeReconItems(saved), items: saved });
});

app.get('/api/recon/:clientId/:period/items', async (req, res) => {
  const client = await reconClientAccess(req, req.params.clientId);
  const period = reconPeriod(req.params.period);
  const { rows } = await pool.query(`${RECON_ITEM_SELECT} WHERE client_id=$1 AND period=$2 ${RECON_ORDER}`, [client.id, period]);
  const search = str(req.query.search).toLowerCase();
  const items = rows.filter((item) =>
    (!req.query.category || item.category === str(req.query.category).toUpperCase()) &&
    (!req.query.status || item.status === str(req.query.status)) &&
    (!search || [item.supplier_gstin, item.invoice_no, item.doc_type, item.books_data?.supplier_name, item.gstr2b_data?.supplier_name]
      .some((value) => String(value || '').toLowerCase().includes(search))));
  res.json({ summary: summarizeReconItems(rows), items });
});

app.put('/api/recon-item/:id', async (req, res) => {
  const id = numericIdParam(req.params.id);
  const status = str(req.body?.status);
  const remark = str(req.body?.remark);
  if (!RECON_STATUSES.includes(status)) throw httpError(400, 'Status must be Pending, Accepted, Disputed or Follow-up');
  if (remark.length > 5000) throw httpError(400, 'Remark must be 5,000 characters or fewer');
  const { rows: current } = await pool.query(
    `SELECT r.id, c.assigned_user FROM reconciliation_items r JOIN clients c ON c.id=r.client_id WHERE r.id=$1`, [id]);
  if (!current.length) throw httpError(404, 'Reconciliation item not found');
  if (req.user.role !== 'Admin' && current[0].assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  const { rows } = await pool.query(
    `UPDATE reconciliation_items SET status=$1, remark=$2, updated_by=$3, updated_at=now()
      WHERE id=$4 RETURNING id, client_id, period, supplier_gstin, invoice_no, doc_type, match_key, category,
        books_data, gstr2b_data, diff_taxable, diff_igst, diff_cgst, diff_sgst, diff_cess,
        status, remark, updated_by, updated_at`, [status, remark || null, req.user.username, id]);
  res.json(rows[0]);
});

app.get('/api/recon/:clientId/:period/export.csv', async (req, res) => {
  const client = await reconClientAccess(req, req.params.clientId);
  const period = reconPeriod(req.params.period);
  const { rows } = await pool.query(`${RECON_ITEM_SELECT} WHERE client_id=$1 AND period=$2 ${RECON_ORDER}`, [client.id, period]);
  const headings = ['Supplier GSTIN', 'Supplier Name', 'Invoice No', 'Doc Type', 'Invoice Date', 'Category', 'Status',
    'Books Taxable', 'Books IGST', 'Books CGST', 'Books SGST', '2B Taxable', '2B IGST', '2B CGST', '2B SGST',
    'Diff Taxable', 'Diff IGST', 'Diff CGST', 'Diff SGST', 'Remark'];
  const csvRows = rows.map((item) => {
    const books = item.books_data || {}, gstr2b = item.gstr2b_data || {};
    return [item.supplier_gstin, books.supplier_name || gstr2b.supplier_name, item.invoice_no, item.doc_type,
      books.invoice_date || gstr2b.invoice_date, item.category, item.status, books.taxable_value, books.igst,
      books.cgst, books.sgst, gstr2b.taxable_value, gstr2b.igst, gstr2b.cgst, gstr2b.sgst,
      item.diff_taxable, item.diff_igst, item.diff_cgst, item.diff_sgst, item.remark];
  });
  const filename = `ITC_Recon_${client.name.replace(/[^A-Za-z0-9_-]+/g, '-')}_${period}.csv`;
  res.json({ filename, csv: '\uFEFF' + [headings, ...csvRows].map((row) => row.map(csvEscape).join(',')).join('\r\n') });
});

/* ---------- client data collection ---------- */
async function uploadClientAccess(req, clientId) {
  const id = numericIdParam(clientId);
  const { rows } = await pool.query('SELECT id, name, assigned_user FROM clients WHERE id=$1', [id]);
  if (!rows.length) throw httpError(404, 'Client not found');
  if (req.user.role !== 'Admin' && rows[0].assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  return rows[0];
}

async function managedUploadLink(req, linkId) {
  const id = numericIdParam(linkId);
  const { rows } = await pool.query(
    `SELECT l.*, c.name AS client_name, c.assigned_user FROM client_upload_links l
       JOIN clients c ON c.id=l.client_id WHERE l.id=$1`, [id]);
  if (!rows.length) throw httpError(404, 'Upload link not found');
  if (req.user.role !== 'Admin' && rows[0].assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  return rows[0];
}

async function managedUpload(req, uploadId) {
  const id = numericIdParam(uploadId);
  const { rows } = await pool.query(
    `SELECT u.*, c.assigned_user FROM client_uploads u JOIN clients c ON c.id=u.client_id WHERE u.id=$1`, [id]);
  if (!rows.length) throw httpError(404, 'Uploaded file not found');
  if (req.user.role !== 'Admin' && rows[0].assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  return rows[0];
}

function uploadLinkBase(req) {
  const configured = str(process.env.PUBLIC_BASE_URL).replace(/\/+$/, '');
  const raw = configured || `${req.protocol}://${req.get('host')}`;
  let url;
  try { url = new URL(raw); } catch { throw httpError(500, 'PUBLIC_BASE_URL is invalid'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw httpError(500, 'PUBLIC_BASE_URL must be an HTTP or HTTPS base URL');
  return raw;
}

function uploadLinkJson(row, req) {
  const expired = !!row.expires_at && new Date(row.expires_at).getTime() <= Date.now();
  const active = row.active && !expired;
  const relativeUrl = `/upload/${encodeURIComponent(row.token)}`;
  return { id: String(row.id), clientId: String(row.client_id), clientName: cleanClientName(row.client_name || ''),
    period: row.period, token: row.token, expiresAt: row.expires_at || null, active: !!row.active,
    expired, usable: !!active, note: row.note || '', createdBy: row.created_by || '', createdAt: row.created_at,
    relativeUrl, url: `${uploadLinkBase(req)}${relativeUrl}` };
}

app.post('/api/clients/:clientId/upload-links', async (req, res) => {
  const client = await uploadClientAccess(req, req.params.clientId);
  const period = uploadPeriod(req.body?.period);
  const expiresAt = uploadExpiry(req.body?.expires_at);
  const note = str(req.body?.note);
  if (note.length > 200) throw httpError(400, 'Upload link note must be 200 characters or fewer');
  const token = crypto.randomBytes(24).toString('hex');
  const { rows } = await pool.query(
    `INSERT INTO client_upload_links (client_id, period, token, expires_at, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [client.id, period, token, expiresAt, note || null, req.user.username]);
  res.status(201).json(uploadLinkJson({ ...rows[0], client_name: client.name }, req));
});

app.get('/api/clients/:clientId/upload-links', async (req, res) => {
  const client = await uploadClientAccess(req, req.params.clientId);
  const params = [client.id];
  let periodFilter = '';
  if (req.query.period) { params.push(uploadPeriod(req.query.period)); periodFilter = ' AND period=$2'; }
  const { rows } = await pool.query(
    `SELECT * FROM client_upload_links WHERE client_id=$1${periodFilter} ORDER BY created_at DESC`, params);
  res.json(rows.map((row) => uploadLinkJson({ ...row, client_name: client.name }, req)));
});

app.put('/api/upload-links/:linkId', async (req, res) => {
  const link = await managedUploadLink(req, req.params.linkId);
  const hasActive = Object.prototype.hasOwnProperty.call(req.body || {}, 'active');
  if (hasActive && typeof req.body.active !== 'boolean') throw httpError(400, 'Active must be true or false');
  const hasExpiry = Object.prototype.hasOwnProperty.call(req.body || {}, 'expires_at');
  const expiresAt = hasExpiry ? uploadExpiry(req.body.expires_at) : link.expires_at;
  const hasNote = Object.prototype.hasOwnProperty.call(req.body || {}, 'note');
  const note = hasNote ? str(req.body.note) : link.note;
  if (note && note.length > 200) throw httpError(400, 'Upload link note must be 200 characters or fewer');
  const { rows } = await pool.query(
    `UPDATE client_upload_links SET active=$1, expires_at=$2, note=$3 WHERE id=$4 RETURNING *`,
    [hasActive ? req.body.active : link.active, expiresAt, note || null, link.id]);
  res.json(uploadLinkJson({ ...rows[0], client_name: link.client_name }, req));
});

app.delete('/api/upload-links/:linkId', async (req, res) => {
  const link = await managedUploadLink(req, req.params.linkId);
  await pool.query('DELETE FROM client_upload_links WHERE id=$1', [link.id]);
  res.json({ ok: true });
});

app.get('/api/clients/:clientId/uploads', async (req, res) => {
  const client = await uploadClientAccess(req, req.params.clientId);
  const params = [client.id];
  let periodFilter = '';
  if (req.query.period) { params.push(uploadPeriod(req.query.period)); periodFilter = ' AND period=$2'; }
  const { rows } = await pool.query(
    `SELECT id, link_id, client_id, period, upload_type, original_filename, mime_type, size_bytes,
       uploaded_at, status, imported_into, notes
       FROM client_uploads WHERE client_id=$1${periodFilter} ORDER BY uploaded_at DESC, id DESC`, params);
  res.json(rows.map((row) => ({ ...row, id: String(row.id), linkId: row.link_id == null ? null : String(row.link_id),
    clientId: String(row.client_id), downloadUrl: `/api/uploads/${row.id}/download` })));
});

function safeStoredUploadPath(row) {
  const resolved = path.resolve(String(row.stored_path || ''));
  const relative = path.relative(CLIENT_UPLOAD_ROOT, resolved);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw httpError(404, 'Uploaded file not found');
  return resolved;
}

app.get('/api/uploads/:uploadId/download', async (req, res) => {
  const row = await managedUpload(req, req.params.uploadId);
  const fullPath = safeStoredUploadPath(row);
  let realPath;
  try { realPath = await fs.promises.realpath(fullPath); }
  catch { throw httpError(404, 'Uploaded file not found'); }
  const relative = path.relative(CLIENT_UPLOAD_ROOT, realPath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw httpError(404, 'Uploaded file not found');
  res.download(realPath, sanitizeUploadFilename(row.original_filename));
});

app.put('/api/uploads/:uploadId', async (req, res) => {
  const row = await managedUpload(req, req.params.uploadId);
  const validStatuses = ['Received', 'Imported', 'Archived'];
  const hasStatus = Object.prototype.hasOwnProperty.call(req.body || {}, 'status');
  const hasImportedInto = Object.prototype.hasOwnProperty.call(req.body || {}, 'imported_into');
  const hasNotes = Object.prototype.hasOwnProperty.call(req.body || {}, 'notes');
  if (!hasStatus && !hasImportedInto && !hasNotes) throw httpError(400, 'Provide upload metadata to update');
  const status = hasStatus ? str(req.body.status) : row.status;
  if (!validStatuses.includes(status)) throw httpError(400, 'Status must be Received, Imported or Archived');
  const importedInto = hasImportedInto ? str(req.body.imported_into) || null : row.imported_into;
  if (importedInto && !['recon_purchase', 'gstr1'].includes(importedInto))
    throw httpError(400, 'Unknown import destination');
  const notes = hasNotes ? str(req.body.notes) : row.notes;
  if (notes && notes.length > 5000) throw httpError(400, 'Notes must be 5,000 characters or fewer');
  const { rows } = await pool.query(
    `UPDATE client_uploads SET status=$1, imported_into=$2, notes=$3 WHERE id=$4
      RETURNING id, link_id, client_id, period, upload_type, original_filename, mime_type, size_bytes,
        uploaded_at, status, imported_into, notes`, [status, importedInto, notes || null, row.id]);
  res.json({ ...rows[0], id: String(rows[0].id), clientId: String(rows[0].client_id),
    linkId: rows[0].link_id == null ? null : String(rows[0].link_id), downloadUrl: `/api/uploads/${row.id}/download` });
});

app.delete('/api/uploads/:uploadId', async (req, res) => {
  const row = await managedUpload(req, req.params.uploadId);
  const fullPath = safeStoredUploadPath(row);
  await fs.promises.unlink(fullPath).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  await pool.query('DELETE FROM client_uploads WHERE id=$1', [row.id]);
  res.json({ ok: true });
});

app.post('/api/uploads/:uploadId/import-purchase', async (req, res) => {
  const row = await managedUpload(req, req.params.uploadId);
  if (row.upload_type !== 'Purchase Register') throw httpError(400, 'Only Purchase Register uploads can be imported here');
  if (path.extname(row.original_filename).toLowerCase() !== '.csv')
    throw httpError(400, 'Please upload CSV for one-click import (convert Excel to CSV) or download and import via ITC Recon.');
  const fullPath = safeStoredUploadPath(row);
  let content;
  try { content = await fs.promises.readFile(fullPath, 'utf8'); }
  catch { throw httpError(404, 'Uploaded CSV file not found'); }
  const { entries, skipped, warnings } = parseClientUploadCsv(content);
  await savePurchaseEntries(row.client_id, row.period, entries, 'replace');
  const summary = `Imported ${entries.length} row(s) to ITC Recon; ${skipped} skipped.`;
  const notes = [row.notes, summary].filter(Boolean).join('\n').slice(-5000);
  await pool.query(
    `UPDATE client_uploads SET status='Imported', imported_into='recon_purchase', notes=$1 WHERE id=$2`, [notes, row.id]);
  res.json({ ok: true, inserted: entries.length, skipped, warnings, message: summary });
});

/* ---------- Office Command Suite: Monthly Run, fees, communications, notices ---------- */
const FEE_PAYMENT_MODES = ['Cash', 'UPI', 'Bank Transfer', 'Cheque', 'Other'];
const NOTICE_STATUSES = ['Open', 'In Progress', 'Responded', 'Hearing Scheduled', 'Closed', 'Dropped', 'Appeal'];
const NOTICE_PRIORITIES = ['High', 'Medium', 'Low'];
const NOTICE_OPEN_STATUSES = ['Open', 'In Progress', 'Hearing Scheduled', 'Appeal'];
const COMM_TEMPLATE_DEFAULTS = {
  data_request: 'Hello {client_name}, please share your purchase and sales records for {period} so we can prepare your GST returns. GSTR-1 due {deadline_g1}; GSTR-3B due {deadline_g3b}.',
  gstr1_filed: 'Hello {client_name}, your GSTR-1 for {period} has been filed. ARN: {arn_g1}.',
  gstr3b_filed: 'Hello {client_name}, your GSTR-3B for {period} has been filed. ARN: {arn_g3b}.',
  fee_reminder: 'Hello {client_name}, professional fee for {period}: billed {fee_billed}, paid {fee_paid}, balance {fee_balance}. Please arrange payment at your convenience.',
};
const COMM_TEMPLATE_LABELS = { data_request: 'Data request', gstr1_filed: 'GSTR-1 filed', gstr3b_filed: 'GSTR-3B filed', fee_reminder: 'Fee reminder' };
const NOTICE_TYPES = ['ASMT-10 Scrutiny','ASMT-11 Reply','ASMT-12 Conclusion','DRC-01 Show Cause','DRC-01A Intimation','DRC-01C ITC Mismatch','DRC-02 Summary','DRC-03 Voluntary Payment','DRC-05 Conclusion','DRC-07 Summary Assessment','DRC-08 Rectification','SCN Section 73','SCN Section 74','REG-17 Cancellation SCN','REG-18 Reply','REG-31 Confirmation','ADT-01 Audit','ADT-02 Reply','ADT-03 Conclusion','MOV-09 Detention','MOV-10 Reply','MOV-11 Order','RFD-01 Refund','RFD-08 Deficiency Memo','RFD-09 Reply','RFD-06 Refund Order','DRC-25 Personal Hearing','APL-01 First Appeal','APL-05 Appellate Tribunal','Other'];

function suitePeriod(value, label = 'Period') {
  const period = str(value);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw httpError(400, `${label} must be YYYY-MM`);
  return period;
}
function suiteMoney(value, label, { required = false } = {}) {
  if (value === undefined || value === null || str(value) === '') {
    if (required) throw httpError(400, `${label} is required`);
    return 0;
  }
  const text = String(value).trim();
  if (!/^(?:\d+)(?:\.\d{1,2})?$/.test(text)) throw httpError(400, `${label} must be a non-negative amount with no more than two decimal places`);
  const number = Number(text);
  if (!Number.isFinite(number) || number > 999999999999.99) throw httpError(400, `${label} is outside the supported range`);
  return roundTax(number);
}
function suiteToday() { return new Date().toISOString().slice(0, 10); }
function suiteDateText(value) { return value instanceof Date ? value.toISOString().slice(0, 10) : (value ? String(value).slice(0, 10) : ''); }
function suiteDaysFrom(date) {
  if (!date) return null;
  return Math.floor((Date.parse(`${suiteDateText(date)}T00:00:00Z`) - Date.parse(`${suiteToday()}T00:00:00Z`)) / 86400000);
}
function suiteDeadline(period, day) {
  const [year, month] = period.split('-').map(Number);
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
}
function mapFeePayment(row) {
  return { id: String(row.id), clientId: String(row.client_id), filingId: row.filing_id == null ? null : String(row.filing_id),
    period: row.period || '', amount: Number(row.amount), paymentDate: suiteDateText(row.payment_date), mode: row.mode,
    referenceNo: row.reference_no || '', notes: row.notes || '', recordedBy: row.recorded_by || '', createdAt: row.created_at };
}
function noticeDate(value, label, required = false) {
  if (!str(value)) { if (required) throw httpError(400, `${label} is required`); return null; }
  const date = reconDate(value instanceof Date ? value.toISOString().slice(0, 10) : value, label);
  return date;
}
async function suiteClientAccess(req, clientId) { return reconClientAccess(req, clientId); }
async function noticeAccess(req, noticeId) {
  const id = numericIdParam(noticeId);
  const { rows } = await pool.query(`SELECT n.*, c.name AS client_name, c.assigned_user AS client_assigned_user
    FROM notices n JOIN clients c ON c.id=n.client_id WHERE n.id=$1`, [id]);
  if (!rows.length) throw httpError(404, 'Notice not found');
  if (req.user.role !== 'Admin' && rows[0].client_assigned_user !== req.user.username) throw httpError(403, 'This client is not assigned to you');
  return rows[0];
}
function mapNotice(row) {
  const daysToDue = suiteDaysFrom(row.response_due_date);
  return { id: String(row.id), clientId: String(row.client_id), clientName: row.client_name || '', noticeType: row.notice_type,
    noticeNo: row.notice_no || '', noticeDate: suiteDateText(row.notice_date), receivedDate: suiteDateText(row.received_date),
    responseDueDate: suiteDateText(row.response_due_date), hearingDate: suiteDateText(row.hearing_date), authority: row.authority || '',
    sectionRef: row.section_ref || '', relatedPeriod: row.related_period || '', relatedReturnType: row.related_return_type || '',
    demandTax: Number(row.demand_tax || 0), demandInterest: Number(row.demand_interest || 0),
    demandPenalty: Number(row.demand_penalty || 0), demandTotal: Number(row.demand_total || 0),
    status: row.status, priority: row.priority, assignedUser: row.assigned_user || '', responseSummary: row.response_summary || '',
    responseDate: suiteDateText(row.response_date), notes: row.notes || '', createdBy: row.created_by || '', createdAt: row.created_at,
    updatedAt: row.updated_at, daysToDue, isOverdue: !!row.response_due_date && daysToDue < 0 && !['Closed', 'Dropped'].includes(row.status),
    docCount: Number(row.doc_count || 0) };
}
function noticePayload(body, current = {}) {
  const source = { ...current, ...(body || {}) };
  const clientId = str(source.clientId ?? source.client_id);
  if (!/^\d+$/.test(clientId)) throw httpError(400, 'Select a valid client');
  const noticeType = str(source.noticeType ?? source.notice_type);
  if (!noticeType || noticeType.length > 100) throw httpError(400, 'Notice Type is required and must be at most 100 characters');
  const status = str(source.status) || 'Open';
  const priority = str(source.priority) || 'Medium';
  if (!NOTICE_STATUSES.includes(status)) throw httpError(400, 'Unknown notice status');
  if (!NOTICE_PRIORITIES.includes(priority)) throw httpError(400, 'Unknown notice priority');
  const assignedUser = str(source.assignedUser ?? source.assigned_user);
  return { client_id: Number(clientId), notice_type: noticeType, notice_no: str(source.noticeNo ?? source.notice_no).slice(0, 100) || null,
    notice_date: noticeDate(source.noticeDate ?? source.notice_date, 'Notice Date'),
    received_date: noticeDate(source.receivedDate ?? source.received_date, 'Received Date', true),
    response_due_date: noticeDate(source.responseDueDate ?? source.response_due_date, 'Response Due Date'),
    hearing_date: noticeDate(source.hearingDate ?? source.hearing_date, 'Hearing Date'),
    authority: str(source.authority).slice(0, 200) || null, section_ref: str(source.sectionRef ?? source.section_ref).slice(0, 80) || null,
    related_period: str(source.relatedPeriod ?? source.related_period).slice(0, 20) || null,
    related_return_type: str(source.relatedReturnType ?? source.related_return_type).slice(0, 30) || null,
    demand_tax: suiteMoney(source.demandTax ?? source.demand_tax, 'Demand Tax'),
    demand_interest: suiteMoney(source.demandInterest ?? source.demand_interest, 'Demand Interest'),
    demand_penalty: suiteMoney(source.demandPenalty ?? source.demand_penalty, 'Demand Penalty'), status, priority,
    assigned_user: assignedUser || null, response_summary: str(source.responseSummary ?? source.response_summary) || null,
    response_date: noticeDate(source.responseDate ?? source.response_date, 'Response Date'), notes: str(source.notes) || null };
}

async function readCommTemplates() {
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key='comm_templates'");
  if (!rows.length) return { ...COMM_TEMPLATE_DEFAULTS };
  try {
    const saved = JSON.parse(rows[0].value || '{}');
    return Object.fromEntries(Object.keys(COMM_TEMPLATE_DEFAULTS).map((key) => [key,
      typeof saved[key] === 'string' ? saved[key] : COMM_TEMPLATE_DEFAULTS[key]]));
  } catch { return { ...COMM_TEMPLATE_DEFAULTS }; }
}

const FEE_INVOICE_STATUSES = ['Draft', 'Issued', 'Paid', 'Cancelled'];
function mapFeeInvoice(row) {
  return { id: String(row.id), invoiceNo: row.invoice_no, clientId: String(row.client_id),
    clientName: row.client_name || '', gstin: row.gstin || '', clientState: row.client_state || '',
    period: row.period, invoiceDate: suiteDateText(row.invoice_date), placeOfSupplyState: row.place_of_supply_state || '',
    baseAmount: Number(row.base_amount || 0), cgst: Number(row.cgst || 0), sgst: Number(row.sgst || 0),
    igst: Number(row.igst || 0), totalAmount: Number(row.total_amount || 0), status: row.status,
    notes: row.notes || '', createdBy: row.created_by || '', createdAt: row.created_at, updatedAt: row.updated_at };
}

async function buildPeriodCloseStatus(db, period) {
  const clientsResult = await db.query('SELECT id, name, gstin, state FROM clients ORDER BY lower(name)');
  const filingsResult = await db.query(`SELECT f.client_id, f.return_type, f.status, f.arn, f.prof_fee,
        EXISTS(SELECT 1 FROM gstr1_entries e WHERE e.filing_id=f.id) AS has_g1_entries,
        EXISTS(SELECT 1 FROM gstr3b_data d WHERE d.filing_id=f.id) AS has_g3b_data
      FROM filings f WHERE f.period=$1 AND f.return_type IN ('GSTR-1','GSTR-3B')`, [period]);
  const intakeResult = await db.query(`SELECT client_id, count(*)::integer AS pending_count FROM invoice_intake
      WHERE period=$1 AND status IN ('pending','needs_clarification') GROUP BY client_id`, [period]);
  const reconResult = await db.query(`SELECT p.client_id, count(*)::integer AS books_count,
        (SELECT count(*)::integer FROM reconciliation_items r WHERE r.client_id=p.client_id AND r.period=p.period) AS recon_count,
        (SELECT count(*)::integer FROM reconciliation_items r WHERE r.client_id=p.client_id AND r.period=p.period
          AND r.status='Pending' AND r.category <> 'MATCHED') AS pending_count
      FROM purchase_register_entries p WHERE p.period=$1 GROUP BY p.client_id,p.period`, [period]);
  const invoicesResult = await db.query(`SELECT i.*, c.name AS client_name, c.gstin, c.state AS client_state
      FROM fee_invoices i JOIN clients c ON c.id=i.client_id WHERE i.period=$1`, [period]);
  const paymentsResult = await db.query(`SELECT client_id, COALESCE(SUM(amount),0) AS paid FROM fee_payments
      WHERE period=$1 GROUP BY client_id`, [period]);
  const exclusionsResult = await db.query(`SELECT e.client_id, e.reason FROM period_close_exclusions e WHERE e.period=$1`, [period]);
  const closeResult = await db.query('SELECT closed_at, closed_by, invoices_generated FROM period_closes WHERE period=$1', [period]);
  const filingByClient = new Map();
  for (const filing of filingsResult.rows) {
    const current = filingByClient.get(Number(filing.client_id)) || {};
    current[filing.return_type] = filing;
    filingByClient.set(Number(filing.client_id), current);
  }
  const intakeByClient = new Map(intakeResult.rows.map((row) => [Number(row.client_id), Number(row.pending_count)]));
  const reconByClient = new Map(reconResult.rows.map((row) => [Number(row.client_id), row]));
  const invoiceByClient = new Map(invoicesResult.rows.map((row) => [Number(row.client_id), row]));
  const paidByClient = new Map(paymentsResult.rows.map((row) => [Number(row.client_id), Number(row.paid || 0)]));
  const exclusionByClient = new Map(exclusionsResult.rows.map((row) => [Number(row.client_id), row.reason || '']));
  const clients = clientsResult.rows.map((client) => {
    const filing = filingByClient.get(Number(client.id)) || {};
    const g1row = filing['GSTR-1'], g3row = filing['GSTR-3B'];
    const gstr1 = { exists: !!g1row, status: g1row?.status || 'Missing', arn: g1row?.arn || '', hasEntries: !!g1row?.has_g1_entries };
    const gstr3b = { exists: !!g3row, status: g3row?.status || 'Missing', arn: g3row?.arn || '', hasData: !!g3row?.has_g3b_data };
    const intakePending = intakeByClient.get(Number(client.id)) || 0;
    const recon = reconByClient.get(Number(client.id));
    const reconPending = !!recon && Number(recon.books_count) > 0 && (Number(recon.recon_count) === 0 || Number(recon.pending_count) > 0);
    const billed = g3row?.status === 'Filed' ? Number(g3row.prof_fee || 0) : 0;
    const paid = Number(paidByClient.get(Number(client.id)) || 0);
    const balance = roundTax(Math.max(0, billed - paid));
    const invoice = invoiceByClient.get(Number(client.id));
    const feeInvoice = invoice ? { exists: true, invoiceNo: invoice.invoice_no, status: invoice.status, total: Number(invoice.total_amount || 0) } :
      { exists: false, invoiceNo: '', status: '', total: 0 };
    const excluded = exclusionByClient.has(Number(client.id));
    const blockers = [];
    if (!g1row && !g3row) blockers.push('No filings generated');
    else {
      if (!g1row || !['Filed', 'N/A'].includes(g1row.status)) blockers.push('GSTR-1 not filed');
      if (!g3row || !['Filed', 'N/A'].includes(g3row.status)) blockers.push('GSTR-3B not filed');
    }
    if (intakePending > 0) blockers.push(`${intakePending} intake row${intakePending === 1 ? '' : 's'} pending clarification`);
    return { clientId: String(client.id), clientName: client.name, gstin: client.gstin || '', state: client.state || '',
      gstr1, gstr3b, intakePending, reconPending, feeInvoice, billed, paid: roundTax(paid), balance,
      excluded, exclusionReason: exclusionByClient.get(Number(client.id)) || '', readyToClose: excluded || blockers.length === 0,
      blockers: excluded ? [] : blockers };
  });
  const active = clients.filter((client) => !client.excluded);
  const blockers = active.flatMap((client) => client.blockers.map((reason) => ({
    clientId: client.clientId, clientName: client.clientName, reason,
  })));
  const summary = {
    totalClients: clients.length,
    gstr1Filed: clients.filter((client) => client.gstr1.status === 'Filed').length,
    gstr3bFiled: clients.filter((client) => client.gstr3b.status === 'Filed').length,
    intakePendingClients: clients.filter((client) => client.intakePending > 0 && !client.excluded).length,
    reconPendingClients: clients.filter((client) => client.reconPending && !client.excluded).length,
    invoicesGenerated: invoicesResult.rows.length,
    feeBilledTotal: roundTax(clients.reduce((sum, client) => sum + client.billed, 0)),
    feeCollectedTotal: roundTax(clients.reduce((sum, client) => sum + client.paid, 0)),
    excludedClients: clients.filter((client) => client.excluded).length,
    blockersCount: blockers.length,
    readyToClose: blockers.length === 0,
  };
  const closed = closeResult.rows[0];
  return { period, closed: !!closed, closedAt: closed?.closed_at || null, closedBy: closed?.closed_by || '',
    invoicesGeneratedAtClose: Number(closed?.invoices_generated || 0), summary, clients, blockers };
}

function buildPeriodSnapshot(status, closedAt, closedBy) {
  return { period: status.period, closedAt, closedBy, summary: status.summary,
    clients: status.clients.map((client) => ({
      clientId: client.clientId, clientName: client.clientName, gstin: client.gstin,
      gstr1: client.gstr1, gstr3b: client.gstr3b, intakePending: client.intakePending, reconPending: client.reconPending,
      billed: client.billed, paid: client.paid, balance: client.balance, invoice: client.feeInvoice,
      excluded: client.excluded, exclusionReason: client.exclusionReason,
    })),
    excluded: status.clients.filter((client) => client.excluded).map((client) => ({
      clientId: client.clientId, clientName: client.clientName, reason: client.exclusionReason,
    })),
    totals: {
      billed: status.summary.feeBilledTotal, collected: status.summary.feeCollectedTotal,
      outstanding: roundTax(Math.max(0, status.summary.feeBilledTotal - status.summary.feeCollectedTotal)),
      invoicesTotal: roundTax(status.clients.reduce((sum, client) => sum + client.feeInvoice.total, 0)),
    },
  };
}

async function generateFeeInvoiceForClient(db, clientId, period, createdBy) {
  const existing = await db.query(`SELECT i.*, c.name AS client_name, c.gstin, c.state AS client_state
    FROM fee_invoices i JOIN clients c ON c.id=i.client_id WHERE i.client_id=$1 AND i.period=$2`, [clientId, period]);
  if (existing.rows.length) return { invoice: mapFeeInvoice(existing.rows[0]), existing: true };
  const { rows } = await db.query(`SELECT c.id, c.name AS client_name, c.gstin, c.state,
      f.status AS filing_status, f.prof_fee
    FROM clients c LEFT JOIN filings f ON f.client_id=c.id AND f.period=$2 AND f.return_type='GSTR-3B'
    WHERE c.id=$1`, [clientId, period]);
  if (!rows.length) return { skipped: 'Client not found' };
  const client = rows[0];
  if (client.filing_status !== 'Filed') return { skipped: 'GSTR-3B is not Filed' };
  const baseAmount = roundTax(Number(client.prof_fee || 0));
  if (baseAmount <= 0) return { skipped: 'Filed GSTR-3B has no professional fee' };
  const isTamilNadu = String(client.state || '').trim().toLowerCase() === 'tamil nadu';
  const cgst = isTamilNadu ? roundTax(baseAmount * 0.09) : 0;
  const sgst = isTamilNadu ? roundTax(baseAmount * 0.09) : 0;
  const igst = isTamilNadu ? 0 : roundTax(baseAmount * 0.18);
  const totalAmount = roundTax(baseAmount + cgst + sgst + igst);
  const invoiceDate = suiteToday();
  const year = Number(invoiceDate.slice(0, 4)), month = Number(invoiceDate.slice(5, 7));
  const fyStart = month >= 4 ? year : year - 1;
  const fy = `${fyStart}-${String(fyStart + 1).slice(-2)}`;
  const sequenceKey = `invoice_seq_${fy}`;
  const sequence = await db.query(`INSERT INTO app_settings (key,value) VALUES ($1,'2')
    ON CONFLICT (key) DO UPDATE SET value=(CASE WHEN app_settings.value ~ '^[0-9]+$'
      THEN app_settings.value::integer ELSE 1 END + 1)::text
    RETURNING (value::integer - 1) AS allocated_sequence`, [sequenceKey]);
  const invoiceNo = `INV/${fy}/${String(sequence.rows[0].allocated_sequence).padStart(4, '0')}`;
  const inserted = await db.query(`INSERT INTO fee_invoices
      (invoice_no,client_id,period,invoice_date,place_of_supply_state,base_amount,cgst,sgst,igst,total_amount,status,created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Issued',$11)
    ON CONFLICT (client_id,period) DO NOTHING RETURNING *`,
  [invoiceNo, client.id, period, invoiceDate, client.state || null, baseAmount, cgst, sgst, igst, totalAmount, createdBy]);
  if (!inserted.rowCount) {
    const row = await db.query(`SELECT i.*, c.name AS client_name, c.gstin, c.state AS client_state
      FROM fee_invoices i JOIN clients c ON c.id=i.client_id WHERE i.client_id=$1 AND i.period=$2`, [clientId, period]);
    return { invoice: mapFeeInvoice(row.rows[0]), existing: true };
  }
  return { invoice: mapFeeInvoice({ ...inserted.rows[0], client_name: client.client_name, gstin: client.gstin, client_state: client.state }), existing: false };
}

app.get('/api/period-close/:period/status', adminOnly, async (req, res) => {
  const period = suitePeriod(req.params.period);
  res.json(await buildPeriodCloseStatus(pool, period));
});

app.post('/api/period-close/:period/exclude', adminOnly, async (req, res) => {
  const period = suitePeriod(req.params.period);
  const clientIds = req.body.client_ids;
  if (!Array.isArray(clientIds) || !clientIds.length || clientIds.length > 500) throw httpError(400, 'client_ids must contain between 1 and 500 client IDs');
  const ids = [...new Set(clientIds.map((id) => numericIdParam(id)))];
  const reason = str(req.body.reason).slice(0, 200) || null;
  const existing = await pool.query('SELECT id FROM clients WHERE id=ANY($1::integer[])', [ids]);
  if (existing.rowCount !== ids.length) throw httpError(404, 'One or more selected clients were not found');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    for (const id of ids) await db.query(`INSERT INTO period_close_exclusions (period,client_id,reason,created_by)
      VALUES ($1,$2,$3,$4) ON CONFLICT (period,client_id) DO UPDATE SET reason=EXCLUDED.reason,created_by=EXCLUDED.created_by,created_at=now()`,
    [period, id, reason, req.user.username]);
    await db.query('COMMIT');
  } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
  finally { db.release(); }
  res.json({ ok: true, excluded: ids.length });
});

app.delete('/api/period-close/:period/exclude/:clientId', adminOnly, async (req, res) => {
  const period = suitePeriod(req.params.period), clientId = numericIdParam(req.params.clientId);
  const { rowCount } = await pool.query('DELETE FROM period_close_exclusions WHERE period=$1 AND client_id=$2', [period, clientId]);
  if (!rowCount) throw httpError(404, 'Period exclusion not found');
  res.json({ ok: true });
});

app.post('/api/period-close/:period', adminOnly, async (req, res) => {
  const period = suitePeriod(req.params.period);
  const generateInvoices = req.body.generate_invoices !== false;
  const notes = str(req.body.notes).slice(0, 5000) || null;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const before = await buildPeriodCloseStatus(db, period);
    if (!before.summary.readyToClose) {
      await db.query('ROLLBACK');
      return res.status(409).json({ ok: false, message: 'Cannot close — resolve blockers or exclude clients', blockers: before.blockers });
    }
    let invoicesGenerated = 0;
    if (generateInvoices) {
      for (const client of before.clients.filter((row) => !row.excluded && row.billed > 0 && !row.feeInvoice.exists)) {
        const result = await generateFeeInvoiceForClient(db, client.clientId, period, req.user.username);
        if (result.invoice && !result.existing) invoicesGenerated++;
      }
    }
    const closedAt = new Date().toISOString();
    const after = await buildPeriodCloseStatus(db, period);
    const snapshot = buildPeriodSnapshot(after, closedAt, req.user.username);
    await db.query(`INSERT INTO period_closes (period,closed_at,closed_by,notes,snapshot,invoices_generated)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (period) DO UPDATE SET closed_at=EXCLUDED.closed_at,
      closed_by=EXCLUDED.closed_by,notes=EXCLUDED.notes,snapshot=EXCLUDED.snapshot,invoices_generated=EXCLUDED.invoices_generated`,
    [period, closedAt, req.user.username, notes, JSON.stringify(snapshot), invoicesGenerated]);
    await db.query('COMMIT');
    res.json({ ok: true, period, snapshot, invoices_generated: invoicesGenerated });
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { db.release(); }
});

app.get('/api/period-closes', adminOnly, async (_req, res) => {
  const { rows } = await pool.query(`SELECT period,closed_at,closed_by,invoices_generated,snapshot->'totals' AS totals
    FROM period_closes ORDER BY period DESC`);
  res.json(rows.map((row) => ({ period: row.period, closedAt: row.closed_at, closedBy: row.closed_by,
    invoicesGenerated: Number(row.invoices_generated || 0), totals: row.totals || {} })));
});

app.get('/api/period-close/:period/snapshot', adminOnly, async (req, res) => {
  const period = suitePeriod(req.params.period);
  const { rows } = await pool.query('SELECT snapshot FROM period_closes WHERE period=$1', [period]);
  if (!rows.length) throw httpError(404, 'This period has not been closed');
  res.json(rows[0].snapshot);
});

app.post('/api/fee-invoices/generate', adminOnly, async (req, res) => {
  const period = suitePeriod(req.body.period);
  if (req.body.regenerate === true) throw httpError(400, 'Delete the existing invoice before generating a replacement');
  let ids = null;
  if (req.body.client_ids !== undefined) {
    if (!Array.isArray(req.body.client_ids) || !req.body.client_ids.length || req.body.client_ids.length > 500)
      throw httpError(400, 'client_ids must contain between 1 and 500 client IDs');
    ids = [...new Set(req.body.client_ids.map((id) => numericIdParam(id)))];
    const found = await pool.query('SELECT id FROM clients WHERE id=ANY($1::integer[])', [ids]);
    if (found.rowCount !== ids.length) throw httpError(404, 'One or more selected clients were not found');
  }
  const clients = ids ? (await pool.query('SELECT id FROM clients WHERE id=ANY($1::integer[]) ORDER BY id', [ids])).rows :
    (await pool.query('SELECT id FROM clients ORDER BY id')).rows;
  const db = await pool.connect(), generated = [], skipped = [];
  try {
    await db.query('BEGIN');
    for (const client of clients) {
      const result = await generateFeeInvoiceForClient(db, client.id, period, req.user.username);
      if (result.invoice && !result.existing) generated.push(result.invoice);
      else skipped.push({ clientId: String(client.id), reason: result.skipped || 'Invoice already exists', invoiceNo: result.invoice?.invoiceNo || '' });
    }
    await db.query('COMMIT');
  } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
  finally { db.release(); }
  res.json({ ok: true, generated, skipped, count: generated.length });
});

app.get('/api/fee-invoices', async (req, res) => {
  const params = [], where = [];
  if (req.query.period) { params.push(suitePeriod(req.query.period)); where.push(`i.period=$${params.length}`); }
  if (req.query.status) {
    const status = str(req.query.status);
    if (!FEE_INVOICE_STATUSES.includes(status)) throw httpError(400, 'Unknown fee invoice status');
    params.push(status); where.push(`i.status=$${params.length}`);
  }
  if (req.query.clientId) {
    const client = await suiteClientAccess(req, req.query.clientId);
    params.push(client.id); where.push(`i.client_id=$${params.length}`);
  } else if (req.user.role !== 'Admin') {
    params.push(req.user.username); where.push(`c.assigned_user=$${params.length}`);
  }
  const { rows } = await pool.query(`SELECT i.*,c.name AS client_name,c.gstin,c.state AS client_state
    FROM fee_invoices i JOIN clients c ON c.id=i.client_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY i.invoice_date DESC,i.id DESC`, params);
  res.json(rows.map(mapFeeInvoice));
});

app.get('/api/fee-invoices/:id', async (req, res) => {
  const id = numericIdParam(req.params.id);
  const { rows } = await pool.query(`SELECT i.*,c.name AS client_name,c.gstin,c.state AS client_state,c.email,c.phone,c.authorized_person,c.assigned_user
    FROM fee_invoices i JOIN clients c ON c.id=i.client_id WHERE i.id=$1`, [id]);
  if (!rows.length) throw httpError(404, 'Fee invoice not found');
  if (req.user.role !== 'Admin' && rows[0].assigned_user !== req.user.username) throw httpError(403, 'This client is not assigned to you');
  res.json({ ...mapFeeInvoice(rows[0]), email: rows[0].email || '', phone: rows[0].phone || '',
    authorizedPerson: rows[0].authorized_person || '' });
});

app.put('/api/fee-invoices/:id', adminOnly, async (req, res) => {
  const id = numericIdParam(req.params.id);
  const { rows: current } = await pool.query('SELECT * FROM fee_invoices WHERE id=$1', [id]);
  if (!current.length) throw httpError(404, 'Fee invoice not found');
  const status = req.body.status === undefined ? current[0].status : str(req.body.status);
  const notes = req.body.notes === undefined ? current[0].notes : str(req.body.notes).slice(0, 5000) || null;
  if (!FEE_INVOICE_STATUSES.includes(status)) throw httpError(400, 'Unknown fee invoice status');
  if (req.body.status === undefined && req.body.notes === undefined) throw httpError(400, 'Provide invoice status or notes');
  const { rows } = await pool.query(`UPDATE fee_invoices SET status=$1,notes=$2,updated_at=now() WHERE id=$3 RETURNING *`, [status, notes, id]);
  const detail = await pool.query(`SELECT i.*,c.name AS client_name,c.gstin,c.state AS client_state
    FROM fee_invoices i JOIN clients c ON c.id=i.client_id WHERE i.id=$1`, [id]);
  res.json(mapFeeInvoice(detail.rows[0] || rows[0]));
});

app.delete('/api/fee-invoices/:id', adminOnly, async (req, res) => {
  const id = numericIdParam(req.params.id);
  const { rows } = await pool.query('SELECT status FROM fee_invoices WHERE id=$1', [id]);
  if (!rows.length) throw httpError(404, 'Fee invoice not found');
  if (rows[0].status === 'Paid' && req.body.confirm_paid !== true)
    throw httpError(409, 'Paid invoices require explicit confirmation before deletion');
  await pool.query('DELETE FROM fee_invoices WHERE id=$1', [id]);
  res.json({ ok: true });
});

app.get('/api/monthly-run', async (req, res) => {
  const period = suitePeriod(req.query.period);
  const clientParams = [];
  let clientWhere = '';
  if (req.user.role !== 'Admin') { clientParams.push(req.user.username); clientWhere = 'WHERE assigned_user=$1'; }
  const { rows: clientRows } = await pool.query(`SELECT id, name, gstin, phone, email, assigned_user FROM clients ${clientWhere} ORDER BY lower(name)`, clientParams);
  const clientIds = clientRows.map((row) => row.id);
  const filingsResult = clientIds.length ? await pool.query(`SELECT f.id, f.client_id, f.return_type, f.status, f.filing_date,
      f.due_date, f.prof_fee, f.turnover, f.amount_payable, f.arn,
      EXISTS(SELECT 1 FROM gstr1_entries e WHERE e.filing_id=f.id) AS has_g1_data,
      EXISTS(SELECT 1 FROM gstr3b_data d WHERE d.filing_id=f.id) AS has_g3b_data,
      EXISTS(SELECT 1 FROM gstr2b_imports i WHERE i.filing_id=f.id) AS has_gstr2b,
      (SELECT imported_at FROM gstr2b_imports i WHERE i.filing_id=f.id) AS gstr2b_imported_at
    FROM filings f WHERE f.period=$1 AND f.client_id=ANY($2::integer[])`, [period, clientIds]) : { rows: [] };
  const idsFor = (sql, args) => clientIds.length ? pool.query(sql, args) : Promise.resolve({ rows: [] });
  const [{ rows: paidRows }, { rows: commRows }, { rows: noticeRows }, { rows: uploadRows }] = await Promise.all([
    idsFor('SELECT client_id, COALESCE(SUM(amount),0) AS paid FROM fee_payments WHERE period=$1 AND client_id=ANY($2::integer[]) GROUP BY client_id', [period, clientIds]),
    idsFor(`SELECT DISTINCT ON (client_id) client_id, channel, sent_at, template_key FROM communication_logs
      WHERE period=$1 AND client_id=ANY($2::integer[]) ORDER BY client_id, sent_at DESC`, [period, clientIds]),
    idsFor(`SELECT client_id, count(*) FILTER (WHERE status=ANY($1::varchar[]) AND status NOT IN ('Closed','Dropped')) AS open_count,
        count(*) FILTER (WHERE status=ANY($1::varchar[]) AND status NOT IN ('Closed','Dropped') AND response_due_date<CURRENT_DATE) AS overdue_count,
        count(*) FILTER (WHERE status=ANY($1::varchar[]) AND priority='High' AND status NOT IN ('Closed','Dropped')) AS high_count,
        min(response_due_date) FILTER (WHERE status=ANY($1::varchar[]) AND status NOT IN ('Closed','Dropped') AND response_due_date>=CURRENT_DATE) AS next_due
      FROM notices WHERE client_id=ANY($2::integer[]) GROUP BY client_id`, [NOTICE_OPEN_STATUSES, clientIds]),
    idsFor(`SELECT client_id, count(*) AS count FROM client_uploads WHERE period=$1 AND client_id=ANY($2::integer[]) GROUP BY client_id`, [period, clientIds]),
  ]);
  const paidByClient = new Map(paidRows.map((row) => [Number(row.client_id), Number(row.paid)]));
  const commByClient = new Map(commRows.map((row) => [Number(row.client_id), row]));
  const noticeByClient = new Map(noticeRows.map((row) => [Number(row.client_id), row]));
  const uploadsByClient = new Map(uploadRows.map((row) => [Number(row.client_id), Number(row.count)]));
  const filingBy = new Map();
  for (const filing of filingsResult.rows) {
    const row = filingBy.get(Number(filing.client_id)) || {};
    const mapped = { filingId: String(filing.id), status: filing.status, arn: filing.arn || '', filingDate: filing.filing_date || '',
      hasData: filing.return_type === 'GSTR-1' ? !!filing.has_g1_data : !!filing.has_g3b_data,
      profFee: Number(filing.prof_fee || 0), turnover: Number(filing.turnover || 0), amount: Number(filing.amount_payable || 0),
      imported: !!filing.has_gstr2b, importedAt: filing.gstr2b_imported_at || null };
    if (filing.return_type === 'GSTR-1') row.gstr1 = mapped;
    if (filing.return_type === 'GSTR-3B') row.gstr3b = mapped;
    filingBy.set(Number(filing.client_id), row);
  }
  const deadlineG1 = suiteDeadline(period, 11), deadlineG3B = suiteDeadline(period, 20);
  let gstr1FiledCount = 0, gstr3bFiledCount = 0, dataPendingCount = 0, feeBilledTotal = 0, feeCollectedTotal = 0;
  let overdueGstr1Count = 0, overdueGstr3bCount = 0, openNoticesTotal = 0, overdueNoticesTotal = 0, feePendingClients = 0;
  const clients = clientRows.map((client) => {
    const found = filingBy.get(Number(client.id)) || {};
    const g1 = found.gstr1 || { filingId: null, status: 'Pending', arn: '', filingDate: '', hasData: false };
    const g3 = found.gstr3b || { filingId: null, status: 'Pending', arn: '', filingDate: '', hasData: false, profFee: 0, turnover: 0, amount: 0, imported: false, importedAt: null };
    const billed = g3.status === 'Filed' ? Number(g3.profFee || 0) : 0;
    const paid = Number(paidByClient.get(Number(client.id)) || 0);
    const balance = roundTax(Math.max(0, billed - paid));
    const feeStatus = billed <= 0 ? 'NA' : balance <= 0 ? 'Paid' : paid > 0 ? 'Partial' : 'Unpaid';
    const dueG1 = suiteDaysFrom(deadlineG1), dueG3B = suiteDaysFrom(deadlineG3B);
    const noticeAgg = noticeByClient.get(Number(client.id)) || {};
    const uploads = uploadsByClient.get(Number(client.id)) || 0;
    const dataReceived = !!g1.hasData || uploads > 0;
    const g1Filed = g1.status === 'Filed', g3Filed = g3.status === 'Filed';
    const openNoticeCount = Number(noticeAgg.open_count || 0), overdueNoticeCount = Number(noticeAgg.overdue_count || 0);
    if (g1Filed) gstr1FiledCount++;
    if (g3Filed) gstr3bFiledCount++;
    if (!dataReceived) dataPendingCount++;
    if (billed > 0) feeBilledTotal += billed;
    feeCollectedTotal += paid;
    if (!g1Filed && dueG1 < 0) overdueGstr1Count++;
    if (!g3Filed && dueG3B < 0) overdueGstr3bCount++;
    if (billed > 0 && balance > 0) feePendingClients++;
    openNoticesTotal += openNoticeCount;
    overdueNoticesTotal += overdueNoticeCount;
    let nextAction = 'All done';
    if (!dataReceived) nextAction = 'Request client data';
    else if (!g1Filed) nextAction = 'Prepare / file GSTR-1';
    else if (!g3.imported) nextAction = 'Import GSTR-2B';
    else if (!g3.hasData) nextAction = 'Prepare GSTR-3B';
    else if (!g3Filed) nextAction = 'File GSTR-3B';
    else if (balance > 0) nextAction = 'Collect professional fee';
    else if (overdueNoticeCount) nextAction = 'Respond to overdue notice';
    const latest = commByClient.get(Number(client.id));
    return { clientId: String(client.id), clientName: client.name, gstin: client.gstin || '', phone: client.phone || '', email: client.email || '',
      assignedUser: client.assigned_user || '', gstr1: g1, gstr2b: { imported: !!g3.imported, importedAt: g3.importedAt || null },
      gstr3b: g3, fees: { billed, paid, balance, status: feeStatus,
        agingDays: billed > 0 ? Math.max(0, -(suiteDaysFrom(g3.filingDate || deadlineG3B) || 0)) : 0 },
      stages: { dataReceived, gstr1Prep: !!g1.hasData, gstr1Filed: g1Filed, gstr2bImported: !!g3.imported,
        gstr3bPrep: !!g3.hasData, gstr3bFiled: g3Filed, feeInvoiced: billed > 0, feePaid: billed > 0 && balance <= 0 },
      notices: { openCount: openNoticeCount, overdueCount: overdueNoticeCount, highPriorityCount: Number(noticeAgg.high_count || 0), nextDueDate: noticeAgg.next_due || null },
      dataUploads: { count: uploads }, nextAction,
      lastCommunication: latest ? { channel: latest.channel, sentAt: latest.sent_at, templateKey: latest.template_key || '' } : null };
  });
  const totalClients = clients.length;
  res.json({ period, deadlines: { gstr1: deadlineG1, gstr3b: deadlineG3B, daysToGstr1: suiteDaysFrom(deadlineG1), daysToGstr3b: suiteDaysFrom(deadlineG3B) },
    summary: { totalClients, gstr1FiledCount, gstr3bFiledCount, gstr1PendingCount: clients.filter((row) => !row.stages.gstr1Filed).length,
      gstr3bPendingCount: clients.filter((row) => !row.stages.gstr3bFiled).length, dataPendingCount,
      feeBilledTotal: roundTax(feeBilledTotal), feeCollectedTotal: roundTax(feeCollectedTotal),
      feeOutstandingTotal: roundTax(Math.max(0, feeBilledTotal - feeCollectedTotal)), feePendingClients,
      overdueGstr1Count, overdueGstr3bCount, openNoticesTotal, overdueNoticesTotal }, clients });
});

app.get('/api/fees/ledger', async (req, res) => {
  const period = req.query.period ? suitePeriod(req.query.period) : '';
  const requestedClient = req.query.clientId ? numericIdParam(req.query.clientId) : '';
  const statusFilter = str(req.query.status);
  if (statusFilter && !['Unpaid', 'Partial', 'Paid'].includes(statusFilter)) throw httpError(400, 'Unknown fee status');
  const clientParams = [];
  let clientWhere = '';
  if (req.user.role !== 'Admin' && requestedClient) {
    const assigned = await suiteClientAccess(req, requestedClient);
    clientParams.push(assigned.id); clientWhere = 'WHERE id=$1';
  } else if (req.user.role !== 'Admin') { clientParams.push(req.user.username); clientWhere = 'WHERE assigned_user=$1'; }
  else if (requestedClient) { clientParams.push(requestedClient); clientWhere = 'WHERE id=$1'; }
  const { rows: clientRows } = await pool.query(`SELECT id, name, gstin, assigned_user FROM clients ${clientWhere}`, clientParams);
  if (requestedClient && !clientRows.length && req.user.role !== 'Admin') {
    const exists = await pool.query('SELECT id FROM clients WHERE id=$1', [requestedClient]);
    if (exists.rowCount) throw httpError(403, 'This client is not assigned to you');
  }
  const ids = clientRows.map((row) => row.id);
  if (!ids.length) { res.json({ rows: [], summary: { totalBilled: 0, totalPaid: 0, totalOutstanding: 0, agingBuckets: { '0-30': 0, '31-60': 0, '61+': 0 } } }); return; }
  const periodCond = period ? ' AND period=$2' : '';
  const args = period ? [ids, period] : [ids];
  const [{ rows: filings }, { rows: payments }] = await Promise.all([
    pool.query(`SELECT f.id AS filing_id, f.client_id, f.period, f.status, f.prof_fee, f.filing_date, f.due_date
      FROM filings f WHERE f.return_type='GSTR-3B' AND f.status='Filed' AND f.client_id=ANY($1::integer[])${periodCond}`, args),
    pool.query(`SELECT client_id, period, SUM(amount) AS paid, COUNT(*) AS payments_count
      FROM fee_payments WHERE client_id=ANY($1::integer[])${periodCond} GROUP BY client_id, period`, args),
  ]);
  const entries = new Map();
  for (const filing of filings) {
    const key = `${filing.client_id}|${filing.period}`;
    entries.set(key, { clientId: Number(filing.client_id), period: filing.period, filingId: String(filing.filing_id),
      gstr3bStatus: filing.status, billed: Number(filing.prof_fee || 0), filingDate: filing.filing_date || '', dueDate: filing.due_date || '', paid: 0, paymentsCount: 0 });
  }
  for (const payment of payments) {
    const key = `${payment.client_id}|${payment.period || ''}`;
    const row = entries.get(key) || { clientId: Number(payment.client_id), period: payment.period || '', filingId: null,
      gstr3bStatus: 'N/A', billed: 0, filingDate: '', dueDate: '', paid: 0, paymentsCount: 0 };
    row.paid = Number(payment.paid || 0); row.paymentsCount = Number(payment.payments_count || 0); entries.set(key, row);
  }
  const clientById = new Map(clientRows.map((row) => [Number(row.id), row]));
  const rows = [...entries.values()].map((row) => {
    const client = clientById.get(row.clientId); const balance = roundTax(Math.max(0, row.billed - row.paid));
    const status = row.billed <= 0 ? 'NA' : balance <= 0 ? 'Paid' : row.paid > 0 ? 'Partial' : 'Unpaid';
    const ageBase = row.filingDate || row.dueDate;
    const agingDays = row.billed > row.paid ? Math.max(0, -suiteDaysFrom(ageBase) || 0) : 0;
    return { clientId: String(row.clientId), clientName: client?.name || '', gstin: client?.gstin || '', period: row.period,
      filingId: row.filingId, gstr3bStatus: row.gstr3bStatus, billed: row.billed, paid: roundTax(row.paid), balance,
      status, filingDate: row.filingDate, agingDays, paymentsCount: row.paymentsCount };
  }).filter((row) => !statusFilter || row.status === statusFilter).sort((a, b) => b.period.localeCompare(a.period) || a.clientName.localeCompare(b.clientName));
  const summary = rows.reduce((acc, row) => {
    acc.totalBilled += row.billed; acc.totalPaid += row.paid; acc.totalOutstanding += row.balance;
    if (row.balance > 0) acc.agingBuckets[row.agingDays <= 30 ? '0-30' : row.agingDays <= 60 ? '31-60' : '61+'] += row.balance;
    return acc;
  }, { totalBilled: 0, totalPaid: 0, totalOutstanding: 0, agingBuckets: { '0-30': 0, '31-60': 0, '61+': 0 } });
  for (const key of ['totalBilled', 'totalPaid', 'totalOutstanding']) summary[key] = roundTax(summary[key]);
  for (const key of Object.keys(summary.agingBuckets)) summary.agingBuckets[key] = roundTax(summary.agingBuckets[key]);
  res.json({ rows, summary });
});

app.get('/api/fee-payments', async (req, res) => {
  const params = []; const where = [];
  if (req.query.clientId) { const client = await suiteClientAccess(req, req.query.clientId); params.push(client.id); where.push(`p.client_id=$${params.length}`); }
  else if (req.user.role !== 'Admin') { params.push(req.user.username); where.push(`c.assigned_user=$${params.length}`); }
  if (req.query.period) { params.push(suitePeriod(req.query.period)); where.push(`p.period=$${params.length}`); }
  const { rows } = await pool.query(`SELECT p.* FROM fee_payments p JOIN clients c ON c.id=p.client_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY p.payment_date DESC,p.id DESC`, params);
  res.json(rows.map(mapFeePayment));
});

function paymentPayload(body) {
  const amount = suiteMoney(body.amount, 'Amount', { required: true });
  if (amount <= 0) throw httpError(400, 'Payment amount must be greater than zero');
  const mode = str(body.mode) || 'Cash';
  if (!FEE_PAYMENT_MODES.includes(mode)) throw httpError(400, 'Choose a supported payment mode');
  return { amount, payment_date: noticeDate(body.payment_date ?? body.paymentDate, 'Payment Date', true), mode,
    reference_no: str(body.reference_no ?? body.referenceNo).slice(0, 100) || null, notes: str(body.notes) || null };
}
app.post('/api/fee-payments', async (req, res) => {
  const client = await suiteClientAccess(req, req.body.client_id ?? req.body.clientId);
  const payload = paymentPayload(req.body);
  let filingId = req.body.filing_id ?? req.body.filingId ?? null;
  let period = str(req.body.period);
  if (filingId) {
    filingId = numericIdParam(filingId);
    const { rows } = await pool.query('SELECT id, client_id, period, return_type FROM filings WHERE id=$1', [filingId]);
    if (!rows.length || Number(rows[0].client_id) !== Number(client.id) || rows[0].return_type !== 'GSTR-3B') throw httpError(400, 'Filing must be this client’s GSTR-3B return');
    if (!period) period = rows[0].period;
  }
  if (period) period = suitePeriod(period);
  const { rows } = await pool.query(`INSERT INTO fee_payments (client_id, filing_id, period, amount, payment_date, mode, reference_no, notes, recorded_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [client.id, filingId, period || null, payload.amount, payload.payment_date,
    payload.mode, payload.reference_no, payload.notes, req.user.username]);
  res.status(201).json(mapFeePayment(rows[0]));
});
app.put('/api/fee-payments/:id', adminOnly, async (req, res) => {
  const id = numericIdParam(req.params.id); const { rows: current } = await pool.query('SELECT * FROM fee_payments WHERE id=$1', [id]);
  if (!current.length) throw httpError(404, 'Payment not found');
  const payload = paymentPayload({ ...current[0], ...req.body });
  const period = str(req.body.period ?? current[0].period) ? suitePeriod(req.body.period ?? current[0].period) : null;
  const { rows } = await pool.query(`UPDATE fee_payments SET amount=$1,payment_date=$2,mode=$3,reference_no=$4,notes=$5,period=$6 WHERE id=$7 RETURNING *`,
    [payload.amount, payload.payment_date, payload.mode, payload.reference_no, payload.notes, period, id]);
  res.json(mapFeePayment(rows[0]));
});
app.delete('/api/fee-payments/:id', adminOnly, async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM fee_payments WHERE id=$1', [numericIdParam(req.params.id)]);
  if (!rowCount) throw httpError(404, 'Payment not found');
  res.json({ ok: true });
});

app.get('/api/comm-templates', async (_req, res) => res.json(await readCommTemplates()));
app.put('/api/comm-templates', adminOnly, async (req, res) => {
  if (!isPlainObject(req.body)) throw httpError(400, 'Templates must be a JSON object');
  const templates = {};
  for (const key of Object.keys(COMM_TEMPLATE_DEFAULTS)) {
    const value = req.body[key];
    if (typeof value !== 'string' || value.length > 5000) throw httpError(400, `Template ${key} must be text no longer than 5,000 characters`);
    templates[key] = value;
  }
  await pool.query("INSERT INTO app_settings (key,value) VALUES ('comm_templates',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify(templates)]);
  res.json(templates);
});
app.post('/api/comm-logs', async (req, res) => {
  const client = await suiteClientAccess(req, req.body.client_id ?? req.body.clientId);
  const channel = str(req.body.channel);
  if (!['WhatsApp', 'Email', 'Call', 'Other'].includes(channel)) throw httpError(400, 'Channel must be WhatsApp, Email, Call or Other');
  const message = str(req.body.message);
  if (!message || message.length > 10000) throw httpError(400, 'Message is required and must be at most 10,000 characters');
  const period = str(req.body.period) ? suitePeriod(req.body.period) : null;
  let filingId = req.body.filing_id ?? req.body.filingId ?? null;
  if (filingId) {
    filingId = numericIdParam(filingId);
    const { rows } = await pool.query('SELECT client_id FROM filings WHERE id=$1', [filingId]);
    if (!rows.length || Number(rows[0].client_id) !== Number(client.id)) throw httpError(400, 'Filing does not belong to this client');
  }
  const templateKey = str(req.body.template_key ?? req.body.templateKey);
  if (templateKey && !Object.hasOwn(COMM_TEMPLATE_DEFAULTS, templateKey)) throw httpError(400, 'Unknown communication template');
  const { rows } = await pool.query(`INSERT INTO communication_logs (client_id, filing_id, period, channel, template_key, message, sent_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [client.id, filingId, period, channel, templateKey || null, message, req.user.username]);
  res.status(201).json({ id: String(rows[0].id), clientId: String(rows[0].client_id), filingId: rows[0].filing_id == null ? null : String(rows[0].filing_id),
    period: rows[0].period || '', channel, templateKey: rows[0].template_key || '', message, sentAt: rows[0].sent_at, sentBy: rows[0].sent_by });
});
app.get('/api/comm-logs', async (req, res) => {
  const params = []; const where = [];
  if (req.query.clientId) { const client = await suiteClientAccess(req, req.query.clientId); params.push(client.id); where.push(`l.client_id=$${params.length}`); }
  else if (req.user.role !== 'Admin') { params.push(req.user.username); where.push(`c.assigned_user=$${params.length}`); }
  if (req.query.period) {
    params.push(suitePeriod(req.query.period));
    /* Portal messages are client-level (no period). Show them whenever the
       firm is looking at this client, regardless of the period chosen. */
    where.push(`(l.period=$${params.length} OR (l.period IS NULL AND l.channel='Portal Message'))`);
  }
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 200);
  params.push(limit);
  const { rows } = await pool.query(`SELECT l.*, c.name AS client_name FROM communication_logs l JOIN clients c ON c.id=l.client_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.sent_at DESC,l.id DESC LIMIT $${params.length}`, params);
  res.json(rows.map((row) => ({ id: String(row.id), clientId: String(row.client_id), clientName: row.client_name,
    filingId: row.filing_id == null ? null : String(row.filing_id), period: row.period || '', channel: row.channel,
    templateKey: row.template_key || '', message: row.message, sentAt: row.sent_at, sentBy: row.sent_by || '' })));
});

app.get('/api/notices/summary', async (req, res) => {
  const params = []; let scope = '';
  if (req.user.role !== 'Admin') { params.push(req.user.username); scope = 'WHERE c.assigned_user=$1'; }
  const { rows } = await pool.query(`SELECT n.*, c.name AS client_name,
      (SELECT count(*) FROM notice_documents d WHERE d.notice_id=n.id) AS doc_count
    FROM notices n JOIN clients c ON c.id=n.client_id ${scope}`, params);
  const records = rows.map(mapNotice); const active = records.filter((notice) => !['Closed', 'Dropped'].includes(notice.status));
  const today = suiteToday(); const week = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const monthEnd = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).toISOString().slice(0, 10);
  res.json({ totalOpen: active.filter((row) => NOTICE_OPEN_STATUSES.includes(row.status)).length,
    responded: records.filter((row) => row.status === 'Responded').length,
    closed: records.filter((row) => ['Closed', 'Dropped'].includes(row.status)).length,
    overdueCount: active.filter((row) => row.responseDueDate && row.responseDueDate < today).length,
    dueThisWeekCount: active.filter((row) => row.responseDueDate && row.responseDueDate >= today && row.responseDueDate <= week).length,
    dueThisMonthCount: active.filter((row) => row.responseDueDate && row.responseDueDate >= today && row.responseDueDate <= monthEnd).length,
    highPriorityCount: active.filter((row) => row.priority === 'High').length,
    totalDemandOpen: roundTax(active.reduce((sum, row) => sum + row.demandTotal, 0)),
    upcoming: active.filter((row) => row.responseDueDate && row.responseDueDate >= today).sort((a, b) => a.responseDueDate.localeCompare(b.responseDueDate)).slice(0, 10) });
});
app.get('/api/notices', async (req, res) => {
  const params = []; let scope = '';
  if (req.user.role !== 'Admin') { params.push(req.user.username); scope = 'WHERE c.assigned_user=$1'; }
  const { rows } = await pool.query(`SELECT n.*, c.name AS client_name,
      (SELECT count(*) FROM notice_documents d WHERE d.notice_id=n.id) AS doc_count
    FROM notices n JOIN clients c ON c.id=n.client_id ${scope}`, params);
  const status = str(req.query.status), priority = str(req.query.priority), clientId = str(req.query.clientId);
  if (status && !NOTICE_STATUSES.includes(status)) throw httpError(400, 'Unknown notice status filter');
  if (priority && !NOTICE_PRIORITIES.includes(priority)) throw httpError(400, 'Unknown notice priority filter');
  const q = str(req.query.search).toLowerCase(); const from = str(req.query.from) ? noticeDate(req.query.from, 'From date') : '';
  const to = str(req.query.to) ? noticeDate(req.query.to, 'To date') : '';
  if (from && to && from > to) throw httpError(400, 'From date must be on or before To date');
  let result = rows.map(mapNotice).filter((row) => (!status || row.status === status) && (!priority || row.priority === priority) &&
    (!clientId || row.clientId === clientId) && (!from || row.responseDueDate >= from) && (!to || row.responseDueDate <= to) &&
    (!q || [row.clientName, row.noticeType, row.noticeNo, row.sectionRef, row.authority].join(' ').toLowerCase().includes(q)) &&
    (req.query.overdue !== 'true' || row.isOverdue));
  result.sort((a, b) => Number(b.isOverdue) - Number(a.isOverdue) || (a.responseDueDate || '9999').localeCompare(b.responseDueDate || '9999') ||
    NOTICE_PRIORITIES.indexOf(a.priority) - NOTICE_PRIORITIES.indexOf(b.priority));
  res.json(result);
});
app.post('/api/notices', async (req, res) => {
  const data = noticePayload(req.body); const client = await suiteClientAccess(req, data.client_id);
  if (data.assigned_user) {
    const user = await pool.query('SELECT 1 FROM users WHERE username=$1', [data.assigned_user]);
    if (!user.rowCount) throw httpError(400, 'Assigned user does not exist');
  }
  data.demand_total = roundTax(data.demand_tax + data.demand_interest + data.demand_penalty);
  const db = await pool.connect();
  let row;
  try {
    await db.query('BEGIN');
    const inserted = await db.query(`INSERT INTO notices (client_id,notice_type,notice_no,notice_date,received_date,response_due_date,hearing_date,
      authority,section_ref,related_period,related_return_type,demand_tax,demand_interest,demand_penalty,demand_total,status,priority,assigned_user,
      response_summary,response_date,notes,created_by) VALUES (${Array.from({ length: 22 }, (_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
    [client.id,data.notice_type,data.notice_no,data.notice_date,data.received_date,data.response_due_date,data.hearing_date,data.authority,data.section_ref,
      data.related_period,data.related_return_type,data.demand_tax,data.demand_interest,data.demand_penalty,data.demand_total,data.status,data.priority,
      data.assigned_user,data.response_summary,data.response_date,data.notes,req.user.username]);
    row = inserted.rows[0];
    await db.query('INSERT INTO notice_status_history (notice_id,status_from,status_to,note,changed_by) VALUES ($1,NULL,$2,$3,$4)',
      [row.id, row.status, str(req.body.status_note) || 'Notice created', req.user.username]);
    await db.query('COMMIT');
  } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; } finally { db.release(); }
  res.status(201).json(mapNotice({ ...row, client_name: client.name }));
});
app.get('/api/notices/:id', async (req, res) => {
  const row = await noticeAccess(req, req.params.id);
  const [{ rows: documents }, { rows: history }] = await Promise.all([
    pool.query('SELECT id,notice_id,doc_type,original_filename,mime_type,size_bytes,uploaded_by,uploaded_at FROM notice_documents WHERE notice_id=$1 ORDER BY uploaded_at DESC', [row.id]),
    pool.query('SELECT id,status_from,status_to,note,changed_by,changed_at FROM notice_status_history WHERE notice_id=$1 ORDER BY changed_at DESC,id DESC', [row.id]),
  ]);
  res.json({ notice: mapNotice({ ...row, doc_count: documents.length }), documents: documents.map((doc) => ({ id: String(doc.id), docType: doc.doc_type,
    originalFilename: doc.original_filename, mimeType: doc.mime_type || '', sizeBytes: doc.size_bytes || 0, uploadedBy: doc.uploaded_by || '',
    uploadedAt: doc.uploaded_at, downloadUrl: `/api/notice-documents/${doc.id}/download` })),
    statusHistory: history.map((item) => ({ id: String(item.id), statusFrom: item.status_from || '', statusTo: item.status_to,
      note: item.note || '', changedBy: item.changed_by || '', changedAt: item.changed_at })) });
});
app.put('/api/notices/:id', async (req, res) => {
  const current = await noticeAccess(req, req.params.id); const data = noticePayload(req.body, current);
  const client = await suiteClientAccess(req, data.client_id);
  if (data.assigned_user) {
    const user = await pool.query('SELECT 1 FROM users WHERE username=$1', [data.assigned_user]);
    if (!user.rowCount) throw httpError(400, 'Assigned user does not exist');
  }
  data.demand_total = roundTax(data.demand_tax + data.demand_interest + data.demand_penalty);
  const db = await pool.connect(); let row;
  try {
    await db.query('BEGIN');
    const updated = await db.query(`UPDATE notices SET client_id=$1,notice_type=$2,notice_no=$3,notice_date=$4,received_date=$5,response_due_date=$6,
      hearing_date=$7,authority=$8,section_ref=$9,related_period=$10,related_return_type=$11,demand_tax=$12,demand_interest=$13,demand_penalty=$14,
      demand_total=$15,status=$16,priority=$17,assigned_user=$18,response_summary=$19,response_date=$20,notes=$21,updated_at=now()
      WHERE id=$22 RETURNING *`, [data.client_id,data.notice_type,data.notice_no,data.notice_date,data.received_date,data.response_due_date,data.hearing_date,
      data.authority,data.section_ref,data.related_period,data.related_return_type,data.demand_tax,data.demand_interest,data.demand_penalty,data.demand_total,
      data.status,data.priority,data.assigned_user,data.response_summary,data.response_date,data.notes,current.id]);
    row = updated.rows[0];
    if (current.status !== data.status) await db.query('INSERT INTO notice_status_history (notice_id,status_from,status_to,note,changed_by) VALUES ($1,$2,$3,$4,$5)',
      [current.id,current.status,data.status,str(req.body.status_note) || null,req.user.username]);
    await db.query('COMMIT');
  } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; } finally { db.release(); }
  res.json(mapNotice({ ...row, client_name: client.name }));
});
app.delete('/api/notices/:id', adminOnly, async (req, res) => {
  const id = numericIdParam(req.params.id);
  const { rows } = await pool.query('SELECT id FROM notices WHERE id=$1', [id]);
  if (!rows.length) throw httpError(404, 'Notice not found');
  await pool.query('DELETE FROM notices WHERE id=$1', [id]);
  const directory = path.resolve(NOTICE_ROOT, id);
  if (path.dirname(directory) !== NOTICE_ROOT) throw httpError(400, 'Invalid notice document path');
  await fs.promises.rm(directory, { recursive: true, force: true });
  res.json({ ok: true });
});

function validNoticeFile(extension, buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return false;
  if (extension === '.pdf') return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  if (extension === '.png') return buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (extension === '.jpg' || extension === '.jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (extension === '.doc' || extension === '.xls') return buffer.subarray(0, 8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]));
  if (extension === '.docx' || extension === '.xlsx') return buffer.subarray(0, 4).equals(Buffer.from([0x50,0x4b,0x03,0x04]));
  return extension === '.csv' && !buffer.includes(0) && buffer.toString('utf8').trim().length > 0;
}
app.post('/api/notices/:id/documents', async (req, res, next) => {
  let notice;
  try { notice = await noticeAccess(req, req.params.id); } catch (error) { next(error); return; }
  noticeUpload.single('file')(req, res, async (error) => {
    if (error) { next(error); return; }
    try {
      const file = req.file; if (!file) throw httpError(400, 'Select a notice document to upload');
      const extension = path.extname(path.basename(file.originalname.replace(/\\/g, '/'))).toLowerCase();
      if (!new Set(['.pdf','.png','.jpg','.jpeg','.doc','.docx','.xlsx','.csv']).has(extension) || !validNoticeFile(extension, file.buffer))
        throw httpError(400, 'Supported notice documents are PDF, PNG, JPG, DOC, DOCX, XLSX or CSV (maximum 10 MB)');
      const docType = str(req.body.doc_type) || 'Other';
      if (!['Notice', 'Reply', 'Order', 'Evidence', 'Other'].includes(docType)) throw httpError(400, 'Choose a valid document type');
      const safeName = sanitizeUploadFilename(file.originalname);
      const directory = path.join(NOTICE_ROOT, String(notice.id)); await fs.promises.mkdir(directory, { recursive: true });
      const storedFilename = `${Date.now()}-${crypto.randomBytes(10).toString('hex')}${extension}`; const storedPath = path.join(directory, storedFilename);
      await fs.promises.writeFile(storedPath, file.buffer, { flag: 'wx' });
      try {
        const { rows } = await pool.query(`INSERT INTO notice_documents (notice_id,doc_type,original_filename,stored_filename,stored_path,mime_type,size_bytes,uploaded_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,doc_type,original_filename,mime_type,size_bytes,uploaded_by,uploaded_at`,
          [notice.id,docType,safeName,storedFilename,storedPath,file.mimetype, file.size, req.user.username]);
        const document = rows[0]; res.status(201).json({ id: String(document.id), docType: document.doc_type, originalFilename: document.original_filename,
          mimeType: document.mime_type, sizeBytes: document.size_bytes, uploadedBy: document.uploaded_by, uploadedAt: document.uploaded_at,
          downloadUrl: `/api/notice-documents/${document.id}/download` });
      } catch (dbError) { await fs.promises.unlink(storedPath).catch(() => {}); throw dbError; }
    } catch (uploadError) { next(uploadError); }
  });
});
async function noticeDocumentAccess(req, documentId) {
  const id = numericIdParam(documentId);
  const { rows } = await pool.query(`SELECT d.*, n.client_id, c.assigned_user AS client_assigned_user FROM notice_documents d
    JOIN notices n ON n.id=d.notice_id JOIN clients c ON c.id=n.client_id WHERE d.id=$1`, [id]);
  if (!rows.length) throw httpError(404, 'Notice document not found');
  if (req.user.role !== 'Admin' && rows[0].client_assigned_user !== req.user.username) throw httpError(403, 'This client is not assigned to you');
  return rows[0];
}
function safeNoticeDocumentPath(row) {
  const full = path.resolve(String(row.stored_path || '')); const relative = path.relative(NOTICE_ROOT, full);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw httpError(404, 'Notice document not found');
  return full;
}
app.get('/api/notice-documents/:id/download', async (req, res) => {
  const row = await noticeDocumentAccess(req, req.params.id); const full = safeNoticeDocumentPath(row);
  let real; try { real = await fs.promises.realpath(full); } catch { throw httpError(404, 'Notice document not found'); }
  const relative = path.relative(NOTICE_ROOT, real);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw httpError(404, 'Notice document not found');
  res.download(real, sanitizeUploadFilename(row.original_filename));
});
app.delete('/api/notice-documents/:id', adminOnly, async (req, res) => {
  const id = numericIdParam(req.params.id); const { rows } = await pool.query('SELECT * FROM notice_documents WHERE id=$1', [id]);
  if (!rows.length) throw httpError(404, 'Notice document not found');
  const full = safeNoticeDocumentPath(rows[0]); await fs.promises.unlink(full).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  await pool.query('DELETE FROM notice_documents WHERE id=$1', [id]); res.json({ ok: true });
});

app.put('/api/filings/:id/gstr3b', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  await invoiceAccess(req, filingId, 'GSTR-3B');
  const data = validateGstr3bData(req.body.data);
  const { turnover, amount } = deriveGstr3bTotals(data);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO gstr3b_data (filing_id, data, updated_at) VALUES ($1,$2,now())
       ON CONFLICT (filing_id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`, [filingId, data]);
    const { rows } = await client.query(
      `UPDATE filings SET turnover=$1, amount_payable=$2 WHERE id=$3 RETURNING ${FILING_COLS()}`,
      [turnover, amount, filingId]);
    await client.query('COMMIT');
    res.json({ filing: mapFiling(rows[0]), gstr3b: data });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

app.post('/api/filings/:id/gstr3b/sync-from-gstr1', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  const filing = await gstr3bReadAccess(req, filingId);
  const { rows: gstr1Rows } = await pool.query(
    `SELECT id, status FROM filings WHERE client_id=$1 AND period=$2 AND return_type='GSTR-1' LIMIT 1`,
    [filing.client_id, filing.period]);
  if (!gstr1Rows.length) {
    res.json({ gstr1Found: false, gstr1Status: null, outward: gstr3bDefaults().outward, warnings: [] });
    return;
  }
  const gstr1 = gstr1Rows[0];
  const { rows: entries } = await pool.query('SELECT section, data FROM gstr1_entries WHERE filing_id=$1 ORDER BY id', [gstr1.id]);
  const result = computeGstr3bOutward(entries, gstr1.status || 'N/A');
  res.json({ gstr1Found: true, gstr1Status: gstr1.status || 'N/A', ...result });
});

function gstr3bItcRows(data) {
  const itc = data.itc_available;
  const row = (type, source) => ({
    ty: type, iamt: source.igst, camt: source.cgst, samt: source.sgst, csamt: source.cess,
  });
  return [
    row('IMPG', itc.import_goods), row('IMPS', itc.import_services),
    row('ISRC', itc.inward_registered), row('ISD', { igst: 0, cgst: 0, sgst: 0, cess: 0 }),
    row('OTH', itc.inward_unregistered),
  ];
}

async function generateGstr3bJson(req, res) {
  const filingId = numericIdParam(req.params.id);
  const filing = await gstr3bReadAccess(req, filingId);
  const [{ rows: clientRows }, { rows: dataRows }] = await Promise.all([
    pool.query(`SELECT c.name, c.gstin FROM filings f JOIN clients c ON c.id=f.client_id WHERE f.id=$1`, [filingId]),
    pool.query('SELECT data FROM gstr3b_data WHERE filing_id=$1', [filingId]),
  ]);
  const client = clientRows[0];
  const data = dataRows.length ? validateGstr3bData(dataRows[0].data) : gstr3bDefaults();
  const errors = [];
  const warnings = [];
  const gstin = String(client.gstin || '').trim().toUpperCase();
  if (!/^[0-9A-Z]{15}$/.test(gstin)) errors.push({ field: 'gstin', message: 'Client GSTIN is required and must be 15 letters/digits.' });
  let fp = '';
  try { fp = fpFromPeriod(filing.period); }
  catch { errors.push({ field: 'period', message: 'Filing period must be a valid month in YYYY-MM format.' }); }

  const taxable = data.outward.taxable;
  const outwardTaxTotal = ['igst', 'cgst', 'sgst', 'cess']
    .reduce((sum, head) => sum + taxable[head] + data.outward.rcm_inward[head], 0);
  for (const head of ['igst', 'cgst', 'sgst', 'cess']) {
    if (data.itc_available.net_itc[head] < 0)
      errors.push({ field: `itc_available.net_itc.${head}`, message: `ITC reversal exceeds available ${head.toUpperCase()} credit.` });
  }
  if (taxable.taxable_value > 0 && !['igst', 'cgst', 'sgst', 'cess'].some((head) => taxable[head] > 0)) {
    errors.push({ field: 'outward.taxable', message: 'Taxable outward supplies require at least one tax amount.' });
    warnings.push('Taxable outward supplies have zero tax amounts; verify the values before upload.');
  }
  for (const head of ['igst', 'cgst', 'sgst', 'cess']) {
    const payment = data.payment[head];
    if (Math.abs(payment.payable - outwardTaxTotalForHead(data, head)) > 0.01)
      warnings.push(`${head.toUpperCase()} payable does not match the outward tax total.`);
    if (Math.abs(payment.cash_paid + payment.itc_used - payment.payable - payment.interest - payment.late_fee) > 0.01)
      warnings.push(`${head.toUpperCase()} cash paid plus ITC used does not match payable, interest and late fee.`);
  }
  if (errors.length) return res.status(422).json({ ok: false, errors, warnings });

  const outward = data.outward;
  const itcRows = gstr3bItcRows(data);
  const reversed = data.itc_available.reversal;
  const exempt = data.exempt_inward;
  const sumTaxHeads = (part) => ['igst', 'cgst', 'sgst', 'cess'].reduce((sum, head) => sum + part[head], 0);
  const json = {
    gstin, fp, version: GSTR3B_JSON_VERSION,
    sup_details: {
      osup_det: { txval: outward.taxable.taxable_value, iamt: outward.taxable.igst,
        camt: outward.taxable.cgst, samt: outward.taxable.sgst, csamt: outward.taxable.cess },
      osup_zero: { txval: outward.zero_rated.taxable_value, iamt: outward.zero_rated.igst, csamt: outward.zero_rated.cess },
      osup_nil_exmp: { txval: outward.nil_exempt.taxable_value },
      isup_rev: { txval: outward.rcm_inward.taxable_value, iamt: outward.rcm_inward.igst,
        camt: outward.rcm_inward.cgst, samt: outward.rcm_inward.sgst, csamt: outward.rcm_inward.cess },
      osup_nongst: { txval: outward.nongst.taxable_value },
    },
    itc_elg: {
      itc_avl: itcRows,
      itc_net: { iamt: data.itc_available.net_itc.igst, camt: data.itc_available.net_itc.cgst,
        samt: data.itc_available.net_itc.sgst, csamt: data.itc_available.net_itc.cess },
      itc_inelg: [
        { ty: 'RUL', iamt: reversed.igst, camt: reversed.cgst, samt: reversed.sgst, csamt: reversed.cess },
        { ty: 'OTH', iamt: 0, camt: 0, samt: 0, csamt: 0 },
      ],
    },
    inward_sup: { isup_details: [
      { ty: 'GST', inter: sumTaxHeads(exempt.inter_state), intra: sumTaxHeads(exempt.intra_state) },
      { ty: 'NONGST', inter: 0, intra: 0 },
    ] },
    intr_ltfee: {
      intr_details: { iamt: data.payment.igst.interest, camt: data.payment.cgst.interest,
        samt: data.payment.sgst.interest, csamt: data.payment.cess.interest },
      ltfee_details: { camt: data.payment.cgst.late_fee, samt: data.payment.sgst.late_fee },
    },
  };
  if (outward.nongst.taxable_value > 0) warnings.push('Non-GST outward is reported from the GSTR-1 EXEMP summary; verify classification.');
  if (sumTaxHeads(exempt.inter_state) || sumTaxHeads(exempt.intra_state))
    warnings.push('Table 5 stores tax-head values but the portal JSON expects aggregate inter/intra values; verify the exempt inward amounts in the portal.');
  if (outwardTaxTotal < 0) warnings.push('Outward tax after credit notes is negative; review before upload.');
  const clientFileName = String(client.name || 'Client').trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, '_').replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '') || 'Client';
  const periodLabel = /^\d{4}-\d{2}$/.test(filing.period) ? filing.period : fp;
  res.json({ ok: true, filename: `GSTR3B_${clientFileName}_${periodLabel}.json`, json, warnings });
}

function outwardTaxTotalForHead(data, head) {
  return data.outward.taxable[head] + data.outward.rcm_inward[head];
}
app.post('/api/filings/:id/gstr3b/generate-json', generateGstr3bJson);

async function proofAccess(req, filingId, allowAnyUser = false) {
  const { rows } = await pool.query(
    `SELECT f.id, f.status, f.return_type, f.client_id, f.acknowledgment_pdf_path, c.assigned_user
       FROM filings f JOIN clients c ON c.id=f.client_id WHERE f.id=$1`, [filingId]);
  if (!rows.length) throw httpError(404, 'Filing not found');
  const filing = rows[0];
  if (!allowAnyUser && req.user.role !== 'Admin') {
    if (filing.assigned_user !== req.user.username) throw httpError(403, 'This client is not assigned to you');
    if (filing.status !== 'Filed') throw httpError(403, 'Filing proof can be recorded only after the return is Filed.');
  }
  return filing;
}

app.post('/api/filings/:id/arn', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  await proofAccess(req, filingId);
  const arn = str(req.body.arn).toUpperCase();
  if (!/^[A-Z0-9]{15}$/.test(arn)) throw httpError(400, 'ARN must contain exactly 15 letters/digits.');
  const acknowledgmentDate = str(req.body.acknowledgmentDate);
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(acknowledgmentDate)
    ? new Date(`${acknowledgmentDate}T00:00:00Z`) : null;
  if (!parsedDate || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== acknowledgmentDate)
    throw httpError(400, 'Acknowledgment Date must be a valid date in YYYY-MM-DD format.');
  const { rows } = await pool.query(
    `UPDATE filings SET arn=$1, acknowledgment_date=$2 WHERE id=$3 RETURNING ${FILING_COLS()}`,
    [arn, acknowledgmentDate, filingId]);
  res.json({ ok: true, filing: mapFiling(rows[0]) });
});

app.post('/api/filings/:id/acknowledgment', async (req, res, next) => {
  const filingId = numericIdParam(req.params.id);
  try { await proofAccess(req, filingId); }
  catch (error) { next(error); return; }
  acknowledgmentUpload.single('file')(req, res, async (error) => {
    if (error) { next(error); return; }
    if (!req.file) { next(httpError(400, 'Select an acknowledgment PDF to upload.')); return; }
    if (req.file.mimetype !== 'application/pdf' || req.file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      next(httpError(400, 'Only a valid application/pdf file is allowed.'));
      return;
    }
    const filename = `${filingId}_${Date.now()}.pdf`;
    const fullPath = path.join(ACKNOWLEDGMENT_DIR, filename);
    try {
      const previous = await pool.query('SELECT acknowledgment_pdf_path FROM filings WHERE id=$1', [filingId]);
      await fs.promises.writeFile(fullPath, req.file.buffer, { flag: 'wx' });
      await pool.query('UPDATE filings SET acknowledgment_pdf_path=$1 WHERE id=$2', [filename, filingId]);
      const previousName = path.basename(previous.rows[0]?.acknowledgment_pdf_path || '');
      if (previousName && previousName !== filename && previousName === previous.rows[0].acknowledgment_pdf_path)
        await fs.promises.unlink(path.join(ACKNOWLEDGMENT_DIR, previousName)).catch(() => {});
      res.json({ ok: true, hasAcknowledgmentPdf: true });
    } catch (saveError) {
      await fs.promises.unlink(fullPath).catch(() => {});
      next(saveError);
    }
  });
});

app.get('/api/filings/:id/acknowledgment', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  const filing = await proofAccess(req, filingId, true);
  const filename = path.basename(filing.acknowledgment_pdf_path || '');
  if (!filename || filename !== filing.acknowledgment_pdf_path) throw httpError(404, 'Acknowledgment PDF not found');
  const fullPath = path.join(ACKNOWLEDGMENT_DIR, filename);
  if (!fs.existsSync(fullPath)) throw httpError(404, 'Acknowledgment PDF not found');
  res.download(fullPath, `GSTR_Acknowledgment_${filingId}.pdf`);
});

const B2CL_AMOUNT_RE = /^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/;
function b2clAmount(value, label, { required = true, integerDigits = 12, defaultValue = 0 } = {}) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    if (required) throw httpError(400, `${label} is required`);
    return defaultValue;
  }
  if (typeof value !== 'number' && typeof value !== 'string')
    throw httpError(400, `${label} must be a non-negative number with no more than two decimal places`);
  const text = String(value).trim();
  if (!B2CL_AMOUNT_RE.test(text))
    throw httpError(400, `${label} must be a non-negative number with no more than two decimal places`);
  const whole = text.split('.')[0].replace(/^0+(?=\d)/, '');
  if (whole.length > integerDigits)
    throw httpError(400, `${label} exceeds its maximum numeric precision`);
  const number = Number(text);
  if (!Number.isFinite(number) || number < 0)
    throw httpError(400, `${label} must be a non-negative number`);
  return number;
}

function b2clStateKey(value) {
  return String(value || '').trim().toLowerCase()
    .replace(/&/g, ' and ').replace(/\band\b/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function b2clStateCode(value) {
  const text = str(value);
  const codeMatch = text.match(/^(\d{2})(?:\s*[-:]|\s|$)/);
  if (codeMatch && GST_STATE_NAMES[codeMatch[1]]) return codeMatch[1];
  const key = b2clStateKey(text);
  return Object.entries(GST_STATE_NAMES).find(([, name]) => b2clStateKey(name) === key)?.[0] || '';
}

async function getSupplierState(filingId, sectionLabel = 'B2C Large') {
  const { rows } = await pool.query(
    `SELECT c.state, c.gstin FROM filings f JOIN clients c ON c.id=f.client_id
      WHERE f.id=$1 AND f.return_type='GSTR-1'`, [filingId]);
  if (!rows.length) throw httpError(404, 'Filing not found');
  const stateCode = b2clStateCode(rows[0].state) || b2clStateCode(String(rows[0].gstin || '').slice(0, 2));
  if (!stateCode) throw httpError(400, `Supplier state is required to validate ${sectionLabel} supply`);
  return stateCode;
}

async function validateB2CLEntry(data, filingId, selfEntryId = null) {
  if (!isPlainObject(data)) throw httpError(400, 'Entry data must be a JSON object');
  const outwardFields = validateOutwardHsnFields(data);

  if (typeof data.invoice_no !== 'string') throw httpError(400, 'Invoice Number is required');
  const invoiceNo = data.invoice_no.trim();
  if (!invoiceNo || invoiceNo.length > 16 || !/^[A-Za-z0-9/-]+$/.test(invoiceNo))
    throw httpError(400, 'Invoice Number is required, at most 16 characters, and may contain only letters, digits, "/" and "-"');

  if (typeof data.invoice_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.invoice_date))
    throw httpError(400, 'Invoice Date must be a valid date in YYYY-MM-DD format');
  const invoiceDate = new Date(data.invoice_date + 'T00:00:00Z');
  if (Number.isNaN(invoiceDate.getTime()) || invoiceDate.toISOString().slice(0, 10) !== data.invoice_date)
    throw httpError(400, 'Invoice Date must be a valid date in YYYY-MM-DD format');

  if (typeof data.pos !== 'string' || !/^\d{2}-.+$/.test(data.pos.trim()))
    throw httpError(400, 'Place of Supply must use the format XX-State Name');
  const pos = data.pos.trim();
  const posMatch = pos.match(/^(\d{2})-(.+)$/);
  const posStateCode = posMatch && GST_STATE_NAMES[posMatch[1]] &&
    b2clStateKey(posMatch[2]) === b2clStateKey(GST_STATE_NAMES[posMatch[1]]) ? posMatch[1] : '';
  if (!posStateCode) throw httpError(400, 'Select a valid Place of Supply');

  const rate = b2clAmount(data.rate, 'Rate', { integerDigits: 3 });
  if (rate > 100) throw httpError(400, 'Rate must be between 0 and 100');
  const taxableValue = b2clAmount(data.taxable_value, 'Taxable Value');
  const cessAmount = b2clAmount(data.cess_amount, 'Cess Amount', { required: false });

  let applicableTaxPct = '';
  if (data.applicable_tax_pct !== undefined && data.applicable_tax_pct !== null) {
    if (typeof data.applicable_tax_pct !== 'string' || !['', '65%'].includes(data.applicable_tax_pct))
      throw httpError(400, 'Applicable % of Tax Rate must be blank or 65%');
    applicableTaxPct = data.applicable_tax_pct;
  }
  let ecomGstin = '';
  if (data.ecom_gstin !== undefined && data.ecom_gstin !== null) {
    if (typeof data.ecom_gstin !== 'string') throw httpError(400, 'E-Commerce GSTIN must be 15 uppercase letters/digits');
    ecomGstin = data.ecom_gstin.trim();
    if (ecomGstin && !/^[0-9A-Z]{15}$/.test(ecomGstin))
      throw httpError(400, 'E-Commerce GSTIN must be 15 uppercase letters/digits');
  }

  const calculatedIgst = Math.round((taxableValue * rate / 100 + Number.EPSILON) * 100) / 100;
  const igst = b2clAmount(data.igst, 'IGST', { required: false, defaultValue: calculatedIgst });
  const invoiceValue = b2clAmount(data.invoice_value, 'Invoice Value', {
    required: false, defaultValue: Math.round((taxableValue + igst + cessAmount + Number.EPSILON) * 100) / 100,
  });
  if (invoiceValue <= 100000)
    throw httpError(400, 'B2C Large invoice value must be greater than ₹1,00,000 (as per Aug 2024 GST rule). For smaller inter-state or any intra-state B2C invoices, use B2C Small (b2cs).');
  for (const field of ['cgst', 'sgst']) {
    if (data[field] !== undefined && b2clAmount(data[field], field.toUpperCase()) !== 0)
      throw httpError(400, `${field.toUpperCase()} must be 0 for B2C Large`);
  }

  const supplierStateCode = await getSupplierState(filingId);
  if (posStateCode === supplierStateCode)
    throw httpError(400, 'B2C Large requires inter-state supply. If supply is intra-state, use B2C Small (b2cs) instead.');

  const existing = selfEntryId === 'replace-import' ? [] : (await pool.query(
    `SELECT id, data FROM gstr1_entries
      WHERE filing_id=$1 AND section='b2cl' AND id<>$2`, [filingId, selfEntryId || 0])).rows;
  const duplicate = existing.some((entry) => {
    const old = entry.data || {};
    return String(old.invoice_no || '').trim().toUpperCase() === invoiceNo.toUpperCase()
      && Number(old.rate) === rate;
  });
  if (duplicate) throw httpError(400, 'An invoice with the same Invoice Number and Rate already exists in this filing');

  return {
    ...data,
    invoice_no: invoiceNo,
    invoice_date: data.invoice_date,
    invoice_value: invoiceValue,
    applicable_tax_pct: applicableTaxPct,
    pos,
    rate,
    taxable_value: taxableValue,
    cess_amount: cessAmount,
    ecom_gstin: ecomGstin,
    ...outwardFields,
    igst,
    cgst: 0,
    sgst: 0,
  };
}

async function validateB2CSEntry(data, filingId, selfEntryId = null) {
  if (!isPlainObject(data)) throw httpError(400, 'Entry data must be a JSON object');
  const outwardFields = validateOutwardHsnFields(data);

  const supplyType = data.supply_type;
  if (!['E', 'OE'].includes(supplyType))
    throw httpError(400, 'Supply Type must be E or OE');

  if (typeof data.pos !== 'string' || !/^\d{2}-.+$/.test(data.pos.trim()))
    throw httpError(400, 'Place of Supply must use the format XX-State Name');
  const posMatch = data.pos.trim().match(/^(\d{2})-(.+)$/);
  const posStateCode = posMatch && GST_STATE_NAMES[posMatch[1]] &&
    b2clStateKey(posMatch[2]) === b2clStateKey(GST_STATE_NAMES[posMatch[1]]) ? posMatch[1] : '';
  if (!posStateCode) throw httpError(400, 'Select a valid Place of Supply');
  const pos = `${posStateCode}-${GST_STATE_NAMES[posStateCode]}`;

  const rate = b2clAmount(data.rate, 'Rate', { integerDigits: 3 });
  if (rate > 100) throw httpError(400, 'Rate must be between 0 and 100');
  const taxableValue = b2clAmount(data.taxable_value, 'Taxable Value');
  const cessAmount = b2clAmount(data.cess_amount, 'Cess Amount', { required: false });

  let applicableTaxPct = '';
  if (data.applicable_tax_pct !== undefined && data.applicable_tax_pct !== null) {
    if (typeof data.applicable_tax_pct !== 'string' || !['', '65%'].includes(data.applicable_tax_pct))
      throw httpError(400, 'Applicable % of Tax Rate must be blank or 65%');
    applicableTaxPct = data.applicable_tax_pct;
  }

  let ecomGstin = '';
  if (data.ecom_gstin !== undefined && data.ecom_gstin !== null) {
    if (typeof data.ecom_gstin !== 'string')
      throw httpError(400, 'E-Commerce GSTIN must be 15 uppercase letters/digits');
    ecomGstin = data.ecom_gstin.trim();
  }
  if (supplyType === 'E' && !/^[0-9A-Z]{15}$/.test(ecomGstin))
    throw httpError(400, 'E-Commerce GSTIN is required for E-Commerce supply and must be 15 uppercase letters/digits');
  if (supplyType === 'OE' && ecomGstin)
    throw httpError(400, 'E-Commerce GSTIN must be blank for Other than E-Commerce supply');

  const supplierStateCode = await getSupplierState(filingId, 'B2C Small');
  const interState = posStateCode !== supplierStateCode;
  if (interState && taxableValue > 100000)
    throw httpError(400, 'Inter-state B2C supply above ₹1,00,000 must be reported in B2C Large (b2cl), not B2C Small (b2cs).');

  const existing = selfEntryId === 'replace-import' ? [] : (await pool.query(
    `SELECT id, data FROM gstr1_entries
      WHERE filing_id=$1 AND section='b2cs' AND id<>$2`, [filingId, selfEntryId || 0])).rows;
  const duplicate = existing.some((entry) => {
    const old = entry.data || {};
    const oldPosCode = String(old.pos || '').trim().match(/^(\d{2})-/)?.[1] || '';
    return oldPosCode === posStateCode
      && Number(old.rate) === rate
      && old.supply_type === supplyType
      && String(old.ecom_gstin || '').trim().toUpperCase() === ecomGstin;
  });
  if (duplicate)
    throw httpError(400, 'A B2CS summary row already exists for this POS, Rate, Supply Type and E-Commerce GSTIN.');

  const taxBase = taxableValue * rate;
  const igst = interState ? Math.round((taxBase / 100 + Number.EPSILON) * 100) / 100 : 0;
  const cgst = interState ? 0 : Math.round((taxBase / 200 + Number.EPSILON) * 100) / 100;
  const sgst = cgst;
  return {
    ...data,
    supply_type: supplyType,
    pos,
    applicable_tax_pct: applicableTaxPct,
    rate,
    taxable_value: taxableValue,
    cess_amount: cessAmount,
    ecom_gstin: ecomGstin,
    ...outwardFields,
    igst,
    cgst,
    sgst,
  };
}

const GSTR1_NOTE_TYPES = ['C', 'D', 'R'];
const GSTR1_NOTE_SUPPLY_TYPES = ['Regular B2B', 'SEZWP', 'SEZWOP', 'DE'];
const GSTR1_EXEMPT_DESCRIPTIONS = [
  'Inter-State Supplies to Registered Persons', 'Intra-State Supplies to Registered Persons',
  'Inter-State Supplies to Unregistered Persons', 'Intra-State Supplies to Unregistered Persons',
];
const GSTR1_DOCUMENT_TYPES = [
  'Invoices for outward supply', 'Invoices for inward supply from unregistered person', 'Revised Invoice',
  'Debit Note', 'Credit Note', 'Receipt Voucher', 'Payment Voucher', 'Refund Voucher',
  'Delivery Challan for job work', 'Delivery Challan for supply on approval',
  'Delivery Challan in case of liquid gas', 'Delivery Challan in cases other than by way of supply', 'Others',
];
const GSTR1_UQCS = [...new Set([
  'PCS', 'KGS', 'NOS', 'LTR', 'MTR', 'SET', 'BOX', 'BAG', 'OTH', 'DOZ', 'SQM', 'SQF', 'TON', 'GMS', 'KLR',
  'UNT', 'QTL', 'NIU', 'LS', 'BUN', 'MLT', 'CBM', 'CMS', 'DRM', 'TBS', 'TGM', 'THD', 'TUB', 'BKL', 'BOU',
  'BX', 'CAN', 'CQ', 'CT', 'DZ', 'GG', 'GM', 'GR', 'KG', 'KME', 'MTS', 'PAC', 'PRS', 'ROL', 'SHT', 'SQY',
  'UGS', 'YDS',
])];

function sectionText(data, key, label, { required = false, max = 200, pattern = null } = {}) {
  if (data[key] === undefined || data[key] === null) {
    if (required) throw httpError(400, `${label} is required`);
    return '';
  }
  if (typeof data[key] !== 'string') throw httpError(400, `${label} must be text`);
  const value = data[key].trim();
  if (required && !value) throw httpError(400, `${label} is required`);
  if (value.length > max) throw httpError(400, `${label} must be no more than ${max} characters`);
  if (pattern && value && !pattern.test(value)) throw httpError(400, `${label} has an invalid format`);
  return value;
}

function sectionDate(data, key, label, required = true) {
  const value = sectionText(data, key, label, { required, max: 10 });
  if (!value) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw httpError(400, `${label} must be a valid date in YYYY-MM-DD format`);
  const date = new Date(value + 'T00:00:00Z');
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value)
    throw httpError(400, `${label} must be a valid date in YYYY-MM-DD format`);
  return value;
}

function sectionAmount(data, key, label, { required = true, max = null, defaultValue = 0, integerDigits = 12 } = {}) {
  const value = b2clAmount(data[key], label, { required, defaultValue, integerDigits });
  if (max !== null && value > max) throw httpError(400, `${label} must be between 0 and ${max}`);
  return value;
}

function validateOutwardHsnFields(data) {
  const optionalText = (key, label) => {
    const raw = data[key];
    if (raw === undefined || raw === null || raw === '') return '';
    if (typeof raw !== 'string') throw httpError(400, `${label} must be text`);
    return raw.trim().toUpperCase();
  };
  const hsn = optionalText('hsn', 'HSN/SAC');
  if (hsn && !/^[0-9A-Z]{4,8}$/.test(hsn))
    throw httpError(400, 'HSN/SAC must contain 4 to 8 letters or digits');
  const uqc = optionalText('uqc', 'Unit Quantity Code');
  if (uqc && !GSTR1_UQCS.includes(uqc)) throw httpError(400, `Unit Quantity Code must be one of: ${GSTR1_UQCS.join(', ')}`);
  const rawQuantity = data.quantity;
  const quantity = rawQuantity === undefined || rawQuantity === null || rawQuantity === ''
    ? '' : sectionAmount(data, 'quantity', 'Quantity', { required: false });
  return { hsn, uqc, quantity };
}

function validateHsnRowData(data) {
  const category = sectionEnum(data, 'category', 'Category', ['B2B', 'B2C']);
  const hsn = sectionText(data, 'hsn', 'HSN/SAC', {
    required: true, max: 8, pattern: /^(?=(?:.*\d){4})[A-Za-z0-9]{4,8}$/,
  }).toUpperCase();
  const description = sectionText(data, 'description', 'Description', { max: 200 });
  const service = hsn.startsWith('99');
  const uqc = sectionText(data, 'uqc', 'Unit Quantity Code', { required: !service, max: 3 }).toUpperCase();
  if (uqc && !GSTR1_UQCS.includes(uqc)) throw httpError(400, `Unit Quantity Code must be one of: ${GSTR1_UQCS.join(', ')}`);
  const total_quantity = service ? '' : sectionAmount(data, 'total_quantity', 'Total Quantity');
  const rate = sectionAmount(data, 'rate', 'Rate', { max: 100, integerDigits: 3 });
  const taxable_value = sectionAmount(data, 'taxable_value', 'Taxable Value');
  const result = { category, hsn, description, uqc, total_quantity, rate, taxable_value };
  for (const key of ['igst', 'cgst', 'sgst', 'cess_amount']) result[key] = sectionAmount(data, key, key.toUpperCase(), { required: false });
  return result;
}

const HSN_AGGREGATE_OUTWARD = ['b2b', 'b2cl', 'b2cs', 'exp'];
const HSN_AGGREGATE_AMENDMENTS = ['b2ba', 'b2cla', 'b2csa', 'cdra', 'cdnura', 'expa', 'ata', 'atadja', 'ecoa'];

function aggregateHsnEntries(entries) {
  const grouped = new Map();
  const skipped = { missingHsn: 0, missingUqc: 0, invalidHsn: 0, invalidUqc: 0 };
  let hasAmendments = false;
  let hasCreditNotes = false;
  const add = (total, value) => roundTax(total + value);
  const amount = (data, ...keys) => {
    for (const key of keys) {
      const value = Number(data[key]);
      if (data[key] !== undefined && data[key] !== null && data[key] !== '' && Number.isFinite(value) && value >= 0)
        return roundTax(value);
    }
    return 0;
  };

  for (const entry of entries) {
    const section = entry.section;
    if (HSN_AGGREGATE_AMENDMENTS.includes(section)) hasAmendments = true;
    if (section === 'cdnr' || section === 'cdnur') hasCreditNotes = true;
    if (!HSN_AGGREGATE_OUTWARD.includes(section)) continue;
    const data = entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data) ? entry.data : {};
    const hsn = String(data.hsn || '').trim().toUpperCase();
    if (!hsn) { skipped.missingHsn++; continue; }
    if (!/^[0-9A-Z]{4,8}$/.test(hsn)) skipped.invalidHsn++;

    let uqc = String(data.uqc || '').trim().toUpperCase();
    if (hsn.startsWith('99')) uqc = '';
    else if (!uqc) { uqc = 'OTH'; skipped.missingUqc++; }
    else if (!GSTR1_UQCS.includes(uqc)) { uqc = 'OTH'; skipped.invalidUqc++; }

    const category = section === 'b2b' || section === 'exp' ? 'B2B' : 'B2C';
    const rate = amount(data, 'rate');
    const key = JSON.stringify([category, hsn, rate, uqc]);
    if (!grouped.has(key)) grouped.set(key, {
      category, hsn, description: '', uqc, quantity: 0, rate, taxable_value: 0,
      igst: 0, cgst: 0, sgst: 0, cess_amount: 0, entryCount: 0, sources: new Set(),
    });
    const row = grouped.get(key);
    row.quantity = add(row.quantity, amount(data, 'quantity', 'total_quantity'));
    row.taxable_value = add(row.taxable_value, amount(data, 'taxable_value', 'taxableValue'));
    row.igst = add(row.igst, amount(data, 'igst'));
    row.cgst = add(row.cgst, amount(data, 'cgst'));
    row.sgst = add(row.sgst, amount(data, 'sgst'));
    row.cess_amount = add(row.cess_amount, amount(data, 'cess_amount', 'cess'));
    row.entryCount++;
    row.sources.add(section);
    if (!row.description && typeof data.description === 'string') row.description = data.description.trim();
  }

  const rows = [...grouped.values()].map((row) => ({ ...row, sources: [...row.sources].sort() }))
    .sort((a, b) => a.category.localeCompare(b.category) || a.hsn.localeCompare(b.hsn) ||
      a.rate - b.rate || a.uqc.localeCompare(b.uqc));
  const summary = rows.reduce((total, row) => ({
    rowCount: total.rowCount + 1,
    totalTaxable: add(total.totalTaxable, row.taxable_value),
    totalIgst: add(total.totalIgst, row.igst),
    totalCgst: add(total.totalCgst, row.cgst),
    totalSgst: add(total.totalSgst, row.sgst),
    totalCess: add(total.totalCess, row.cess_amount),
    totalQuantity: add(total.totalQuantity, row.quantity),
  }), { rowCount: 0, totalTaxable: 0, totalIgst: 0, totalCgst: 0, totalSgst: 0, totalCess: 0, totalQuantity: 0 });
  const warnings = [];
  if (skipped.missingHsn) warnings.push(`${skipped.missingHsn} invoice/summary entries without HSN were skipped. Add HSN on invoices or enter rows manually.`);
  if (skipped.missingUqc) warnings.push(`${skipped.missingUqc} goods entries had no UQC — defaulted to OTH. Please verify.`);
  if (skipped.invalidHsn) warnings.push(`${skipped.invalidHsn} entries have an invalid HSN/SAC and will be skipped when applied.`);
  if (skipped.invalidUqc) warnings.push(`${skipped.invalidUqc} entries had an invalid UQC — defaulted to OTH. Please verify.`);
  if (hasAmendments) warnings.push('Amendment entries (B2BA/B2CLA/etc.) are not included in auto-aggregation — adjust manually if needed.');
  if (hasCreditNotes) warnings.push('Credit/Debit Notes are not included — HSN summary reflects gross outward supplies.');
  return { rows, summary, skipped, warnings };
}

function sectionEnum(data, key, label, choices, required = true, defaultValue = '') {
  const value = sectionText(data, key, label, { required, max: 100 });
  if (!value && !required) return defaultValue;
  if (!choices.includes(value)) throw httpError(400, `${label} must be one of: ${choices.join(', ')}`);
  return value;
}

function sectionPos(data, key = 'pos', label = 'Place of Supply') {
  const value = sectionText(data, key, label, { required: true, max: 100 });
  const match = value.match(/^(\d{2})-(.+)$/);
  const code = match && GST_STATE_NAMES[match[1]] &&
    b2clStateKey(match[2]) === b2clStateKey(GST_STATE_NAMES[match[1]]) ? match[1] : '';
  if (!code) throw httpError(400, `${label} must be a valid XX-State Name`);
  return { value: `${code}-${GST_STATE_NAMES[code]}`, code };
}

function sectionGstin(data, key, label, required = true) {
  const value = sectionText(data, key, label, { required, max: 15 });
  if (value && (!/^(?:0[1-9]|[1-2][0-9]|3[0-8])[0-9A-Z]{13}$/.test(value.toUpperCase())))
    throw httpError(400, `${label} must be a valid 15-character GSTIN with a valid state code`);
  return value.toUpperCase();
}

function sectionApplicableTaxPct(data) {
  const value = sectionText(data, 'applicable_tax_pct', 'Applicable % of Tax Rate', { max: 3 });
  if (!['', '65%'].includes(value)) throw httpError(400, 'Applicable % of Tax Rate must be blank or 65%');
  return value;
}

function roundTax(value) { return Math.round((value + Number.EPSILON) * 100) / 100; }

async function sectionSupplierState(filingId, label) {
  const { rows } = await pool.query(
    `SELECT c.state FROM filings f JOIN clients c ON c.id=f.client_id
      WHERE f.id=$1 AND f.return_type='GSTR-1'`, [filingId]);
  if (!rows.length) throw httpError(404, 'Filing not found');
  const code = b2clStateCode(rows[0].state);
  if (!code) throw httpError(400, `Supplier state in client details is required to validate ${label}`);
  return code;
}

function sectionTaxes(taxable, rate, posCode, supplierCode, forceIgst = false) {
  const amount = roundTax(taxable * rate / 100);
  const interState = forceIgst || posCode !== supplierCode;
  return interState ? { igst: amount, cgst: 0, sgst: 0 }
    : { igst: 0, cgst: roundTax(amount / 2), sgst: roundTax(amount / 2) };
}

async function ensureSectionDuplicate(filingId, section, selfEntryId, predicate, message) {
  if (selfEntryId === 'replace-import') return;
  const { rows } = await pool.query(
    'SELECT id, data FROM gstr1_entries WHERE filing_id=$1 AND section=$2 AND id<>$3',
    [filingId, section, selfEntryId || 0]);
  if (rows.some((entry) => predicate(entry.data || {}))) throw httpError(400, message);
}

function sectionReference(data, fields) {
  const result = {};
  for (const [key, label, type] of fields) {
    result[key] = type === 'date' ? sectionDate(data, key, label) : sectionText(data, key, label, { required: true, max: 50 });
  }
  return result;
}

async function validateRegisteredNote(data, filingId, section, selfEntryId, amendment = false) {
  const recipient = sectionGstin(data, 'recipient_gstin', 'Recipient GSTIN');
  const receiverName = sectionText(data, 'receiver_name', 'Receiver Name', { max: 200 });
  const noteNo = sectionText(data, 'note_no', 'Note Number', { required: true, max: 16, pattern: /^[A-Za-z0-9/-]+$/ });
  const noteDate = sectionDate(data, 'note_date', 'Note Date');
  const noteType = sectionEnum(data, 'note_type', 'Note Type', GSTR1_NOTE_TYPES);
  const pos = sectionPos(data);
  const reverseCharge = sectionEnum(data, 'reverse_charge', 'Reverse Charge', ['Y', 'N']);
  const noteSupplyType = sectionEnum(data, 'note_supply_type', 'Note Supply Type', GSTR1_NOTE_SUPPLY_TYPES);
  const noteValue = sectionAmount(data, 'note_value', 'Note Value');
  const applicableTaxPct = sectionApplicableTaxPct(data);
  const rate = sectionAmount(data, 'rate', 'Rate', { max: 100, integerDigits: 3 });
  const taxableValue = sectionAmount(data, 'taxable_value', 'Taxable Value');
  const cessAmount = sectionAmount(data, 'cess_amount', 'Cess Amount', { required: false });
  const supplierCode = await sectionSupplierState(filingId, 'registered credit/debit note');
  const taxes = noteSupplyType === 'SEZWOP' ? { igst: 0, cgst: 0, sgst: 0 }
    : sectionTaxes(taxableValue, rate, pos.code, supplierCode);
  const refs = amendment ? sectionReference(data, [
    ['original_note_no', 'Original Note Number'], ['original_note_date', 'Original Note Date', 'date'],
    ['revised_note_no', 'Revised Note Number'], ['revised_note_date', 'Revised Note Date', 'date'],
  ]) : {};
  await ensureSectionDuplicate(filingId, section, selfEntryId, (old) =>
    String(old.recipient_gstin || '').toUpperCase() === recipient &&
    String(old.note_no || '').toUpperCase() === noteNo.toUpperCase() && Number(old.rate) === rate,
  'A registered note with the same Recipient GSTIN, Note Number and Rate already exists');
  return { recipient_gstin: recipient, receiver_name: receiverName, note_no: noteNo, note_date: noteDate,
    note_type: noteType, pos: pos.value, reverse_charge: reverseCharge, note_supply_type: noteSupplyType,
    note_value: noteValue, applicable_tax_pct: applicableTaxPct, rate, taxable_value: taxableValue,
    cess_amount: cessAmount, ...taxes, ...refs };
}

async function validateUnregisteredNote(data, filingId, section, selfEntryId, amendment = false) {
  const urType = sectionEnum(data, 'ur_type', 'Unregistered Note Type', ['B2CL', 'EXPWP', 'EXPWOP']);
  const noteNo = sectionText(data, 'note_no', 'Note Number', { required: true, max: 16, pattern: /^[A-Za-z0-9/-]+$/ });
  const noteDate = sectionDate(data, 'note_date', 'Note Date');
  const noteType = sectionEnum(data, 'note_type', 'Note Type', GSTR1_NOTE_TYPES);
  const pos = sectionPos(data);
  const noteValue = sectionAmount(data, 'note_value', 'Note Value');
  const applicableTaxPct = sectionApplicableTaxPct(data);
  const rate = sectionAmount(data, 'rate', 'Rate', { max: 100, integerDigits: 3 });
  const taxableValue = sectionAmount(data, 'taxable_value', 'Taxable Value');
  const cessAmount = sectionAmount(data, 'cess_amount', 'Cess Amount', { required: false });
  const supplierCode = await sectionSupplierState(filingId, 'unregistered credit/debit note');
  if (urType === 'B2CL' && pos.code === supplierCode)
    throw httpError(400, 'B2CL notes must be inter-state (Place of Supply must differ from supplier state)');
  const taxes = urType === 'EXPWOP' ? { igst: 0, cgst: 0, sgst: 0 }
    : sectionTaxes(taxableValue, rate, pos.code, supplierCode, urType === 'EXPWP');
  const refs = amendment ? sectionReference(data, [
    ['original_note_no', 'Original Note Number'], ['original_note_date', 'Original Note Date', 'date'],
    ['revised_note_no', 'Revised Note Number'], ['revised_note_date', 'Revised Note Date', 'date'],
  ]) : {};
  await ensureSectionDuplicate(filingId, section, selfEntryId, (old) =>
    old.ur_type === urType && String(old.note_no || '').toUpperCase() === noteNo.toUpperCase() && Number(old.rate) === rate,
  'An unregistered note with the same type, Note Number and Rate already exists');
  return { ur_type: urType, note_no: noteNo, note_date: noteDate, note_type: noteType, pos: pos.value,
    note_value: noteValue, applicable_tax_pct: applicableTaxPct, rate, taxable_value: taxableValue,
    cess_amount: cessAmount, ...taxes, ...refs };
}

async function validateExport(data, filingId, section, selfEntryId, amendment = false) {
  const outwardFields = validateOutwardHsnFields(data);
  const exportType = sectionEnum(data, 'export_type', 'Export Type', ['WPAY', 'WOPAY']);
  const invoiceNo = sectionText(data, 'invoice_no', 'Invoice Number', { required: true, max: 16, pattern: /^[A-Za-z0-9/-]+$/ });
  const invoiceDate = sectionDate(data, 'invoice_date', 'Invoice Date');
  const invoiceValue = sectionAmount(data, 'invoice_value', 'Invoice Value');
  const portCode = sectionText(data, 'port_code', 'Port Code', { max: 6, pattern: /^[A-Za-z0-9]{6}$/ });
  const shippingBillNo = sectionText(data, 'shipping_bill_no', 'Shipping Bill Number', { max: 30 });
  const shippingBillDate = sectionDate(data, 'shipping_bill_date', 'Shipping Bill Date', false);
  const applicableTaxPct = sectionApplicableTaxPct(data);
  const rate = exportType === 'WOPAY' ? sectionAmount(data, 'rate', 'Rate', { required: false })
    : sectionAmount(data, 'rate', 'Rate', { max: 100, integerDigits: 3 });
  if (exportType === 'WOPAY' && rate !== 0) throw httpError(400, 'Rate must be 0 for exports without payment (WOPAY)');
  const taxableValue = sectionAmount(data, 'taxable_value', 'Taxable Value');
  const taxes = exportType === 'WOPAY' ? { igst: 0, cgst: 0, sgst: 0 }
    : { igst: roundTax(taxableValue * rate / 100), cgst: 0, sgst: 0 };
  const refs = amendment ? sectionReference(data, [
    ['original_invoice_no', 'Original Invoice Number'], ['original_invoice_date', 'Original Invoice Date', 'date'],
    ['revised_invoice_no', 'Revised Invoice Number'], ['revised_invoice_date', 'Revised Invoice Date', 'date'],
  ]) : {};
  await ensureSectionDuplicate(filingId, section, selfEntryId, (old) =>
    String(old.invoice_no || '').toUpperCase() === invoiceNo.toUpperCase() && Number(old.rate) === rate,
  'An export invoice with the same Invoice Number and Rate already exists');
  return { export_type: exportType, invoice_no: invoiceNo, invoice_date: invoiceDate, invoice_value: invoiceValue,
    port_code: portCode, shipping_bill_no: shippingBillNo, shipping_bill_date: shippingBillDate,
    applicable_tax_pct: applicableTaxPct, rate, taxable_value: taxableValue, ...outwardFields, ...taxes, ...refs };
}

async function validateAdvance(data, filingId, section, selfEntryId, adjustment = false, amendment = false) {
  const posKey = amendment ? 'original_pos' : 'pos';
  const pos = sectionPos(data, posKey, amendment ? 'Original Place of Supply' : 'Place of Supply');
  const applicableTaxPct = sectionApplicableTaxPct(data);
  const rate = sectionAmount(data, 'rate', 'Rate', { max: 100, integerDigits: 3 });
  const amountKey = adjustment ? 'gross_advance_adj' : 'gross_advance';
  const amount = sectionAmount(data, amountKey, adjustment ? 'Gross Advance Adjustment' : 'Gross Advance');
  const cessAmount = sectionAmount(data, 'cess_amount', 'Cess Amount', { required: false });
  const supplierCode = await sectionSupplierState(filingId, 'advance');
  const taxes = sectionTaxes(amount, rate, pos.code, supplierCode);
  const refs = amendment ? {
    financial_year: sectionText(data, 'financial_year', 'Financial Year', { required: true, max: 7, pattern: /^\d{4}-\d{2}$/ }),
    original_month: sectionText(data, 'original_month', 'Original Month', { required: true, max: 10 }),
  } : {};
  if (amendment) refs.original_pos = pos.value;
  return { ...refs, ...(amendment ? {} : { pos: pos.value }), applicable_tax_pct: applicableTaxPct,
    rate, [amountKey]: amount, cess_amount: cessAmount, ...taxes };
}

async function validateEcommerce(data, filingId, section, selfEntryId, amendment = false) {
  const nature = sectionEnum(data, 'nature_of_supply', 'Nature of Supply', ['TCS_52', 'SEC_9_5']);
  const gstin = sectionGstin(data, 'eco_gstin', 'E-Commerce Operator GSTIN');
  const name = sectionText(data, 'eco_name', 'E-Commerce Operator Name', { max: 200 });
  const netValue = sectionAmount(data, 'net_value', 'Net Value');
  const igst = sectionAmount(data, 'igst', 'IGST', { required: false });
  const cgst = sectionAmount(data, 'cgst', 'CGST', { required: false });
  const sgst = sectionAmount(data, 'sgst', 'SGST', { required: false });
  const cessAmount = sectionAmount(data, 'cess_amount', 'Cess Amount', { required: false });
  const refs = amendment ? {
    financial_year: sectionText(data, 'financial_year', 'Financial Year', { required: true, max: 7, pattern: /^\d{4}-\d{2}$/ }),
    original_month: sectionText(data, 'original_month', 'Original Month', { required: true, max: 10 }),
  } : {};
  await ensureSectionDuplicate(filingId, section, selfEntryId, (old) =>
    old.nature_of_supply === nature && String(old.eco_gstin || '').toUpperCase() === gstin &&
    (!amendment || (old.financial_year === refs.financial_year && old.original_month === refs.original_month)),
  'An E-Commerce row with the same supply type and operator GSTIN already exists');
  return { ...refs, nature_of_supply: nature, eco_gstin: gstin, eco_name: name, net_value: netValue,
    igst, cgst, sgst, cess_amount: cessAmount };
}

async function validateB2CLAmendment(data, filingId, section, selfEntryId) {
  const outwardFields = validateOutwardHsnFields(data);
  const invoiceNo = sectionText(data, 'invoice_no', 'Invoice Number', { required: true, max: 16, pattern: /^[A-Za-z0-9/-]+$/ });
  const invoiceDate = sectionDate(data, 'invoice_date', 'Invoice Date');
  const invoiceValue = sectionAmount(data, 'invoice_value', 'Invoice Value');
  const pos = sectionPos(data);
  const originalPos = sectionPos(data, 'original_pos', 'Original Place of Supply');
  const applicableTaxPct = sectionApplicableTaxPct(data);
  const rate = sectionAmount(data, 'rate', 'Rate', { max: 100, integerDigits: 3 });
  const taxableValue = sectionAmount(data, 'taxable_value', 'Taxable Value');
  const cessAmount = sectionAmount(data, 'cess_amount', 'Cess Amount', { required: false });
  const ecomGstin = sectionGstin(data, 'ecom_gstin', 'E-Commerce GSTIN', false);
  const supplierCode = await sectionSupplierState(filingId, 'B2CL amendment');
  if (pos.code === supplierCode) throw httpError(400, 'B2CL amendments must be inter-state');
  const taxes = sectionTaxes(taxableValue, rate, pos.code, supplierCode);
  const refs = sectionReference(data, [
    ['original_invoice_no', 'Original Invoice Number'], ['original_invoice_date', 'Original Invoice Date', 'date'],
    ['revised_invoice_no', 'Revised Invoice Number'], ['revised_invoice_date', 'Revised Invoice Date', 'date'],
  ]);
  if (invoiceValue <= 100000) throw httpError(400, 'B2CL invoice value must be greater than ₹1,00,000');
  if (invoiceValue + 0.01 < roundTax(taxableValue + taxes.igst + cessAmount))
    throw httpError(400, 'Invoice Value must cover taxable value, tax and cess');
  await ensureSectionDuplicate(filingId, section, selfEntryId, (old) =>
    String(old.invoice_no || '').toUpperCase() === invoiceNo.toUpperCase() && Number(old.rate) === rate,
  'A B2CL amendment with the same Invoice Number and Rate already exists');
  return { ...refs, invoice_no: invoiceNo, invoice_date: invoiceDate, invoice_value: invoiceValue,
    applicable_tax_pct: applicableTaxPct, pos: pos.value, original_pos: originalPos.value, rate,
    taxable_value: taxableValue, cess_amount: cessAmount, ecom_gstin: ecomGstin, ...outwardFields, ...taxes };
}

async function validateB2CSAmendment(data, filingId, section, selfEntryId) {
  const outwardFields = validateOutwardHsnFields(data);
  const supplyType = sectionEnum(data, 'supply_type', 'Supply Type', ['E', 'OE']);
  const financialYear = sectionText(data, 'financial_year', 'Financial Year', { required: true, max: 7, pattern: /^\d{4}-\d{2}$/ });
  const originalMonth = sectionText(data, 'original_month', 'Original Month', { required: true, max: 10 });
  const originalPos = sectionPos(data, 'original_pos', 'Original Place of Supply');
  const revisedPos = sectionPos(data, 'revised_pos', 'Revised Place of Supply');
  const applicableTaxPct = sectionApplicableTaxPct(data);
  const originalRate = sectionAmount(data, 'original_rate', 'Original Rate', { max: 100, integerDigits: 3 });
  const taxableValue = sectionAmount(data, 'taxable_value', 'Taxable Value');
  const cessAmount = sectionAmount(data, 'cess_amount', 'Cess Amount', { required: false });
  const ecomGstin = sectionGstin(data, 'ecom_gstin', 'E-Commerce GSTIN', supplyType === 'E');
  if (supplyType === 'OE' && ecomGstin) throw httpError(400, 'E-Commerce GSTIN must be blank for Other than E-Commerce supply');
  const supplierCode = await sectionSupplierState(filingId, 'B2CS amendment');
  if (revisedPos.code !== supplierCode && taxableValue > 100000)
    throw httpError(400, 'Inter-state B2CS taxable value above ₹1,00,000 must be reported as B2CL');
  const taxes = sectionTaxes(taxableValue, originalRate, revisedPos.code, supplierCode);
  await ensureSectionDuplicate(filingId, section, selfEntryId, (old) =>
    old.financial_year === financialYear && old.original_month === originalMonth && old.original_pos === originalPos.value &&
    old.supply_type === supplyType && Number(old.original_rate) === originalRate && old.ecom_gstin === ecomGstin,
  'A B2CS amendment already exists for this original period, POS, type, rate and operator');
  return { supply_type: supplyType, financial_year: financialYear, original_month: originalMonth,
    original_pos: originalPos.value, revised_pos: revisedPos.value, applicable_tax_pct: applicableTaxPct,
    original_rate: originalRate, taxable_value: taxableValue, cess_amount: cessAmount, ecom_gstin: ecomGstin, ...outwardFields, ...taxes };
}

async function validateB2BAmendment(data, filingId, section, selfEntryId) {
  const outwardFields = validateOutwardHsnFields(data);
  const recipient = sectionGstin(data, 'recipient_gstin', 'Recipient GSTIN');
  const receiverName = sectionText(data, 'receiver_name', 'Receiver Name', { max: 200 });
  const invoiceNo = sectionText(data, 'invoice_no', 'Invoice Number', { required: true, max: 16, pattern: /^[A-Za-z0-9/-]+$/ });
  const invoiceDate = sectionDate(data, 'invoice_date', 'Invoice Date');
  const invoiceValue = sectionAmount(data, 'invoice_value', 'Invoice Value');
  const pos = sectionPos(data);
  const reverseCharge = sectionEnum(data, 'reverse_charge', 'Reverse Charge', ['Y', 'N']);
  const invoiceType = sectionEnum(data, 'invoice_type', 'Invoice Type', GSTR1_NOTE_SUPPLY_TYPES);
  const applicableTaxPct = sectionApplicableTaxPct(data);
  const ecomGstin = sectionGstin(data, 'ecom_gstin', 'E-Commerce GSTIN', false);
  const rate = sectionAmount(data, 'rate', 'Rate', { max: 100, integerDigits: 3 });
  const taxableValue = sectionAmount(data, 'taxable_value', 'Taxable Value');
  const cessAmount = sectionAmount(data, 'cess_amount', 'Cess Amount', { required: false });
  const refs = sectionReference(data, [
    ['original_invoice_no', 'Original Invoice Number'], ['original_invoice_date', 'Original Invoice Date', 'date'],
    ['revised_invoice_no', 'Revised Invoice Number'], ['revised_invoice_date', 'Revised Invoice Date', 'date'],
  ]);
  const supplierCode = await sectionSupplierState(filingId, 'B2B amendment');
  const taxes = sectionTaxes(taxableValue, rate, pos.code, supplierCode, ['SEZWP', 'DE'].includes(invoiceType));
  if (invoiceValue + 0.01 < roundTax(taxableValue + (reverseCharge === 'Y' ? 0 : taxes.igst + taxes.cgst + taxes.sgst) + cessAmount))
    throw httpError(400, 'Invoice Value must cover taxable value, tax and cess');
  await ensureSectionDuplicate(filingId, section, selfEntryId, (old) =>
    String(old.invoice_no || '').toUpperCase() === invoiceNo.toUpperCase() && Number(old.rate) === rate,
  'A B2B amendment with the same Invoice Number and Rate already exists');
  return { ...refs, recipient_gstin: recipient, receiver_name: receiverName, invoice_no: invoiceNo,
    invoice_date: invoiceDate, invoice_value: invoiceValue, pos: pos.value, reverse_charge: reverseCharge,
    applicable_tax_pct: applicableTaxPct, invoice_type: invoiceType, ecom_gstin: ecomGstin,
    rate, taxable_value: taxableValue, cess_amount: cessAmount, ...outwardFields, ...taxes };
}

async function validateGstr1Section(section, data, filingId, selfEntryId = null) {
  if (!isPlainObject(data)) throw httpError(400, 'Entry data must be a JSON object');
  if (section === 'cdnr') return validateRegisteredNote(data, filingId, section, selfEntryId);
  if (section === 'cdra') return validateRegisteredNote(data, filingId, section, selfEntryId, true);
  if (section === 'cdnur') return validateUnregisteredNote(data, filingId, section, selfEntryId);
  if (section === 'cdnura') return validateUnregisteredNote(data, filingId, section, selfEntryId, true);
  if (section === 'exp') return validateExport(data, filingId, section, selfEntryId);
  if (section === 'expa') return validateExport(data, filingId, section, selfEntryId, true);
  if (section === 'at' || section === 'ata') return validateAdvance(data, filingId, section, selfEntryId, false, section === 'ata');
  if (section === 'atadj' || section === 'atadja') return validateAdvance(data, filingId, section, selfEntryId, true, section === 'atadja');
  if (section === 'eco') return validateEcommerce(data, filingId, section, selfEntryId);
  if (section === 'ecoa') return validateEcommerce(data, filingId, section, selfEntryId, true);
  if (section === 'b2ba') return validateB2BAmendment(data, filingId, section, selfEntryId);
  if (section === 'b2cla') return validateB2CLAmendment(data, filingId, section, selfEntryId);
  if (section === 'b2csa') return validateB2CSAmendment(data, filingId, section, selfEntryId);

  if (section === 'exemp') {
    const description = sectionEnum(data, 'description', 'Supply Description', GSTR1_EXEMPT_DESCRIPTIONS);
    const result = { description };
    for (const key of ['nil_rated', 'exempted', 'non_gst']) result[key] = sectionAmount(data, key, key.replace('_', ' '), { required: false });
    await ensureSectionDuplicate(filingId, section, selfEntryId, (old) => old.description === description,
      'A summary row for this supply description already exists');
    return result;
  }
  if (section === 'hsn') {
    const result = validateHsnRowData(data);
    await ensureSectionDuplicate(filingId, section, selfEntryId, (old) => old.category === result.category &&
      String(old.hsn || '').toUpperCase() === result.hsn && Number(old.rate) === result.rate && old.uqc === result.uqc,
    'An HSN summary row with the same category, HSN, rate and UQC already exists');
    return result;
  }
  if (section === 'docs') {
    const nature = sectionEnum(data, 'nature_of_document', 'Nature of Document', GSTR1_DOCUMENT_TYPES);
    const from = sectionText(data, 'sr_no_from', 'Serial Number From', { required: true, max: 50 });
    const to = sectionText(data, 'sr_no_to', 'Serial Number To', { required: true, max: 50 });
    const total = sectionAmount(data, 'total_number', 'Total Number', { integerDigits: 10 });
    const cancelled = sectionAmount(data, 'cancelled', 'Cancelled', { required: false, integerDigits: 10 });
    if (!Number.isInteger(total) || !Number.isInteger(cancelled)) throw httpError(400, 'Total Number and Cancelled must be whole numbers');
    if (cancelled > total) throw httpError(400, 'Cancelled cannot exceed Total Number');
    await ensureSectionDuplicate(filingId, section, selfEntryId, (old) => old.nature_of_document === nature &&
      old.sr_no_from === from && old.sr_no_to === to,
    'This document serial range already exists');
    return { nature_of_document: nature, sr_no_from: from, sr_no_to: to, total_number: total, cancelled,
      net_issued: total - cancelled };
  }
  throw httpError(400, 'Unknown or unsupported GSTR-1 section');
}

async function validateB2BEntry(data, filingId, selfEntryId = null) {
  if (!isPlainObject(data)) throw httpError(400, 'Entry data must be a JSON object');
  const outwardFields = validateOutwardHsnFields(data);
  const gstin = sectionGstin({ recipient_gstin: data.gstin }, 'recipient_gstin', 'Recipient GSTIN');
  const receiverName = sectionText({ receiver_name: data.receiverName }, 'receiver_name', 'Receiver Name', { max: 200 });
  const invoiceNumber = sectionText({ invoice_no: data.invoiceNumber }, 'invoice_no', 'Invoice Number', { required: true, max: 16, pattern: /^[A-Za-z0-9/-]+$/ });
  const invoiceDate = sectionDate({ invoice_date: data.invoiceDate }, 'invoice_date', 'Invoice Date');
  const invoiceValue = sectionAmount({ invoice_value: data.invoiceValue }, 'invoice_value', 'Invoice Value');
  const pos = sectionPos({ pos: data.placeOfSupply });
  const reverseCharge = sectionEnum({ reverse_charge: data.reverseCharge }, 'reverse_charge', 'Reverse Charge', ['Y', 'N']);
  const invoiceTypeRaw = sectionText({ invoice_type: data.invoiceType }, 'invoice_type', 'Invoice Type', { required: true, max: 100 });
  const invoiceType = ({ 'SEZ supplies with payment': 'SEZWP', 'SEZ supplies without payment': 'SEZWOP', 'Deemed Exp': 'DE' })[invoiceTypeRaw] || invoiceTypeRaw;
  if (!GSTR1_NOTE_SUPPLY_TYPES.includes(invoiceType) && invoiceType !== 'Intra-State supplies attracting IGST')
    throw httpError(400, 'Invoice Type must be Regular B2B, SEZWP, SEZWOP or DE');
  const applicableRaw = data.applicableTaxRate == null ? '' : String(data.applicableTaxRate).trim();
  if (applicableRaw && !/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(applicableRaw))
    throw httpError(400, 'Applicable % of Tax Rate must be blank or a number with no more than two decimal places');
  const applicableTaxRate = applicableRaw === '' ? '' : sectionAmount({ amount: applicableRaw }, 'amount', 'Applicable % of Tax Rate', { max: 100, integerDigits: 3 });
  const ecommerceGstin = sectionGstin({ gstin: data.ecommerceGstin || '' }, 'gstin', 'E-Commerce GSTIN', false);
  if (ecommerceGstin && ['SEZWP', 'SEZWOP', 'DE'].includes(invoiceType))
    throw httpError(400, 'E-Commerce GSTIN is not allowed for SEZ or Deemed Export invoice types');
  const rate = sectionAmount({ rate: data.rate }, 'rate', 'Rate', { max: 100, integerDigits: 3 });
  const taxableValue = sectionAmount({ taxable: data.taxableValue }, 'taxable', 'Taxable Value');
  const cess = sectionAmount({ cess: data.cess }, 'cess', 'Cess Amount', { required: false });
  const supplierCode = await sectionSupplierState(filingId, 'B2B');
  const taxes = invoiceType === 'SEZWOP' ? { igst: 0, cgst: 0, sgst: 0 }
    : sectionTaxes(taxableValue, rate, pos.code, supplierCode, ['SEZWP', 'DE', 'Intra-State supplies attracting IGST'].includes(invoiceType));
  const includedTax = reverseCharge === 'Y' ? 0 : taxes.igst + taxes.cgst + taxes.sgst;
  const minimumInvoiceValue = roundTax(taxableValue + includedTax + cess);
  if (invoiceValue + 0.01 < minimumInvoiceValue)
    throw httpError(400, 'Invoice Value must cover taxable value, tax and cess');
  await ensureSectionDuplicate(filingId, 'b2b', selfEntryId, (old) => {
    const sameNo = String(old.invoiceNumber || '').toUpperCase() === invoiceNumber.toUpperCase();
    if (!sameNo) return false;
    return String(old.gstin || '').toUpperCase() !== gstin || String(old.invoiceDate || '') !== invoiceDate ||
      Number(old.invoiceValue) !== invoiceValue || Number(old.rate) === rate;
  }, 'Invoice Number must be unique except for distinct multi-rate rows sharing buyer, date and invoice value');
  return { ...data, gstin, receiverName, invoiceNumber, invoiceDate, invoiceValue, placeOfSupply: pos.value,
    reverseCharge, applicableTaxRate, invoiceType, ecommerceGstin, rate, taxableValue, cess,
    ...outwardFields, igst: taxes.igst, cgst: taxes.cgst, sgst: taxes.sgst };
}

const INTAKE_ALIASES = {
  gstin: ['gstin', 'gstin/uin', 'gstin of recipient', 'party gstin', 'recipient gstin', 'gst no', 'gstno', 'gst number', 'buyer gstin', 'supplier gstin', 'vendor gstin'],
  party_name: ['party name', 'party', 'receiver name', 'supplier name', 'vendor', 'ledger', 'name', 'customer name', 'buyer name'],
  invoice_no: ['invoice no', 'invoice number', 'inv no', 'invno', 'voucher no', 'voucher number', 'bill no', 'bill number'],
  invoice_date: ['invoice date', 'inv date', 'date', 'voucher date', 'bill date'],
  taxable_value: ['taxable value', 'taxable', 'taxable amt', 'taxable amount', 'assessable value', 'net amount', 'basic amount', 'base amount'],
  rate: ['rate', 'gst rate', 'tax rate', 'gst%', 'gst %'],
  igst: ['igst', 'igst amount', 'integrated tax'],
  cgst: ['cgst', 'cgst amount', 'central tax'],
  sgst: ['sgst', 'sgst amount', 'state tax', 'state/ut tax', 'utgst'],
  cess: ['cess', 'cess amount'],
  invoice_value: ['invoice value', 'invoice amount', 'total', 'grand total', 'total amount', 'bill amount', 'inv amount', 'total invoice value'],
  hsn: ['hsn', 'hsn/sac', 'hsn code', 'hsn sac', 'sac'],
  uqc: ['uqc', 'unit', 'unit of measure'],
  quantity: ['quantity', 'qty'],
  pos: ['place of supply', 'pos', 'state', 'state name'],
  doc_type: ['doc type', 'voucher type', 'document type', 'type'],
  itc_eligible: ['itc eligible', 'eligibility', 'itc'],
  reverse_charge: ['reverse charge', 'rcm', 'rc'],
  ecom_gstin: ['ecom gstin', 'e-commerce gstin', 'ecommerce gstin', 'operator gstin'],
  supply_type: ['supply type', 'nature of supply'],
};
const INTAKE_ALIASES_BY_KEY = Object.fromEntries(Object.entries(INTAKE_ALIASES).flatMap(([field, aliases]) =>
  [[field, field], ...aliases.map((alias) => [alias, field])].map(([alias, key]) => [alias.toLowerCase().replace(/[^a-z0-9]/g, ''), key])));
const INTAKE_STATUSES = ['pending', 'needs_clarification', 'ready', 'imported', 'rejected'];
const INTAKE_SECTIONS = ['b2b', 'b2cl', 'b2cs', 'purchase', 'reject'];

function intakeNormalizedKey(value) {
  return String(value || '').toLowerCase().trim().replace(/[^a-z0-9]/g, '');
}

function intakeRawMappedRow(row) {
  const mapped = {};
  const entries = Object.entries(row || {}).filter(([key]) => key !== '_raw_row');
  for (const [key, value] of entries) {
    const normalized = intakeNormalizedKey(key);
    if (Object.hasOwn(INTAKE_ALIASES, normalized)) mapped[normalized] = value;
  }
  for (const [key, value] of entries) {
    if (key === '_raw_row') continue;
    const field = INTAKE_ALIASES_BY_KEY[intakeNormalizedKey(key)];
    if (field && (mapped[field] === undefined || mapped[field] === '')) mapped[field] = value;
  }
  return mapped;
}

function intakeNumber(value) {
  if (value === undefined || value === null || String(value).trim() === '') return { value: null, invalid: false };
  const text = String(value).replace(/[₹,\s]/g, '').replace(/\(([^)]+)\)/, '-$1');
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return { value: null, invalid: true };
  const number = Number(text);
  return Number.isFinite(number) ? { value: number, invalid: false } : { value: null, invalid: true };
}

function intakeDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return { value: value.toISOString().slice(0, 10), invalid: false, ambiguous: false };
  const text = str(value);
  if (!text) return { value: null, invalid: false, ambiguous: false };
  let year, month, day, ambiguous = false;
  let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) [, year, month, day] = match;
  else if ((match = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/))) {
    [, day, month, year] = match;
    ambiguous = Number(day) <= 12 && Number(month) <= 12 && Number(day) !== Number(month);
  } else if ((match = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/))) {
    [, day, month, year] = match;
    month = String(['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(month.toLowerCase()) + 1);
  } else return { value: null, invalid: true, ambiguous: false };
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  const valid = date.getUTCFullYear() === Number(year) && date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day);
  return { value: valid ? date.toISOString().slice(0, 10) : null, invalid: !valid, ambiguous };
}

function intakePos(value) {
  const code = b2clStateCode(value);
  return code ? `${code}-${GST_STATE_NAMES[code]}` : '';
}

function normalizeIntakeData(source, intakeType, client) {
  const raw = intakeRawMappedRow(source);
  const date = intakeDate(raw.invoice_date);
  const numeric = {};
  for (const field of ['taxable_value', 'rate', 'igst', 'cgst', 'sgst', 'cess', 'invoice_value', 'quantity'])
    numeric[field] = intakeNumber(raw[field]);
  const gstin = str(raw.gstin).toUpperCase();
  const parsed = {
    gstin, party_name: str(raw.party_name), invoice_no: str(raw.invoice_no),
    invoice_date: date.value, taxable_value: numeric.taxable_value.value, rate: numeric.rate.value,
    igst: numeric.igst.value, cgst: numeric.cgst.value, sgst: numeric.sgst.value,
    cess: numeric.cess.value, invoice_value: numeric.invoice_value.value,
    hsn: str(raw.hsn), uqc: str(raw.uqc).toUpperCase(), quantity: numeric.quantity.value,
    pos: intakePos(raw.pos), doc_type: str(raw.doc_type),
    itc_eligible: raw.itc_eligible === undefined || raw.itc_eligible === null || raw.itc_eligible === '' ? true
      : ![false, 0, '0', 'false', 'no', 'n'].includes(typeof raw.itc_eligible === 'string' ? raw.itc_eligible.trim().toLowerCase() : raw.itc_eligible),
    reverse_charge: !str(raw.reverse_charge) || ['n', 'no', 'false', '0'].includes(str(raw.reverse_charge).toLowerCase()) ? 'N'
      : ['y', 'yes', 'true', '1'].includes(str(raw.reverse_charge).toLowerCase()) ? 'Y' : str(raw.reverse_charge).toUpperCase(),
    ecom_gstin: str(raw.ecom_gstin).toUpperCase(), supply_type: str(raw.supply_type).toUpperCase(),
  };
  if (intakeType === 'purchase') parsed.supplier_gstin = gstin;
  const clientState = b2clStateCode(client.state) || b2clStateCode(String(client.gstin || '').slice(0, 2));
  const posCode = b2clStateCode(parsed.pos);
  const section = intakeType === 'purchase' ? 'purchase' : gstin ? 'b2b'
    : posCode && clientState && posCode !== clientState && Number(parsed.invoice_value || 0) > 100000 ? 'b2cl' : 'b2cs';
  return { parsed, section, date, numeric };
}

function assessIntakeRow(parsed, section, intakeType, client, date, numeric) {
  const clarifications = [];
  const add = (field, issue, severity = 'error', suggestion) => clarifications.push({ field, issue, severity, ...(suggestion ? { suggestion } : {}) });
  const requireField = (field, label, value) => { if (value === undefined || value === null || String(value).trim() === '') add(field, `${label} is required`); };
  const fields = Object.keys(numeric || {});
  for (const field of fields) {
    if (numeric[field].invalid) add(field, `${field.replace(/_/g, ' ')} must be numeric`);
    else if (numeric[field].value !== null && numeric[field].value < 0) add(field, `${field.replace(/_/g, ' ')} cannot be negative`);
  }
  if (date.invalid) add('invoice_date', 'Invoice date could not be parsed');
  if (date.ambiguous) add('invoice_date', 'Ambiguous date interpreted as DD-MM-YYYY', 'warning');
  if (parsed.invoice_date && date.value !== parsed.invoice_date) add('invoice_date', 'Invoice date is invalid');
  if (intakeType === 'purchase') {
    requireField('gstin', 'Supplier GSTIN', parsed.gstin);
    if (parsed.gstin && !/^[0-9A-Z]{15}$/.test(parsed.gstin)) add('gstin', 'Supplier GSTIN must be 15 letters/digits');
    requireField('invoice_no', 'Invoice No', parsed.invoice_no);
    requireField('invoice_date', 'Invoice Date', parsed.invoice_date);
    requireField('taxable_value', 'Taxable Value', parsed.taxable_value);
    if (parsed.invoice_no.length > 50) add('invoice_no', 'Invoice No must be 50 characters or fewer');
    try { parsed.doc_type = reconDocType(parsed.doc_type || 'Invoice'); }
    catch { add('doc_type', 'Document Type must be Invoice, Credit Note or Debit Note'); }
  } else {
    if (!['Y', 'N'].includes(parsed.reverse_charge)) add('reverse_charge', 'Reverse Charge must be Y or N');
    if (parsed.hsn && !/^[0-9A-Z]{4,8}$/.test(parsed.hsn)) add('hsn', 'HSN/SAC must contain 4 to 8 letters or digits');
    if (parsed.uqc && !GSTR1_UQCS.includes(parsed.uqc)) add('uqc', `Unit Quantity Code must be one of: ${GSTR1_UQCS.join(', ')}`);
    if (parsed.ecom_gstin && !/^[0-9A-Z]{15}$/.test(parsed.ecom_gstin)) add('ecom_gstin', 'E-commerce GSTIN must be 15 letters/digits');
    if (section === 'b2b') {
      requireField('gstin', 'Recipient GSTIN', parsed.gstin);
      if (parsed.gstin && !/^(?:0[1-9]|[1-2][0-9]|3[0-8])[0-9A-Z]{13}$/.test(parsed.gstin)) add('gstin', 'Recipient GSTIN format is invalid');
      if (parsed.gstin && String(client.gstin || '').toUpperCase() === parsed.gstin) add('gstin', 'Recipient GSTIN cannot be the supplier GSTIN');
      requireField('invoice_no', 'Invoice No', parsed.invoice_no);
      requireField('invoice_date', 'Invoice Date', parsed.invoice_date);
      requireField('invoice_value', 'Invoice Value', parsed.invoice_value);
      requireField('pos', 'Place of Supply', parsed.pos);
      requireField('taxable_value', 'Taxable Value', parsed.taxable_value);
      requireField('rate', 'Rate', parsed.rate);
      if (parsed.invoice_no.length > 16) add('invoice_no', 'Invoice No must be 16 characters or fewer');
      if (parsed.invoice_no && !/^[A-Za-z0-9/-]+$/.test(parsed.invoice_no)) add('invoice_no', 'Invoice No may contain only letters, digits, / and -');
    } else if (section === 'b2cl') {
      requireField('invoice_no', 'Invoice No', parsed.invoice_no);
      requireField('invoice_date', 'Invoice Date', parsed.invoice_date);
      requireField('invoice_value', 'Invoice Value', parsed.invoice_value);
      requireField('pos', 'Place of Supply', parsed.pos);
      requireField('taxable_value', 'Taxable Value', parsed.taxable_value);
      requireField('rate', 'Rate', parsed.rate);
      if (parsed.invoice_no.length > 16) add('invoice_no', 'Invoice No must be 16 characters or fewer');
      if (parsed.invoice_no && !/^[A-Za-z0-9/-]+$/.test(parsed.invoice_no)) add('invoice_no', 'Invoice No may contain only letters, digits, / and -');
      if (Number(parsed.invoice_value || 0) <= 100000) add('invoice_value', 'B2CL requires an inter-state invoice value greater than ₹1,00,000');
      if (parsed.gstin) add('gstin', 'B2CL invoices must not have a recipient GSTIN');
      if (parsed.reverse_charge === 'Y') add('reverse_charge', 'B2CL invoices must not use reverse charge');
      const stateCode = b2clStateCode(client.state) || b2clStateCode(String(client.gstin || '').slice(0, 2));
      const posCode = b2clStateCode(parsed.pos);
      if (stateCode && posCode && stateCode === posCode) add('pos', 'B2CL requires inter-state supply');
      else if (!stateCode && parsed.pos) add('pos', 'Supplier state is unavailable; confirm the B2CL classification', 'warning');
    } else {
      requireField('pos', 'Place of Supply', parsed.pos);
      requireField('taxable_value', 'Taxable Value', parsed.taxable_value);
      requireField('rate', 'Rate', parsed.rate);
      if (parsed.gstin) add('gstin', 'B2CS rows are for unregistered recipients');
      const supplyType = parsed.supply_type || (parsed.ecom_gstin ? 'E' : 'OE');
      if (!['E', 'OE'].includes(supplyType)) add('supply_type', 'Supply Type must be E or OE');
      if (supplyType === 'E' && !parsed.ecom_gstin) add('ecom_gstin', 'E-commerce GSTIN is required for E-commerce supply');
      if (supplyType === 'OE' && parsed.ecom_gstin) add('ecom_gstin', 'E-commerce GSTIN is not allowed for OE supply');
    }
    if (parsed.rate !== null && (parsed.rate < 0 || parsed.rate > 100)) add('rate', 'Rate must be between 0 and 100');
  }
  for (const field of ['taxable_value', 'rate', 'igst', 'cgst', 'sgst', 'cess', 'invoice_value', 'quantity']) {
    const value = parsed[field];
    if (value !== null && value !== undefined && String(value).split('.')[1]?.length > 2) add(field, 'Value must have no more than two decimal places');
  }
  const taxable = Number(parsed.taxable_value || 0);
  let taxes = Number(parsed.igst || 0) + Number(parsed.cgst || 0) + Number(parsed.sgst || 0);
  if (['igst', 'cgst', 'sgst'].every((field) => parsed[field] === null) && parsed.rate !== null && parsed.reverse_charge !== 'Y')
    taxes = roundTax(taxable * Number(parsed.rate) / 100);
  if (parsed.invoice_value !== null && parsed.taxable_value === null) add('taxable_value', 'Invoice value is present but taxable value is empty', 'warning');
  if (parsed.invoice_value !== null && parsed.taxable_value !== null) {
    const minimum = taxable + taxes + Number(parsed.cess || 0);
    if (Number(parsed.invoice_value) + 0.01 < minimum) add('invoice_value', 'Invoice value is less than taxable value + tax + cess');
    else if (Math.abs(Number(parsed.invoice_value) - minimum) > 1) add('invoice_value', 'Invoice value differs from taxable value + tax + cess by more than ₹1', 'warning');
  }
  const supplierState = b2clStateCode(client.state) || b2clStateCode(String(client.gstin || '').slice(0, 2));
  if (intakeType === 'sales' && !supplierState && parsed.pos && section !== 'b2cl')
    add('pos', 'Supplier state is unavailable; confirm the suggested sales section', 'warning');
  if (parsed.rate === null && parsed.taxable_value > 0 && taxes > 0) {
    const inferred = Math.round(taxes / taxable * 10000) / 100;
    add('rate', `Rate missing; estimated rate is ${inferred}%`, 'warning', String(inferred));
  }
  if (section !== 'purchase' && !parsed.pos) add('pos', 'Place of Supply could not be detected');
  return clarifications;
}

function intakePublicRow(row) {
  const { source_file_path: sourcePath, ...publicRow } = row;
  return { ...publicRow, id: String(row.id), client_id: String(row.client_id), has_source_file: !!sourcePath,
    raw_row: row.raw_row || {}, parsed_data: row.parsed_data || {}, clarifications: row.clarifications || [] };
}

async function intakeRowAccess(req, intakeId) {
  const id = numericIdParam(intakeId);
  const { rows } = await pool.query(
    `SELECT i.*, c.assigned_user, c.state, c.gstin AS client_gstin
       FROM invoice_intake i JOIN clients c ON c.id=i.client_id WHERE i.id=$1`, [id]);
  if (!rows.length) throw httpError(404, 'Intake row not found');
  if (req.user.role !== 'Admin' && rows[0].assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  return rows[0];
}

function safeIntakeSourcePath(row) {
  if (!row?.source_file_path) return null;
  const fullPath = path.resolve(__dirname, row.source_file_path);
  return fullPath.startsWith(INTAKE_UPLOAD_ROOT + path.sep) ? fullPath : null;
}

async function removeIntakeSourceFile(fullPath) {
  if (!fullPath || !fullPath.startsWith(INTAKE_UPLOAD_ROOT + path.sep)) return;
  await fs.promises.unlink(fullPath).catch(() => {});
  let directory = path.dirname(fullPath);
  while (directory.startsWith(INTAKE_UPLOAD_ROOT + path.sep)) {
    try { await fs.promises.rmdir(directory); }
    catch { break; }
    directory = path.dirname(directory);
  }
}

function visionImageMatches(extension, buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return false;
  if (extension === '.png') return buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (extension === '.jpg' || extension === '.jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  return extension === '.webp' && buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
}

function reserveAiVisionUsage(username, limit) {
  const today = new Date().toISOString().slice(0, 10);
  for (const key of aiVisionDailyUsage.keys()) if (!key.endsWith(`:${today}`)) aiVisionDailyUsage.delete(key);
  const key = `${username}:${today}`;
  const used = aiVisionDailyUsage.get(key) || 0;
  if (used >= limit) throw httpError(429, `Daily AI Vision limit reached (${limit} extractions). Try again tomorrow or ask Admin to raise the limit.`, { limit, used });
  aiVisionDailyUsage.set(key, used + 1);
  return { used: used + 1, limit };
}

function intakeB2BData(parsed) {
  return { gstin: parsed.gstin, receiverName: parsed.party_name || '', invoiceNumber: parsed.invoice_no,
    invoiceDate: parsed.invoice_date, invoiceValue: parsed.invoice_value, placeOfSupply: parsed.pos,
    reverseCharge: parsed.reverse_charge || 'N', applicableTaxRate: '', invoiceType: 'Regular B2B',
    ecommerceGstin: parsed.ecom_gstin || '', rate: parsed.rate, taxableValue: parsed.taxable_value,
    cess: parsed.cess || 0, hsn: parsed.hsn || '', uqc: parsed.uqc || '', quantity: parsed.quantity || 0 };
}

function intakeB2CLData(parsed) {
  return { invoice_no: parsed.invoice_no, invoice_date: parsed.invoice_date, invoice_value: parsed.invoice_value,
    pos: parsed.pos, rate: parsed.rate, taxable_value: parsed.taxable_value, cess_amount: parsed.cess || 0,
    ecom_gstin: parsed.ecom_gstin || '', igst: parsed.igst || 0, cgst: 0, sgst: 0,
    hsn: parsed.hsn || '', uqc: parsed.uqc || '', quantity: parsed.quantity || 0 };
}

function intakeB2CSData(parsed) {
  return { supply_type: parsed.supply_type || (parsed.ecom_gstin ? 'E' : 'OE'), pos: parsed.pos,
    rate: parsed.rate, taxable_value: parsed.taxable_value, cess_amount: parsed.cess || 0,
    ecom_gstin: parsed.ecom_gstin || '', hsn: parsed.hsn || '', uqc: parsed.uqc || '', quantity: parsed.quantity || 0 };
}

app.post('/api/intake/:clientId/:period/upload', async (req, res) => {
  const client = await reconClientAccess(req, req.params.clientId);
  const period = reconPeriod(req.params.period);
  const intakeType = str(req.body?.intake_type).toLowerCase();
  if (!['sales', 'purchase'].includes(intakeType)) throw httpError(400, "intake_type must be 'sales' or 'purchase'");
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, 'Provide a non-empty rows array');
  if (rows.length > 5000) throw httpError(400, 'Upload is limited to 5,000 rows per call');
  if (rows.some((row) => !isPlainObject(row))) throw httpError(400, 'Each intake row must be an object');
  const prepared = rows.map((row) => {
    const normalized = normalizeIntakeData(row, intakeType, client);
    return { row, ...normalized, clarifications: assessIntakeRow(normalized.parsed, normalized.section, intakeType, client, normalized.date, normalized.numeric) };
  });
  const duplicateKeys = new Map();
  for (const item of prepared) {
    const p = item.parsed;
    const key = intakeType === 'purchase'
      ? [p.gstin, p.invoice_no, p.doc_type || 'Invoice'].join('|').toUpperCase()
      : item.section === 'b2b' ? [p.gstin, p.invoice_no, p.rate].join('|').toUpperCase()
        : item.section === 'b2cl' ? [p.invoice_no, p.rate].join('|').toUpperCase() : '';
    if (key) duplicateKeys.set(key, (duplicateKeys.get(key) || 0) + 1);
    item.duplicateKey = key;
  }
  const sourceFilename = str(req.body?.source_filename).slice(0, 255) || null;
  const db = await pool.connect();
  const counts = { total: prepared.length, ready: 0, needs_clarification: 0,
    by_section: { b2b: 0, b2cl: 0, b2cs: 0, purchase: 0, reject: 0 } };
  try {
    await db.query('BEGIN');
    for (const item of prepared) {
      if (item.row._duplicate_in_file === true || (item.duplicateKey && duplicateKeys.get(item.duplicateKey) > 1))
        item.clarifications.push({ field: 'invoice_no', issue: 'Duplicate in file for this invoice key', severity: 'error' });
      const status = item.clarifications.some((entry) => entry.severity === 'error') ? 'needs_clarification' : 'ready';
      counts[status]++;
      counts.by_section[item.section]++;
      const rawRow = isPlainObject(item.row._raw_row) ? item.row._raw_row : item.row;
      await db.query(
        `INSERT INTO invoice_intake (client_id, period, intake_type, source_filename, raw_row,
          parsed_data, suggested_section, status, clarifications, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [client.id, period, intakeType, sourceFilename, JSON.stringify(rawRow), JSON.stringify(item.parsed),
          item.section, status, JSON.stringify(item.clarifications), req.user.username]);
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { db.release(); }
  res.json({ ok: true, inserted: prepared.length, summary: counts });
});

app.post('/api/intake/:clientId/:period/vision-extract', visionUpload.single('file'), async (req, res) => {
  let auditContext = null, usage = null, storedFile = null, rowCreated = false;
  try {
    const client = await reconClientAccess(req, req.params.clientId);
    const period = reconPeriod(req.params.period);
    const intakeType = str(req.body?.intake_type).toLowerCase();
    if (!['sales', 'purchase'].includes(intakeType)) throw httpError(400, "intake_type must be 'sales' or 'purchase'");
    if (!req.file) throw httpError(400, 'Choose an invoice photo or convert the first PDF page to an image');

    const originalName = sanitizeUploadFilename(req.body?.source_filename || req.file.originalname);
    const extension = path.extname(req.file.originalname || '').toLowerCase();
    if (extension === '.pdf') throw httpError(400, 'Convert the first PDF page to an image on your device before using AI Vision');
    if (!VISION_EXTENSIONS.has(extension)) throw httpError(400, 'AI Vision accepts PNG, JPG, JPEG, or WebP images only');
    if (!visionImageMatches(extension, req.file.buffer)) throw httpError(400, 'The uploaded file does not match its image type');

    const config = await getAiVisionConfig();
    if (!aiVisionReady(config)) throw httpError(400, 'AI Vision is not configured. Ask Admin to enable it in Settings → AI Vision.');
    usage = reserveAiVisionUsage(req.user.username, config.dailyLimit);
    auditContext = { clientId: String(client.id), period, intake_type: intakeType, provider: config.provider,
      model: config.model, fileName: originalName };

    const mimeType = VISION_MIME_TYPES[extension];
    const extracted = await extractInvoiceFromFile({ buffer: req.file.buffer, mimeType, filename: originalName,
      intakeType, clientState: client.state, config });
    const normalized = normalizeIntakeData(extracted.fields, intakeType, client);
    const clarifications = assessIntakeRow(normalized.parsed, normalized.section, intakeType, client, normalized.date, normalized.numeric);
    for (const note of extracted.notes || []) clarifications.push({ field: 'ai_review', issue: note, severity: 'warning' });
    const status = clarifications.some((entry) => entry.severity === 'error') ? 'needs_clarification' : 'ready';
    const folder = path.join(INTAKE_UPLOAD_ROOT, String(client.id), period);
    await fs.promises.mkdir(folder, { recursive: true });
    const storedName = `vision_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${extension}`;
    storedFile = path.join(folder, storedName);
    await fs.promises.writeFile(storedFile, req.file.buffer, { flag: 'wx' });
    const relativePath = path.relative(__dirname, storedFile);
    const rawRow = { _ai_meta: { provider: extracted.provider, model: extracted.model,
      confidence_notes: extracted.notes || [], extracted_at: new Date().toISOString(), filename: originalName }, ...extracted.fields };
    const { rows } = await pool.query(
      `INSERT INTO invoice_intake (client_id, period, intake_type, source_filename, source_file_path, raw_row,
        parsed_data, suggested_section, status, clarifications, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [client.id, period, intakeType, originalName, relativePath, JSON.stringify(rawRow), JSON.stringify(normalized.parsed),
        normalized.section, status, JSON.stringify(clarifications), req.user.username]);
    rowCreated = true;
    await auditWrite(req.user.id, req.user.username, 'AI_VISION_EXTRACT', { ...auditContext, status, intakeId: String(rows[0].id) });
    res.status(201).json({ ok: true, row: intakePublicRow(rows[0]),
      meta: { provider: extracted.provider, model: extracted.model, confidence_notes: extracted.notes || [] } });
  } catch (error) {
    if (auditContext) {
      const state = error.code === 'AI_JSON_PARSE' ? 'parse_error' : error.code === 'AI_PROVIDER_ERROR' ? 'provider_error' : 'failed';
      await auditWrite(req.user?.id, req.user?.username, 'AI_VISION_EXTRACT', { ...auditContext, status: state }).catch(() => {});
    }
    if (storedFile && !rowCreated) await removeIntakeSourceFile(storedFile);
    const status = error.code === 'AI_JSON_PARSE' ? 422 : error.code === 'AI_PROVIDER_ERROR' ? 502
      : error.status || (error.code === 'AI_CONFIG_ERROR' || error.code === 'AI_INPUT_ERROR' ? 400 : 500);
    const message = error.code === 'AI_JSON_PARSE'
      ? 'Could not read invoice fields from this image — try a clearer photo or enter manually.'
      : status >= 500 && !error.code ? 'Server error' : error.message;
    res.status(status).json({ error: message, ...(error.body || {}) });
  }
});

app.get('/api/intake/:id/source', async (req, res) => {
  const row = await intakeRowAccess(req, req.params.id);
  const fullPath = safeIntakeSourcePath(row);
  if (!fullPath || !fs.existsSync(fullPath)) throw httpError(404, 'Intake source image not found');
  const extension = path.extname(fullPath).toLowerCase();
  res.type(VISION_MIME_TYPES[extension] || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${sanitizeUploadFilename(row.source_filename || 'invoice-image')}"`);
  res.sendFile(fullPath);
});

app.get('/api/intake/:clientId/:period', async (req, res) => {
  const client = await reconClientAccess(req, req.params.clientId);
  const period = reconPeriod(req.params.period);
  const filters = [client.id, period];
  let where = 'client_id=$1 AND period=$2';
  if (req.query.intake_type) {
    const type = str(req.query.intake_type).toLowerCase();
    if (!['sales', 'purchase'].includes(type)) throw httpError(400, 'Unknown intake_type');
    filters.push(type); where += ` AND intake_type=$${filters.length}`;
  }
  if (req.query.status) {
    const status = str(req.query.status).toLowerCase();
    if (!INTAKE_STATUSES.includes(status)) throw httpError(400, 'Unknown intake status');
    filters.push(status); where += ` AND status=$${filters.length}`;
  }
  const { rows } = await pool.query(`SELECT * FROM invoice_intake WHERE ${where} ORDER BY id`, filters);
  res.json({ rows: rows.map(intakePublicRow) });
});

app.put('/api/intake/:id', async (req, res) => {
  const current = await intakeRowAccess(req, req.params.id);
  const body = req.body || {};
  if (current.status === 'imported') throw httpError(409, 'Imported intake rows cannot be changed');
  const client = { state: current.state, gstin: current.client_gstin };
  let parsed = current.parsed_data || {};
  let section = current.suggested_section;
  let clarifications = current.clarifications || [];
  let status = current.status;
  const explicitRejected = str(body.status).toLowerCase() === 'rejected';
  if (body.parsed_data !== undefined) {
    if (!isPlainObject(body.parsed_data)) throw httpError(400, 'parsed_data must be an object');
    const normalized = normalizeIntakeData(body.parsed_data, current.intake_type, client);
    parsed = normalized.parsed;
    section = normalized.section;
    clarifications = assessIntakeRow(parsed, section, current.intake_type, client, normalized.date, normalized.numeric);
  }
  if (body.suggested_section !== undefined) {
    const value = str(body.suggested_section).toLowerCase();
    if (!INTAKE_SECTIONS.includes(value) || (current.intake_type === 'purchase' && value !== 'purchase') ||
        (current.intake_type === 'sales' && value === 'purchase')) throw httpError(400, 'Invalid suggested_section');
    section = value;
  }
  if (section === 'reject') status = 'rejected';
  if (body.status !== undefined) {
    const requested = str(body.status).toLowerCase();
    if (!INTAKE_STATUSES.includes(requested)) throw httpError(400, 'Invalid intake status');
    if (requested === 'imported') throw httpError(400, 'Rows can only be marked imported by Apply');
    status = explicitRejected ? 'rejected' : clarifications.some((entry) => entry.severity === 'error') ? 'needs_clarification' : requested === 'needs_clarification' ? requested : 'ready';
  } else if (body.parsed_data !== undefined) status = explicitRejected ? 'rejected' : clarifications.some((entry) => entry.severity === 'error') ? 'needs_clarification' : 'ready';
  if (explicitRejected) status = 'rejected';
  const { rows } = await pool.query(
    `UPDATE invoice_intake SET parsed_data=$1, suggested_section=$2, status=$3,
       clarifications=$4, updated_at=now() WHERE id=$5 RETURNING *`,
    [JSON.stringify(parsed), section, status, JSON.stringify(clarifications), current.id]);
  res.json(intakePublicRow(rows[0]));
});

app.delete('/api/intake/:id', async (req, res) => {
  const current = await intakeRowAccess(req, req.params.id);
  if (current.status === 'imported') throw httpError(409, 'Imported intake rows cannot be deleted');
  const sourcePath = safeIntakeSourcePath(current);
  await pool.query('DELETE FROM invoice_intake WHERE id=$1', [current.id]);
  if (sourcePath) await removeIntakeSourceFile(sourcePath);
  res.json({ ok: true });
});

app.post('/api/intake/:clientId/:period/apply', async (req, res) => {
  const client = await reconClientAccess(req, req.params.clientId);
  const period = reconPeriod(req.params.period);
  const intakeType = str(req.body?.intake_type).toLowerCase();
  if (!['sales', 'purchase'].includes(intakeType)) throw httpError(400, "intake_type must be 'sales' or 'purchase'");
  const mode = str(req.body?.mode || 'append').toLowerCase();
  if (!['append', 'replace'].includes(mode)) throw httpError(400, "mode must be 'append' or 'replace'");
  const { rows: intakeRows } = await pool.query(
    `SELECT * FROM invoice_intake WHERE client_id=$1 AND period=$2 AND intake_type=$3
       AND status IN ('ready','needs_clarification') ORDER BY id`, [client.id, period, intakeType]);
  if (!intakeRows.length) throw httpError(400, 'No ready intake rows to apply');
  const blocked = intakeRows.flatMap((row) => (row.clarifications || [])
    .filter((entry) => entry.severity === 'error').map((entry) => ({ id: String(row.id), invoice_no: row.parsed_data?.invoice_no || '', ...entry })));
  if (blocked.length) throw httpError(400, 'Fix clarifications before applying', { clarifications: blocked.slice(0, 10) });

  if (intakeType === 'purchase') {
    const db = await pool.connect();
    const imported = { b2b: 0, b2cl: 0, b2cs: 0, purchase: 0, skipped_dup: 0 };
    const skipped = [];
    try {
      await db.query('BEGIN');
      if (mode === 'replace') await db.query('DELETE FROM purchase_register_entries WHERE client_id=$1 AND period=$2', [client.id, period]);
      const existing = mode === 'replace' ? [] : (await db.query(
        'SELECT id, supplier_gstin, invoice_no, doc_type FROM purchase_register_entries WHERE client_id=$1 AND period=$2', [client.id, period])).rows;
      const keys = new Map(existing.map((entry) => [[str(entry.supplier_gstin).toUpperCase(), str(entry.invoice_no).toUpperCase(), entry.doc_type || 'Invoice'].join('|'), entry.id]));
      for (const row of intakeRows) {
        const p = row.parsed_data || {};
        const entry = normalizePurchaseEntry({ supplier_gstin: p.gstin || p.supplier_gstin, supplier_name: p.party_name,
          invoice_no: p.invoice_no, invoice_date: p.invoice_date, doc_type: p.doc_type || 'Invoice',
          taxable_value: p.taxable_value, igst: p.igst, cgst: p.cgst, sgst: p.sgst, cess: p.cess,
          itc_eligible: p.itc_eligible });
        const key = [str(entry.supplier_gstin).toUpperCase(), entry.invoice_no.toUpperCase(), entry.doc_type].join('|');
        let refId = keys.get(key) || null;
        if (refId && mode === 'append') {
          imported.skipped_dup++;
          skipped.push({ id: String(row.id), invoice_no: entry.invoice_no, reason: 'Duplicate supplier GSTIN + invoice + document type' });
        } else {
          const result = await db.query(
            `INSERT INTO purchase_register_entries (client_id, period, supplier_gstin, supplier_name, invoice_no,
              invoice_date, doc_type, taxable_value, igst, cgst, sgst, cess, itc_eligible, notes)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
            [client.id, period, entry.supplier_gstin, entry.supplier_name, entry.invoice_no, entry.invoice_date,
              entry.doc_type, entry.taxable_value, entry.igst, entry.cgst, entry.sgst, entry.cess, entry.itc_eligible, entry.notes]);
          refId = result.rows[0].id;
          keys.set(key, refId);
          imported.purchase++;
        }
        await db.query("UPDATE invoice_intake SET status='imported', imported_ref_id=$1, updated_at=now() WHERE id=$2", [refId, row.id]);
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
    const warnings = intakeRows.flatMap((row) => (row.clarifications || []).filter((entry) => entry.severity === 'warning')
      .map((entry) => `Invoice ${row.parsed_data?.invoice_no || row.id}: ${entry.issue}`)).slice(0, 50);
    return res.json({ ok: true, imported, skipped, warnings });
  }

  const filingId = numericIdParam(req.body?.filing_id);
  const filing = await invoiceAccess(req, filingId);
  if (Number(filing.client_id) !== Number(client.id) || filing.period !== period)
    throw httpError(400, 'The selected GSTR-1 filing must match this client and period');
  const db = await pool.connect();
  const imported = { b2b: 0, b2cl: 0, b2cs: 0, purchase: 0, skipped_dup: 0 };
  const skipped = [];
  try {
    await db.query('BEGIN');
    const existingRows = (await db.query('SELECT id, section, data FROM gstr1_entries WHERE filing_id=$1 AND section IN (\'b2b\',\'b2cl\',\'b2cs\')', [filingId])).rows;
    const b2bKeys = new Map(), b2clKeys = new Map(), b2csKeys = new Map();
    for (const entry of existingRows) {
      const data = entry.data || {};
      if (entry.section === 'b2b') b2bKeys.set([String(data.gstin || '').toUpperCase(), String(data.invoiceNumber || '').toUpperCase(), Number(data.rate)].join('|'), entry.id);
      else if (entry.section === 'b2cl') b2clKeys.set([String(data.invoice_no || '').toUpperCase(), Number(data.rate)].join('|'), entry.id);
      else b2csKeys.set([b2clStateCode(data.pos), Number(data.rate), data.supply_type || 'OE', String(data.ecom_gstin || '').toUpperCase()].join('|'), entry);
    }
    const b2csGroups = new Map();
    for (const row of intakeRows) {
      const p = row.parsed_data || {};
      const section = row.suggested_section;
      if (section === 'b2cs') {
        const data = intakeB2CSData(p);
        const key = [b2clStateCode(data.pos), Number(data.rate), data.supply_type, data.ecom_gstin.toUpperCase()].join('|');
        if (!b2csGroups.has(key)) b2csGroups.set(key, { data, rows: [] });
        const group = b2csGroups.get(key);
        group.rows.push(row);
        for (const field of ['taxable_value', 'cess_amount', 'quantity']) group.data[field] = Number(group.data[field] || 0) + Number(data[field] || 0);
      }
    }
    for (const row of intakeRows) {
      const p = row.parsed_data || {};
      const section = row.suggested_section;
      if (section === 'b2b') {
        const key = [String(p.gstin || '').toUpperCase(), String(p.invoice_no || '').toUpperCase(), Number(p.rate)].join('|');
        if (b2bKeys.has(key)) {
          imported.skipped_dup++; skipped.push({ id: String(row.id), invoice_no: p.invoice_no, reason: 'Duplicate GSTIN + invoice + rate' });
          await db.query("UPDATE invoice_intake SET status='imported', imported_ref_id=$1, updated_at=now() WHERE id=$2", [b2bKeys.get(key), row.id]);
          continue;
        }
        const validated = await validateB2BEntry(intakeB2BData(p), filingId);
        const result = await db.query("INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,'b2b',$2) RETURNING id", [filingId, JSON.stringify(validated)]);
        b2bKeys.set(key, result.rows[0].id); imported.b2b++;
        await db.query("UPDATE invoice_intake SET status='imported', imported_ref_id=$1, updated_at=now() WHERE id=$2", [result.rows[0].id, row.id]);
      } else if (section === 'b2cl') {
        const key = [String(p.invoice_no || '').toUpperCase(), Number(p.rate)].join('|');
        if (b2clKeys.has(key)) {
          imported.skipped_dup++; skipped.push({ id: String(row.id), invoice_no: p.invoice_no, reason: 'Duplicate invoice + rate' });
          await db.query("UPDATE invoice_intake SET status='imported', imported_ref_id=$1, updated_at=now() WHERE id=$2", [b2clKeys.get(key), row.id]);
          continue;
        }
        const validated = await validateB2CLEntry(intakeB2CLData(p), filingId);
        const result = await db.query("INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,'b2cl',$2) RETURNING id", [filingId, JSON.stringify(validated)]);
        b2clKeys.set(key, result.rows[0].id); imported.b2cl++;
        await db.query("UPDATE invoice_intake SET status='imported', imported_ref_id=$1, updated_at=now() WHERE id=$2", [result.rows[0].id, row.id]);
      }
    }
    for (const [key, group] of b2csGroups) {
      const existing = b2csKeys.get(key);
      let data = group.data;
      if (existing && mode === 'append') {
        const old = existing.data || {};
        for (const field of ['taxable_value', 'cess_amount', 'quantity']) data[field] = Number(old[field] || 0) + Number(data[field] || 0);
      }
      const validated = await validateB2CSEntry(data, filingId, existing?.id || null);
      let refId;
      if (existing) {
        const result = await db.query('UPDATE gstr1_entries SET data=$1, updated_at=now() WHERE id=$2 RETURNING id', [JSON.stringify(validated), existing.id]);
        refId = result.rows[0].id;
      } else {
        const result = await db.query("INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,'b2cs',$2) RETURNING id", [filingId, JSON.stringify(validated)]);
        refId = result.rows[0].id;
      }
      b2csKeys.set(key, { id: refId, data: validated });
      imported.b2cs++;
      for (const row of group.rows) await db.query("UPDATE invoice_intake SET status='imported', imported_ref_id=$1, updated_at=now() WHERE id=$2", [refId, row.id]);
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { db.release(); }
  const warnings = intakeRows.flatMap((row) => (row.clarifications || []).filter((entry) => entry.severity === 'warning')
    .map((entry) => `Invoice ${row.parsed_data?.invoice_no || row.id}: ${entry.issue}`)).slice(0, 50);
  res.json({ ok: true, imported, skipped, warnings, filing_id: String(filingId) });
});

app.post('/api/intake/:clientId/:period/quick-import', async (req, res) => {
  const client = await reconClientAccess(req, req.params.clientId);
  const period = reconPeriod(req.params.period);
  const intakeType = str(req.body?.intake_type).toLowerCase();
  if (!['sales', 'purchase'].includes(intakeType)) throw httpError(400, "intake_type must be 'sales' or 'purchase'");
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, 'Provide a non-empty rows array');
  if (rows.length > 5000) throw httpError(400, 'Quick import is limited to 5,000 rows per call');
  if (rows.some((row) => !isPlainObject(row))) throw httpError(400, 'Each intake row must be an object');
  const sourceFilename = str(req.body?.source_filename).slice(0, 255) || null;
  const filingId = intakeType === 'sales' ? numericIdParam(req.body?.filing_id) : null;
  if (intakeType === 'sales') {
    const filing = await invoiceAccess(req, filingId);
    if (Number(filing.client_id) !== Number(client.id) || filing.period !== period)
      throw httpError(400, 'The selected GSTR-1 filing must match this client and period');
  }

  const prepared = rows.map((row, index) => {
    const normalized = normalizeIntakeData(row, intakeType, client);
    const clarifications = assessIntakeRow(normalized.parsed, normalized.section, intakeType, client, normalized.date, normalized.numeric);
    return { row, index: index + 1, ...normalized, clarifications, validated: null, purchaseEntry: null, intakeId: null };
  });
  const duplicateKeys = new Map();
  for (const item of prepared) {
    const p = item.parsed;
    const key = intakeType === 'purchase'
      ? [p.gstin, p.invoice_no, p.doc_type || 'Invoice'].join('|').toUpperCase()
      : item.section === 'b2b' ? [p.gstin, p.invoice_no, p.rate].join('|').toUpperCase()
        : item.section === 'b2cl' ? [p.invoice_no, p.rate].join('|').toUpperCase() : '';
    item.duplicateKey = key;
    if (key) duplicateKeys.set(key, (duplicateKeys.get(key) || 0) + 1);
  }
  const existingKeys = new Map();
  if (intakeType === 'purchase') {
    const existing = (await pool.query(`SELECT id, supplier_gstin, invoice_no, doc_type FROM purchase_register_entries
      WHERE client_id=$1 AND period=$2`, [client.id, period])).rows;
    for (const entry of existing) existingKeys.set([str(entry.supplier_gstin).toUpperCase(), str(entry.invoice_no).toUpperCase(), entry.doc_type || 'Invoice'].join('|'), entry.id);
  } else {
    const existing = (await pool.query(`SELECT id, section, data FROM gstr1_entries WHERE filing_id=$1
      AND section IN ('b2b','b2cl','b2cs')`, [filingId])).rows;
    for (const entry of existing) {
      const data = entry.data || {};
      const key = entry.section === 'b2b' ? [String(data.gstin || '').toUpperCase(), String(data.invoiceNumber || '').toUpperCase(), Number(data.rate)].join('|')
        : entry.section === 'b2cl' ? [String(data.invoice_no || '').toUpperCase(), Number(data.rate)].join('|')
          : [b2clStateCode(data.pos), Number(data.rate), data.supply_type || 'OE', String(data.ecom_gstin || '').toUpperCase()].join('|');
      existingKeys.set(`${entry.section}|${key}`, entry);
    }
  }
  for (const item of prepared) {
    const p = item.parsed;
    if (item.row._duplicate_in_file === true || (item.duplicateKey && duplicateKeys.get(item.duplicateKey) > 1))
      item.clarifications.push({ field: 'invoice_no', issue: 'Duplicate invoice in this file', severity: 'error' });
    if (item.row._intake_id !== undefined) {
      const current = await intakeRowAccess(req, item.row._intake_id);
      if (Number(current.client_id) !== Number(client.id) || current.period !== period || current.intake_type !== intakeType)
        throw httpError(400, 'An intake row does not match this client, period and intake type');
      if (current.status === 'imported') throw httpError(409, 'An already imported intake row cannot be imported again');
      item.intakeId = Number(current.id);
      item.rawRow = isPlainObject(item.row._raw_row) ? item.row._raw_row : current.raw_row || item.row;
      item.sourceFilename = current.source_filename || sourceFilename;
    } else {
      item.rawRow = isPlainObject(item.row._raw_row) ? item.row._raw_row : item.row;
      item.sourceFilename = sourceFilename;
    }
    const existingKey = intakeType === 'purchase' ? item.duplicateKey
      : `${item.section}|${item.duplicateKey || [b2clStateCode(item.parsed.pos), Number(item.parsed.rate), item.parsed.supply_type || 'OE', String(item.parsed.ecom_gstin || '').toUpperCase()].join('|')}`;
    item.existingDuplicate = existingKeys.get(existingKey) || null;
    if (item.clarifications.some((entry) => entry.severity === 'error')) continue;
    try {
      if (intakeType === 'purchase') {
        item.purchaseEntry = normalizePurchaseEntry({ supplier_gstin: p.gstin, supplier_name: p.party_name,
          invoice_no: p.invoice_no, invoice_date: p.invoice_date, doc_type: p.doc_type || 'Invoice',
          taxable_value: p.taxable_value, igst: p.igst, cgst: p.cgst, sgst: p.sgst, cess: p.cess,
          itc_eligible: p.itc_eligible });
        if (item.existingDuplicate) continue;
      } else if (item.section === 'b2b') {
        if (!item.existingDuplicate) item.validated = await validateB2BEntry(intakeB2BData(p), filingId);
      } else if (item.section === 'b2cl') {
        if (!item.existingDuplicate) item.validated = await validateB2CLEntry(intakeB2CLData(p), filingId);
      } else item.validated = await validateB2CSEntry(intakeB2CSData(p), filingId, item.existingDuplicate?.id || null);
    } catch (error) {
      item.clarifications.push({ field: 'invoice', issue: error.message || 'Invoice validation failed', severity: 'error' });
    }
  }

  const counts = { b2b: 0, b2cl: 0, b2cs: 0, purchase: 0, skipped_dup: 0 };
  const importedRows = [];
  const errors = [];
  const skipped = [];
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const valid = prepared.filter((item) => !item.clarifications.some((entry) => entry.severity === 'error'));
    const persist = async (item, status, refId = null) => {
      if (item.intakeId) {
        await db.query(`UPDATE invoice_intake SET raw_row=$1, parsed_data=$2, suggested_section=$3,
          status=$4, clarifications=$5, imported_ref_id=$6, updated_at=now() WHERE id=$7`,
        [JSON.stringify(item.rawRow || {}), JSON.stringify(item.parsed), item.section, status,
          JSON.stringify(item.clarifications), refId, item.intakeId]);
        return item.intakeId;
      }
      const result = await db.query(`INSERT INTO invoice_intake (client_id, period, intake_type, source_filename, raw_row,
        parsed_data, suggested_section, status, clarifications, imported_ref_id, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [client.id, period, intakeType, item.sourceFilename, JSON.stringify(item.rawRow || {}), JSON.stringify(item.parsed),
        item.section, status, JSON.stringify(item.clarifications), refId, req.user.username]);
      item.intakeId = Number(result.rows[0].id);
      return item.intakeId;
    };

    for (const item of prepared.filter((entry) => entry.clarifications.some((issue) => issue.severity === 'error'))) {
      await persist(item, 'needs_clarification');
      errors.push({ rowIndex: item.index, intakeId: String(item.intakeId), invoice_no: item.parsed.invoice_no || '', clarifications: item.clarifications });
    }

    if (intakeType === 'purchase') {
      const existing = (await db.query(`SELECT id, supplier_gstin, invoice_no, doc_type FROM purchase_register_entries
        WHERE client_id=$1 AND period=$2`, [client.id, period])).rows;
      const keys = new Map(existing.map((entry) => [[str(entry.supplier_gstin).toUpperCase(), str(entry.invoice_no).toUpperCase(), entry.doc_type || 'Invoice'].join('|'), entry.id]));
      for (const item of valid) {
        const entry = item.purchaseEntry;
        const key = [str(entry.supplier_gstin).toUpperCase(), entry.invoice_no.toUpperCase(), entry.doc_type].join('|');
        const prior = keys.get(key);
        if (prior) {
          counts.skipped_dup++;
          skipped.push({ rowIndex: item.index, invoice_no: entry.invoice_no, reason: 'Duplicate supplier GSTIN + invoice + document type' });
          await persist(item, 'imported', prior);
          continue;
        }
        const result = await db.query(`INSERT INTO purchase_register_entries (client_id, period, supplier_gstin, supplier_name, invoice_no,
          invoice_date, doc_type, taxable_value, igst, cgst, sgst, cess, itc_eligible, notes)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [client.id, period, entry.supplier_gstin, entry.supplier_name, entry.invoice_no, entry.invoice_date,
          entry.doc_type, entry.taxable_value, entry.igst, entry.cgst, entry.sgst, entry.cess, entry.itc_eligible, entry.notes]);
        const refId = result.rows[0].id;
        keys.set(key, refId); counts.purchase++;
        await persist(item, 'imported', refId);
        importedRows.push({ invoice_no: entry.invoice_no, invoice_date: entry.invoice_date, party_name: entry.supplier_name || '', taxable_value: entry.taxable_value });
      }
    } else {
      const current = (await db.query(`SELECT id, section, data FROM gstr1_entries
        WHERE filing_id=$1 AND section IN ('b2b','b2cl','b2cs')`, [filingId])).rows;
      const b2bKeys = new Map(), b2clKeys = new Map(), b2csKeys = new Map();
      for (const entry of current) {
        const data = entry.data || {};
        if (entry.section === 'b2b') b2bKeys.set([String(data.gstin || '').toUpperCase(), String(data.invoiceNumber || '').toUpperCase(), Number(data.rate)].join('|'), entry.id);
        else if (entry.section === 'b2cl') b2clKeys.set([String(data.invoice_no || '').toUpperCase(), Number(data.rate)].join('|'), entry.id);
        else b2csKeys.set([b2clStateCode(data.pos), Number(data.rate), data.supply_type || 'OE', String(data.ecom_gstin || '').toUpperCase()].join('|'), entry);
      }
      const b2csGroups = new Map();
      for (const item of valid) {
        const p = item.parsed;
        if (item.section === 'b2b') {
          const key = [String(p.gstin).toUpperCase(), String(p.invoice_no).toUpperCase(), Number(p.rate)].join('|');
          if (b2bKeys.has(key)) {
            counts.skipped_dup++; skipped.push({ rowIndex: item.index, invoice_no: p.invoice_no, reason: 'Duplicate GSTIN + invoice + rate' });
            await persist(item, 'imported', b2bKeys.get(key)); continue;
          }
          const result = await db.query(`INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,'b2b',$2) RETURNING id`, [filingId, JSON.stringify(item.validated)]);
          b2bKeys.set(key, result.rows[0].id); counts.b2b++;
          await persist(item, 'imported', result.rows[0].id);
          importedRows.push({ invoice_no: p.invoice_no, invoice_date: p.invoice_date, party_name: p.party_name, taxable_value: p.taxable_value });
        } else if (item.section === 'b2cl') {
          const key = [String(p.invoice_no).toUpperCase(), Number(p.rate)].join('|');
          if (b2clKeys.has(key)) {
            counts.skipped_dup++; skipped.push({ rowIndex: item.index, invoice_no: p.invoice_no, reason: 'Duplicate invoice + rate' });
            await persist(item, 'imported', b2clKeys.get(key)); continue;
          }
          const result = await db.query(`INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,'b2cl',$2) RETURNING id`, [filingId, JSON.stringify(item.validated)]);
          b2clKeys.set(key, result.rows[0].id); counts.b2cl++;
          await persist(item, 'imported', result.rows[0].id);
          importedRows.push({ invoice_no: p.invoice_no, invoice_date: p.invoice_date, party_name: p.party_name, taxable_value: p.taxable_value });
        } else {
          const data = item.validated;
          const key = [b2clStateCode(data.pos), Number(data.rate), data.supply_type || 'OE', String(data.ecom_gstin || '').toUpperCase()].join('|');
          if (!b2csGroups.has(key)) b2csGroups.set(key, { data: { ...data }, rows: [] });
          const group = b2csGroups.get(key); group.rows.push(item);
          for (const field of ['taxable_value', 'cess_amount', 'quantity']) group.data[field] = Number(group.data[field] || 0) + Number(data[field] || 0);
        }
      }
      for (const [key, group] of b2csGroups) {
        const existing = b2csKeys.get(key); let data = group.data;
        if (existing) for (const field of ['taxable_value', 'cess_amount', 'quantity']) data[field] = Number(existing.data?.[field] || 0) + Number(data[field] || 0);
        const validated = await validateB2CSEntry(data, filingId, existing?.id || null);
        let refId;
        if (existing) {
          const result = await db.query('UPDATE gstr1_entries SET data=$1, updated_at=now() WHERE id=$2 RETURNING id', [JSON.stringify(validated), existing.id]);
          refId = result.rows[0].id;
        } else {
          const result = await db.query(`INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,'b2cs',$2) RETURNING id`, [filingId, JSON.stringify(validated)]);
          refId = result.rows[0].id;
        }
        b2csKeys.set(key, { id: refId, data: validated }); counts.b2cs++;
        for (const item of group.rows) await persist(item, 'imported', refId);
      }
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { db.release(); }
  res.json({ ok: true, imported: counts, failed: errors.length, errors, skipped, rows: importedRows,
    ...(filingId ? { filing_id: String(filingId) } : {}) });
});

/* ---------- gstr1 entries (JSONB, one row per section item) ---------- */
/* The same filing lock applies: writes go through invoiceAccess(), so a User
   can only change an assigned, not-yet-Filed return and an Admin must present
   the Supreme Code. */
app.get('/api/filings/:id/gstr1-entries', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  await gstr1ReadAccess(req, filingId);
  const section = str(req.query.section).toLowerCase();
  const params = [filingId];
  let extra = '';
  if (section) {
    if (!GSTR1_SECTION_KEYS.includes(section)) throw httpError(400, 'Unknown GSTR-1 section');
    params.push(section);
    extra = ' AND section=$2';
  }
  const { rows } = await pool.query(
    `SELECT id, filing_id, section, data, updated_at FROM gstr1_entries
      WHERE filing_id=$1${extra} ORDER BY id`, params);
  res.json(rows.map(mapGstr1Entry));
});

function gstr1JsonWarnings(entriesBySection) {
  const sections = Object.keys(entriesBySection);
  const warnings = [];
  if (sections.some((section) => ['eco', 'ecoa'].includes(section)))
    warnings.push('E-Commerce details are best-effort; review supply classification and operator values in the portal JSON.');
  if (sections.some((section) => ['b2ba', 'b2cla', 'b2csa', 'cdra', 'cdnura', 'expa', 'ata', 'atadja', 'ecoa'].includes(section)))
    warnings.push('Amendment data is best-effort; verify original-period references and classifications before upload.');
  if ([...(entriesBySection.cdnr || []), ...(entriesBySection.cdnur || [])]
    .some((entry) => (entry.data || {}).note_type === 'R'))
    warnings.push('Refund Voucher (note type R) is included; verify its portal classification before upload.');
  return warnings;
}

async function generateGstr1Json(req, res) {
  const filingId = numericIdParam(req.params.id);
  const filing = await gstr1ReadAccess(req, filingId);
  const [{ rows: clientRows }, { rows: entries }] = await Promise.all([
    pool.query(
      `SELECT f.period, c.name, c.gstin, c.state
         FROM filings f JOIN clients c ON c.id=f.client_id
        WHERE f.id=$1`, [filingId]),
    pool.query('SELECT id, section, data FROM gstr1_entries WHERE filing_id=$1 ORDER BY section, id', [filingId]),
  ]);
  const client = clientRows[0];
  const validation = await validateGstr1Filing(filingId, filing, entries);
  const errors = [...validation.errors];
  const outwardSections = ['b2b', 'b2cl', 'b2cs', 'cdnr', 'cdnur', 'exp', 'at', 'atadj', 'exemp', 'eco',
    'b2ba', 'b2cla', 'b2csa', 'cdra', 'cdnura', 'expa', 'ata', 'atadja', 'ecoa'];
  const hasOutwardEntries = entries.some((entry) => outwardSections.includes(entry.section));
  if (hasOutwardEntries && !/^(?:0[1-9]|[1-2][0-9]|3[0-8])[0-9A-Z]{13}$/.test(String(client.gstin || '').trim().toUpperCase())) {
    errors.push({ section: 'filing', message: 'Client GSTIN is required/invalid for GSTR-1 JSON generation' });
  }
  try { fpFromPeriod(filing.period); }
  catch { errors.push({ section: 'filing', message: 'Filing period must be a valid YYYY-MM month' }); }

  const needsSupplierState = entries.some((entry) =>
    ['b2b', 'b2cl', 'b2cs', 'cdnr', 'cdnur', 'exp', 'at', 'atadj', 'b2ba', 'b2cla', 'b2csa',
      'cdra', 'cdnura', 'expa', 'ata', 'atadja'].includes(entry.section));
  if (needsSupplierState) {
    try { supplierStateCode(client); }
    catch (error) { errors.push({ section: 'filing', message: error.message }); }
  }

  if (errors.length) {
    const sections = new Map(validation.bySection.map((section) => [section.section, section]));
    sections.set('filing', { section: 'filing', label: 'Filing', entryCount: 0,
      errorCount: errors.filter((error) => error.section === 'filing').length, warningCount: 0 });
    return res.status(422).json({
      ok: false,
      errors,
      warnings: validation.warnings,
      crossSectionWarnings: validation.crossSectionWarnings,
      bySection: [...sections.values()].sort((a, b) => a.section.localeCompare(b.section)),
      summary: { ...validation.summary, totalErrors: errors.length },
      message: 'Fix validation errors before generating GSTR-1 JSON',
    });
  }

  const entriesBySection = {};
  for (const entry of entries) {
    if (!entriesBySection[entry.section]) entriesBySection[entry.section] = [];
    entriesBySection[entry.section].push(entry);
  }
  try {
    const json = buildGstr1Json(filing, client, entriesBySection);
    const clientFileName = String(client.name || 'Client').trim()
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, '_').replace(/_+/g, '_')
      .replace(/^[._]+|[._]+$/g, '') || 'Client';
    res.json({ ok: true, filename: `GSTR1_${clientFileName}_${filing.period}.json`, json,
      warnings: [...validation.warnings.map((warning) => warning.message), ...validation.crossSectionWarnings,
        ...gstr1JsonWarnings(entriesBySection)] });
  } catch (error) {
    res.status(422).json({
      ok: false,
      errors: [{ section: 'filing', message: error.message || 'Unable to build GSTR-1 JSON' }],
      warnings: validation.warnings,
      crossSectionWarnings: validation.crossSectionWarnings,
      bySection: [...validation.bySection, { section: 'filing', label: 'Filing', entryCount: 0, errorCount: 1, warningCount: 0 }],
      summary: { ...validation.summary, totalErrors: 1 },
      message: 'Fix validation errors before generating GSTR-1 JSON',
    });
  }
}
app.post('/api/filings/:id/gstr1/generate-json', generateGstr1Json);
app.get('/api/filings/:id/gstr1-json', generateGstr1Json);

const GSTR1_SUMMARY_LABELS = {
  b2b: 'B2B', b2cl: 'B2C Large', b2cs: 'B2C Small', cdnr: 'Registered Notes', cdnur: 'Unregistered Notes',
  exp: 'Exports', at: 'Advances', atadj: 'Advance Adjustments', exemp: 'Nil / Exempt / Non-GST', eco: 'E-Commerce',
  b2ba: 'B2B Amendments', b2cla: 'B2C Large Amendments', b2csa: 'B2C Small Amendments', cdra: 'Registered Note Amendments',
  cdnura: 'Unregistered Note Amendments', expa: 'Export Amendments', ata: 'Advance Amendments',
  atadja: 'Advance Adjustment Amendments', ecoa: 'E-Commerce Amendments', hsn: 'HSN Summary', docs: 'Documents Issued',
};
const GSTR1_SUMMARY_SECTIONS = Object.keys(GSTR1_SUMMARY_LABELS);
function gstr1SummaryAmount(data, ...keys) {
  for (const key of keys) {
    const value = Number(data && data[key]);
    if (data && data[key] !== undefined && data[key] !== null && data[key] !== '' && Number.isFinite(value)) return value;
  }
  return 0;
}
app.get('/api/filings/:id/gstr1/summary', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  await gstr1ReadAccess(req, filingId);
  const { rows } = await pool.query(
    'SELECT section, data FROM gstr1_entries WHERE filing_id=$1 ORDER BY section, id', [filingId]);
  const bySection = new Map(GSTR1_SUMMARY_SECTIONS.map((section) => [section, []]));
  for (const entry of rows) if (bySection.has(entry.section)) bySection.get(entry.section).push(entry.data || {});
  const sections = GSTR1_SUMMARY_SECTIONS.filter((section) => bySection.get(section).length).map((section) => {
    const entries = bySection.get(section);
    const totals = entries.reduce((sum, data) => {
      const taxable = section === 'b2b' ? gstr1SummaryAmount(data, 'taxableValue', 'taxable_value')
        : section === 'eco' || section === 'ecoa' ? gstr1SummaryAmount(data, 'net_value')
          : section === 'exemp' ? gstr1SummaryAmount(data, 'nil_rated') + gstr1SummaryAmount(data, 'exempted') + gstr1SummaryAmount(data, 'non_gst')
            : gstr1SummaryAmount(data, 'taxable_value');
      sum.taxableValue += taxable;
      sum.igst += gstr1SummaryAmount(data, 'igst');
      sum.cgst += gstr1SummaryAmount(data, 'cgst');
      sum.sgst += gstr1SummaryAmount(data, 'sgst');
      sum.cess += gstr1SummaryAmount(data, 'cess', 'cess_amount');
      sum.noteValue += gstr1SummaryAmount(data, 'note_value');
      sum.advance += gstr1SummaryAmount(data, 'gross_advance', 'gross_advance_adj');
      sum.exempt += section === 'exemp' ? taxable : 0;
      sum.docs += gstr1SummaryAmount(data, 'total_number');
      return sum;
    }, { taxableValue: 0, igst: 0, cgst: 0, sgst: 0, cess: 0, noteValue: 0, advance: 0, exempt: 0, docs: 0 });
    for (const key of Object.keys(totals)) totals[key] = roundTax(totals[key]);
    return { section, label: GSTR1_SUMMARY_LABELS[section], entries: entries.length, ...totals };
  });
  const grandTotal = sections.reduce((total, section) => {
    for (const key of ['entries', 'taxableValue', 'igst', 'cgst', 'sgst', 'cess', 'noteValue', 'advance', 'exempt', 'docs'])
      total[key] += section[key];
    return total;
  }, { entries: 0, taxableValue: 0, igst: 0, cgst: 0, sgst: 0, cess: 0, noteValue: 0, advance: 0, exempt: 0, docs: 0 });
  for (const key of ['taxableValue', 'igst', 'cgst', 'sgst', 'cess', 'noteValue', 'advance', 'exempt']) grandTotal[key] = roundTax(grandTotal[key]);
  res.json({ sections, grandTotal });
});

async function validateImportedGstr1Entry(section, data, filingId, selfEntryId) {
  if (section === 'b2b') return validateB2BEntry(data, filingId, selfEntryId);
  if (section === 'b2cl') return validateB2CLEntry(data, filingId, selfEntryId);
  if (section === 'b2cs') return validateB2CSEntry(data, filingId, selfEntryId);
  return validateGstr1Section(section, data, filingId, selfEntryId);
}
app.post('/api/filings/:id/gstr1/import-json', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  await invoiceAccess(req, filingId);
  const mode = str(req.body.mode).toLowerCase();
  if (!['replace', 'merge'].includes(mode)) throw httpError(400, 'Import mode must be replace or merge');
  let source = req.body.json;
  if (typeof source === 'string') {
    try { source = JSON.parse(source); }
    catch { throw httpError(400, 'The uploaded file is not valid JSON'); }
  }
  if (!isPlainObject(source)) throw httpError(400, 'Provide a GSTN GSTR-1 JSON object');
  const filingResult = await pool.query(
    'SELECT f.period, c.gstin FROM filings f JOIN clients c ON c.id=f.client_id WHERE f.id=$1', [filingId]);
  if (source.fp) {
    let importedPeriod;
    try { importedPeriod = periodFromFp(source.fp); }
    catch (error) { throw httpError(400, error.message); }
    if (importedPeriod !== filingResult.rows[0].period)
      throw httpError(400, 'The JSON filing period does not match this GSTR-1 filing');
  }
  if (source.gstin) {
    const importedGstin = str(source.gstin).toUpperCase();
    const filingGstin = str(filingResult.rows[0].gstin).toUpperCase();
    if (!/^[0-9A-Z]{15}$/.test(importedGstin) || importedGstin !== filingGstin)
      throw httpError(400, 'The JSON GSTIN does not match this client filing');
  }
  let mapped;
  try { mapped = mapGstr1Json(source); }
  catch (error) {
    const errors = [{ section: 'filing', entryIndex: 0, message: error.message || 'Unable to parse the GSTR-1 JSON' }];
    return res.status(422).json({ ok: false, inserted: 0, updated: 0, skipped: 0, errors,
      summary: { inserted: 0, updated: 0, skipped: 0, errors: errors.length } });
  }
  if (!mapped.entries.length) throw httpError(400, 'The GSTR-1 JSON contains no supported section entries');
  for (const entry of mapped.entries) {
    if (!GSTR1_SECTION_KEYS.includes(entry.section)) throw httpError(400, `Unsupported imported section: ${entry.section}`);
  }

  const { rows: existing } = await pool.query(
    'SELECT id, section, data FROM gstr1_entries WHERE filing_id=$1 ORDER BY section, id', [filingId]);
  const existingByKey = new Map();
  for (const entry of existing) {
    const key = gstr1ImportKey(entry.section, entry.data || {});
    if (key && !existingByKey.has(key)) existingByKey.set(key, entry);
  }
  const errors = [];
  const candidates = [];
  const seen = new Set();
  let skipped = 0;
  for (let index = 0; index < mapped.entries.length; index++) {
    const entry = mapped.entries[index];
    const key = gstr1ImportKey(entry.section, entry.data);
    if (key && seen.has(key)) {
      errors.push({ section: entry.section, entryIndex: index + 1, message: 'Duplicate entry in the uploaded JSON.' });
      continue;
    }
    if (key) seen.add(key);
    const match = key ? existingByKey.get(key) : null;
    if (mode === 'merge' && match) { skipped++; continue; }
    try {
      const data = await validateImportedGstr1Entry(entry.section, entry.data, filingId,
        mode === 'replace' ? 'replace-import' : match && match.id);
      candidates.push({ section: entry.section, data });
    } catch (error) {
      errors.push({ section: entry.section, entryIndex: index + 1, message: error.message || String(error) });
    }
  }
  if (errors.length) return res.status(422).json({ ok: false, inserted: 0, updated: 0, skipped, errors,
    summary: { inserted: 0, updated: 0, skipped, errors: errors.length } });

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    if (mode === 'replace') await client.query('DELETE FROM gstr1_entries WHERE filing_id=$1', [filingId]);
    for (const entry of candidates)
      await client.query('INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,$2,$3)',
        [filingId, entry.section, entry.data]);
    await client.query('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  const inserted = candidates.length;
  res.json({ ok: true, inserted, updated: 0, skipped, errors: [],
    summary: { inserted, updated: 0, skipped, errors: 0 }, warnings: mapped.warnings });
});

const HSN_AGGREGATE_SOURCE_SECTIONS = [...HSN_AGGREGATE_OUTWARD, ...HSN_AGGREGATE_AMENDMENTS, 'cdnr', 'cdnur'];

async function getHsnAggregateSource(queryable, filingId) {
  const { rows } = await queryable.query(
    'SELECT section, data FROM gstr1_entries WHERE filing_id=$1 AND section=ANY($2::text[]) ORDER BY id',
    [filingId, HSN_AGGREGATE_SOURCE_SECTIONS]);
  return aggregateHsnEntries(rows);
}

function hsnDataForAggregateRow(row) {
  return validateHsnRowData({
    category: row.category, hsn: row.hsn, description: row.description, uqc: row.uqc,
    total_quantity: row.hsn.startsWith('99') ? '' : row.quantity, rate: row.rate,
    taxable_value: row.taxable_value, igst: row.igst, cgst: row.cgst, sgst: row.sgst,
    cess_amount: row.cess_amount,
  });
}

function hsnAggregateKey(data) {
  return JSON.stringify([String(data.category || '').toUpperCase(), String(data.hsn || '').toUpperCase(),
    Number(data.rate) || 0, String(data.uqc || '').toUpperCase()]);
}

app.get('/api/filings/:id/gstr1/hsn/aggregate', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  await gstr1ReadAccess(req, filingId);
  res.json(await getHsnAggregateSource(pool, filingId));
});

app.post('/api/filings/:id/gstr1/hsn/apply', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  await invoiceAccess(req, filingId);
  const mode = req.body && req.body.mode;
  if (!['replace', 'merge'].includes(mode)) throw httpError(400, 'Mode must be replace or merge');

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const aggregate = await getHsnAggregateSource(client, filingId);
    const validRows = [];
    let skippedInvalidRows = 0;
    for (const row of aggregate.rows) {
      try { validRows.push(hsnDataForAggregateRow(row)); }
      catch { skippedInvalidRows++; }
    }
    if (!validRows.length) throw httpError(400, 'No HSN data to apply — no invoices with HSN found.');

    let inserted = 0;
    let updated = 0;
    if (mode === 'replace') {
      await client.query("DELETE FROM gstr1_entries WHERE filing_id=$1 AND section='hsn'", [filingId]);
      for (const data of validRows) {
        await client.query(
          "INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,'hsn',$2)", [filingId, data]);
        inserted++;
      }
    } else {
      const { rows: existingRows } = await client.query(
        "SELECT id, data FROM gstr1_entries WHERE filing_id=$1 AND section='hsn' FOR UPDATE", [filingId]);
      const existingByKey = new Map(existingRows.map((entry) => [hsnAggregateKey(entry.data || {}), entry]));
      const add = (a, b) => roundTax((Number(a) || 0) + (Number(b) || 0));
      for (const data of validRows) {
        const existing = existingByKey.get(hsnAggregateKey(data));
        if (!existing) {
          const { rows } = await client.query(
            "INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,'hsn',$2) RETURNING id, data",
            [filingId, data]);
          existingByKey.set(hsnAggregateKey(data), rows[0]);
          inserted++;
          continue;
        }
        const old = existing.data || {};
        const service = data.hsn.startsWith('99');
        const merged = {
          ...old, ...data,
          description: String(old.description || '').trim() || data.description,
          total_quantity: service ? '' : add(old.total_quantity, data.total_quantity),
          taxable_value: add(old.taxable_value, data.taxable_value),
          igst: add(old.igst, data.igst), cgst: add(old.cgst, data.cgst),
          sgst: add(old.sgst, data.sgst), cess_amount: add(old.cess_amount, data.cess_amount),
        };
        const { rows } = await client.query(
          'UPDATE gstr1_entries SET data=$1, updated_at=now() WHERE id=$2 RETURNING id, data',
          [merged, existing.id]);
        existingByKey.set(hsnAggregateKey(data), rows[0]);
        updated++;
      }
    }
    const { rows: countRows } = await client.query(
      "SELECT count(*)::int AS total_rows FROM gstr1_entries WHERE filing_id=$1 AND section='hsn'", [filingId]);
    await client.query('COMMIT');
    transactionOpen = false;
    const warnings = [...aggregate.warnings];
    if (skippedInvalidRows) warnings.push(`${skippedInvalidRows} aggregated row(s) with invalid HSN/SAC were skipped.`);
    res.json({ ok: true, mode, inserted, updated, totalRows: countRows[0].total_rows,
      skipped: { ...aggregate.skipped, invalidRows: skippedInvalidRows }, warnings });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

app.get('/api/filings/:id/gstr1/:section', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  const section = str(req.params.section).toLowerCase();
  if (!GSTR1_SECTION_KEYS.includes(section)) throw httpError(400, 'Unknown GSTR-1 section');
  await gstr1ReadAccess(req, filingId);
  const { rows } = await pool.query(
    `SELECT id, filing_id, section, data, updated_at FROM gstr1_entries
      WHERE filing_id=$1 AND section=$2 ORDER BY id`, [filingId, section]);
  res.json(rows.map(mapGstr1Entry));
});

const GSTR1_VALIDATE_LABELS = {
  b2b: 'B2B (4A/4B/6B/6C)', b2cl: 'B2C Large (5)', b2cs: 'B2C Small (7)',
  cdnr: 'Credit/Debit Notes Reg (9B)', cdnur: 'Credit/Debit Notes Unreg (9B)', exp: 'Exports (6A)',
  at: 'Advances (11A)', atadj: 'Advance Adj (11B)', exemp: 'Nil/Exempt/Non-GST (8)', eco: 'E-commerce (14/15)',
  b2ba: 'Amended B2B (9A)', b2cla: 'Amended B2CL (9A)', b2csa: 'Amended B2CS (10)',
  cdra: 'Amended CDNR (9C)', cdnura: 'Amended CDNUR (9C)', expa: 'Amended Exports (9A)',
  ata: 'Amended Advances (11A)', atadja: 'Amended Advance Adj (11B)', ecoa: 'Amended ECO (14A/15A)',
  hsn: 'HSN Summary (12)', docs: 'Documents Issued (13)',
};
const GSTR1_VALIDATE_AMOUNT_FIELDS = {
  invoice_value: 'Invoice Value', invoiceValue: 'Invoice Value', note_value: 'Note Value',
  gross_advance: 'Gross Advance', gross_advance_adj: 'Gross Advance Adjustment',
  taxable_value: 'Taxable Value', taxableValue: 'Taxable Value', rate: 'Rate', original_rate: 'Original Rate',
  cess: 'Cess Amount', cess_amount: 'Cess Amount', igst: 'IGST', cgst: 'CGST', sgst: 'SGST',
  nil_rated: 'Nil Rated', exempted: 'Exempted', non_gst: 'Non-GST', net_value: 'Net Value',
  quantity: 'Quantity', total_quantity: 'Total Quantity', total_number: 'Total Number', cancelled: 'Cancelled',
};
const GSTR1_VALIDATE_DUPLICATE_FIELDS = {
  b2b: [['gstin', 'recipient_gstin'], ['invoiceNumber', 'invoice_no'], ['rate']],
  b2cl: [['invoice_no'], ['rate']],
  b2cs: [['pos'], ['rate'], ['supply_type'], ['ecom_gstin']],
  cdnr: [['recipient_gstin'], ['note_no'], ['rate']],
  cdnur: [['ur_type'], ['note_no'], ['rate']],
  exp: [['invoice_no'], ['rate']],
  exemp: [['description']],
  eco: [['nature_of_supply'], ['eco_gstin']],
  hsn: [['category'], ['hsn'], ['rate'], ['uqc']],
  docs: [['nature_of_document'], ['sr_no_from'], ['sr_no_to']],
};

function gstr1RawPrecisionErrors(data) {
  if (!isPlainObject(data)) return [];
  const issues = [];
  for (const [field, label] of Object.entries(GSTR1_VALIDATE_AMOUNT_FIELDS)) {
    const raw = data[field];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const match = String(raw).trim().match(/^[+-]?\d+(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
    const decimals = match ? (match[1] || '').length - Number(match[2] || 0) : 0;
    if (decimals > 2) issues.push({ label, message: `Amount ${label} has more than 2 decimal places` });
  }
  return issues;
}

function gstr1DuplicateKey(section, data) {
  const fields = GSTR1_VALIDATE_DUPLICATE_FIELDS[section];
  if (!fields || !isPlainObject(data)) return '';
  const values = fields.map((aliases) => {
    for (const alias of aliases) if (data[alias] !== undefined && data[alias] !== null) return data[alias];
    return '';
  });
  if (values.some((value) => String(value).trim() === '')) return '';
  return JSON.stringify(values.map((value, index) => fields[index].includes('rate')
    ? Number(value) : String(value).trim().toUpperCase()));
}

async function validateGstr1Filing(filingId, filing, rows) {
  const grouped = new Map();
  for (const entry of rows) {
    if (!grouped.has(entry.section)) grouped.set(entry.section, []);
    grouped.get(entry.section).push(entry);
  }

  const errors = [];
  const warnings = [];
  for (const [section, entries] of grouped) {
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      const data = entry.data;
      try {
        if (section === 'b2b') await validateB2BEntry(data, filingId, entry.id);
        else if (section === 'b2cl') await validateB2CLEntry(data, filingId, entry.id);
        else if (section === 'b2cs') await validateB2CSEntry(data, filingId, entry.id);
        else await validateGstr1Section(section, data, filingId, entry.id);
      } catch (error) {
        errors.push({ section, entryId: entry.id, entryIndex: index + 1,
          message: error && error.message ? error.message : String(error) });
      }
      for (const issue of gstr1RawPrecisionErrors(data)) {
        const alreadyReported = errors.some((error) => error.section === section && error.entryId === entry.id &&
          error.message.toLowerCase().includes(issue.label.toLowerCase()) && /decimal|precision/.test(error.message.toLowerCase()));
        if (!alreadyReported) errors.push({ section, entryId: entry.id, entryIndex: index + 1, message: issue.message });
      }
    }
  }

  for (const [section, entries] of grouped) {
    const seen = new Set();
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      const key = gstr1DuplicateKey(section, entry.data);
      if (!key) continue;
      if (seen.has(key)) {
        const alreadyReported = errors.some((error) => error.section === section && error.entryId === entry.id &&
          /duplicate|already exists|must be unique|same .*exists/i.test(error.message));
        if (!alreadyReported) errors.push({ section, entryId: entry.id, entryIndex: index + 1,
          message: 'Duplicate entry: another row in this section has the same identifying fields.' });
      }
      seen.add(key);
    }
  }

  const crossSectionWarnings = [];
  const count = (section) => (grouped.get(section) || []).length;
  if (count('b2b') && !count('hsn'))
    crossSectionWarnings.push('B2B entries present but HSN Summary is empty. Add HSN summary before filing.');
  const outwardSections = ['b2b', 'b2cl', 'b2cs', 'cdnr', 'cdnur', 'exp', 'b2ba', 'b2cla', 'b2csa', 'cdra', 'cdnura', 'expa'];
  if (!count('docs') && outwardSections.some(count))
    crossSectionWarnings.push('Documents Issued (Table 13) is empty. Recommend adding document series details.');
  const dependencySections = ['b2b', 'b2cl', 'b2cs', 'cdnr', 'cdnur', 'exp', 'at', 'atadj'];
  if (dependencySections.some(count)) {
    const linkedGstr3b = await pool.query(
      "SELECT 1 FROM filings WHERE client_id=$1 AND period=$2 AND return_type='GSTR-3B' LIMIT 1",
      [filing.client_id, filing.period]);
    if (!linkedGstr3b.rowCount) crossSectionWarnings.push('GSTR-3B not yet created for this period.');
  }
  if (filing.status === 'Filed')
    crossSectionWarnings.push('Filing is already marked Filed — validation still runs for reference.');

  const sections = new Set([...grouped.keys(), ...errors.map((error) => error.section), ...warnings.map((warning) => warning.section)]);
  const bySection = [...sections].sort().map((section) => ({
    section,
    label: GSTR1_VALIDATE_LABELS[section] || section.toUpperCase(),
    entryCount: count(section),
    errorCount: errors.filter((error) => error.section === section).length,
    warningCount: warnings.filter((warning) => warning.section === section).length,
  }));
  const entryCountBySection = Object.fromEntries([...grouped].map(([section, entries]) => [section, entries.length]));
  const totalWarnings = warnings.length + crossSectionWarnings.length;
  return {
    ok: errors.length === 0,
    summary: { totalEntries: rows.length, totalErrors: errors.length, totalWarnings, entryCountBySection },
    bySection, errors, warnings, crossSectionWarnings,
  };
}

app.post('/api/filings/:id/gstr1/validate', async (req, res) => {
  const filingId = numericIdParam(req.params.id);
  const filing = await gstr1ReadAccess(req, filingId);
  const { rows } = await pool.query(
    'SELECT id, section, data FROM gstr1_entries WHERE filing_id=$1 ORDER BY section, id', [filingId]);
  res.json(await validateGstr1Filing(filingId, filing, rows));
});

async function createGstr1Entry(req, res, forcedSection = '') {
  const filingId = numericIdParam(req.params.id);
  const section = forcedSection || str(req.params.section || req.body.section).toLowerCase();
  if (!GSTR1_SECTION_KEYS.includes(section)) throw httpError(400, 'Unknown GSTR-1 section');
  let data = req.body.data;
  if (!isPlainObject(data)) throw httpError(400, 'Entry data must be a JSON object');
  await invoiceAccess(req, filingId);
  if (section === 'b2b') data = await validateB2BEntry(data, filingId);
  if (section === 'b2cl') data = await validateB2CLEntry(data, filingId);
  if (section === 'b2cs') data = await validateB2CSEntry(data, filingId);
  if (!['b2b', 'b2cl', 'b2cs'].includes(section) && GSTR1_SECTION_KEYS.includes(section) &&
      !['ecoab2b', 'ecob2b', 'ecob2c', 'ecourp2b', 'ecourp2c'].includes(section))
    data = await validateGstr1Section(section, data, filingId);
  const { rows } = await pool.query(
    `INSERT INTO gstr1_entries (filing_id, section, data)
     VALUES ($1,$2,$3) RETURNING id, filing_id, section, data, updated_at`,
    [filingId, section, data]);
  res.status(201).json(mapGstr1Entry(rows[0]));
}
app.post('/api/filings/:id/gstr1-entries', (req, res) => createGstr1Entry(req, res));
app.post('/api/filings/:id/gstr1/b2cl', (req, res) => createGstr1Entry(req, res, 'b2cl'));
app.post('/api/filings/:id/gstr1/b2cs', (req, res) => createGstr1Entry(req, res, 'b2cs'));
app.post('/api/filings/:id/gstr1/:section', (req, res) => createGstr1Entry(req, res));

async function updateGstr1Entry(req, res) {
  const entryId = numericIdParam(req.params.id || req.params.entryId);
  const cur = await pool.query('SELECT filing_id, section FROM gstr1_entries WHERE id=$1', [entryId]);
  if (!cur.rowCount) throw httpError(404, 'GSTR-1 entry not found');
  let data = req.body.data;
  if (!isPlainObject(data)) throw httpError(400, 'Entry data must be a JSON object');
  await invoiceAccess(req, cur.rows[0].filing_id);
  if (cur.rows[0].section === 'b2b') data = await validateB2BEntry(data, cur.rows[0].filing_id, entryId);
  if (cur.rows[0].section === 'b2cl') data = await validateB2CLEntry(data, cur.rows[0].filing_id, entryId);
  if (cur.rows[0].section === 'b2cs') data = await validateB2CSEntry(data, cur.rows[0].filing_id, entryId);
  if (!['b2b', 'b2cl', 'b2cs', 'ecoab2b', 'ecob2b', 'ecob2c', 'ecourp2b', 'ecourp2c'].includes(cur.rows[0].section))
    data = await validateGstr1Section(cur.rows[0].section, data, cur.rows[0].filing_id, entryId);
  const { rows } = await pool.query(
    `UPDATE gstr1_entries SET data=$1, updated_at=now()
      WHERE id=$2 RETURNING id, filing_id, section, data, updated_at`,
    [data, entryId]);
  res.json(mapGstr1Entry(rows[0]));
}
app.put('/api/gstr1-entries/:id', updateGstr1Entry);
app.put('/api/gstr1/:entryId', updateGstr1Entry);

async function deleteGstr1Entry(req, res) {
  const entryId = numericIdParam(req.params.id || req.params.entryId);
  const cur = await pool.query('SELECT filing_id FROM gstr1_entries WHERE id=$1', [entryId]);
  if (!cur.rowCount) throw httpError(404, 'GSTR-1 entry not found');
  await invoiceAccess(req, cur.rows[0].filing_id);
  await pool.query('DELETE FROM gstr1_entries WHERE id=$1', [entryId]);
  res.json({ ok: true });
}
app.delete('/api/gstr1-entries/:id', deleteGstr1Entry);
app.delete('/api/gstr1/:entryId', deleteGstr1Entry);

/* Bulk generation ("Generate Returns" button): skips duplicates. */
app.post('/api/filings/bulk', adminOnly, async (req, res) => {
  const list = Array.isArray(req.body.filings) ? req.body.filings : [];
  if (!list.length) throw httpError(400, 'Provide a "filings" array');
  let added = 0, skipped = 0;
  for (const item of list) {
    try {
      const clientId = str(item.clientId ?? item.client_id);
      const returnType = str(item.returnType ?? item.return_type);
      const period = str(item.period);
      if (!/^\d+$/.test(clientId) || !returnType || !period || period.length > 10) { skipped++; continue; }
      const exists = await pool.query(
        'SELECT 1 FROM filings WHERE client_id=$1 AND return_type=$2 AND period=$3',
        [clientId, returnType, period]);
      if (exists.rowCount) { skipped++; continue; }
      const client = await pool.query('SELECT 1 FROM clients WHERE id=$1', [clientId]);
      if (!client.rowCount) { skipped++; continue; }
      const paymentStatus = NO_PAYMENT.includes(returnType) ? 'N/A' : (str(item.paymentStatus ?? item.payment_status) || 'Pending');
      if (!PAYMENT_STATUSES.includes(paymentStatus)) { skipped++; continue; }
      await pool.query(
        `INSERT INTO filings (client_id, return_type, period, due_date, status, payment_status, amount_payable, prof_fee)
         VALUES ($1,$2,$3,$4,'Pending',$5,0,0)`,
        [clientId, returnType, period, dateOrNull(item.dueDate ?? item.due_date, 'Due date'), paymentStatus]);
      added++;
    } catch { skipped++; }
  }
  res.json({ ok: true, added, skipped });
});

/* ---------- tasks ---------- */
app.get('/api/tasks', async (req, res) => {
  const params = [];
  let where = '';
  if (req.user.role !== 'Admin') {
    params.push(req.user.username);
    where = 'WHERE (t.client_id IS NULL OR c.assigned_user = $1)';
  }
  const { rows } = await pool.query(
    `SELECT ${TASK_COLS('t.')}, c.assigned_user FROM tasks t LEFT JOIN clients c ON c.id = t.client_id ${where}
      ORDER BY (t.status = 'Done'), t.due_date NULLS LAST, t.id`, params);
  res.json(rows.map(mapTask));
});

app.post('/api/tasks', adminOnly, async (req, res) => {
  const t = await taskPayload(req.body);
  const { rows } = await pool.query(
    `INSERT INTO tasks (title, client_id, due_date, priority, status, notes)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${TASK_COLS()}`,
    [t.title, t.client_id, t.due_date, t.priority, t.status, t.notes]);
  res.status(201).json(mapTask(rows[0]));
});

app.put('/api/tasks/:id', async (req, res) => {
  const cur = await pool.query(
    `SELECT ${TASK_COLS('t.')}, c.assigned_user FROM tasks t LEFT JOIN clients c ON c.id = t.client_id WHERE t.id=$1`,
    [req.params.id]);
  if (!cur.rowCount) throw httpError(404, 'Task not found');
  const t0 = cur.rows[0];
  const isAdmin = req.user.role === 'Admin';
  if (!isAdmin && t0.client_id != null && t0.assigned_user !== req.user.username)
    throw httpError(403, 'This task is not assigned to you');
  let t;
  if (isAdmin) {
    t = taskPayload({ ...t0, ...req.body });
  } else {
    // Users may only tick/untick a task, nothing else.
    const status = str(req.body.status);
    if (!['Open', 'Done'].includes(status) || Object.keys(req.body).some((k) => k !== 'status'))
      throw httpError(403, 'You can only mark tasks Open or Done');
    t = { ...t0, status };
  }
  const { rows } = await pool.query(
    `UPDATE tasks SET title=$1, client_id=$2, due_date=$3, priority=$4, status=$5, notes=$6
      WHERE id=$7 RETURNING ${TASK_COLS()}`,
    [t.title, t.client_id, t.due_date, t.priority, t.status, t.notes, req.params.id]);
  res.json(mapTask(rows[0]));
});

app.delete('/api/tasks/:id', adminOnly, async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM tasks WHERE id=$1', [req.params.id]);
  if (!rowCount) throw httpError(404, 'Task not found');
  res.json({ ok: true });
});

/* ---------- users (admin) ---------- */
app.get('/api/users', adminOnly, async (req, res) => {
  const { rows } = await pool.query(
    "SELECT username, name, role, (security_code IS NOT NULL) AS has_security_code FROM users ORDER BY (role = 'Admin') DESC, lower(username)");
  // Password and Security Code hashes never leave the server — only whether a code is set.
  res.json(rows.map((r) => ({ username: r.username, name: r.name, role: r.role, hasSecurityCode: !!r.has_security_code })));
});

app.post('/api/users', adminOnly, async (req, res) => {
  const username = str(req.body.username).toLowerCase();
  if (!/^[a-z0-9._-]{2,50}$/.test(username))
    throw httpError(400, 'Username must be 2–50 characters: letters, digits, dot, dash, underscore');
  const password = String(req.body.password || '');
  if (password.length < MIN_PASSWORD) throw httpError(400, `Password must be at least ${MIN_PASSWORD} characters`);
  const role = str(req.body.role) || 'User';
  if (!ROLES.includes(role)) throw httpError(400, 'Role must be Admin or User');
  const name = str(req.body.name) || username;
  const dup = await pool.query('SELECT 1 FROM users WHERE username=$1', [username]);
  if (dup.rowCount) throw httpError(409, 'Username already exists');
  // Every employee needs a Security Code to mark returns as Filed; admins use the Supreme Code.
  const securityCode = role === 'User' ? await prepareSecurityCode(str(req.body.securityCode), username) : null;
  await pool.query('INSERT INTO users (username, password, name, role, security_code) VALUES ($1,$2,$3,$4,$5)',
    [username, await bcrypt.hash(password, BCRYPT_ROUNDS), name, role, securityCode]);
  res.status(201).json({ username, name, role, hasSecurityCode: !!securityCode });
});

app.put('/api/users/:username', adminOnly, async (req, res) => {
  const target = str(req.params.username).toLowerCase();
  const cur = await pool.query('SELECT * FROM users WHERE username=$1', [target]);
  if (!cur.rowCount) throw httpError(404, 'User not found');
  const u = cur.rows[0];
  const name = str(req.body.name) || u.name;
  let role = u.role;
  if (req.body.role !== undefined && str(req.body.role) !== u.role) {
    if (target === 'admin') throw httpError(400, "The 'admin' account must stay an Admin");
    role = str(req.body.role);
    if (!ROLES.includes(role)) throw httpError(400, 'Role must be Admin or User');
    if (u.role === 'Admin' && role !== 'Admin') {
      const admins = await pool.query("SELECT COUNT(*)::int AS n FROM users WHERE role='Admin'");
      if (admins.rows[0].n <= 1) throw httpError(400, 'Cannot demote the only Admin');
    }
  }
  // A blank password field KEEPS the current password (the old HTML app had a
  // bug where editing a user without typing a password erased their login).
  let password = u.password;
  if (str(req.body.password)) {
    if (String(req.body.password).length < MIN_PASSWORD)
      throw httpError(400, `Password must be at least ${MIN_PASSWORD} characters`);
    password = await bcrypt.hash(String(req.body.password), BCRYPT_ROUNDS);
  }
  // Security Code: required for every User. Blank keeps the current one, but is
  // not allowed while the account has none yet. Admins have no code.
  let securityCode = u.security_code;
  if (role === 'User') {
    const code = str(req.body.securityCode);
    if (code) securityCode = await prepareSecurityCode(code, target);
    else if (!securityCode) throw httpError(400, 'Security Code is required for a User (6–32 letters or digits)');
  } else {
    securityCode = null;
  }
  await pool.query('UPDATE users SET name=$1, role=$2, password=$3, security_code=$4 WHERE username=$5',
    [name, role, password, securityCode, target]);
  res.json({ username: target, name, role, hasSecurityCode: !!securityCode });
});

app.delete('/api/users/:username', adminOnly, async (req, res) => {
  const target = str(req.params.username).toLowerCase();
  if (target === 'admin') throw httpError(400, "The 'admin' account cannot be deleted");
  const cur = await pool.query('SELECT * FROM users WHERE username=$1', [target]);
  if (!cur.rowCount) throw httpError(404, 'User not found');
  if (cur.rows[0].role === 'Admin') {
    const admins = await pool.query("SELECT COUNT(*)::int AS n FROM users WHERE role='Admin'");
    if (admins.rows[0].n <= 1) throw httpError(400, 'Cannot delete the only Admin');
  }
  await pool.query('DELETE FROM users WHERE username=$1', [target]);  // their client assignments become NULL
  res.json({ ok: true });
});

/* Change my own password — available to every signed-in user. */
app.post('/api/users/me/password', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM users WHERE username=$1', [req.user.username]);
  if (!rows.length) throw httpError(404, 'User not found');
  const ok = await bcrypt.compare(String(req.body.currentPassword || ''), rows[0].password);
  if (!ok) throw httpError(400, 'Current password is wrong');
  const np = String(req.body.newPassword || '');
  if (np.length < MIN_PASSWORD) throw httpError(400, `New password must be at least ${MIN_PASSWORD} characters`);
  await pool.query('UPDATE users SET password=$1 WHERE username=$2',
    [await bcrypt.hash(np, BCRYPT_ROUNDS), req.user.username]);
  res.json({ ok: true });
});

/* ---------- settings ---------- */
const DEFAULT_AI_VISION_CONFIG = Object.freeze({ enabled: false, provider: 'openai', model: '', apiKey: '', baseUrl: '', dailyLimit: 50 });

async function getAiVisionConfig() {
  const { rows } = await pool.query('SELECT value FROM app_settings WHERE key=$1', [AI_VISION_CONFIG_KEY]);
  if (!rows.length) return { ...DEFAULT_AI_VISION_CONFIG };
  try {
    const saved = JSON.parse(rows[0].value || '{}');
    return {
      enabled: saved.enabled === true,
      provider: AI_VISION_PROVIDERS.has(str(saved.provider).toLowerCase()) ? str(saved.provider).toLowerCase() : 'openai',
      model: str(saved.model).slice(0, 150),
      apiKey: str(saved.apiKey),
      baseUrl: str(saved.baseUrl).slice(0, 500),
      dailyLimit: Number.isInteger(Number(saved.dailyLimit)) && Number(saved.dailyLimit) >= 1 && Number(saved.dailyLimit) <= 500
        ? Number(saved.dailyLimit) : DEFAULT_AI_VISION_CONFIG.dailyLimit,
    };
  } catch { return { ...DEFAULT_AI_VISION_CONFIG }; }
}

function publicAiVisionConfig(config) {
  return { enabled: config.enabled, provider: config.provider, model: config.model, baseUrl: config.baseUrl,
    dailyLimit: config.dailyLimit, hasKey: !!config.apiKey };
}

function aiVisionReady(config) {
  return config.enabled && !!config.apiKey && !!config.model && AI_VISION_PROVIDERS.has(config.provider);
}

app.get('/api/ai-vision/config', adminOnly, async (req, res) => {
  res.json(publicAiVisionConfig(await getAiVisionConfig()));
});

app.put('/api/ai-vision/config', adminOnly, async (req, res) => {
  if (!isPlainObject(req.body)) throw httpError(400, 'AI Vision settings must be a JSON object');
  const current = await getAiVisionConfig();
  const provider = str(req.body.provider ?? current.provider).toLowerCase();
  if (!AI_VISION_PROVIDERS.has(provider)) throw httpError(400, 'Choose a supported AI Vision provider');
  const model = str(req.body.model ?? current.model).slice(0, 150);
  const enabled = req.body.enabled === undefined ? current.enabled : req.body.enabled;
  if (typeof enabled !== 'boolean') throw httpError(400, 'AI Vision enabled must be true or false');
  if (enabled && !model) throw httpError(400, 'AI Vision model is required when the feature is enabled');
  const dailyLimit = req.body.dailyLimit === undefined ? current.dailyLimit : Number(req.body.dailyLimit);
  if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 500)
    throw httpError(400, 'Daily limit must be a whole number from 1 to 500');
  const baseUrl = str(req.body.baseUrl ?? current.baseUrl).trim();
  if (baseUrl) {
    let parsed;
    try { parsed = new URL(baseUrl); } catch { throw httpError(400, 'Base URL must be a valid HTTP or HTTPS URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
      throw httpError(400, 'Base URL must be HTTP or HTTPS and must not contain credentials');
  }
  let apiKey = current.apiKey;
  if (req.body.clearKey === true) apiKey = '';
  else if (req.body.apiKey !== undefined) {
    if (typeof req.body.apiKey !== 'string') throw httpError(400, 'API key must be text');
    if (req.body.apiKey.trim()) apiKey = req.body.apiKey.trim();
  }
  if (enabled && !apiKey) throw httpError(400, 'Configure an API key before enabling AI Vision');
  const next = { enabled, provider, model, apiKey, baseUrl, dailyLimit };
  await pool.query(
    'INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value',
    [AI_VISION_CONFIG_KEY, JSON.stringify(next)]);
  res.json(publicAiVisionConfig(next));
});

app.get('/api/ai-vision/status', async (req, res) => {
  res.json({ enabled: aiVisionReady(await getAiVisionConfig()) });
});

app.get('/api/settings', async (req, res) => {
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key='firmName'");
  res.json({ firmName: rows.length ? rows[0].value : 'My Audit Firm' });
});
app.put('/api/settings', adminOnly, async (req, res) => {
  const firm = str(req.body.firmName) || 'My Audit Firm';
  await pool.query(
    "INSERT INTO app_settings (key, value) VALUES ('firmName', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [firm]);
  res.json({ ok: true, firmName: firm });
});

const DEFAULT_LATE_FEE_CONFIG = Object.freeze({
  gstr1TaxablePerDay: 50,
  gstr1NilPerDay: 20,
  gstr3bTaxablePerDay: 50,
  gstr3bNilPerDay: 20,
  maxLateFeePerReturn: 5000,
  interestRateAnnual: 18,
});
const LATE_FEE_CONFIG_KEY = 'late_fee_config';
const LATE_FEE_DISCLAIMER = 'Indicative only — verify on the GST portal or with the latest notifications. Actual limits can vary by turnover, return type and applicable notifications.';

async function getLateFeeConfig() {
  const { rows } = await pool.query('SELECT value FROM app_settings WHERE key=$1', [LATE_FEE_CONFIG_KEY]);
  if (!rows.length) return { ...DEFAULT_LATE_FEE_CONFIG };
  try {
    const saved = JSON.parse(rows[0].value || '{}');
    return Object.fromEntries(Object.keys(DEFAULT_LATE_FEE_CONFIG).map((key) => {
      const value = Number(saved[key]);
      return [key, Number.isFinite(value) && value >= 0 ? value : DEFAULT_LATE_FEE_CONFIG[key]];
    }));
  } catch { return { ...DEFAULT_LATE_FEE_CONFIG }; }
}

app.get('/api/settings/late-fee', async (req, res) => {
  res.json(await getLateFeeConfig());
});

app.put('/api/settings/late-fee', adminOnly, async (req, res) => {
  if (!isPlainObject(req.body)) throw httpError(400, 'Late-fee settings must be a JSON object');
  const current = await getLateFeeConfig();
  const next = { ...current };
  for (const key of Object.keys(DEFAULT_LATE_FEE_CONFIG)) {
    if (!(key in req.body)) continue;
    const value = req.body[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1000000000)
      throw httpError(400, `${key} must be a non-negative number no greater than 1,000,000,000`);
    next[key] = value;
  }
  await pool.query(
    'INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value',
    [LATE_FEE_CONFIG_KEY, JSON.stringify(next)]);
  res.json(next);
});

function monthRangeEnding(period) {
  const [year, month] = period.split('-').map(Number);
  return Array.from({ length: 6 }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1 - (5 - index), 1));
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
  });
}

function filingIsOverdue(filing, today = new Date().toISOString().slice(0, 10)) {
  return filing.status === 'Pending' && !!filing.due_date && filing.due_date < today;
}

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

app.get('/api/analytics/overview', async (req, res) => {
  const period = str(req.query.period);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw httpError(400, 'Period must be a valid YYYY-MM month');
  const months = monthRangeEnding(period);
  const today = new Date().toISOString().slice(0, 10);
  const userScope = req.user.role === 'Admin' ? '' : 'WHERE c.assigned_user=$1';
  const userParam = req.user.role === 'Admin' ? [] : [req.user.username];
  const [{ rows: clientRows }, { rows: filingRows }] = await Promise.all([
    pool.query(`SELECT c.id, c.name, c.assigned_user, COALESCE(NULLIF(u.name,''), c.assigned_user) AS assigned_name
                  FROM clients c LEFT JOIN users u ON u.username=c.assigned_user ${userScope}
                 ORDER BY lower(c.name)`, userParam),
    pool.query(`SELECT f.id, f.client_id, f.return_type, f.period, to_char(f.due_date,'YYYY-MM-DD') AS due_date,
                       f.status, f.filing_date, f.amount_payable, f.turnover, f.prof_fee, f.payment_status,
                       c.name AS client_name, c.assigned_user,
                       COALESCE(NULLIF(u.name,''), c.assigned_user) AS assigned_name
                  FROM filings f JOIN clients c ON c.id=f.client_id
                  LEFT JOIN users u ON u.username=c.assigned_user
                 WHERE f.period=ANY($1::varchar[]) ${req.user.role === 'Admin' ? '' : 'AND c.assigned_user=$2'}
                 ORDER BY f.period, f.id`, req.user.role === 'Admin' ? [months] : [months, req.user.username]),
  ]);
  const gstr1Filings = filingRows.filter((filing) => filing.return_type === 'GSTR-1');
  const filingIds = gstr1Filings.map((filing) => Number(filing.id));
  const entryRows = filingIds.length
    ? (await pool.query('SELECT filing_id, section, data FROM gstr1_entries WHERE filing_id=ANY($1::integer[]) ORDER BY id', [filingIds])).rows
    : [];
  const entriesByFiling = new Map();
  for (const entry of entryRows) {
    const id = Number(entry.filing_id);
    if (!entriesByFiling.has(id)) entriesByFiling.set(id, []);
    entriesByFiling.get(id).push(entry);
  }

  const selectedFilings = filingRows.filter((filing) => filing.period === period);
  const complianceFor = (returnType) => {
    const rows = selectedFilings.filter((filing) => filing.return_type === returnType);
    const result = { filed: 0, pending: 0, overdue: 0, total: 0 };
    for (const filing of rows) {
      if (filing.status === 'N/A') continue;
      result.total++;
      if (filing.status === 'Filed') result.filed++;
      else if (filingIsOverdue(filing, today)) result.overdue++;
      else result.pending++;
    }
    return result;
  };
  const filingCompliance = { gstr1: complianceFor('GSTR-1'), gstr3b: complianceFor('GSTR-3B') };
  const monthlyTrend = months.map((month) => {
    const rows = filingRows.filter((filing) => filing.period === month);
    const g3b = rows.filter((filing) => filing.return_type === 'GSTR-3B');
    const billed = g3b.reduce((sum, filing) => sum + Number(filing.prof_fee || 0), 0);
    const collected = g3b.filter((filing) => filing.status === 'Filed')
      .reduce((sum, filing) => sum + Number(filing.prof_fee || 0), 0);
    return {
      month, billed: roundMoney(billed), collected: roundMoney(collected),
      outstanding: roundMoney(Math.max(0, billed - collected)),
      gstr1Filed: rows.filter((filing) => filing.return_type === 'GSTR-1' && filing.status === 'Filed').length,
      gstr3bFiled: g3b.filter((filing) => filing.status === 'Filed').length,
    };
  });

  const gstr1Turnover = new Map();
  for (const filing of gstr1Filings) {
    const computed = computeGstr1Sync(entriesByFiling.get(Number(filing.id)) || [], filing.id, filing.status).turnover;
    gstr1Turnover.set(`${filing.client_id}|${filing.period}`, Number(computed) || 0);
  }
  const turnoverTrend = months.map((month) => {
    const rows = filingRows.filter((filing) => filing.period === month);
    const g3bRows = rows.filter((filing) => filing.return_type === 'GSTR-3B');
    const g3bKeys = new Set(g3bRows.map((filing) => `${filing.client_id}|${month}`));
    let taxableTurnover = 0;
    for (const filing of g3bRows) {
      const key = `${filing.client_id}|${month}`;
      const value = filing.turnover == null ? gstr1Turnover.get(key) || 0 : Number(filing.turnover) || 0;
      taxableTurnover += value;
    }
    for (const [key, value] of gstr1Turnover) {
      if (key.endsWith(`|${month}`) && !g3bKeys.has(key)) taxableTurnover += value;
    }
    return {
      month, taxableTurnover: roundMoney(taxableTurnover),
      gst1FiledCount: rows.filter((filing) => filing.return_type === 'GSTR-1' && filing.status === 'Filed').length,
      gst3bFiledCount: g3bRows.filter((filing) => filing.status === 'Filed').length,
    };
  });

  const clientsById = new Map(clientRows.map((client) => [String(client.id), client]));
  const selectedGstr = selectedFilings.filter((filing) => ['GSTR-1', 'GSTR-3B'].includes(filing.return_type));
  const riskByClient = new Map();
  for (const filing of selectedGstr) {
    if (filing.status !== 'Pending') continue;
    const clientId = String(filing.client_id);
    const risk = riskByClient.get(clientId) || {
      clientId, clientName: filing.client_name, assignedTo: filing.assigned_name || 'Unassigned',
      pendingGstr1: 0, pendingGstr3b: 0, overdueCount: 0, balanceFee: 0,
    };
    if (filing.return_type === 'GSTR-1') risk.pendingGstr1++;
    if (filing.return_type === 'GSTR-3B') {
      risk.pendingGstr3b++;
      risk.balanceFee += Number(filing.prof_fee || 0);
    }
    if (filingIsOverdue(filing, today)) risk.overdueCount++;
    riskByClient.set(clientId, risk);
  }
  const clientRisk = [...riskByClient.values()]
    .map((risk) => ({ ...risk, balanceFee: roundMoney(risk.balanceFee) }))
    .sort((a, b) => b.overdueCount - a.overdueCount ||
      (b.pendingGstr1 + b.pendingGstr3b) - (a.pendingGstr1 + a.pendingGstr3b) || b.balanceFee - a.balanceFee)
    .slice(0, 10);

  const assignmentMap = new Map();
  for (const client of clientRows) {
    const username = client.assigned_user || '';
    const assignment = assignmentMap.get(username) || {
      user: client.assigned_name || 'Unassigned', totalClients: 0, filedGstr1: 0, filedGstr3b: 0, pendingTotal: 0,
      _username: username,
    };
    assignment.totalClients++;
    assignmentMap.set(username, assignment);
  }
  for (const filing of selectedGstr) {
    const client = clientsById.get(String(filing.client_id));
    const username = client?.assigned_user || '';
    const assignment = assignmentMap.get(username);
    if (!assignment) continue;
    if (filing.status === 'Pending') assignment.pendingTotal++;
    if (filing.status === 'Filed' && filing.return_type === 'GSTR-1') assignment.filedGstr1++;
    if (filing.status === 'Filed' && filing.return_type === 'GSTR-3B') assignment.filedGstr3b++;
  }
  const assignmentBreakdown = [...assignmentMap.values()]
    .map(({ _username, ...assignment }) => assignment)
    .sort((a, b) => a.user.localeCompare(b.user));

  const summaryG3b = selectedFilings.filter((filing) => filing.return_type === 'GSTR-3B');
  const totalBilled = summaryG3b.reduce((sum, filing) => sum + Number(filing.prof_fee || 0), 0);
  const totalCollected = summaryG3b.filter((filing) => filing.status === 'Filed')
    .reduce((sum, filing) => sum + Number(filing.prof_fee || 0), 0);
  res.json({
    period,
    filingCompliance,
    monthlyTrend,
    turnoverTrend,
    clientRisk,
    assignmentBreakdown,
    summaryCards: {
      totalClients: clientRows.length,
      totalBilled: roundMoney(totalBilled),
      totalCollected: roundMoney(totalCollected),
      totalOutstanding: roundMoney(Math.max(0, totalBilled - totalCollected)),
      overdueTotal: selectedGstr.filter((filing) => filingIsOverdue(filing, today)).length,
    },
  });
});

function daysBetweenIsoDates(start, end) {
  if (!start || !end) return 0;
  const startTime = Date.parse(`${start}T00:00:00Z`);
  const endTime = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return 0;
  return Math.max(0, Math.floor((endTime - startTime) / 86400000));
}

app.get('/api/analytics/late-fee', async (req, res) => {
  if (!req.query.filingId) throw httpError(400, 'filingId is required');
  const filingId = numericIdParam(req.query.filingId);
  const { rows } = await pool.query(
    `SELECT f.id, f.client_id, f.return_type, f.period, to_char(f.due_date,'YYYY-MM-DD') AS due_date,
            f.status, to_char(f.filing_date,'YYYY-MM-DD') AS filing_date, f.amount_payable, f.turnover,
            c.state AS client_state, c.category AS client_category, c.assigned_user, g.data AS gstr3b_data
       FROM filings f JOIN clients c ON c.id=f.client_id
       LEFT JOIN gstr3b_data g ON g.filing_id=f.id WHERE f.id=$1`, [filingId]);
  if (!rows.length) throw httpError(404, 'Filing not found');
  const filing = rows[0];
  if (req.user.role !== 'Admin' && filing.assigned_user !== req.user.username)
    throw httpError(403, 'This client is not assigned to you');
  if (!['GSTR-1', 'GSTR-3B'].includes(filing.return_type))
    throw httpError(400, 'Late-fee estimates are available only for GSTR-1 and GSTR-3B');

  const today = new Date().toISOString().slice(0, 10);
  const estimateEndDate = filing.status === 'Filed' ? (filing.filing_date || today) : today;
  const daysLate = daysBetweenIsoDates(filing.due_date, estimateEndDate);
  const config = await getLateFeeConfig();
  const data = isPlainObject(filing.gstr3b_data) ? filing.gstr3b_data : {};
  let principal = Math.max(0, Number(filing.amount_payable) || 0);
  let isTaxable = false;
  if (filing.return_type === 'GSTR-1') {
    const { rows: entries } = await pool.query('SELECT section, data FROM gstr1_entries WHERE filing_id=$1', [filing.id]);
    const hasTaxableEntries = entries.some((entry) => {
      const value = entry.data && (entry.data.taxable_value ?? entry.data.taxableValue);
      return Number(value) > 0;
    });
    isTaxable = hasTaxableEntries || Number(filing.turnover) > 0;
  } else {
    const payment = isPlainObject(data.payment) ? data.payment : {};
    const outward = isPlainObject(data.outward) ? data.outward : {};
    const taxableOutward = isPlainObject(outward.taxable) ? outward.taxable : {};
    const heads = ['igst', 'cgst', 'sgst', 'cess'];
    const { dataPrincipal, liability } = heads.reduce((totals, head) => {
      const item = isPlainObject(payment[head]) ? payment[head] : {};
      totals.dataPrincipal += (Number(item.payable) || 0) - (Number(item.itc_used) || 0);
      totals.liability += Number(item.payable) || 0;
      return totals;
    }, { dataPrincipal: 0, liability: 0 });
    if (!(principal > 0) && dataPrincipal > 0) principal = roundMoney(dataPrincipal);
    const outwardTaxableValue = Number(taxableOutward.taxable_value ?? taxableOutward.taxableValue) || 0;
    const outputTax = heads.reduce((sum, head) => sum + (Number(taxableOutward[head]) || 0), 0);
    isTaxable = principal > 0 || liability > 0 || outwardTaxableValue > 0 || outputTax > 0;
  }
  const rateKey = filing.return_type === 'GSTR-1'
    ? (isTaxable ? 'gstr1TaxablePerDay' : 'gstr1NilPerDay')
    : (isTaxable ? 'gstr3bTaxablePerDay' : 'gstr3bNilPerDay');
  const perDay = config[rateKey];
  const rawLateFee = roundMoney(perDay * daysLate);
  const lateFeeTotal = roundMoney(Math.min(rawLateFee, config.maxLateFeePerReturn));
  const capped = rawLateFee > lateFeeTotal;
  const halfFee = roundMoney(lateFeeTotal / 2);
  const interestAmount = filing.return_type === 'GSTR-3B'
    ? roundMoney(principal * (config.interestRateAnnual / 100) * daysLate / 365)
    : 0;
  res.json({
    returnType: filing.return_type,
    period: filing.period,
    dueDate: filing.due_date || null,
    status: filing.status,
    filingDate: filing.filing_date || null,
    clientState: filing.client_state || '',
    clientCategory: filing.client_category || '',
    daysLate,
    isTaxable,
    lateFee: { perDay, total: lateFeeTotal, cgst: halfFee, sgst: halfFee, capped },
    interest: {
      rateAnnual: config.interestRateAnnual,
      principal: filing.return_type === 'GSTR-3B' ? roundMoney(principal) : 0,
      days: filing.return_type === 'GSTR-3B' ? daysLate : 0,
      amount: interestAmount,
    },
    totalEstimate: roundMoney(lateFeeTotal + interestAmount),
    disclaimer: LATE_FEE_DISCLAIMER,
  });
});

/* ---------- MIS reports, export feeds and compliance automation ---------- */
function reportPeriod(value) {
  const period = str(value);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw httpError(400, 'Period must be YYYY-MM');
  return period;
}

const reportAmount = (value) => roundMoney(Number(value) || 0);
const reportTaxTotal = (value) => ['igst', 'cgst', 'sgst', 'cess'].reduce((sum, head) => sum + (Number(value?.[head]) || 0), 0);

async function buildClientMisReport(req, clientId, period) {
  const client = await suiteClientAccess(req, clientId);
  const [{ rows: clientRows }, { rows: filingRows }] = await Promise.all([
    pool.query(`SELECT c.id,c.name,c.gstin,c.state,c.category,c.authorized_person,c.phone,c.email,
                       c.assigned_user,COALESCE(NULLIF(u.name,''),c.assigned_user) AS assigned_name
                  FROM clients c LEFT JOIN users u ON u.username=c.assigned_user WHERE c.id=$1`, [client.id]),
    pool.query(`SELECT f.id,f.client_id,f.return_type,f.period,f.status,f.arn,
                       to_char(f.filing_date,'YYYY-MM-DD') AS filing_date,
                       to_char(f.due_date,'YYYY-MM-DD') AS due_date,
                       f.prof_fee,f.turnover,f.amount_payable,f.payment_status
                  FROM filings f WHERE f.client_id=$1 AND f.period=$2 AND f.return_type=ANY($3::varchar[])`,
    [client.id, period, ['GSTR-1', 'GSTR-3B']]),
  ]);
  const clientRow = clientRows[0];
  const g1 = filingRows.find((row) => row.return_type === 'GSTR-1') || null;
  const g3 = filingRows.find((row) => row.return_type === 'GSTR-3B') || null;
  const [entryRows, g3bRows, importRows, paymentRows, invoiceRows, noticeRows, uploadRows, reconRows] = await Promise.all([
    g1 ? pool.query('SELECT section,data FROM gstr1_entries WHERE filing_id=$1 ORDER BY id', [g1.id]) : { rows: [] },
    g3 ? pool.query('SELECT data FROM gstr3b_data WHERE filing_id=$1', [g3.id]) : { rows: [] },
    g3 ? pool.query('SELECT imported_at FROM gstr2b_imports WHERE filing_id=$1', [g3.id]) : { rows: [] },
    pool.query(`SELECT to_char(payment_date,'YYYY-MM-DD') AS date,amount,mode,reference_no
                  FROM fee_payments WHERE client_id=$1 AND period=$2 ORDER BY payment_date DESC,id DESC`, [client.id, period]),
    pool.query('SELECT invoice_no,status FROM fee_invoices WHERE client_id=$1 AND period=$2', [client.id, period]),
    pool.query(`SELECT notice_type,notice_no,to_char(response_due_date,'YYYY-MM-DD') AS response_due_date,
                       status,demand_total,priority FROM notices WHERE client_id=$1 AND status<>ALL($2::varchar[])
                  ORDER BY response_due_date NULLS LAST,id DESC`, [client.id, ['Closed', 'Dropped']]),
    pool.query(`SELECT count(*)::int AS total,max(uploaded_at) AS last_uploaded_at FROM client_uploads
                 WHERE client_id=$1 AND period=$2`, [client.id, period]),
    pool.query(`SELECT max(updated_at) AS last_run,count(*) FILTER (WHERE status='Pending')::int AS pending_matches,
                       count(*) FILTER (WHERE category='MATCHED')::int AS matched,
                       count(*) FILTER (WHERE category<>'MATCHED')::int AS mismatches
                  FROM reconciliation_items WHERE client_id=$1 AND period=$2`, [client.id, period]),
  ]);
  const g3b = g3bRows.rows[0]?.data || {};
  const g1Summary = g1 ? computeGstr1Sync(entryRows.rows, g1.id, g1.status) : { turnover: 0, breakdown: [] };
  const outward = g3b.outward || {};
  const itcAvailable = g3b.itc_available || {};
  const feesBilled = g3?.status === 'Filed' ? Number(g3.prof_fee || 0) : 0;
  const feesPaid = paymentRows.rows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const feeInvoice = invoiceRows.rows[0] || null;
  const today = suiteToday();
  const overdueNotices = noticeRows.rows.filter((row) => row.response_due_date && row.response_due_date < today).length;
  const flags = [];
  if (!g1) flags.push('GSTR-1 filing is missing');
  else if (g1.status === 'Pending') flags.push(g1.due_date && g1.due_date < today ? 'GSTR-1 is overdue' : 'GSTR-1 is pending');
  if (!g3) flags.push('GSTR-3B filing is missing');
  else if (g3.status === 'Pending') flags.push(g3.due_date && g3.due_date < today ? 'GSTR-3B is overdue' : 'GSTR-3B is pending');
  if (overdueNotices) flags.push(`${overdueNotices} notice response(s) overdue`);
  if (feesBilled > feesPaid) flags.push('Professional fees are outstanding');
  const hasRedFlag = flags.some((flag) => /overdue|missing/i.test(flag));
  const hasAmberFlag = flags.length > 0;
  return {
    generatedAt: new Date().toISOString(), firmName: (await pool.query("SELECT value FROM app_settings WHERE key='firmName'")).rows[0]?.value || 'My Audit Firm',
    client: { id: String(clientRow.id), name: clientRow.name, gstin: clientRow.gstin || '', state: clientRow.state || '',
      category: clientRow.category || '', authorizedPerson: clientRow.authorized_person || '', phone: clientRow.phone || '',
      email: clientRow.email || '', assignedUser: clientRow.assigned_name || 'Unassigned' },
    period,
    filings: {
      gstr1: { status: g1?.status || 'N/A', arn: g1?.arn || '', filingDate: g1?.filing_date || '', dueDate: g1?.due_date || '' },
      gstr3b: { status: g3?.status || 'N/A', arn: g3?.arn || '', filingDate: g3?.filing_date || '', dueDate: g3?.due_date || '',
        profFee: Number(g3?.prof_fee || 0), amount: Number(g3?.amount_payable || 0), paymentStatus: g3?.payment_status || 'N/A' },
    },
    turnover: { gstr1Taxable: reportAmount(g1Summary.turnover), gstr3bTaxable: reportAmount(g3?.turnover ?? outward.taxable?.taxable_value),
      zeroRated: reportAmount(outward.zero_rated?.taxable_value), nilExempt: reportAmount(outward.nil_exempt?.taxable_value) },
    itc: { itcAvailable: reportAmount(reportTaxTotal(itcAvailable.import_goods) + reportTaxTotal(itcAvailable.import_services) +
          reportTaxTotal(itcAvailable.inward_registered) + reportTaxTotal(itcAvailable.inward_unregistered)),
      netItc: reportAmount(reportTaxTotal(itcAvailable.net_itc)), reversal: reportAmount(reportTaxTotal(itcAvailable.reversal)),
      gstr2bImported: importRows.rows.length > 0 },
    fees: { billed: reportAmount(feesBilled), paid: reportAmount(feesPaid), balance: reportAmount(Math.max(0, feesBilled - feesPaid)),
      invoiceNo: feeInvoice?.invoice_no || '', invoiceStatus: feeInvoice?.status || '',
      paymentsList: paymentRows.rows.map((row) => ({ date: row.date || '', amount: Number(row.amount), mode: row.mode || '', reference_no: row.reference_no || '' })) },
    notices: { open: noticeRows.rows.length, overdue: overdueNotices, list: noticeRows.rows.map((row) => ({ noticeType: row.notice_type,
      noticeNo: row.notice_no || '', responseDueDate: row.response_due_date || '', status: row.status,
      demandTotal: Number(row.demand_total || 0), priority: row.priority })) },
    uploads: { total: Number(uploadRows.rows[0]?.total || 0), lastUploadedAt: uploadRows.rows[0]?.last_uploaded_at || null },
    reconStatus: { lastRun: reconRows.rows[0]?.last_run || null, pendingMatches: Number(reconRows.rows[0]?.pending_matches || 0),
      matched: Number(reconRows.rows[0]?.matched || 0), mismatches: Number(reconRows.rows[0]?.mismatches || 0) },
    kpis: { overallStatus: hasRedFlag ? 'Red' : hasAmberFlag ? 'Amber' : 'Green', flags },
  };
}

app.get('/api/reports/mis/client/:clientId', async (req, res) => {
  const period = reportPeriod(req.query.period);
  res.json(await buildClientMisReport(req, req.params.clientId, period));
});

app.get('/api/reports/mis/firm', adminOnly, async (req, res) => {
  const period = reportPeriod(req.query.period), today = suiteToday();
  const [{ rows: clients }, { rows: filings }, { rows: g1Entries }, { rows: g3bData }, { rows: payments },
    { rows: invoices }, { rows: notices }, { rows: intake }, { rows: recon }] = await Promise.all([
    pool.query(`SELECT c.id,c.name,c.gstin,c.assigned_user,COALESCE(NULLIF(u.name,''),c.assigned_user,'Unassigned') AS assigned_name
                  FROM clients c LEFT JOIN users u ON u.username=c.assigned_user ORDER BY lower(c.name)`),
    pool.query(`SELECT f.id,f.client_id,f.return_type,f.status,f.arn,to_char(f.due_date,'YYYY-MM-DD') AS due_date,
                       to_char(f.filing_date,'YYYY-MM-DD') AS filing_date,f.prof_fee,f.turnover,f.amount_payable,f.payment_status
                  FROM filings f WHERE f.period=$1 AND f.return_type=ANY($2::varchar[])`, [period, ['GSTR-1', 'GSTR-3B']]),
    pool.query(`SELECT e.filing_id,e.section,e.data FROM gstr1_entries e JOIN filings f ON f.id=e.filing_id
                 WHERE f.period=$1 AND f.return_type='GSTR-1' ORDER BY e.id`, [period]),
    pool.query(`SELECT d.filing_id,d.data FROM gstr3b_data d JOIN filings f ON f.id=d.filing_id WHERE f.period=$1 AND f.return_type='GSTR-3B'`, [period]),
    pool.query('SELECT client_id,COALESCE(SUM(amount),0) AS paid FROM fee_payments WHERE period=$1 GROUP BY client_id', [period]),
    pool.query('SELECT client_id,invoice_no,status,total_amount FROM fee_invoices WHERE period=$1', [period]),
    pool.query(`SELECT client_id,count(*)::int AS open_count,count(*) FILTER (WHERE response_due_date<CURRENT_DATE)::int AS overdue_count,
                       count(*) FILTER (WHERE priority='High')::int AS high_count
                  FROM notices WHERE status<>ALL($1::varchar[]) GROUP BY client_id`, [['Closed', 'Dropped']]),
    pool.query(`SELECT client_id,count(*)::int AS pending_count FROM invoice_intake WHERE period=$1
                 AND status=ANY($2::varchar[]) GROUP BY client_id`, [period, ['pending', 'needs_clarification']]),
    pool.query(`SELECT client_id,count(*) FILTER (WHERE status='Pending')::int AS pending_count
                  FROM reconciliation_items WHERE period=$1 GROUP BY client_id`, [period]),
  ]);
  const byFiling = new Map(filings.map((row) => [`${row.client_id}|${row.return_type}`, row]));
  const entriesByFiling = new Map();
  for (const row of g1Entries) {
    const key = Number(row.filing_id);
    if (!entriesByFiling.has(key)) entriesByFiling.set(key, []);
    entriesByFiling.get(key).push(row);
  }
  const g3bByFiling = new Map(g3bData.map((row) => [Number(row.filing_id), row.data || {}]));
  const groupRows = (rows) => new Map(rows.map((row) => [Number(row.client_id), row]));
  const paidByClient = groupRows(payments), invoiceByClient = groupRows(invoices), noticeByClient = groupRows(notices),
    intakeByClient = groupRows(intake), reconByClient = groupRows(recon);
  let gstr1Filed = 0, gstr3bFiled = 0, overdueReturns = 0, feeBilled = 0, feeCollected = 0, openNotices = 0, overdueNotices = 0;
  let intakePending = 0, reconPendingClients = 0;
  const clientRows = clients.map((client) => {
    const g1 = byFiling.get(`${client.id}|GSTR-1`), g3 = byFiling.get(`${client.id}|GSTR-3B`);
    const g1Data = g1 ? computeGstr1Sync(entriesByFiling.get(Number(g1.id)) || [], g1.id, g1.status) : { turnover: 0 };
    const g3Data = g3 ? g3bByFiling.get(Number(g3.id)) || {} : {};
    const paid = Number(paidByClient.get(Number(client.id))?.paid || 0);
    const billed = g3?.status === 'Filed' ? Number(g3.prof_fee || 0) : 0;
    const balance = reportAmount(Math.max(0, billed - paid));
    const g1Overdue = !!g1 && g1.status === 'Pending' && !!g1.due_date && g1.due_date < today;
    const g3Overdue = !!g3 && g3.status === 'Pending' && !!g3.due_date && g3.due_date < today;
    const notice = noticeByClient.get(Number(client.id)) || {}, intakeCount = Number(intakeByClient.get(Number(client.id))?.pending_count || 0);
    const reconCount = Number(reconByClient.get(Number(client.id))?.pending_count || 0);
    if (g1?.status === 'Filed') gstr1Filed++;
    if (g3?.status === 'Filed') gstr3bFiled++;
    if (g1Overdue) overdueReturns++;
    if (g3Overdue) overdueReturns++;
    feeBilled += billed; feeCollected += paid;
    openNotices += Number(notice.open_count || 0); overdueNotices += Number(notice.overdue_count || 0);
    intakePending += intakeCount;
    if (reconCount) reconPendingClients++;
    return { clientId: String(client.id), clientName: client.name, gstin: client.gstin || '', assignedUser: client.assigned_name || 'Unassigned',
      gstr1Status: g1?.status || 'N/A', gstr1Arn: g1?.arn || '', gstr3bStatus: g3?.status || 'N/A', gstr3bArn: g3?.arn || '',
      gstr1Taxable: reportAmount(g1Data.turnover), gstr3bTaxable: reportAmount(g3?.turnover ?? g3Data.outward?.taxable?.taxable_value),
      billed: reportAmount(billed), paid: reportAmount(paid), balance, openNotices: Number(notice.open_count || 0),
      overdueNotices: Number(notice.overdue_count || 0), intakePending: intakeCount, reconPending: reconCount > 0,
      feeInvoice: invoiceByClient.get(Number(client.id)) ? { invoiceNo: invoiceByClient.get(Number(client.id)).invoice_no,
        status: invoiceByClient.get(Number(client.id)).status, total: Number(invoiceByClient.get(Number(client.id)).total_amount || 0) } : null,
      overdueCount: Number(g1Overdue) + Number(g3Overdue) };
  });
  const userGroups = new Map();
  for (const client of clientRows) {
    const group = userGroups.get(client.assignedUser) || { user: client.assignedUser, totalClients: 0, gstr1Filed: 0, gstr3bFiled: 0, feeBilled: 0, feeCollected: 0 };
    group.totalClients++; if (client.gstr1Status === 'Filed') group.gstr1Filed++;
    if (client.gstr3bStatus === 'Filed') group.gstr3bFiled++;
    group.feeBilled += client.billed; group.feeCollected += client.paid; userGroups.set(client.assignedUser, group);
  }
  const dueG1 = suiteDeadline(period, 11), dueG3B = suiteDeadline(period, 20);
  return res.json({ generatedAt: new Date().toISOString(), firmName: (await pool.query("SELECT value FROM app_settings WHERE key='firmName'")).rows[0]?.value || 'My Audit Firm', period,
    kpis: { totalClients: clients.length, gstr1Filed, gstr3bFiled, overdueReturns, feeBilled: reportAmount(feeBilled), feeCollected: reportAmount(feeCollected),
      feeOutstanding: reportAmount(Math.max(0, feeBilled - feeCollected)), openNotices, overdueNotices, intakePending, reconPendingClients },
    clients: clientRows, byAssignedUser: [...userGroups.values()].map((row) => ({ ...row, feeBilled: reportAmount(row.feeBilled), feeCollected: reportAmount(row.feeCollected) })),
    topOutstanding: [...clientRows].filter((row) => row.balance > 0).sort((a, b) => b.balance - a.balance).slice(0, 10)
      .map((row) => ({ clientId: row.clientId, clientName: row.clientName, balance: row.balance })),
    topOverdue: [...clientRows].filter((row) => row.overdueCount > 0).sort((a, b) => b.overdueCount - a.overdueCount).slice(0, 10)
      .map((row) => ({ clientId: row.clientId, clientName: row.clientName, overdueCount: row.overdueCount })),
    noticesSummary: { open: openNotices, overdue: overdueNotices, highPriority: notices.reduce((sum, row) => sum + Number(row.high_count || 0), 0) },
    deadlines: { gstr1DueDate: dueG1, gstr3bDueDate: dueG3B, daysToGstr1: suiteDaysFrom(dueG1), daysToGstr3b: suiteDaysFrom(dueG3B) },
  });
});

app.post('/api/reports/mis/log', adminOnly, async (req, res) => {
  const reportType = str(req.body.report_type);
  if (!['client_monthly', 'firm_monthly'].includes(reportType)) throw httpError(400, 'Report type must be client_monthly or firm_monthly');
  const period = reportPeriod(req.body.period);
  let clientId = null;
  if (reportType === 'client_monthly') clientId = numericIdParam(req.body.client_id);
  else if (req.body.client_id) throw httpError(400, 'Firm reports cannot include a client_id');
  const notes = str(req.body.notes).slice(0, 500) || null;
  const { rows } = await pool.query(`INSERT INTO mis_reports (report_type,client_id,period,generated_by,notes)
    VALUES ($1,$2,$3,$4,$5) RETURNING id,report_type,client_id,period,generated_at,generated_by,notes`,
  [reportType, clientId, period, req.user.username, notes]);
  res.status(201).json({ ...rows[0], id: String(rows[0].id), client_id: rows[0].client_id == null ? null : String(rows[0].client_id) });
});

app.get('/api/reports/mis/log', adminOnly, async (_req, res) => {
  const { rows } = await pool.query(`SELECT r.id,r.report_type,r.client_id,r.period,r.generated_at,r.generated_by,r.notes,c.name AS client_name
    FROM mis_reports r LEFT JOIN clients c ON c.id=r.client_id ORDER BY r.generated_at DESC,r.id DESC LIMIT 50`);
  res.json(rows.map((row) => ({ ...row, id: String(row.id), client_id: row.client_id == null ? null : String(row.client_id) })));
});

app.get('/api/exports/gstr1-entries', adminOnly, async (req, res) => {
  const params = [], where = [];
  if (req.query.period) { params.push(reportPeriod(req.query.period)); where.push(`f.period=$${params.length}`); }
  const { rows } = await pool.query(`SELECT e.id,e.filing_id,c.name AS client_name,c.gstin,f.period,e.section,e.data
    FROM gstr1_entries e JOIN filings f ON f.id=e.filing_id JOIN clients c ON c.id=f.client_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY f.period DESC,c.name,e.section,e.id`, params);
  res.json(rows.map((row) => ({ id: String(row.id), filing_id: String(row.filing_id), client_name: row.client_name, gstin: row.gstin || '',
    period: row.period, section: row.section, invoice_no: row.data?.invoiceNumber || row.data?.invoice_no || '',
    invoice_date: row.data?.invoiceDate || row.data?.invoice_date || '', taxable_value: row.data?.taxableValue ?? row.data?.taxable_value ?? '',
    igst: row.data?.igst ?? '', cgst: row.data?.cgst ?? '', sgst: row.data?.sgst ?? '', cess: row.data?.cess ?? row.data?.cess_amount ?? '',
    data_json: JSON.stringify(row.data || {}) })));
});

app.get('/api/exports/gstr3b', adminOnly, async (req, res) => {
  const params = [], where = [];
  if (req.query.period) { params.push(reportPeriod(req.query.period)); where.push(`f.period=$${params.length}`); }
  const { rows } = await pool.query(`SELECT f.id AS filing_id,c.name AS client_name,c.gstin,f.period,f.status,
      to_char(f.filing_date,'YYYY-MM-DD') AS filing_date,f.payment_status,f.prof_fee,f.turnover,f.amount_payable,
      f.challan_no,f.arn,d.data FROM filings f JOIN clients c ON c.id=f.client_id
      LEFT JOIN gstr3b_data d ON d.filing_id=f.id WHERE f.return_type='GSTR-3B' ${where.length ? `AND ${where.join(' AND ')}` : ''}
      ORDER BY f.period DESC,c.name`, params);
  res.json(rows.map((row) => {
    const data = row.data || {}, outward = data.outward || {}, itc = data.itc_available || {}, payment = data.payment || {};
    return { filing_id: String(row.filing_id), client_name: row.client_name, gstin: row.gstin || '', period: row.period,
      status: row.status, filing_date: row.filing_date || '', payment_status: row.payment_status, prof_fee: Number(row.prof_fee || 0),
      turnover: Number(row.turnover ?? outward.taxable?.taxable_value ?? 0), amount: Number(row.amount_payable || 0), challan: row.challan_no || '', arn: row.arn || '',
      outward_taxable: Number(outward.taxable?.taxable_value || 0), zero_rated: Number(outward.zero_rated?.taxable_value || 0),
      nil_exempt: Number(outward.nil_exempt?.taxable_value || 0), itc_net: reportTaxTotal(itc.net_itc),
      payment_igst: Number(payment.igst?.cash_paid || 0), payment_cgst: Number(payment.cgst?.cash_paid || 0),
      payment_sgst: Number(payment.sgst?.cash_paid || 0), payment_cess: Number(payment.cess?.cash_paid || 0), data_json: JSON.stringify(data) };
  }));
});

app.get('/api/exports/intake-summary', adminOnly, async (req, res) => {
  const params = [], where = [];
  if (req.query.period) { params.push(reportPeriod(req.query.period)); where.push(`i.period=$${params.length}`); }
  const condition = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [{ rows }, { rows: counts }] = await Promise.all([
    pool.query(`SELECT i.id,i.client_id,c.name AS client_name,c.gstin,i.period,i.intake_type,i.suggested_section,i.status,
      i.parsed_data,i.clarifications,i.source_filename,i.created_by,i.created_at,i.updated_at
      FROM invoice_intake i JOIN clients c ON c.id=i.client_id ${condition} ORDER BY i.created_at DESC,i.id DESC`, params),
    pool.query(`SELECT i.intake_type,i.status,count(*)::int AS count FROM invoice_intake i ${condition} GROUP BY i.intake_type,i.status`, params),
  ]);
  res.json({ summary: counts, rows: rows.map((row) => ({ ...row, id: String(row.id), client_id: String(row.client_id),
    parsed_data_json: JSON.stringify(row.parsed_data || {}), clarifications_json: JSON.stringify(row.clarifications || []) })) });
});

const DEFAULT_AUTOMATION_CONFIG = Object.freeze({ enabled: true, task_lead_days: 3,
  auto_task_for: ['GSTR-1', 'GSTR-3B'], escalate_after_due_days: 1 });
async function getAutomationConfig() {
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key='automation_config'");
  if (!rows.length) return { ...DEFAULT_AUTOMATION_CONFIG };
  try {
    const saved = JSON.parse(rows[0].value || '{}');
    return { enabled: saved.enabled === true,
      task_lead_days: Number.isInteger(Number(saved.task_lead_days)) ? Math.max(0, Math.min(60, Number(saved.task_lead_days))) : 3,
      auto_task_for: Array.isArray(saved.auto_task_for) ? saved.auto_task_for.filter((type) => ['GSTR-1', 'GSTR-3B'].includes(type)) : ['GSTR-1', 'GSTR-3B'],
      escalate_after_due_days: Number.isInteger(Number(saved.escalate_after_due_days)) ? Math.max(1, Math.min(90, Number(saved.escalate_after_due_days))) : 1 };
  } catch { return { ...DEFAULT_AUTOMATION_CONFIG }; }
}

app.get('/api/automation/config', adminOnly, async (_req, res) => res.json(await getAutomationConfig()));
app.put('/api/automation/config', adminOnly, async (req, res) => {
  const body = req.body;
  if (!isPlainObject(body)) throw httpError(400, 'Automation settings must be a JSON object');
  const enabled = body.enabled === undefined ? (await getAutomationConfig()).enabled : body.enabled;
  if (typeof enabled !== 'boolean') throw httpError(400, 'Enabled must be true or false');
  const taskLeadDays = Number(body.task_lead_days ?? DEFAULT_AUTOMATION_CONFIG.task_lead_days);
  if (!Number.isInteger(taskLeadDays) || taskLeadDays < 0 || taskLeadDays > 60) throw httpError(400, 'Task lead days must be a whole number from 0 to 60');
  const escalationDays = Number(body.escalate_after_due_days ?? DEFAULT_AUTOMATION_CONFIG.escalate_after_due_days);
  if (!Number.isInteger(escalationDays) || escalationDays < 1 || escalationDays > 90) throw httpError(400, 'Escalation days must be a whole number from 1 to 90');
  const requestedTypes = body.auto_task_for ?? DEFAULT_AUTOMATION_CONFIG.auto_task_for;
  if (!Array.isArray(requestedTypes) || requestedTypes.some((type) => !['GSTR-1', 'GSTR-3B'].includes(type)))
    throw httpError(400, 'Automatic reminders may include only GSTR-1 and GSTR-3B');
  const config = { enabled, task_lead_days: taskLeadDays, auto_task_for: [...new Set(requestedTypes)], escalate_after_due_days: escalationDays };
  await pool.query("INSERT INTO app_settings(key,value) VALUES ('automation_config',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify(config)]);
  res.json(config);
});

async function createAutomationTask(filing, kind) {
  const returnType = filing.return_type, prefix = kind === 'escalation' ? 'escalation' : 'task';
  const runKey = `${prefix}:${returnType}:${filing.period}:client:${filing.client_id}`;
  const isEscalation = kind === 'escalation';
  const daysUntil = suiteDaysFrom(filing.due_date);
  const title = isEscalation ? `Escalation — ${returnType} overdue ${filing.client_name} ${filing.period}` :
    `Send data reminder — ${returnType} ${filing.client_name} ${filing.period}`;
  const notes = isEscalation ? `Auto-generated escalation: ${returnType} for ${filing.client_name} is overdue since ${filing.due_date}.` :
    `Auto-generated reminder: ${returnType} for ${filing.client_name} is due on ${filing.due_date}.`;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const inserted = await db.query(`INSERT INTO automation_runs(run_key,kind,details) VALUES ($1,$2,$3)
      ON CONFLICT(run_key) DO NOTHING RETURNING id`, [runKey, kind === 'escalation' ? 'escalation' : 'task_reminder',
      { clientId: Number(filing.client_id), period: filing.period, returnType, dueDate: filing.due_date }]);
    if (!inserted.rowCount) { await db.query('ROLLBACK'); return false; }
    await db.query(`INSERT INTO tasks(title,client_id,due_date,priority,status,notes)
      VALUES ($1,$2,$3,$4,'Open',$5)`, [title, filing.client_id, filing.due_date,
      isEscalation || daysUntil <= 1 ? 'High' : 'Medium', notes]);
    await db.query('COMMIT');
    return true;
  } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
  finally { db.release(); }
}

async function runComplianceAutomation() {
  const config = await getAutomationConfig();
  const result = { ok: true, enabled: config.enabled, created: 0, escalations: 0, skipped: 0, scanned: 0 };
  if (!config.enabled) return result;
  const { rows } = await pool.query(`SELECT f.id,f.client_id,f.return_type,f.period,to_char(f.due_date,'YYYY-MM-DD') AS due_date,c.name AS client_name
    FROM filings f JOIN clients c ON c.id=f.client_id WHERE f.status='Pending' AND f.due_date IS NOT NULL
      AND f.return_type=ANY($1::varchar[]) ORDER BY f.due_date,f.id`, [['GSTR-1', 'GSTR-3B']]);
  result.scanned = rows.length;
  for (const filing of rows) {
    const daysUntil = suiteDaysFrom(filing.due_date);
    if (config.auto_task_for.includes(filing.return_type) && daysUntil >= 0 && daysUntil <= config.task_lead_days) {
      if (await createAutomationTask(filing, 'task_reminder')) result.created++; else result.skipped++;
    }
    if (daysUntil <= -config.escalate_after_due_days) {
      if (await createAutomationTask(filing, 'escalation')) result.escalations++; else result.skipped++;
    }
  }
  return result;
}

app.post('/api/automation/run', adminOnly, async (_req, res) => res.json(await runComplianceAutomation()));
app.get('/api/automation/runs', adminOnly, async (_req, res) => {
  const { rows } = await pool.query('SELECT id,run_key,kind,details,created_at FROM automation_runs ORDER BY created_at DESC,id DESC LIMIT 20');
  res.json(rows);
});

app.get('/api/briefing', async (req, res) => {
  const admin = req.user.role === 'Admin';
  const clientResult = admin ? null : await pool.query('SELECT id FROM clients WHERE assigned_user=$1', [req.user.username]);
  const clientIds = admin ? null : clientResult.rows.map((row) => Number(row.id));
  const today = suiteToday(), weekEnd = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
  const filingWhere = admin ? '' : ' AND f.client_id=ANY($1::integer[])';
  const filingTodayIdx = admin ? 1 : 2, filingWeekIdx = admin ? 2 : 3;
  const [filings, tasks, notices, intake, fees, backupConfig] = await Promise.all([
    pool.query(`SELECT count(*) FILTER (WHERE f.return_type='GSTR-1' AND f.due_date >= $${filingTodayIdx} AND f.due_date <= $${filingWeekIdx})::int AS g1_week,
      count(*) FILTER (WHERE f.return_type='GSTR-3B' AND f.due_date >= $${filingTodayIdx} AND f.due_date <= $${filingWeekIdx})::int AS g3_week,
      count(*) FILTER (WHERE f.due_date < $${filingTodayIdx})::int AS overdue
      FROM filings f JOIN clients c ON c.id=f.client_id WHERE f.status='Pending' AND f.return_type=ANY($${admin ? 3 : 4}::varchar[])${filingWhere}`,
    admin ? [today, weekEnd, ['GSTR-1', 'GSTR-3B']] : [clientIds, today, weekEnd, ['GSTR-1', 'GSTR-3B']]),
    admin ? pool.query("SELECT count(*)::int AS count FROM tasks WHERE status='Open' AND priority='High'") :
      pool.query("SELECT count(*)::int AS count FROM tasks t LEFT JOIN clients c ON c.id=t.client_id WHERE t.status='Open' AND t.priority='High' AND (t.client_id IS NULL OR c.assigned_user=$1)", [req.user.username]),
    pool.query(`SELECT count(*) FILTER (WHERE response_due_date >= $${admin ? 1 : 2} AND response_due_date <= $${admin ? 2 : 3})::int AS week,
      count(*) FILTER (WHERE response_due_date < $${admin ? 1 : 2})::int AS overdue FROM notices
      WHERE status<>ALL($${admin ? 3 : 4}::varchar[])${admin ? '' : ' AND client_id=ANY($1::integer[])'}`,
    admin ? [today, weekEnd, ['Closed', 'Dropped']] : [clientIds, today, weekEnd, ['Closed', 'Dropped']]),
    admin ? pool.query("SELECT count(*)::int AS count FROM invoice_intake WHERE status='needs_clarification'") :
      pool.query("SELECT count(*)::int AS count FROM invoice_intake WHERE status='needs_clarification' AND client_id=ANY($1::integer[])", [clientIds]),
    admin ? pool.query(`WITH billed AS (SELECT client_id,SUM(prof_fee) AS amount FROM filings
        WHERE return_type='GSTR-3B' AND status='Filed' GROUP BY client_id),
      paid AS (SELECT client_id,SUM(amount) AS amount FROM fee_payments GROUP BY client_id)
      SELECT COALESCE(SUM(b.amount),0) AS billed,COALESCE(SUM(p.amount),0) AS paid,
        count(*) FILTER (WHERE COALESCE(b.amount,0)>COALESCE(p.amount,0))::int AS pending_clients
      FROM billed b FULL JOIN paid p USING(client_id)`) :
      pool.query(`WITH billed AS (SELECT client_id,SUM(prof_fee) AS amount FROM filings WHERE client_id=ANY($1::integer[])
          AND return_type='GSTR-3B' AND status='Filed' GROUP BY client_id),
        paid AS (SELECT client_id,SUM(amount) AS amount FROM fee_payments WHERE client_id=ANY($1::integer[]) GROUP BY client_id)
        SELECT COALESCE(SUM(b.amount),0) AS billed,COALESCE(SUM(p.amount),0) AS paid,
          count(*) FILTER (WHERE COALESCE(b.amount,0)>COALESCE(p.amount,0))::int AS pending_clients
        FROM billed b FULL JOIN paid p USING(client_id)`, [clientIds]),
    getBackupMirrorConfig(),
  ]);
  const billed = Number(fees.rows[0]?.billed || 0), paid = Number(fees.rows[0]?.paid || 0);
  const lastBackup = backupConfig.last_synced_at || lastBackupInfo()?.modifiedAt || null;
  const data = { date: today, gstr1DueThisWeek: Number(filings.rows[0]?.g1_week || 0), gstr3bDueThisWeek: Number(filings.rows[0]?.g3_week || 0),
    overdueReturns: Number(filings.rows[0]?.overdue || 0), highPriorityOpenTasks: Number(tasks.rows[0]?.count || 0),
    noticesDueThisWeek: Number(notices.rows[0]?.week || 0), noticesOverdue: Number(notices.rows[0]?.overdue || 0),
    intakeNeedsClarification: Number(intake.rows[0]?.count || 0), feeOutstandingTotal: reportAmount(Math.max(0, billed - paid)),
    feePendingClients: Number(fees.rows[0]?.pending_clients || 0), lastBackupAt: lastBackup, uptimeSec: Math.floor(process.uptime()) };
  data.items = [
    { icon: 'file-clock', label: 'GSTR-1 due this week', count: data.gstr1DueThisWeek, link: 'filings' },
    { icon: 'file-check-2', label: 'GSTR-3B due this week', count: data.gstr3bDueThisWeek, link: 'filings' },
    { icon: 'triangle-alert', label: 'Overdue returns', count: data.overdueReturns, link: 'filings' },
    { icon: 'list-todo', label: 'High priority tasks', count: data.highPriorityOpenTasks, link: 'tasks' },
    { icon: 'gavel', label: 'Notices due this week', count: data.noticesDueThisWeek, link: 'notices' },
    { icon: 'calendar-clock', label: 'Overdue notices', count: data.noticesOverdue, link: 'notices' },
    { icon: 'file-warning', label: 'Intake clarification', count: data.intakeNeedsClarification, link: 'intake' },
    { icon: 'wallet', label: 'Fee outstanding', count: data.feeOutstandingTotal, link: 'fees' },
  ];
  res.json(data);
});

/* ---------- automatic backups ---------- */
/* node-cron writes a full JSON backup to the backups/ folder next to this file
   every day at 14:00 (server time; set CRON_TIMEZONE in .env to change the
   timezone, e.g. CRON_TIMEZONE=Asia/Kolkata). The same export runs on demand
   via POST /api/backup (admin). Files older than 30 days are removed. */
const BACKUP_DIR = process.env.GST_BACKUP_DIR || path.join(__dirname, 'backups');
const BACKUP_MIRROR_DIR = process.env.BACKUP_MIRROR_DIR ? path.resolve(process.env.BACKUP_MIRROR_DIR) : '';
const BACKUP_KEEP_DAYS = 30;
const BACKUP_MIRROR_CONFIG_KEY = 'backup_mirror_config';
const DEFAULT_BACKUP_MIRROR_CONFIG = Object.freeze({ enabled: false, mirror_path: '', auto_verify: true, last_synced_at: '', last_synced_file: '' });

async function getBackupMirrorConfig() {
  const { rows } = await pool.query('SELECT value FROM app_settings WHERE key=$1', [BACKUP_MIRROR_CONFIG_KEY]);
  if (!rows.length) return BACKUP_MIRROR_DIR
    ? { ...DEFAULT_BACKUP_MIRROR_CONFIG, enabled: true, mirror_path: BACKUP_MIRROR_DIR, hasConfig: false }
    : { ...DEFAULT_BACKUP_MIRROR_CONFIG, hasConfig: false };
  try {
    const saved = JSON.parse(rows[0].value || '{}');
    return { enabled: saved.enabled === true, mirror_path: str(saved.mirror_path), auto_verify: saved.auto_verify !== false,
      last_synced_at: str(saved.last_synced_at), last_synced_file: str(saved.last_synced_file), hasConfig: true };
  } catch { return { ...DEFAULT_BACKUP_MIRROR_CONFIG, hasConfig: true }; }
}

function backupMirrorAllowedRoots() {
  const configured = str(process.env.GST_BACKUP_MIRROR_ALLOWED_ROOTS);
  return [...new Set([...(configured ? configured.split(path.delimiter) : []), os.homedir(), __dirname]
    .map((root) => str(root)).filter(Boolean).map((root) => path.resolve(root)))];
}

function ensureBackupMirrorPath(value, testWrite = false) {
  const raw = str(value);
  if (!raw || raw.includes('\0') || /(^|[\\/])\.\.([\\/]|$)/.test(raw))
    throw httpError(400, 'Mirror path must be absolute and cannot contain parent-directory traversal.');
  if (!path.isAbsolute(raw)) throw httpError(400, 'Mirror path must be an absolute server path.');
  const target = path.resolve(raw);
  const roots = backupMirrorAllowedRoots();
  const lexicallyAllowed = roots.some((root) => {
    const relative = path.relative(root, target);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
  if (!lexicallyAllowed) throw httpError(400, 'Mirror path must be inside an allowed folder (user profile or gst-backend), or under GST_BACKUP_MIRROR_ALLOWED_ROOTS.');
  const realRoots = roots.map((root) => { try { return fs.realpathSync(root); } catch { return ''; } }).filter(Boolean);
  let existingAncestor = target;
  while (!fs.existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) break;
    existingAncestor = parent;
  }
  const ancestorRealPath = fs.realpathSync(existingAncestor);
  const ancestorAllowed = realRoots.some((root) => {
    const relative = path.relative(root, ancestorRealPath);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
  if (!ancestorAllowed) throw httpError(400, 'Mirror path resolves outside the allowed folders.');
  fs.mkdirSync(target, { recursive: true });
  const realTarget = fs.realpathSync(target);
  const allowed = roots.some((root) => {
    try {
      const realRoot = fs.realpathSync(root);
      const relative = path.relative(realRoot, realTarget);
      return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    } catch { return false; }
  });
  if (!allowed) throw httpError(400, 'Mirror path must be inside an allowed folder (user profile or gst-backend), or under GST_BACKUP_MIRROR_ALLOWED_ROOTS.');
  if (testWrite) {
    const probe = path.join(realTarget, `.gst-desk-mirror-${crypto.randomBytes(10).toString('hex')}.tmp`);
    try { fs.writeFileSync(probe, 'GST Desk backup mirror write test', { flag: 'wx' }); }
    catch (error) { throw httpError(400, `Mirror folder is not writable: ${error.message}`); }
    finally { try { fs.unlinkSync(probe); } catch { /* only the uniquely named probe is ours */ } }
  }
  return realTarget;
}

async function saveBackupMirrorConfig(config) {
  const saved = { enabled: config.enabled === true, mirror_path: str(config.mirror_path), auto_verify: config.auto_verify !== false,
    last_synced_at: str(config.last_synced_at), last_synced_file: str(config.last_synced_file) };
  await pool.query(`INSERT INTO app_settings(key,value) VALUES ($1,$2)
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [BACKUP_MIRROR_CONFIG_KEY, JSON.stringify(saved)]);
  return saved;
}

app.get('/api/backup-mirror/config', adminOnly, async (_req, res) => {
  const config = await getBackupMirrorConfig();
  res.json({ enabled: config.enabled, mirror_path: config.mirror_path, last_synced_at: config.last_synced_at,
    last_synced_file: config.last_synced_file, hasConfig: config.hasConfig });
});

app.put('/api/backup-mirror/config', adminOnly, async (req, res) => {
  if (!isPlainObject(req.body) || (req.body.enabled !== undefined && typeof req.body.enabled !== 'boolean'))
    throw httpError(400, 'Backup mirror settings must include enabled as true or false.');
  const current = await getBackupMirrorConfig();
  const enabled = req.body.enabled === undefined ? current.enabled : req.body.enabled;
  const rawPath = req.body.mirror_path === undefined ? current.mirror_path : str(req.body.mirror_path);
  if (enabled && !rawPath) throw httpError(400, 'Choose a mirror folder before enabling backup mirroring.');
  const mirrorPath = rawPath ? ensureBackupMirrorPath(rawPath, true) : '';
  const saved = await saveBackupMirrorConfig({ ...current, enabled, mirror_path: mirrorPath });
  res.json({ enabled: saved.enabled, mirror_path: saved.mirror_path, last_synced_at: saved.last_synced_at,
    last_synced_file: saved.last_synced_file, hasConfig: true });
});

function lastBackupInfo() {
  try {
    const files = fs.readdirSync(BACKUP_DIR)
      .filter((name) => /^gst-backup-\d{4}-\d{2}-\d{2}\.json$/.test(name))
      .map((name) => ({ file: path.join(BACKUP_DIR, name), stat: fs.statSync(path.join(BACKUP_DIR, name)) }))
      .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    return files.length ? { file: files[0].file, modifiedAt: files[0].stat.mtime.toISOString() } : null;
  } catch { return null; }
}

async function exportData() {
  const [clients, filings, tasks, settings, entries, gstr3bRows, gstr2bRows] = await Promise.all([
    pool.query(`SELECT ${CLIENT_COLS} FROM clients ORDER BY id`),
    pool.query(`SELECT ${FILING_COLS('f.')},
                       EXISTS(SELECT 1 FROM gstr2b_imports i WHERE i.filing_id=f.id) AS has_gstr2b
                  FROM filings f ORDER BY f.id`),
    pool.query(`SELECT ${TASK_COLS()} FROM tasks ORDER BY id`),
    pool.query('SELECT key, value FROM app_settings WHERE key=ANY($1::varchar[])', [['firmName', LATE_FEE_CONFIG_KEY]]),
    pool.query('SELECT id, filing_id, section, data, updated_at FROM gstr1_entries ORDER BY id'),
    pool.query('SELECT filing_id, data, updated_at FROM gstr3b_data ORDER BY filing_id'),
    pool.query('SELECT filing_id, period, imported_at, raw_json, itc_summary FROM gstr2b_imports ORDER BY filing_id'),
  ]);
  const savedSettings = Object.fromEntries(settings.rows.map((row) => [row.key, row.value]));
  let savedLateFeeConfig = { ...DEFAULT_LATE_FEE_CONFIG };
  if (savedSettings[LATE_FEE_CONFIG_KEY]) {
    try { savedLateFeeConfig = { ...DEFAULT_LATE_FEE_CONFIG, ...JSON.parse(savedSettings[LATE_FEE_CONFIG_KEY]) }; }
    catch { /* use safe defaults in the export if the stored JSON is corrupt */ }
  }
  return {
    app: 'GST Desk', exportedAt: new Date().toISOString(), apiVersion: API_VERSION,
    clients: clients.rows.map(mapClient),
    filings: filings.rows.map(mapFiling),
    tasks: tasks.rows.map(mapTask),
    gstr1Entries: entries.rows.map(mapGstr1Entry),
    gstr3bData: gstr3bRows.rows.map((row) => ({ filingId: String(row.filing_id), data: row.data || {} })),
    gstr2bImports: gstr2bRows.rows.map((row) => ({ filingId: String(row.filing_id), period: row.period,
      importedAt: row.imported_at, rawJson: row.raw_json || {}, itcSummary: row.itc_summary || {} })),
    settings: { firmName: savedSettings.firmName || 'My Audit Firm', lateFeeConfig: savedLateFeeConfig },
  };
}

async function runBackup() {
  const data = await exportData();
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const file = path.join(BACKUP_DIR, 'gst-backup-' + isoLocal(new Date()) + '.json');
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  const cutoff = Date.now() - BACKUP_KEEP_DAYS * 86400000;
  for (const f of fs.readdirSync(BACKUP_DIR)) {
    const m = f.match(/^gst-backup-(\d{4}-\d{2}-\d{2})\.json$/);
    if (m && new Date(m[1] + 'T23:59:59').getTime() < cutoff) { try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch { /* keep going */ } }
  }
  let mirrorFile = null, mirrorError = null;
  const mirrorConfig = await getBackupMirrorConfig();
  if (mirrorConfig.enabled && mirrorConfig.mirror_path) {
    try {
      const mirrorDir = ensureBackupMirrorPath(mirrorConfig.mirror_path);
      mirrorFile = path.join(mirrorDir, path.basename(file));
      fs.copyFileSync(file, mirrorFile);
      if (mirrorConfig.auto_verify) {
        const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        const mirroredHash = crypto.createHash('sha256').update(fs.readFileSync(mirrorFile)).digest('hex');
        if (sourceHash !== mirroredHash) throw new Error('Backup mirror verification hash did not match');
      }
      const syncedAt = new Date().toISOString();
      await saveBackupMirrorConfig({ ...mirrorConfig, last_synced_at: syncedAt, last_synced_file: mirrorFile });
      await pool.query(`INSERT INTO automation_runs(run_key,kind,details) VALUES ($1,'backup_sync',$2)
        ON CONFLICT(run_key) DO NOTHING`, [`backup_sync:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`,
        { localFile: file, mirrorFile, verified: mirrorConfig.auto_verify }]);
      console.log(`🗂 Backup mirrored: ${mirrorFile}`);
    } catch (e) {
      mirrorFile = null;
      mirrorError = e.message;
      console.warn(`⚠ Backup mirror failed (${mirrorConfig.mirror_path}): ${e.message}`);
    }
  }
  return { ok: true, file, mirrorFile, mirrorError, clients: data.clients.length, filings: data.filings.length, tasks: data.tasks.length, entries: data.gstr1Entries.length };
}

app.get('/api/backup/export', adminOnly, async (req, res) => {
  res.json(await exportData());
});

app.post('/api/backup', adminOnly, async (req, res) => {
  res.json(await runBackup());
});

app.post('/api/backup-mirror/sync', adminOnly, async (_req, res) => {
  const result = await runBackup();
  const config = await getBackupMirrorConfig();
  res.json({ ok: true, localFile: result.file, mirrorFile: result.mirrorFile, copied: !!result.mirrorFile,
    message: result.mirrorFile ? 'Latest backup mirrored successfully.' : !config.enabled ? 'Backup mirror is disabled; local backup completed.' :
      `Local backup completed, but mirroring failed: ${result.mirrorError || 'unknown error'}`,
    mirrorError: result.mirrorError || null });
});

/* ---------- danger zone ---------- */
/* "Clear All Data": removes every task, client and filing. Users are kept. */
app.delete('/api/data', adminOnly, async (req, res) => {
  await pool.query('BEGIN');
  try {
    await pool.query('DELETE FROM tasks');
    await pool.query('DELETE FROM clients');   // filings go too (ON DELETE CASCADE)
    await pool.query('COMMIT');
  } catch (e) {
    await pool.query('ROLLBACK');
    throw e;
  }
  res.json({ ok: true });
});

/* ---------- backup restore ---------- */
/* Replaces clients/filings/tasks/GSTR-1 entries with the contents of a JSON backup
   (the file produced by "Export Full Backup"). Old client ids are remapped,
   unknown users in assignments are cleared, duplicate filings are skipped. */
app.post('/api/restore', adminOnly, async (req, res) => {
  const d = req.body || {};
  if (!Array.isArray(d.clients)) throw httpError(400, 'Backup must contain a "clients" array');
  const results = { clients: 0, filings: 0, tasks: 0, entries: 0, gstr3bRows: 0, gstr2bRows: 0 };
  await pool.query('BEGIN');
  try {
    await pool.query('DELETE FROM tasks');
    await pool.query('DELETE FROM gstr1_entries');
    await pool.query('DELETE FROM filings');
    await pool.query('DELETE FROM clients');
    const map = {};
    for (const item of d.clients) {
      const name = str(item.name);
      if (!name) continue;
      const gstin = str(item.gstin).toUpperCase();
      const assigned = Array.isArray(item.assignedUsers) ? str(item.assignedUsers[0]) : str(item.assigned_user);
      let assigned_user = assigned || null;
      if (assigned_user) {
        const u = await pool.query('SELECT 1 FROM users WHERE username=$1', [assigned_user]);
        if (!u.rowCount) assigned_user = null;
      }
      const { rows } = await pool.query(
        `INSERT INTO clients (name, gstin, state, category, registration_date, authorized_person,
                              contact_person, email, phone, notes, assigned_user)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [name.slice(0, 200), /^[0-9A-Z]{15}$/.test(gstin) ? gstin : null, nullIfEmpty(item.state),
         CATEGORIES.includes(str(item.category)) ? str(item.category) : 'Regular',
         parseAnyDate(item.registrationDate ?? item.registration_date),
         nullIfEmpty(item.authorizedPerson ?? item.authorized_person),
         nullIfEmpty(item.contactName ?? item.contact_person),
         nullIfEmpty(item.email), nullIfEmpty(item.phone), nullIfEmpty(item.notes), assigned_user]);
      map[String(item.id ?? rows[0].id)] = rows[0].id;
      results.clients++;
    }
    const filingMap = {};
    for (const item of (d.filings || [])) {
      const clientId = map[String(item.clientId ?? item.client_id)];
      const returnType = str(item.returnType ?? item.return_type).slice(0, 30);
      const period = str(item.period).slice(0, 10);
      if (!clientId || !returnType || !period) continue;
      const status = FILING_STATUSES.includes(str(item.status)) ? str(item.status) : 'Pending';
      const psRaw = str(item.paymentStatus ?? item.payment_status);
      const payment_status = PAYMENT_STATUSES.includes(psRaw) ? psRaw : 'Pending';
      const r = await pool.query(
        `INSERT INTO filings (client_id, return_type, period, due_date, status, filing_date,
                              payment_status, amount_payable, challan_no, turnover, prof_fee, notes, arn, acknowledgment_date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (client_id, return_type, period) DO NOTHING RETURNING id`,
        [clientId, returnType, period, parseAnyDate(item.dueDate ?? item.due_date), status,
         parseAnyDate(item.filingDate ?? item.filing_date), payment_status,
         safeNum(item.amount ?? item.amount_payable) ?? 0, nullIfEmpty(item.challanNo ?? item.challan_no),
         safeNum(item.turnover), safeNum(item.profFee ?? item.prof_fee) ?? 0, nullIfEmpty(item.notes),
         nullIfEmpty(item.arn), parseAnyDate(item.acknowledgmentDate ?? item.acknowledgment_date)]);
      let newId = null;
      if (r.rowCount) {
        newId = r.rows[0].id;
        results.filings++;
      } else {
        // A duplicate filing is kept as-is, but its GSTR-1 entries still need
        // to attach to it when the backup is restored.
        const existing = await pool.query(
          'SELECT id FROM filings WHERE client_id=$1 AND return_type=$2 AND period=$3',
          [clientId, returnType, period]);
        newId = existing.rows[0] ? existing.rows[0].id : null;
      }
      if (newId != null && item.id != null) filingMap[String(item.id)] = newId;
    }
    // Restore the JSONB GSTR-1 rows, remapping the old filing ids.
    for (const item of (d.gstr1Entries || [])) {
      const filingId = filingMap[String(item.filingId ?? item.filing_id)];
      const section = str(item.section).toLowerCase();
      const data = item.data;
      if (!filingId || !GSTR1_SECTION_KEYS.includes(section) || !isPlainObject(data)) continue;
      await pool.query(
        'INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,$2,$3)',
        [filingId, section, data]);
      results.entries++;
    }
    for (const item of (d.gstr3bData || [])) {
      const filingId = filingMap[String(item.filingId ?? item.filing_id)];
      if (!filingId || !isPlainObject(item.data)) continue;
      const data = validateGstr3bData(item.data);
      await pool.query(
        `INSERT INTO gstr3b_data (filing_id, data) VALUES ($1,$2)
         ON CONFLICT (filing_id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`, [filingId, data]);
      results.gstr3bRows++;
    }
    for (const item of (d.gstr2bImports || [])) {
      const filingId = filingMap[String(item.filingId ?? item.filing_id)];
      if (!filingId || !isPlainObject(item.rawJson ?? item.raw_json) ||
          !isPlainObject(item.itcSummary ?? item.itc_summary)) continue;
      const period = str(item.period).slice(0, 10) || null;
      const importedAt = new Date(item.importedAt ?? item.imported_at);
      const importedAtIso = Number.isNaN(importedAt.getTime()) ? null : importedAt.toISOString();
      await pool.query(
        `INSERT INTO gstr2b_imports (filing_id, period, imported_at, raw_json, itc_summary)
         VALUES ($1,$2,COALESCE($3::timestamptz,now()),$4,$5)
         ON CONFLICT (filing_id) DO UPDATE SET period=EXCLUDED.period, imported_at=EXCLUDED.imported_at,
           raw_json=EXCLUDED.raw_json, itc_summary=EXCLUDED.itc_summary`,
        [filingId, period, importedAtIso, item.rawJson ?? item.raw_json, item.itcSummary ?? item.itc_summary]);
      results.gstr2bRows++;
    }
    // A backup from an older version may carry fees on the GSTR-1: move them onto the GSTR-3B.
    for (const sql of MOVE_G1_FEES) await pool.query(sql);
    for (const item of (d.tasks || [])) {
      const title = str(item.title);
      if (!title) continue;
      const clientId = map[String(item.clientId ?? item.client_id)] || null;
      const priority = PRIORITIES.includes(str(item.priority)) ? str(item.priority) : 'Medium';
      const status = ['Open', 'Done'].includes(str(item.status)) ? str(item.status) : 'Open';
      await pool.query(
        'INSERT INTO tasks (title, client_id, due_date, priority, status, notes) VALUES ($1,$2,$3,$4,$5,$6)',
        [title.slice(0, 300), clientId, parseAnyDate(item.dueDate ?? item.due_date), priority, status, nullIfEmpty(item.notes)]);
      results.tasks++;
    }
    if (d.settings && str(d.settings.firmName)) {
      await pool.query(
        "INSERT INTO app_settings (key, value) VALUES ('firmName', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
        [str(d.settings.firmName)]);
    }
    if (d.settings && d.settings.lateFeeConfig !== undefined) {
      if (!isPlainObject(d.settings.lateFeeConfig)) throw httpError(400, 'Backup late-fee settings must be an object');
      const restoredConfig = { ...DEFAULT_LATE_FEE_CONFIG };
      for (const key of Object.keys(DEFAULT_LATE_FEE_CONFIG)) {
        if (!(key in d.settings.lateFeeConfig)) continue;
        const value = d.settings.lateFeeConfig[key];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1000000000)
          throw httpError(400, `Backup late-fee setting ${key} is invalid`);
        restoredConfig[key] = value;
      }
      await pool.query(
        'INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value',
        [LATE_FEE_CONFIG_KEY, JSON.stringify(restoredConfig)]);
    }
    // Keep id sequences ahead of the restored rows so future inserts don't clash.
    for (const t of ['clients', 'filings', 'tasks', 'gstr1_entries']) {
      await pool.query(`SELECT setval(pg_get_serial_sequence('${t}','id'), GREATEST((SELECT COALESCE(MAX(id),1) FROM ${t}), 1))`);
    }
    await pool.query('COMMIT');
  } catch (e) {
    await pool.query('ROLLBACK');
    throw e;
  }
  res.json({ ok: true, ...results });
});

/* ---------- serve the frontend + fallthrough ---------- */
const FRONTEND = path.join(__dirname, '..', 'gst-desk.html');
if (fs.existsSync(FRONTEND)) {
  // dotfiles:'allow' — the path is our own file, and without it a project
  // folder with a leading dot in its name (e.g. ".config" or "first.last")
  // would make the page answer 404.
  app.get(['/', '/gst-desk.html', '/index.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(FRONTEND, { dotfiles: 'allow' });
});
}
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

/* ---------- error handling ---------- */
app.use((err, req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    const portalPath = req.path.startsWith('/api/public/portal/');
    if (req.path.startsWith('/api/intake/') && req.path.endsWith('/vision-extract'))
      return res.status(status).json({ error: status === 413 ? 'AI Vision images must be 10 MB or smaller.' : 'Invalid AI Vision upload. Choose one supported image and try again.' });
    if (req.path.startsWith('/api/public/upload/') || req.path.startsWith('/api/public/portal/'))
      return res.status(status).json({ error: status === 413 ? 'Files must be 10 MB or smaller.' : 'Invalid upload. Choose one supported file and try again.',
        ...(portalPath ? { ok: false, message: status === 413 ? 'Files must be 10 MB or smaller.' : 'Invalid upload. Choose one supported file and try again.' } : {}) });
    if (req.path.startsWith('/api/notices/'))
      return res.status(status).json({ error: status === 413 ? 'Notice documents must be 10 MB or smaller.' : 'Invalid notice document upload.' });
    return res.status(status).json({ error: status === 413 ? 'Acknowledgment PDF must be 5 MB or smaller.' : 'Invalid acknowledgment PDF upload.' });
  }
  if (err && err.code === '23505') return res.status(409).json({ error: 'That record already exists' });
  if (err && err.code === '23503') return res.status(400).json({ error: 'Related record does not exist' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON in request body' });
  const status = err && err.status ? err.status : 500;
  if (status >= 500) console.error(err);
  const message = status >= 500 ? 'Server error' : err.message;
  res.status(status).json({ error: message,
    ...(req.path.startsWith('/api/public/portal/') ? { ok: false, message } : {}),
    ...(status < 500 && isPlainObject(err.body) ? err.body : {}) });
});

/* ---------- startup ---------- */
/* Bring rows written by the old simplified GSTR-1 invoice table into the new
   gstr1_entries store. A marker column on the legacy table makes this strictly
   one-time: editing or deleting the copied B2B entry never resurrects it on
   the next restart. Entries already carrying legacyInvoiceId (from an earlier
   build of this migration) are recognised and marked without being copied. */
async function migrateLegacyGstr1Invoices() {
  const exists = await pool.query("SELECT to_regclass('public.gstr1_invoices') AS table_name");
  if (!exists.rows[0].table_name) return;
  await pool.query('ALTER TABLE gstr1_invoices ADD COLUMN IF NOT EXISTS migrated_to_entry boolean NOT NULL DEFAULT false');
  const { rows } = await pool.query(
    `SELECT i.* FROM gstr1_invoices i
       JOIN filings f ON f.id = i.filing_id
      WHERE f.return_type = 'GSTR-1' AND i.migrated_to_entry = false
      ORDER BY i.id`);
  if (!rows.length) return;
  const seenRes = await pool.query(
    "SELECT data->>'legacyInvoiceId' AS legacy_id FROM gstr1_entries WHERE section='b2b' AND data ? 'legacyInvoiceId'");
  const seen = new Set(seenRes.rows.map((r) => String(r.legacy_id)));
  let added = 0, marked = 0;
  for (const inv of rows) {
    const mark = () => pool.query('UPDATE gstr1_invoices SET migrated_to_entry = true WHERE id=$1', [inv.id]);
    if (seen.has(String(inv.id))) {
      await mark();
      marked++;
      continue;
    }
    const gstin = String(inv.party_gstin || '').toUpperCase();
    const stateCode = gstin.slice(0, 2);
    const placeOfSupply = GST_STATE_NAMES[stateCode] ? stateCode + '-' + GST_STATE_NAMES[stateCode] : '';
    const taxableValue = Number(inv.taxable_value) || 0;
    const rate = Number(inv.tax_rate) || 0;
    const cgst = Number(inv.cgst) || 0;
    const sgst = Number(inv.sgst) || 0;
    const igst = Number(inv.igst) || 0;
    const invoiceDate = inv.invoice_date instanceof Date
      ? isoLocal(inv.invoice_date)
      : String(inv.invoice_date || '').slice(0, 10);
    const data = {
      gstin,
      receiverName: String(inv.company_name || ''),
      invoiceNumber: String(inv.invoice_no || ''),
      invoiceDate,
      invoiceValue: Math.round((taxableValue + cgst + sgst + igst) * 100) / 100,
      placeOfSupply,
      reverseCharge: 'N',
      applicableTaxRate: '',
      invoiceType: 'Regular B2B',
      ecommerceGstin: '',
      rate,
      taxableValue,
      cess: 0,
      hsn: String(inv.hsn_sac || ''),
      legacyInvoiceId: String(inv.id),
    };
    try {
      await pool.query(
        'INSERT INTO gstr1_entries (filing_id, section, data) VALUES ($1,$2,$3)',
        [inv.filing_id, 'b2b', data]);
      await mark();
      added++;
    } catch (err) {
      // One malformed legacy row must not stop the server from starting.
      console.warn(`⚠ Skipped legacy GSTR-1 invoice ${inv.id}: ${err.message}`);
    }
  }
  if (added || marked)
    console.log(`✔ Migrated ${added} legacy GSTR-1 invoice(s) to gstr1_entries (B2B)` + (marked ? `; ${marked} already present.` : '.'));
}

async function seedAdmin() {
  const { rows: [r] } = await pool.query('SELECT COUNT(*)::int AS n FROM users');
  if (r.n > 0) return;
  const pw = process.env.SEED_ADMIN_PASSWORD || 'admin123';
  await pool.query("INSERT INTO users (username, password, name, role) VALUES ('admin', $1, 'Administrator', 'Admin')",
    [await bcrypt.hash(pw, BCRYPT_ROUNDS)]);
  console.log('✔ Seeded admin account (username: admin). Password comes from SEED_ADMIN_PASSWORD in .env — change it after signing in.');
}

async function start() {
  const db = `${process.env.PGUSER || 'postgres'}@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || 5432}/${databaseName()}`;
  try {
    await pool.query('SELECT 1');
  } catch (e) {
    console.error(`✖ Cannot reach PostgreSQL (${db}): ${e.message}`);
    console.error('  Is the PostgreSQL service running? Is PGPASSWORD in .env correct?');
    process.exit(1);
  }
  try {
    await pool.query('SELECT 1 FROM users LIMIT 1');
  } catch (e) {
    if (e.code === '42P01') {
      console.error(`✖ The tables do not exist in "${db}". Create them first:`);
      console.error('    npm run db:init');
      process.exit(1);
    }
    throw e;
  }
  // Bring a database made by an older version up to date (adds a missing
  // column, moves old GSTR-1 fees). Each statement is safe to run again.
  for (const sql of UPGRADE_SQL) await pool.query(sql);
  await migrateLegacyGstr1Invoices();
  await seedAdmin();
  try {
    const mirror = await getBackupMirrorConfig();
    if (mirror.enabled && mirror.mirror_path) ensureBackupMirrorPath(mirror.mirror_path);
  } catch (error) { console.warn(`⚠ Backup mirror path check failed: ${error.message}`); }
  const server = app.listen(PORT, HOST, () => {
    console.log(`🚀 GST Desk is running: http://localhost:${PORT}/gst-desk.html`);
    console.log(`   API on http://localhost:${PORT}/api   (db: ${db})`);
    for (const url of lanUrls()) console.log(`🌐 Office LAN: ${url}`);
    console.log('   Keep this window open. Press Ctrl+C to stop.');
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') console.error(`✖ Port ${PORT} is already in use — GST Desk is probably already running. Open http://localhost:${PORT}/gst-desk.html in your browser.`);
    else console.error('✖ Could not start the server:', err.message);
    process.exit(1);
  });
  cron.schedule('0 14 * * *', () => {
    runBackup()
      .then((r) => console.log(`🗂 Auto-backup written: ${r.file} (${r.clients} clients, ${r.filings} filings, ${r.tasks} tasks)`))
      .catch((e) => console.error('Auto-backup failed: ' + e.message));
  }, { timezone: process.env.CRON_TIMEZONE || undefined });
  console.log('🗂 Daily automatic backup scheduled at 14:00' + (process.env.CRON_TIMEZONE ? ` (${process.env.CRON_TIMEZONE})` : ' (server time)') + ' → ' + BACKUP_DIR);
  cron.schedule('30 8 * * *', () => {
    runComplianceAutomation()
      .then((result) => console.log(`📋 Compliance automation: ${result.created} reminders, ${result.escalations} escalations`))
      .catch((error) => console.error('Compliance automation failed: ' + error.message));
  }, { timezone: process.env.CRON_TIMEZONE || undefined });
  console.log('📋 Daily compliance automation scheduled at 08:30' + (process.env.CRON_TIMEZONE ? ` (${process.env.CRON_TIMEZONE})` : ' (server time)'));
}
start().catch((e) => { console.error(e); process.exit(1); });
