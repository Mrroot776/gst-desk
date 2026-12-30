// Temporary visual/functional verification for the client portal (deleted after use).
// Creates a throwaway database, seeds realistic data through the public API,
// then drives headless Chrome through the DevTools protocol for screenshots.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const pg = require('pg');
const dotenv = require('dotenv');
dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '.env') });

const OUT = path.join(tmpdir(), 'gst-portal-verify-out');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = async () => {
  const s = net.createServer();
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = s.address().port;
  await new Promise((resolve) => s.close(resolve));
  return port;
};

const SCRATCH = 'gst_desk_portal_verify_' + process.pid;
const pgBase = { host: process.env.PGHOST || 'localhost', port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres', password: process.env.PGPASSWORD || '' };
const PORT = await freePort();
const ADMIN_PASSWORD = 'portal-verify-admin';
const SUPREME = 'PortalVerify99';
const root = path.dirname(fileURLToPath(import.meta.url));
let adminDb, server, chrome;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

try {
  adminDb = new pg.Client({ ...pgBase, database: 'postgres' });
  await adminDb.connect();
  await adminDb.query(`CREATE DATABASE ${SCRATCH}`);
  const db = new pg.Client({ ...pgBase, database: SCRATCH });
  await db.connect();
  await db.query(readFileSync(path.join(root, 'schema.sql'), 'utf8'));
  await db.end();

  const serverLog = [];
  server = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PGDATABASE: SCRATCH, PORT: String(PORT), SUPREME_CODE: SUPREME,
      SEED_ADMIN_PASSWORD: ADMIN_PASSWORD, JWT_SECRET: process.env.JWT_SECRET || 'portal-verify-jwt-secret',
      GST_BACKUP_DIR: path.join(OUT, 'backups'), BACKUP_MIRROR_DIR: path.join(OUT, 'mirror') },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  server.stdout.on('data', (chunk) => serverLog.push(String(chunk)));
  server.stderr.on('data', (chunk) => serverLog.push(String(chunk)));
  const base = `http://127.0.0.1:${PORT}`;
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    try { up = (await fetch(base + '/api/health')).ok; } catch { /* not yet */ }
    if (!up) await sleep(250);
  }
  if (!up) throw new Error('verify server did not start: ' + serverLog.join('').slice(-1000));
  log('server up', base);

  const req = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null; try { json = await r.json(); } catch { /* non-json download */ }
    if (!r.ok) log('API ERR', method, p, r.status, JSON.stringify(json).slice(0, 300));
    return { status: r.status, json };
  };
  const upload = async (p, fields, filename, content, type) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    form.append('file', new Blob([content], { type }), filename);
    const r = await fetch(base + p, { method: 'POST', body: form });
    let json = null; try { json = await r.json(); } catch { /* ignore */ }
    if (!r.ok) log('UPLOAD ERR', p, r.status, JSON.stringify(json).slice(0, 300));
    return { status: r.status, json };
  };

  const login = await req('POST', '/api/login', { username: 'admin', password: ADMIN_PASSWORD });
  const A = login.json.token;
  const adminUser = login.json.user;
  await req('PUT', '/api/settings', { firmName: 'Meera & Associates' }, A);
  const client = (await req('POST', '/api/clients', { name: 'Aurora Traders', gstin: '27AABCA1234A1Z5',
    state: 'Maharashtra', category: 'Regular', email: 'accounts@auroratraders.example', phone: '9876543210',
    authorizedPerson: 'Asha Mehta', notes: 'INTERNAL CLIENT NOTE — must never appear on the portal', assignedUsers: [] }, A)).json;
  log('client', client.id, client.name);

  const mkFiling = async (returnType, period, dueDate, extra = {}) => (await req('POST', '/api/filings',
    { clientId: client.id, returnType, period, dueDate, ...extra }, A)).json;
  const g1 = await mkFiling('GSTR-1', '2026-10', '2026-11-11');
  const g3 = await mkFiling('GSTR-3B', '2026-10', '2026-11-20', { profFee: '800' });
  log('filed', g1.id, g3.id);
  await req('PUT', `/api/filings/${g1.id}`, { supremeCode: SUPREME, status: 'Filed', filingDate: '2026-11-09' }, A);
  await req('PUT', `/api/filings/${g3.id}`, { supremeCode: SUPREME, status: 'Filed', filingDate: '2026-11-17',
    amount: '0', paymentStatus: 'NIL', profFee: '1000' }, A);
  const f1 = await mkFiling('GSTR-1', '2026-11', '2026-12-11');
  const f3 = await mkFiling('GSTR-3B', '2026-11', '2026-12-20');
  await mkFiling('GSTR-1', '2026-12', '2027-01-11');
  await mkFiling('GSTR-3B', '2026-12', '2027-01-20');
  await req('POST', `/api/filings/${g1.id}/arn`, { arn: 'AA2711261234567', acknowledgmentDate: '2026-11-09' }, A);
  await req('POST', `/api/filings/${g3.id}/arn`, { arn: 'AB2711261234567', acknowledgmentDate: '2026-11-17' }, A);
  await upload(`/api/filings/${g3.id}/acknowledgment`, {}, 'GSTR3B_Oct2026_Acknowledgment.pdf',
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n', 'application/pdf');

  const invoiceRes = await req('POST', '/api/fee-invoices/generate', { period: '2026-10', client_ids: [client.id] }, A);
  log('invoice', JSON.stringify(invoiceRes.json).slice(0, 200));
  await req('POST', '/api/fee-payments', { client_id: client.id, period: '2026-10', amount: 500,
    payment_date: '2026-12-15', mode: 'UPI', reference_no: 'UPI-20261215-01' }, A);

  const notice = (await req('POST', '/api/notices', { client_id: client.id, notice_type: 'DRC-01 Show Cause',
    notice_no: 'DRC/2026/001', notice_date: '2026-12-01', received_date: '2026-12-02', response_due_date: '2026-12-30',
    hearing_date: '2027-01-05', authority: 'State Tax Officer', section_ref: '73', related_period: '2026-10',
    related_return_type: 'GSTR-3B', demand_tax: '10000', demand_interest: '500', demand_penalty: '200',
    status: 'Open', priority: 'High', assigned_user: 'priya', response_summary: '',
    notes: 'INTERNAL NOTE — must never appear on the portal' }, A)).json;
  log('notice', notice.id);
  await upload(`/api/notices/${notice.id}/documents`, { doc_type: 'Notice' }, 'show-cause-notice.pdf',
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n', 'application/pdf');
  await req('PUT', `/api/notices/${notice.id}`, { ...notice, status: 'In Progress', status_note: 'Reply under preparation' }, A);
  const notice2 = (await req('POST', '/api/notices', { client_id: client.id, notice_type: 'ASMT-10 Scrutiny',
    notice_no: 'ASMT/2026/014', notice_date: '2026-12-10', received_date: '2026-12-11', response_due_date: '2027-01-10',
    authority: 'GST Department', section_ref: '61', related_period: '2026-11', demand_tax: '0', demand_interest: '0',
    demand_penalty: '0', status: 'Open', priority: 'Medium' }, A)).json;

  const portal = (await req('POST', `/api/clients/${client.id}/portal-token`, {}, A)).json;
  log('portal token', portal.token);
  const portalUrl = `${base}/portal/${portal.token}`;
  await req('POST', `/api/clients/${client.id}/upload-links`, { period: '2026-12', note: 'December records' }, A);
  const portalUpload = await upload(`/api/public/portal/${portal.token}/upload`,
    { period: '2026-12', upload_type: 'Sales Register', notes: 'December sales register' },
    'december-sales.csv', 'Invoice No,Taxable Value\nINV-1,1000\nINV-2,2000\n', 'text/csv');
  log('portal upload', portalUpload.status, JSON.stringify(portalUpload.json).slice(0, 120));
  await req('POST', `/api/public/portal/${portal.token}/message`, { subject: 'Invoice query',
    message: 'Could you share the payment receipt for our October invoice?' });

  // Home payload sanity checks before screenshots
  const home = await req('GET', `/api/public/portal/${portal.token}`);
  log('home summary', JSON.stringify(home.json.summary));
  log('home fees', JSON.stringify(home.json.fees));
  const allText = JSON.stringify(home.json);
  log('contains internal note?', /INTERNAL NOTE|INTERNAL CLIENT NOTE|priya|assignedUser|"notes"/i.test(allText));
  writeFileSync(path.join(OUT, 'home.json'), JSON.stringify(home.json, null, 2));
  writeFileSync(path.join(OUT, 'context.json'), JSON.stringify({ base, portalUrl, token: portal.token,
    adminToken: A, adminUser, portalToken: portal.token, clientId: client.id }, null, 2));

  // ---------- Chrome via CDP ----------
  const chromePath = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => existsSync(p));
  if (!chromePath) throw new Error('No Chrome/Edge found for screenshots');
  const debugPort = await freePort();
  const profile = mkdtempSync(path.join(tmpdir(), 'gst-portal-chrome-'));
  chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--remote-allow-origins=*',
    `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, '--window-size=1440,1200', 'about:blank'],
  { stdio: 'ignore', windowsHide: true });
  let targets = null;
  for (let i = 0; i < 80 && !targets; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json(); } catch { await sleep(200); }
  }
  if (!targets) throw new Error('Chrome CDP did not start');
  const pageTarget = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
    }
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const out = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (out.exceptionDetails) throw new Error('evaluate failed: ' + JSON.stringify(out.exceptionDetails).slice(0, 500));
    return out.result.value;
  };
  const waitFor = async (expression, timeoutMs = 15000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try { if (await evaluate(expression)) return true; } catch { /* page changing */ }
      await sleep(150);
    }
    throw new Error('Timed out waiting for ' + expression);
  };
  const shot = async (name) => {
    const result = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(path.join(OUT, name), Buffer.from(result.data, 'base64'));
    log('screenshot', name);
  };
  await cdp('Page.enable'); await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: portalUrl });
  await waitFor("!!document.querySelector('.tab') && document.body.innerText.includes('Aurora Traders')");
  await sleep(500);
  await shot('01-overview-dark.png');

  await evaluate("document.querySelector('.tab[data-tab=\"filings\"]').click()");
  await waitFor("document.querySelectorAll('#portalPane tbody tr').length>0 && document.body.innerText.includes('My Filings')");
  await sleep(250); await shot('02-filings-dark.png');

  await evaluate("document.querySelector('.tab[data-tab=\"invoices\"]').click()");
  await waitFor("document.querySelectorAll('#portalPane tbody tr').length>0 && document.body.innerText.includes('My Invoices')");
  await sleep(250); await shot('03-invoices-dark.png');
  await evaluate("Array.from(document.querySelectorAll('#portalPane button')).find(b=>b.textContent.includes('View / Print PDF')).click()");
  await waitFor("document.querySelector('#invoiceModal').classList.contains('open')");
  await sleep(250); await shot('04-invoice-modal-dark.png');
  const pdf = await cdp('Page.printToPDF', { printBackground: true, paperWidth: 8.27, paperHeight: 11.69,
    marginTop: 0.4, marginBottom: 0.4, marginLeft: 0.4, marginRight: 0.4 });
  writeFileSync(path.join(OUT, 'invoice-print.pdf'), Buffer.from(pdf.data, 'base64'));
  log('invoice print pdf bytes', Buffer.from(pdf.data, 'base64').length);
  await evaluate('closeInvoice()');

  await evaluate("document.querySelector('.tab[data-tab=\"notices\"]').click()");
  await waitFor("document.body.innerText.includes('DRC-01 Show Cause')");
  await sleep(250); await shot('05-notices-dark.png');

  await evaluate("document.querySelector('.tab[data-tab=\"uploads\"]').click()");
  await waitFor("document.body.innerText.includes('december-sales.csv')");
  await sleep(250); await shot('06-uploads-dark.png');

  await evaluate("document.querySelector('.tab[data-tab=\"contact\"]').click()");
  await sleep(250); await shot('07-contact-dark.png');

  // Light theme
  await evaluate("document.querySelector('.tab[data-tab=\"overview\"]').click()");
  await evaluate("document.querySelector('#themeBtn').click()");
  await sleep(300); await shot('08-overview-light.png');
  await evaluate("document.querySelector('.tab[data-tab=\"filings\"]').click()");
  await waitFor("document.body.innerText.includes('My Filings')"); await sleep(250);
  await shot('09-filings-light.png');

  // Mobile, dark
  await evaluate("document.querySelector('#themeBtn').click()");
  await evaluate("document.querySelector('.tab[data-tab=\"overview\"]').click()");
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(400); await shot('10-overview-mobile.png');

  // Admin view + portal access dialog
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: base + '/gst-desk.html' });
  await sleep(1500);
  await evaluate('sessionStorage.setItem("gstDeskToken", ' + JSON.stringify(A) + ');sessionStorage.setItem("gstDeskUser", ' + JSON.stringify(JSON.stringify(adminUser)) + ')');
  await cdp('Page.reload');
  await waitFor("!!document.getElementById('content') && document.getElementById('content').innerText.length>0", 30000);
  await sleep(800);
  const hasSwal = await evaluate('!!window.Swal');
  log('admin Swal loaded?', hasSwal);
  await evaluate("go('clients')");
  await waitFor("!!document.querySelector('button[onclick^=\"manageClientPortal\"]')", 20000);
  await sleep(300); await shot('11-clients-dark.png');
  await evaluate("document.querySelector('button[onclick^=\"manageClientPortal\"]').click()");
  await waitFor("!!document.querySelector('.swal2-popup')", 20000);
  await sleep(500); await shot('12-admin-portal-dialog.png');

  log('DONE; output in', OUT);
  console.log('server log tail:', serverLog.join('').split('\n').slice(-6).join(' | '));
} catch (error) {
  console.error('VERIFY FAILED:', error.stack || error);
  process.exitCode = 1;
} finally {
  try { if (chrome) chrome.kill(); } catch { /* ignore */ }
  try { if (server) server.kill(); } catch { /* ignore */ }
  await sleep(500);
  try { if (adminDb) await adminDb.query(`DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`); } catch (e) { console.error('drop db failed', e.message); }
  try { if (adminDb) await adminDb.end(); } catch { /* ignore */ }
}
