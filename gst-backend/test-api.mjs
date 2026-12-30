// End-to-end test for the GST Desk backend.
// Started by run-tests.mjs, which creates a throwaway database and runs the
// server on an available port with SUPREME_CODE=TestSupreme99.
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
const require = createRequire(import.meta.url);
const { buildGstr1Json, fpFromPeriod, gstDate } = require('./gstr1-json-builder.js');
const { mapGstr1Json, gstr1ImportKey, toIsoDate } = require('./gstr1-json-import.js');
const { jsonFromText, normalizeFields } = require('./ai-vision.js');
const BASE = 'http://localhost:' + (process.env.GST_TEST_PORT || 3100);
const SUPREME = process.env.SUPREME_CODE || 'TestSupreme99';
const ACK_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'acknowledgments');
const ACK_FILES_BEFORE = new Set(readdirSync(ACK_DIR));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✖ ${name}${extra ? '  — ' + extra : ''}`); }
};
ok('GSTR-1 JSON helpers format period and dates', fpFromPeriod('2026-11') === '112026' &&
  gstDate('2026-11-01') === '01-11-2026' && gstDate('1-Nov-2026') === '01-11-2026');
ok('AI Vision parser handles fenced JSON and normalizes canonical fields defensively', (() => {
  try {
    const fields = normalizeFields(jsonFromText('```json\n{"gstin":"29abcde0001a1z5","taxable_value":"₹1,200.50","confidence_notes":["blurred"]}\n```'));
    return fields.gstin === '29ABCDE0001A1Z5' && fields.taxable_value === 1200.5 && fields.rate === '' &&
      fields.confidence_notes[0] === 'blurred' && jsonFromText('extra {"invoice_no":"A-1"} text').invoice_no === 'A-1' &&
      (() => { try { jsonFromText('no structured invoice data'); return false; } catch (error) { return error.code === 'AI_JSON_PARSE'; } })();
  } catch { return false; }
})());
const importFixture = mapGstr1Json({ gstin:'27AAAAA0001A1Z5', fp:'112026', b2b:[{ ctin:'29BBBBB0002B1Z6', inv:[{
  inum:'ROUND-1', idt:'01-11-2026', val:118, pos:'27', rchrg:'N', inv_typ:'R',
  itms:[{ num:1, itm_det:{ rt:18, txval:100, iamt:0, camt:9, samt:9, csamt:0 } }],
}]}], b2cs:[{ sply_ty:'INTRA', pos:'27', typ:'OE', rt:5, txval:200, iamt:0, camt:5, samt:5, csamt:0 }] });
ok('GSTN import mapper reverses B2B/B2CS fields and formats dates and duplicate keys',
  importFixture.entries.length === 2 && importFixture.entries[0].data.invoiceDate === '2026-11-01' &&
  importFixture.entries[0].data.invoiceType === 'Regular B2B' && importFixture.entries[0].data.placeOfSupply === '27-Maharashtra' &&
  importFixture.entries[1].data.supply_type === 'OE' &&
  gstr1ImportKey('b2b', importFixture.entries[0].data) !== gstr1ImportKey('b2b', { ...importFixture.entries[0].data, rate: 5 }) &&
  (() => { try { toIsoDate('31-02-2026'); return false; } catch { return true; } })());
const builderFixture = buildGstr1Json({ period: '2026-11' }, { gstin: '27AAAAA0001A1Z5', state: 'Maharashtra' }, {
  b2b: [{ data: { gstin: '29BBBBB0002B1Z6', invoiceNumber: 'JSON-1', invoiceDate: '2026-11-01',
    invoiceValue: 118, placeOfSupply: '29-Karnataka', reverseCharge: 'N', invoiceType: 'Regular B2B',
    rate: 18, taxableValue: 100, igst: 18, cgst: 0, sgst: 0, cess: 0, hsn: '998314', uqc: 'NA', quantity: 0 } }],
  b2ba: [{ data: { recipient_gstin: '29BBBBB0002B1Z6', original_invoice_no: 'JSON-OLD',
    original_invoice_date: '2026-10-01', invoice_no: 'JSON-NEW', invoice_date: '2026-11-01', invoice_value: 118,
    pos: '29-Karnataka', reverse_charge: 'N', invoice_type: 'Regular B2B', rate: 18, taxable_value: 100,
    igst: 18, cgst: 0, sgst: 0, cess_amount: 0 } }],
  exp: [{ data: { export_type: 'WOPAY', invoice_no: 'JSON-EXP', invoice_date: '2026-11-01',
    invoice_value: 100, rate: 0, taxable_value: 100, igst: 0, cess_amount: 0 } }],
  hsn: [{ data: { category: 'B2C', hsn: '998314', description: 'Support service', uqc: 'NA',
    quantity: 0, rate: 18, taxable_value: 100, igst: 18, cgst: 0, sgst: 0, cess_amount: 0 } }],
  docs: [{ data: { nature_of_document: 'Invoices for outward supply', sr_no_from: '1', sr_no_to: '10',
    total_number: 10, cancelled: 1, net_issued: 9 } }],
});
ok('GSTR-1 JSON builder emits portal headers, nested B2B items and split HSN sections',
  builderFixture.gstin === '27AAAAA0001A1Z5' && builderFixture.fp === '112026' && builderFixture.version === 'GST3.2.1' &&
  builderFixture.b2b[0].inv[0].idt === '01-11-2026' && builderFixture.b2b[0].inv[0].itms[0].itm_det.iamt === 18 &&
  builderFixture.b2b[0].inv[0].itms[0].itm_det.hsn_sc === '998314' &&
  builderFixture.b2ba[0].inv[0].oinum === 'JSON-OLD' && builderFixture.b2ba[0].inv[0].oidt === '01-10-2026' &&
  builderFixture.exp[0].inv[0].itms[0].iamt === 0 && builderFixture.exp[0].inv[0].itms[0].txval === 100 &&
  builderFixture.hsn.hsn_b2c[0].hsn_sc === '998314' && Object.keys(builderFixture.hsn.hsn_b2c[0])[0] === 'hsn_sc' &&
  Array.isArray(builderFixture.doc_issue.doc_det));
const builderRoundTrip = mapGstr1Json(builderFixture).entries;
ok('GSTN JSON reverse mapping preserves invoice, amendment, export, HSN and document details',
  builderRoundTrip.some((entry) => entry.section === 'b2b' && entry.data.invoiceNumber === 'JSON-1') &&
  builderRoundTrip.some((entry) => entry.section === 'b2ba' && entry.data.original_invoice_no === 'JSON-OLD') &&
  builderRoundTrip.some((entry) => entry.section === 'exp' && entry.data.export_type === 'WOPAY') &&
  builderRoundTrip.some((entry) => entry.section === 'hsn' && entry.data.category === 'B2C') &&
  builderRoundTrip.some((entry) => entry.section === 'docs' && entry.data.total_number === 10));
const emptyPortalJson = buildGstr1Json({ period:'2026-11' }, { gstin:'27AAAAA0001A1Z5', state:'Maharashtra' }, {});
ok('portal JSON omits empty optional sections', Object.keys(emptyPortalJson).sort().join(',') === 'fp,gstin,version');
async function req(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, json };
}
async function uploadPdf(p, token, contents = '%PDF-1.4\nGST Desk acknowledgment test\n%%EOF') {
  const form = new FormData();
  form.append('file', new Blob([contents], { type: 'application/pdf' }), 'acknowledgment.pdf');
  const response = await fetch(BASE + p, { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: form });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}
async function uploadNoticeFile(p, token, contents = '%PDF-1.4\nGST Desk notice test\n%%EOF') {
  const form = new FormData();
  form.append('doc_type', 'Notice');
  form.append('file', new Blob([contents], { type: 'application/pdf' }), 'notice.pdf');
  const response = await fetch(BASE + p, { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: form });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}
async function uploadVision(p, token, filename = 'invoice.png', intakeType = 'sales') {
  const form = new FormData();
  form.append('intake_type', intakeType);
  form.append('source_filename', filename);
  form.append('file', new Blob([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])], { type: 'image/png' }), filename);
  const response = await fetch(BASE + p, { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: form });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}
async function uploadClientFile(p, filename, content, uploadType = 'Other') {
  const form = new FormData();
  form.append('upload_type', uploadType);
  form.append('notes', 'Uploaded by integration test');
  form.append('file', new Blob([content], { type: filename.endsWith('.csv') ? 'text/csv' : 'application/octet-stream' }), filename);
  const response = await fetch(BASE + p, { method: 'POST', body: form });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}
async function uploadPortalFile(p, period, filename, content, uploadType = 'Other', notes = 'Portal upload test') {
  const form = new FormData();
  form.append('period', period);
  form.append('upload_type', uploadType);
  form.append('notes', notes);
  form.append('file', new Blob([content], { type: filename.endsWith('.csv') ? 'text/csv' : 'application/octet-stream' }), filename);
  const response = await fetch(BASE + p, { method: 'POST', body: form });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}
const tok = async (u, p) => (await req('POST', '/api/login', { username: u, password: p })).json.token;
const vc = (token, code) => req('POST', '/api/verify-code', { code }, token);
const sup = (extra) => Object.assign({ supremeCode: SUPREME }, extra);
const allFilings = async (token) => (await req('GET', '/api/filings', undefined, token)).json;

console.log('— public / auth —');
let r = await req('GET', '/api/health');
ok('health is open and reports the API version', r.status === 200 && r.json.ok === true && r.json.apiVersion === 22, JSON.stringify(r.json));
const publicInfo = await req('GET', '/api/public-info');
ok('public firm info is open and uses a safe default', publicInfo.status === 200 &&
  publicInfo.json.appName === 'GST Desk' && publicInfo.json.firmName === 'My Audit Firm' && publicInfo.json.apiVersion === 22 && Array.isArray(publicInfo.json.lanUrls),
  JSON.stringify(publicInfo.json));
ok('clients blocked without token', (await req('GET', '/api/clients')).status === 401);
ok('system info is blocked without a token', (await req('GET', '/api/system-info')).status === 401);
ok('verify-code blocked without token', (await vc(null, SUPREME)).status === 401);
ok('bad login rejected', (await req('POST', '/api/login', { username: 'admin', password: 'wrong' })).status === 401);
let A = await tok('admin', 'admin123');
ok('admin login works', !!A);
const systemInfo = await req('GET', '/api/system-info', undefined, A);
ok('admin system info reports network/runtime/backup metadata without a prior backup', systemInfo.status === 200 &&
  typeof systemInfo.json.host === 'string' && typeof systemInfo.json.port === 'number' && Array.isArray(systemInfo.json.lanUrls) &&
  /^gst_desk_test_/.test(systemInfo.json.db) && systemInfo.json.backupDir && systemInfo.json.backupMirrorDir &&
  systemInfo.json.lastBackupFile === null && systemInfo.json.apiVersion === 22 && /^v\d+\./.test(systemInfo.json.nodeVersion) &&
  typeof systemInfo.json.uptimeSec === 'number', JSON.stringify(systemInfo.json));
const defaultLateFeeConfig = await req('GET', '/api/settings/late-fee', undefined, A);
ok('late-fee settings return safe configurable defaults', defaultLateFeeConfig.status === 200 &&
  defaultLateFeeConfig.json.gstr1TaxablePerDay === 50 && defaultLateFeeConfig.json.gstr3bNilPerDay === 20 &&
  defaultLateFeeConfig.json.maxLateFeePerReturn === 5000 && defaultLateFeeConfig.json.interestRateAnnual === 18,
JSON.stringify(defaultLateFeeConfig.json));
ok('late-fee settings require authentication', (await req('GET', '/api/settings/late-fee')).status === 401);

console.log('— clients —');
ok('bad GSTIN rejected', (await req('POST', '/api/clients', { name: 'X', gstin: '123' }, A)).status === 400);
ok('name required', (await req('POST', '/api/clients', { gstin: '27AAAAA0001A1Z5' }, A)).status === 400);
const alpha = (await req('POST', '/api/clients', {
  name: 'Alpha Traders', gstin: '27AAAAA0001A1Z5', state: 'Maharashtra', category: 'Regular',
  registrationDate: '2020-04-01', authorizedPerson: 'R. Kumar', contactName: 'R. Kumar',
  email: 'a@b.com', phone: '9876500001', notes: '', assignedUsers: [],
}, A)).json;
ok('client created with camelCase shape', alpha.id === '1' && alpha.registrationDate === '2020-04-01' && Array.isArray(alpha.assignedUsers));
const beta = (await req('POST', '/api/clients', { name: 'Beta & Sons', category: 'Composition' }, A)).json;
ok('client without GSTIN ok', !!beta.id);
let bulk = (await req('POST', '/api/clients/bulk', { clients: [
  { name: 'Alpha Traders', gstin: '27AAAAA0001A1Z5' },        // duplicate by gstin
  { name: 'alpha traders' },                                   // duplicate by name
  { name: 'Gamma Industries', gstin: '07BBBBB0002B1Z3' },      // new
  { name: '' },                                                // invalid
] }, A)).json;
ok('bulk import dedupes', bulk.added === 1 && bulk.skipped === 3, JSON.stringify(bulk));
bulk = (await req('POST', '/api/clients/bulk', { clients: [
  { name: 'Messy Dates', registrationDate: '01/04/2018', email: 'not-an-email', category: 'Unknown' },
  { name: 'Messy Two', registrationDate: 'April 2019' },
] }, A)).json;
ok('bulk import keeps rows with a bad date/email/category', bulk.added === 2 && bulk.skipped === 0, JSON.stringify(bulk));
const md = (await req('GET', '/api/clients', undefined, A)).json.find((c) => c.name === 'Messy Dates');
ok('... and cleans the bad values instead of failing', md.registrationDate === '2018-04-01' && md.email === '' && md.category === 'Regular', JSON.stringify(md));

console.log('— tasks —');
const t1 = (await req('POST', '/api/tasks', { title: 'Collect sale registers', dueDate: '2026-12-10', priority: 'High' }, A)).json;
ok('task created (no client)', t1.clientId === '');
const t2 = (await req('POST', '/api/tasks', { title: 'Call Beta', clientId: beta.id, dueDate: '2026-12-15' }, A)).json;
ok('task status must be Open/Done', (await req('POST', '/api/tasks', { title: 'x', status: 'Pending' }, A)).status === 400);
ok('task toggled Done', (await req('PUT', `/api/tasks/${t1.id}`, { status: 'Done' }, A)).status === 200);

console.log('— users: Security Code —');
const mk = (u, extra) => req('POST', '/api/users', Object.assign({ username: u, password: 'pw1234', name: u, role: 'User' }, extra), A);
ok('a Security Code is required for a User', (await mk('priya')).status === 400);
ok('code that is too short rejected', (await mk('priya', { securityCode: 'abc' })).status === 400);
ok('code with a space or symbol rejected', (await mk('priya', { securityCode: 'Priya 123' })).status === 400 && (await mk('priya', { securityCode: 'priya@123' })).status === 400);
r = await mk('priya', { securityCode: 'Priya123', name: 'Priya' });
ok('user created with a security code', r.status === 201 && r.json.hasSecurityCode === true, JSON.stringify(r.json));
ok('the same code (in any letter case) cannot be given to another user', (await mk('ravi', { securityCode: 'PRIYA123' })).status === 400);
ok('second user with their own code', (await mk('ravi', { securityCode: 'Ravi456' })).status === 201);
r = await req('POST', '/api/users', { username: 'boss2', password: 'boss1234', role: 'Admin' }, A);
ok('an Admin account needs no security code', r.status === 201 && r.json.hasSecurityCode === false, JSON.stringify(r.json));
const ul = (await req('GET', '/api/users', undefined, A)).json;
ok('user list says whether a code is set, and never shows codes or hashes',
  ul.find((u) => u.username === 'priya').hasSecurityCode === true && ul.find((u) => u.username === 'boss2').hasSecurityCode === false &&
  ul.every((u) => Object.keys(u).sort().join() === 'hasSecurityCode,name,role,username'), JSON.stringify(ul));
let U = await tok('priya', 'pw1234');
let R = await tok('ravi', 'pw1234');
const A2 = await tok('boss2', 'boss1234');
ok('employee login works', !!U && !!R);
ok('late-fee config is readable to an assigned User but write-protected',
  (await req('GET', '/api/settings/late-fee', undefined, U)).status === 200 &&
  (await req('PUT', '/api/settings/late-fee', { gstr1TaxablePerDay: 70 }, U)).status === 403);
ok('system info is admin-only for signed-in users', (await req('GET', '/api/system-info', undefined, U)).status === 403);

console.log('— verify-code —');
r = await vc(U, 'Priya123');
ok('a user verifies their own code', r.status === 200 && r.json.valid === true && r.json.as === 'user', JSON.stringify(r.json));
ok('codes are not case-sensitive', (await vc(U, 'priya123')).status === 200);
ok('wrong code rejected', (await vc(U, 'Nope123')).status === 403);
ok("another user's code is not accepted", (await vc(U, 'Ravi456')).status === 403);
ok('the Supreme Code is not accepted from a User', (await vc(U, SUPREME)).status === 403);
ok('empty code rejected', (await vc(U, '')).status === 403);
r = await vc(A, SUPREME);
ok('an admin verifies the Supreme Code', r.status === 200 && r.json.valid === true && r.json.as === 'admin', JSON.stringify(r.json));
ok('wrong Supreme Code rejected', (await vc(A, 'Nope1234')).status === 403);
ok("a user's Security Code is not accepted as the Supreme Code", (await vc(A, 'Priya123')).status === 403);
ok('a Supreme Code guess with a symbol or a non-ASCII letter is just wrong, not a crash', (await vc(A, 'Tëst' + SUPREME.slice(4))).status === 403 && (await vc(A, 'Test Supreme 99')).status === 403);
r = await vc(A, SUPREME);
ok('the right code is still accepted after four wrong ones', r.status === 200, JSON.stringify(r.json));
ok('a second Admin account uses the same Supreme Code', (await vc(A2, SUPREME)).status === 200);

console.log('— user management —');
r = await req('PUT', '/api/users/priya', { name: 'Priya Sharma' }, A);
ok('renaming with blank password and blank code keeps both', r.status === 200 && (await req('POST', '/api/login', { username: 'priya', password: 'pw1234' })).status === 200 && (await vc(U, 'Priya123')).status === 200, JSON.stringify(r.json));
ok('a code already used by someone else is refused', (await req('PUT', '/api/users/priya', { securityCode: 'Ravi456' }, A)).status === 400);
r = await req('PUT', '/api/users/priya', { securityCode: 'NewCode77' }, A);
ok('admin can change a code; the old one stops working', r.status === 200 && (await vc(U, 'Priya123')).status === 403 && (await vc(U, 'NewCode77')).status === 200, JSON.stringify(r.json));
await req('PUT', '/api/users/priya', { securityCode: 'Priya123' }, A);        // back to the original for the tests below
r = await req('PUT', '/api/users/ravi', { role: 'Admin' }, A);
ok('making a user an Admin clears their code', r.status === 200 && r.json.hasSecurityCode === false, JSON.stringify(r.json));
R = await tok('ravi', 'pw1234');
ok('as an Admin, their old code is no longer a valid code for them', (await vc(R, 'Ravi456')).status === 403);
ok('turning them back into a User requires a code again', (await req('PUT', '/api/users/ravi', { role: 'User' }, A)).status === 400);
r = await req('PUT', '/api/users/ravi', { role: 'User', securityCode: 'Ravi456' }, A);
ok('...and is accepted when one is given', r.status === 200 && r.json.hasSecurityCode === true, JSON.stringify(r.json));
R = await tok('ravi', 'pw1234');
ok('cannot demote the main admin', (await req('PUT', '/api/users/admin', { role: 'User' }, A)).status === 400);
ok('cannot delete the main admin', (await req('DELETE', '/api/users/admin', undefined, A)).status === 400);

console.log('— employee view before any assignment —');
ok('employee sees 0 clients', (await req('GET', '/api/clients', undefined, U)).json.length === 0);
ok('employee sees only general tasks', (await req('GET', '/api/tasks', undefined, U)).json.every((t) => t.clientId === ''));
ok('employee cannot add clients', (await req('POST', '/api/clients', { name: 'Nope' }, U)).status === 403);
ok('employee cannot list users', (await req('GET', '/api/users', undefined, U)).status === 403);
ok('employee cannot create users', (await req('POST', '/api/users', { username: 'x1', password: 'pw12345', securityCode: 'Xx123456' }, U)).status === 403);
ok('employee can toggle a general task', (await req('PUT', `/api/tasks/${t1.id}`, { status: 'Open' }, U)).status === 200);
ok('employee blocked from a task of an unassigned client', (await req('PUT', `/api/tasks/${t2.id}`, { status: 'Done' }, U)).status === 403);
await req('PUT', `/api/clients/${alpha.id}`, { assignedUsers: ['priya'] }, A);
ok('after assignment the employee sees 1 client', (await req('GET', '/api/clients', undefined, U)).json.length === 1);
const portalAdminOnly = await req('POST', `/api/clients/${alpha.id}/portal-token`, {}, U);
const alphaPortalCreated = await req('POST', `/api/clients/${alpha.id}/portal-token`, {}, A);
const alphaPortalToken = alphaPortalCreated.json?.token;
const alphaPortalRead = await req('GET', `/api/clients/${alpha.id}/portal-token`, undefined, A);
const alphaPortalClientList = await req('GET', '/api/clients', undefined, A);
const alphaPortalUserList = await req('GET', '/api/clients', undefined, U);
ok('Admin alone manages a per-client portal token; it is 48 random hex characters and Admin-only client data includes its link',
  portalAdminOnly.status === 403 && alphaPortalCreated.status === 201 && /^[a-f0-9]{48}$/.test(alphaPortalToken || '') &&
  alphaPortalRead.status === 200 && alphaPortalRead.json.url.endsWith(`/portal/${alphaPortalToken}`) &&
  alphaPortalClientList.json.find((client) => client.id === alpha.id)?.portalToken?.url.endsWith(`/portal/${alphaPortalToken}`) &&
  !Object.hasOwn(alphaPortalUserList.json.find((client) => client.id === alpha.id) || {}, 'portalToken'));

console.log('— tokenized client data collection —');
const collectionPath = `/api/clients/${alpha.id}`;
const collectionPeriod = '2026-10';
const collectionLinkResult = await req('POST', `${collectionPath}/upload-links`, { period: collectionPeriod, note: 'October GST records' }, U);
const collectionLink = collectionLinkResult.json;
const collectionInfo = await req('GET', `/api/public/upload-info/${collectionLink?.token}`);
const foreignLinkGeneration = await req('POST', `/api/clients/${beta.id}/upload-links`, { period: collectionPeriod }, U);
const adminCollectionLink = await req('POST', `/api/clients/${beta.id}/upload-links`, { period: collectionPeriod }, A);
const adminCollectionLinkDelete = adminCollectionLink.json?.id
  ? await req('DELETE', `/api/upload-links/${adminCollectionLink.json.id}`, undefined, A) : { status: 0 };
ok('assigned User can create a scoped upload link and public info only exposes client, period and firm',
  collectionLinkResult.status === 201 && /^[a-f0-9]{48}$/.test(collectionLink?.token || '') &&
  collectionLink.url.endsWith(`/upload/${collectionLink.token}`) && collectionInfo.status === 200 &&
  collectionInfo.json.valid && collectionInfo.json.clientName === 'Alpha Traders' && collectionInfo.json.period === collectionPeriod &&
  !('gstin' in collectionInfo.json) && !('email' in collectionInfo.json) && foreignLinkGeneration.status === 403 &&
  adminCollectionLink.status === 201 && adminCollectionLinkDelete.status === 200, JSON.stringify(collectionInfo.json));
const uploadPage = await fetch(BASE + `/upload/${collectionLink?.token}`);
const uploadPageText = await uploadPage.text();
ok('token URL serves the standalone public upload form without a login', uploadPage.status === 200 &&
  uploadPageText.includes('Secure client portal') && uploadPageText.includes('api/public/upload-info/'));
const unknownUploadInfo = await req('GET', '/api/public/upload-info/' + 'a'.repeat(48));
const unknownUpload = await uploadClientFile(`/api/public/upload/${'a'.repeat(48)}`, 'purchase.csv', 'Supplier GSTIN,Invoice No,Taxable Value\n', 'Purchase Register');
ok('unknown upload tokens fail on both info and upload routes', unknownUploadInfo.status === 404 && unknownUpload.status === 404);
const collectionCsv = [
  'Supplier GSTIN,Supplier Name,Invoice No,Invoice Date (YYYY-MM-DD),Doc Type,Taxable Value,IGST,CGST,SGST,Cess,ITC Eligible,Notes',
  '29BBBBB0002B1Z6,Books Vendor,BOOK-1,2026-10-01,Invoice,500,90,0,0,0,true,October invoice',
  '29BBBBB0002B1Z6,Books Vendor,BOOK-2,2026-10-02,Invoice,700,126,0,0,0,true,Second invoice',
  'INVALID GSTIN,Books Vendor,BAD-1,2026-10-03,Invoice,200,36,0,0,0,true,Skip invalid GSTIN',
].join('\r\n');
const uploadedPurchase = await uploadClientFile(`/api/public/upload/${collectionLink?.token}`, 'purchase-register.csv', collectionCsv, 'Purchase Register');
const uploadInbox = await req('GET', `${collectionPath}/uploads?period=${collectionPeriod}`, undefined, U);
const storedUploadDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'uploads', 'client_uploads', alpha.id, collectionPeriod);
const storedUploadExists = existsSync(storedUploadDir) && readdirSync(storedUploadDir).some((name) => name.endsWith('.csv'));
ok('public CSV upload is stored in the client-period folder and appears in assigned User inbox',
  uploadedPurchase.status === 201 && uploadInbox.status === 200 && uploadInbox.json.length === 1 &&
  uploadInbox.json[0].upload_type === 'Purchase Register' && uploadInbox.json[0].status === 'Received' && storedUploadExists,
JSON.stringify(uploadInbox.json));
const foreignUploads = await req('GET', `/api/clients/${beta.id}/uploads?period=${collectionPeriod}`, undefined, U);
const foreignDownload = await req('GET', `/api/uploads/${uploadInbox.json?.[0]?.id}/download`, undefined, R);
const authenticatedDownload = await fetch(BASE + uploadInbox.json[0].downloadUrl, { headers: { Authorization: 'Bearer ' + U } });
const downloadContent = await authenticatedDownload.text();
ok('upload inbox and download enforce assigned-client access and authorized download succeeds', foreignUploads.status === 403 &&
  foreignDownload.status === 403 && authenticatedDownload.status === 200 && downloadContent.includes('BOOK-1'));
const uploadStatusUpdate = await req('PUT', `/api/uploads/${uploadInbox.json[0].id}`, { status: 'Archived', notes: 'Reviewed by office' }, U);
const uploadedImport = await req('POST', `/api/uploads/${uploadInbox.json[0].id}/import-purchase`, {}, U);
const importedBooks = await req('GET', `/api/recon/${alpha.id}/${collectionPeriod}/books`, undefined, U);
const uploadAfterImport = await req('GET', `${collectionPath}/uploads?period=${collectionPeriod}`, undefined, U);
ok('upload metadata updates and CSV one-click import validates rows, skips invalid records and stores Purchase Register entries',
  uploadStatusUpdate.status === 200 && uploadStatusUpdate.json.status === 'Archived' && uploadedImport.status === 200 &&
  uploadedImport.json.inserted === 2 && uploadedImport.json.skipped === 1 && importedBooks.status === 200 && importedBooks.json.length === 2 &&
  uploadAfterImport.json[0].status === 'Imported' && uploadAfterImport.json[0].imported_into === 'recon_purchase', JSON.stringify(uploadedImport.json));
const importXlsx = await uploadClientFile(`/api/public/upload/${collectionLink.token}`, 'register.xlsx', 'not really an Excel file', 'Purchase Register');
const oversize = await uploadClientFile(`/api/public/upload/${collectionLink.token}`, 'large.csv', 'x'.repeat(10 * 1024 * 1024 + 1), 'Other');
const inactiveLink = await req('PUT', `/api/upload-links/${collectionLink.id}`, { active: false }, A);
const inactiveInfo = await req('GET', `/api/public/upload-info/${collectionLink.token}`);
ok('deactivated links, unsupported file signatures and files over 10 MB are rejected', inactiveLink.status === 200 &&
  inactiveInfo.status === 410 && importXlsx.status === 400 && oversize.status === 413);
const uploadAdminLinks = await req('GET', `${collectionPath}/upload-links?period=${collectionPeriod}`, undefined, A);
const uploadDeleteLink = await req('DELETE', `/api/upload-links/${collectionLink.id}`, undefined, A);
const retainedAfterLinkDelete = await req('GET', `${collectionPath}/uploads?period=${collectionPeriod}`, undefined, A);
const uploadDelete = await req('DELETE', `/api/uploads/${uploadInbox.json[0].id}`, undefined, U);
const deletedUploads = await req('GET', `${collectionPath}/uploads?period=${collectionPeriod}`, undefined, U);
ok('Admin can list links; deleting a link preserves uploaded records, while deleting a file removes its inbox entry and disk copy',
  uploadAdminLinks.status === 200 && uploadDeleteLink.status === 200 && retainedAfterLinkDelete.status === 200 &&
  retainedAfterLinkDelete.json[0]?.linkId === null && uploadDelete.status === 200 && deletedUploads.json.length === 0 &&
  !readdirSync(storedUploadDir).some((name) => name.endsWith('.csv')));
const invalidExpiry = await req('POST', `${collectionPath}/upload-links`, { period: collectionPeriod, expires_at: '2000-01-01T00:00:00Z' }, A);
ok('upload link creation rejects invalid period and past expiry values', invalidExpiry.status === 400 &&
  (await req('POST', `${collectionPath}/upload-links`, { period: '2026-13' }, A)).status === 400);

console.log('— filings: admin is read-only without the Supreme Code —');
let g1 = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2026-11', dueDate: '2026-12-11', status: 'Pending', profFee: '999' }, A)).json;
ok('GSTR-1 is created Pending and never carries a professional fee', g1.status === 'Pending' && Number(g1.profFee) === 0, JSON.stringify(g1));
const g3 = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-3B', period: '2026-11', dueDate: '2026-12-20', profFee: '500' }, A)).json;
ok('the GSTR-3B holds the professional fee', Number(g3.profFee) === 500, JSON.stringify(g3));
const g3bData = {
  outward: { taxable: { taxable_value: 1000, igst: 180 } },
  itc_available: { import_goods: { igst: 70 }, reversal: { igst: 10 } },
  payment: { igst: { payable: 180, itc_used: 60, cash_paid: 120, interest: 2, late_fee: 3 } },
};
const g3bDefaults = await req('GET', `/api/filings/${g3.id}/gstr3b`, undefined, A);
ok('GSTR-3B data is readable with defaults and mapped filing metadata', g3bDefaults.status === 200 &&
  g3bDefaults.json.filing.returnType === 'GSTR-3B' && g3bDefaults.json.gstr3b.outward.taxable.taxable_value === 0 &&
  g3bDefaults.json.gstr3b.payment.igst.payable === 0, JSON.stringify(g3bDefaults.json));
ok('admin GSTR-3B writes require the Supreme Code', (await req('PUT', `/api/filings/${g3.id}/gstr3b`, { data: g3bData }, A)).status === 403);
ok('GSTR-3B data rejects negative and over-precision values', await (async () => {
  const negative = await req('PUT', `/api/filings/${g3.id}/gstr3b`, { data: { outward: { taxable: { igst: -1 } } }, supremeCode: SUPREME }, A);
  const precise = await req('PUT', `/api/filings/${g3.id}/gstr3b`, { data: { outward: { taxable: { igst: '1.234' } } }, supremeCode: SUPREME }, A);
  return negative.status === 400 && precise.status === 400;
})());
r = await req('PUT', `/api/filings/${g3.id}/gstr3b`, { data: g3bData }, U);
ok('assigned User can save GSTR-3B and server derives turnover and payable including interest/late fee less ITC', r.status === 200 &&
  Number(r.json.filing.turnover) === 1000 && Number(r.json.filing.amount) === 125 &&
  r.json.gstr3b.itc_available.net_itc.igst === 60, JSON.stringify(r.json));
const genericG3bEdit = await req('PUT', `/api/filings/${g3.id}`, sup({ turnover: '8888', amount: '9999' }), A);
ok('generic filing edits cannot override GSTR-3B derived turnover or amount', genericG3bEdit.status === 200 &&
  Number(genericG3bEdit.json.turnover) === 1000 && Number(genericG3bEdit.json.amount) === 125, JSON.stringify(genericG3bEdit.json));
const persistedG3b = await req('GET', `/api/filings/${g3.id}/gstr3b`, undefined, U);
ok('GSTR-3B JSONB data persists and remains readable to the assigned User', persistedG3b.status === 200 &&
  persistedG3b.json.gstr3b.outward.taxable.igst === 180, JSON.stringify(persistedG3b.json));
const updatedLateFeeConfig = await req('PUT', '/api/settings/late-fee', {
  gstr1TaxablePerDay: 75, gstr1NilPerDay: 25, gstr3bTaxablePerDay: 80,
  gstr3bNilPerDay: 20, maxLateFeePerReturn: 75, interestRateAnnual: 12,
}, A);
ok('admin can persist validated late-fee settings', updatedLateFeeConfig.status === 200 &&
  updatedLateFeeConfig.json.gstr3bTaxablePerDay === 80 && updatedLateFeeConfig.json.maxLateFeePerReturn === 75,
JSON.stringify(updatedLateFeeConfig.json));
const reloadedLateFeeConfig = await req('GET', '/api/settings/late-fee', undefined, U);
ok('late-fee settings reload for estimator use', reloadedLateFeeConfig.status === 200 &&
  reloadedLateFeeConfig.json.gstr3bTaxablePerDay === 80 && reloadedLateFeeConfig.json.interestRateAnnual === 12);
ok('late-fee settings reject invalid rates', (await req('PUT', '/api/settings/late-fee', {
  gstr1TaxablePerDay: -5,
}, A)).status === 400);
const analyticsAdmin = await req('GET', '/api/analytics/overview?period=2026-11', undefined, A);
const analyticsUser = await req('GET', '/api/analytics/overview?period=2026-11', undefined, U);
ok('analytics returns selected-period KPIs and six-month compliance/revenue/turnover series',
  analyticsAdmin.status === 200 && analyticsAdmin.json.period === '2026-11' &&
  analyticsAdmin.json.monthlyTrend.length === 6 && analyticsAdmin.json.turnoverTrend.length === 6 &&
  analyticsAdmin.json.filingCompliance.gstr1 && analyticsAdmin.json.filingCompliance.gstr3b &&
  analyticsAdmin.json.summaryCards && Array.isArray(analyticsAdmin.json.assignmentBreakdown),
JSON.stringify(analyticsAdmin.json));
ok('non-admin analytics is restricted to assigned client data', analyticsUser.status === 200 &&
  analyticsUser.json.summaryCards.totalClients === 1 &&
  analyticsUser.json.clientRisk.every((client) => client.clientId === alpha.id));
ok('analytics validates the selected YYYY-MM period',
  (await req('GET', '/api/analytics/overview?period=2026-13', undefined, A)).status === 400);
const lateFixture = (await req('POST', '/api/filings', {
  clientId: alpha.id, returnType: 'GSTR-3B', period: '2026-09', dueDate: '2000-01-01',
  amount: '1000', turnover: '0',
}, A)).json;
const lateEstimate = await req('GET', `/api/analytics/late-fee?filingId=${lateFixture.id}`, undefined, U);
const expectedInterest = Math.round(1000 * 0.12 * lateEstimate.json.daysLate / 365 * 100) / 100;
ok('late-fee endpoint computes taxable-case cap, CGST/SGST split and simple annual interest',
  lateEstimate.status === 200 && lateEstimate.json.returnType === 'GSTR-3B' && lateEstimate.json.isTaxable === true &&
  lateEstimate.json.daysLate > 0 && lateEstimate.json.lateFee.perDay === 80 &&
  lateEstimate.json.lateFee.total === 75 && lateEstimate.json.lateFee.capped === true &&
  lateEstimate.json.lateFee.cgst === 37.5 && lateEstimate.json.lateFee.sgst === 37.5 &&
  lateEstimate.json.interest.principal === 1000 && lateEstimate.json.interest.amount === expectedInterest &&
  lateEstimate.json.totalEstimate === 75 + expectedInterest && !!lateEstimate.json.disclaimer,
JSON.stringify(lateEstimate.json));
ok('late-fee estimate denies access to an unassigned client and does not change filing data', await (async () => {
  const before = await req('GET', `/api/filings/${lateFixture.id}`, undefined, U);
  const denied = await req('GET', `/api/analytics/late-fee?filingId=${lateFixture.id}`, undefined, R);
  const after = await req('GET', `/api/filings/${lateFixture.id}`, undefined, U);
  return before.status === 200 && denied.status === 403 && after.status === 200 &&
    before.json.amount === after.json.amount && before.json.status === after.json.status;
})());
const lateG1Fixture = (await req('POST', '/api/filings', {
  clientId: alpha.id, returnType: 'GSTR-1', period: '2026-08', dueDate: '2000-01-01',
}, A)).json;
const lateG1Estimate = await req('GET', `/api/analytics/late-fee?filingId=${lateG1Fixture.id}`, undefined, U);
ok('GSTR-1 nil estimate uses its configured daily rate and has no interest principal',
  lateG1Estimate.status === 200 && lateG1Estimate.json.returnType === 'GSTR-1' &&
  lateG1Estimate.json.isTaxable === false && lateG1Estimate.json.lateFee.perDay === 25 &&
  lateG1Estimate.json.lateFee.total === 75 && lateG1Estimate.json.interest.principal === 0 &&
  lateG1Estimate.json.interest.amount === 0, JSON.stringify(lateG1Estimate.json));
const generatedG3b = await req('POST', `/api/filings/${g3.id}/gstr3b/generate-json`, {}, A);
ok('GSTR-3B JSON generation returns portal structure and recomputed ITC', generatedG3b.status === 200 &&
  generatedG3b.json.ok && generatedG3b.json.json.version === 'GST3.2.1' &&
  generatedG3b.json.filename === 'GSTR3B_Alpha_Traders_2026-11.json' &&
  generatedG3b.json.json.fp === '112026' && generatedG3b.json.json.sup_details.osup_det.txval === 1000 &&
  generatedG3b.json.json.itc_elg.itc_net.iamt === 60 &&
  ['sup_details','itc_elg','inward_sup','intr_ltfee'].every((key) => key in generatedG3b.json.json), JSON.stringify(generatedG3b.json));
const beta3b = (await req('POST', '/api/filings', { clientId: beta.id, returnType: 'GSTR-3B', period: '2026-11' }, A)).json;
const gstr2bFixture = {
  gstin: '27AAAAA0001A1Z5', rtnprd: '30112026', version: '2.0',
  itc_avl: [
    { ty: 'IMPG', iamt: 10.105, camt: 1, samt: 2, csamt: 0.1 },
    { ty: 'IMPG', iamt: 2.11 }, { ty: 'IMPS', iamt: 3 },
    { ty: 'ISRC', iamt: 4, camt: 5, samt: 6, csamt: 1 },
    { ty: 'ISD', iamt: 1, camt: 1, samt: 1 },
    { ty: 'OTH', iamt: 0.5, camt: 0.5, samt: 0.5, csamt: 0.5 },
  ],
  itc_net: { iamt: 19.97, camt: 7.5, samt: 9.5, csamt: 1.6 },
  itc_inelg: [{ ty: 'RUL', iamt: 0.5 }, { ty: 'OTH', iamt: 0.25 }],
  inward_sup: { isup_details: [
    { ty: 'GST', inter: 100, intra: 50 }, { ty: 'NONGST', inter: 20, intra: 30 },
  ] },
  docdata: {
    b2b: [{ ctin: '29BBBBB0002B1Z6', trdnm: 'Books Supplier', inv: [
      { inum: 'MATCH-1', idt: '01-11-2026', val: 118, itms: [{ num: 1, itm_det: { txval: 100, iamt: 18, camt: 0, samt: 0, csamt: 0 } }] },
      { inum: 'DIFF-1', idt: '02-11-2026', val: 247.8, itms: [{ num: 1, itm_det: { txval: 210, iamt: 37.8, camt: 0, samt: 0, csamt: 0 } }] },
    ] }, { ctin: '29BBBBB0002B1Z6', inv: [{ inum: '2B-ONLY', idt: '03-11-2026', val: 59,
      itms: [{ num: 1, itm_det: { txval: 50, iamt: 9, camt: 0, samt: 0, csamt: 0 } }] }] }],
    cdnr: [{ ctin: '24CCCCC0003C1Z9', trdnm: 'Note Supplier', nt: [{ nt_num: 'CN-1', nt_dt: '15-11-2026', ntty: 'C', val: 118,
      itms: [{ num: 1, itm_det: { txval: 100, iamt: 18, camt: 0, samt: 0, csamt: 0 } }] }] }],
    isd: [{ ctin: '07DDDDD0004D1Z2' }],
  },
};
ok('assigned User can import and aggregate GSTR-2B; GSTIN, period and assignment are validated', await (async () => {
  const invalid = await req('POST', `/api/filings/${g3.id}/gstr2b/import`, { json: { gstin: 'bad' } }, U);
  const wrongGstin = await req('POST', `/api/filings/${g3.id}/gstr2b/import`, {
    json: { ...gstr2bFixture, gstin: '29AAAAA0001A1Z5' },
  }, U);
  const wrongPeriod = await req('POST', `/api/filings/${g3.id}/gstr2b/import`, {
    json: { ...gstr2bFixture, rtnprd: '31122026' },
  }, U);
  const unassigned = await req('POST', `/api/filings/${g3.id}/gstr2b/import`, { json: gstr2bFixture }, R);
  const imported = await req('POST', `/api/filings/${g3.id}/gstr2b/import`, { json: gstr2bFixture }, U);
  const reimported = await req('POST', `/api/filings/${g3.id}/gstr2b/import`, {
    json: { ...gstr2bFixture, rtnprd: undefined, fp: '112026' },
  }, A);
  const stored = await req('GET', `/api/filings/${g3.id}/gstr2b`, undefined, U);
  const listed = await allFilings(U);
  return invalid.status === 400 && /Invalid GSTR-2B JSON/.test(invalid.json.error) &&
    wrongGstin.status === 400 && /GSTIN does not match/.test(wrongGstin.json.error) &&
    wrongPeriod.status === 400 && /does not match filing period/.test(wrongPeriod.json.error) &&
    unassigned.status === 403 && imported.status === 200 && imported.json.period === '2026-11' &&
    imported.json.itc_summary.itc_avl.impg.igst === 12.22 &&
    imported.json.itc_summary.itc_inelg.rul.igst === 0.5 && imported.json.itc_summary.itc_inelg.oth.igst === 0.25 &&
    imported.json.itc_summary.inward_sup.gst_inter === 100 &&
    imported.json.itc_summary.supplier_count === 3 && imported.json.itc_summary.invoice_count === 5 &&
    imported.json.itc_summary.doc_count === 4 && reimported.status === 200 &&
    reimported.json.itc_summary.itc_avl.impg.igst === 12.22 && stored.json.imported &&
    listed.some((filing) => filing.id === g3.id && filing.hasGstr2b);
})());
console.log('— ITC reconciliation —');
const reconPath = `/api/recon/${alpha.id}/2026-11`;
const booksFixture = [
  { supplier_gstin: '29bbbbB0002b1z6', supplier_name: 'Books Supplier', invoice_no: 'MATCH-1', invoice_date: '01-11-2026', taxable_value: 100.5, igst: 18.5 },
  { supplier_gstin: '29BBBBB0002B1Z6', supplier_name: 'Books Supplier', invoice_no: 'DIFF-1', invoice_date: '2026-11-02', taxable_value: 200, igst: 36 },
  { supplier_gstin: '29BBBBB0002B1Z6', invoice_no: 'BOOKS-ONLY', taxable_value: 30, cgst: 2.7 },
  { supplier_gstin: '29BBBBB0002B1Z6', invoice_no: 'DUP-BOOK', taxable_value: 10, igst: 1 },
  { supplier_gstin: '29BBBBB0002B1Z6', invoice_no: 'DUP-BOOK', taxable_value: 10, igst: 1 },
  { supplier_gstin: '24CCCCC0003C1Z9', supplier_name: 'Note Supplier', invoice_no: 'CN-1', doc_type: 'Credit Note', invoice_date: '15/11/2026', taxable_value: 100, igst: 18 },
];
ok('reconciliation prompts for books and validates period, assignment and import rows', await (async () => {
  const missingBooks = await req('POST', `${reconPath}/run`, {}, U);
  const invalidPeriod = await req('GET', `/api/recon/${alpha.id}/2026-13/books`, undefined, U);
  const invalidRows = await req('POST', `${reconPath}/import-books`, { rows: [{ invoice_no: 'BAD', taxable_value: -1 }] }, U);
  const denied = await req('GET', `/api/recon/${beta.id}/2026-11/books`, undefined, U);
  const imported = await req('POST', `${reconPath}/import-books`, { rows: booksFixture, mode: 'replace' }, U);
  const books = await req('GET', `${reconPath}/books`, undefined, U);
  return missingBooks.status === 400 && /Import Purchase Register/.test(missingBooks.json.error) &&
    invalidPeriod.status === 400 && invalidRows.status === 400 && denied.status === 403 &&
    imported.status === 200 && imported.json.inserted === 6 && books.status === 200 && books.json.length === 6 &&
    books.json[0].supplier_gstin === '29BBBBB0002B1Z6' && books.json[0].invoice_date === '2026-11-01';
})());
ok('Purchase Register append retains rows and replace replaces them; duplicate invoices remain stored', await (async () => {
  const appended = await req('POST', `${reconPath}/import-books`, {
    mode: 'append', rows: [{ supplier_gstin: '29BBBBB0002B1Z6', invoice_no: 'APPEND-1', taxable_value: 5 }],
  }, U);
  const afterAppend = await req('GET', `${reconPath}/books`, undefined, U);
  const replaced = await req('POST', `${reconPath}/import-books`, { mode: 'replace', rows: booksFixture }, U);
  const afterReplace = await req('GET', `${reconPath}/books`, undefined, U);
  return appended.status === 200 && afterAppend.json.length === 7 && replaced.status === 200 &&
    afterReplace.json.length === 6 && afterReplace.json.filter((row) => row.invoice_no === 'DUP-BOOK').length === 2;
})());
const reconRun = await req('POST', `${reconPath}/run`, {}, U);
ok('GSTR-2B invoice parser matches B2B and credit notes and classifies discrepancies', reconRun.status === 200 &&
  reconRun.json.summary.counts.MATCHED === 2 && reconRun.json.summary.counts.VALUE_MISMATCH === 1 &&
  reconRun.json.summary.counts.MISSING_IN_2B === 1 && reconRun.json.summary.counts.MISSING_IN_BOOKS === 1 &&
  reconRun.json.summary.counts.DUPLICATE === 1 && reconRun.json.summary.totalBooks.taxable_value === 450.5 &&
  reconRun.json.summary.totalGstr2b.taxable_value === 460 && reconRun.json.summary.netDifference.taxable_value === -9.5 &&
  reconRun.json.items.find((item) => item.invoice_no === 'DIFF-1')?.diff_taxable === '-10.00', JSON.stringify(reconRun.json.summary));
ok('reconciliation status and remarks persist across reruns, filters/search work, and CSV export includes status', await (async () => {
  const mismatch = reconRun.json.items.find((item) => item.invoice_no === 'DIFF-1');
  const updated = await req('PUT', `/api/recon-item/${mismatch.id}`, { status: 'Disputed', remark: 'Supplier statement requested' }, U);
  const filtered = await req('GET', `${reconPath}/items?category=VALUE_MISMATCH&status=Disputed&search=diff-1`, undefined, U);
  const rerun = await req('POST', `${reconPath}/run`, {}, U);
  const preserved = rerun.json.items.find((item) => item.invoice_no === 'DIFF-1');
  const csv = await req('GET', `${reconPath}/export.csv`, undefined, U);
  return updated.status === 200 && updated.json.status === 'Disputed' && filtered.status === 200 &&
    filtered.json.items.length === 1 && rerun.status === 200 && preserved.status === 'Disputed' &&
    preserved.remark === 'Supplier statement requested' && csv.status === 200 &&
    csv.json.filename.includes('2026-11.csv') && csv.json.csv.includes('Supplier GSTIN') && csv.json.csv.includes('Supplier statement requested');
})());
ok('reconciliation access is assignment-scoped and status edits need no filing codes', await (async () => {
  const forbidden = await req('GET', `/api/recon/${alpha.id}/2026-11/items`, undefined, R);
  const adminItems = await req('GET', `/api/recon/${alpha.id}/2026-11/items`, undefined, A);
  const noTwoBBooks = await req('POST', `/api/recon/${alpha.id}/2026-07/import-books`, {
    rows: [{ supplier_gstin: '29BBBBB0002B1Z6', invoice_no: 'NO-3B', taxable_value: 1 }],
  }, U);
  const noFiling = await req('POST', `/api/recon/${alpha.id}/2026-07/run`, {}, U);
  const missingTwoB = await req('POST', `/api/recon/${beta.id}/2026-11/import-books`, {
    rows: [{ supplier_gstin: '29BBBBB0002B1Z6', invoice_no: 'NO-2B', taxable_value: 1 }],
  }, A);
  const missingImport = await req('POST', `/api/recon/${beta.id}/2026-11/run`, {}, A);
  return forbidden.status === 403 && adminItems.status === 200 && noTwoBBooks.status === 200 &&
    noFiling.status === 400 && /GSTR-3B filing not found/.test(noFiling.json.error) &&
    missingTwoB.status === 200 && missingImport.status === 400 && /Import GSTR-2B JSON/.test(missingImport.json.error);
})());
ok('GSTR-2B replace and merge apply values into Table 4 with recomputed Net ITC', await (async () => {
  const noImport = await req('POST', `/api/filings/${beta3b.id}/gstr2b/apply`, sup({ mode: 'replace' }), A);
  const adminLocked = await req('POST', `/api/filings/${g3.id}/gstr2b/apply`, { mode: 'replace' }, A);
  const replaced = await req('POST', `/api/filings/${g3.id}/gstr2b/apply`, { mode: 'replace' }, U);
  const current = await req('GET', `/api/filings/${g3.id}/gstr3b`, undefined, U);
  current.json.gstr3b.itc_available.inward_unregistered.igst = 2;
  const saved = await req('PUT', `/api/filings/${g3.id}/gstr3b`, { data: current.json.gstr3b }, U);
  const merged = await req('POST', `/api/filings/${g3.id}/gstr2b/apply`, { mode: 'merge' }, U);
  const adminApplied = await req('POST', `/api/filings/${g3.id}/gstr2b/apply`, sup({ mode: 'merge' }), A);
  const generated = await req('POST', `/api/filings/${g3.id}/gstr3b/generate-json`, {}, U);
  return noImport.status === 400 && adminLocked.status === 403 && replaced.status === 200 &&
    replaced.json.applied.import_goods.igst === 12.22 && replaced.json.applied.inward_registered.igst === 5.5 &&
    replaced.json.applied.reversal.igst === 0.75 && replaced.json.applied.net_itc.igst === 19.97 &&
    saved.status === 200 && merged.status === 200 && merged.json.applied.inward_unregistered.igst === 2 &&
    merged.json.applied.net_itc.igst === 41.94 && adminApplied.status === 200 && generated.status === 200 &&
    generated.json.json.itc_elg.itc_net.iamt === 61.91;
})());
const missingGstinJson = await req('POST', `/api/filings/${beta3b.id}/gstr3b/generate-json`, {}, A);
ok('GSTR-3B JSON generation blocks a missing client GSTIN with HTTP 422', missingGstinJson.status === 422 &&
  missingGstinJson.json.errors.some((issue) => issue.field === 'gstin'), JSON.stringify(missingGstinJson.json));
const pendingArn = await req('POST', `/api/filings/${beta3b.id}/arn`, {
  arn: 'ABC123456789012', acknowledgmentDate: '2026-12-19',
}, A);
ok('Admin can record a pending filing ARN without the Supreme Code', pendingArn.status === 200 &&
  pendingArn.json.filing.arn === 'ABC123456789012', JSON.stringify(pendingArn.json));
ok('creating a filing straight away as Filed needs the Supreme Code', (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2026-12', status: 'Filed' }, A)).status === 403);
ok('a wrong Supreme Code is refused', (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2026-12', status: 'Filed', supremeCode: 'Nope1234' }, A)).status === 403);
ok('with the Supreme Code it is accepted', (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2026-12', status: 'Filed', supremeCode: SUPREME }, A)).status === 201);
r = await req('PUT', `/api/filings/${g1.id}`, { notes: 'admin edit' }, A);
ok('admin cannot edit a pending filing without the Supreme Code', r.status === 403 && /Supreme Code/.test(r.json.error), JSON.stringify(r.json));
ok('admin with a wrong Supreme Code cannot edit', (await req('PUT', `/api/filings/${g1.id}`, { notes: 'x', supremeCode: 'wrong' }, A)).status === 403);
ok('every Admin account is read-only without the code', (await req('PUT', `/api/filings/${g1.id}`, { notes: 'x' }, A2)).status === 403);
r = await req('PUT', `/api/filings/${g1.id}`, sup({ notes: 'admin edit', profFee: '777' }), A);
ok('admin with the Supreme Code can edit a filing', r.status === 200 && r.json.notes === 'admin edit', JSON.stringify(r.json));
ok('...but a GSTR-1 still takes no fee', Number(r.json.profFee) === 0);
ok('duplicate client+type+period blocked', (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2026-11' }, A)).status === 409);
ok('bad enum rejected', (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2026-12', status: 'DONE' }, A)).status === 400);
ok('bad date rejected', (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2027-02', dueDate: '01/12/2026' }, A)).status === 400);
ok('unknown client rejected', (await req('POST', '/api/filings', { clientId: '9999', returnType: 'GSTR-1', period: '2026-12' }, A)).status === 400);
ok('GSTR-1 ignores payment fields (always N/A)', g1.paymentStatus === 'N/A' && Number(g1.amount) === 0);
bulk = (await req('POST', '/api/filings/bulk', { filings: [
  { client_id: alpha.id, return_type: 'GSTR-1', period: '2026-11' },                  // duplicate → skipped
  { client_id: alpha.id, return_type: 'GSTR-3B', period: '2026-12', due_date: '2027-01-20' },
  { client_id: '9999', return_type: 'GSTR-1', period: '2026-12' },                    // unknown client → skipped
] }, A)).json;
ok('bulk generate added/skipped (always Pending)', bulk.added === 1 && bulk.skipped === 2, JSON.stringify(bulk));
ok('generated filings start Pending', (await allFilings(A)).every((f) => f.period !== '2026-12' || f.returnType !== 'GSTR-3B' || f.status === 'Pending'));

console.log('— GSTR-3B rules (admin, unlocked with the Supreme Code) —');
r = await req('PUT', `/api/filings/${g3.id}`, sup({ status: 'Filed', amount: '0', paymentStatus: 'NIL' }), A);
ok('3B Filed blocked while GSTR-1 pending', r.status === 400 && /GSTR-1/.test(r.json.error), JSON.stringify(r.json));
ok('GSTR-1 marked Filed', (await req('PUT', `/api/filings/${g1.id}`, sup({ status: 'Filed', filingDate: '2026-12-01' }), A)).status === 200);
ok('3B Filed blocked: amount>0 but payment Pending', (await req('PUT', `/api/filings/${g3.id}`, sup({ status: 'Filed', amount: '500', paymentStatus: 'Pending' }), A)).status === 400);
ok('3B Filed blocked: Paid without challan', (await req('PUT', `/api/filings/${g3.id}`, sup({ status: 'Filed', amount: '500', paymentStatus: 'Paid' }), A)).status === 400);
r = await req('PUT', `/api/filings/${g3.id}`, sup({ status: 'Filed', amount: '500', paymentStatus: 'Paid', challanNo: 'CH-001', profFee: '750' }), A);
ok('3B Filed with Paid + challan accepted, fee kept on the 3B', r.status === 200 && Number(r.json.profFee) === 750, JSON.stringify(r.json));
ok('GSTR-3B write stays locked after filing while read-only JSON generation works',
  (await req('PUT', `/api/filings/${g3.id}/gstr3b`, { data: g3bData }, U)).status === 403 &&
  (await req('POST', `/api/filings/${g3.id}/gstr3b/generate-json`, {}, U)).status === 200);
const filed2bImport = await req('POST', `/api/filings/${g3.id}/gstr2b/import`, { json: gstr2bFixture }, U);
const filed2bApply = await req('POST', `/api/filings/${g3.id}/gstr2b/apply`, { mode: 'replace' }, U);
ok('assigned User may import GSTR-2B for a Filed return but cannot apply it', filed2bImport.status === 200 && filed2bApply.status === 403,
  JSON.stringify({ import: filed2bImport.status, apply: filed2bApply.status }));

console.log('— Monthly Run, Fee Ledger, Communication Center and Notices —');
const invalidMonthlyPeriod = await req('GET', '/api/monthly-run?period=2026-13', undefined, A);
const monthlyUser = await req('GET', '/api/monthly-run?period=2026-11', undefined, U);
const monthlyUnassigned = await req('GET', '/api/monthly-run?period=2026-11', undefined, R);
ok('Monthly Run validates periods and scopes clients to assigned users', invalidMonthlyPeriod.status === 400 &&
  monthlyUser.status === 200 && monthlyUser.json.clients.length === 1 && monthlyUser.json.clients[0].clientId === alpha.id &&
  monthlyUnassigned.status === 200 && monthlyUnassigned.json.clients.length === 0, JSON.stringify(monthlyUser.json.summary));
const badFeePayment = await req('POST', '/api/fee-payments', { client_id: alpha.id, period: '2026-11', amount: -1, payment_date: '2026-12-01', mode: 'Cash' }, U);
const feePayment = await req('POST', '/api/fee-payments', { client_id: alpha.id, filing_id: g3.id, period: '2026-11', amount: 100, payment_date: '2026-12-01', mode: 'UPI', reference_no: 'UPI-TEST' }, U);
const feeLedgerScoped = await req('GET', `/api/fees/ledger?period=2026-11&clientId=${alpha.id}`, undefined, U);
const feeLedgerDenied = await req('GET', `/api/fees/ledger?clientId=${beta.id}`, undefined, U);
const feePaymentEditDenied = await req('PUT', `/api/fee-payments/${feePayment.json?.id}`, { amount: 110 }, U);
const feePaymentEdited = feePayment.status === 201 ? await req('PUT', `/api/fee-payments/${feePayment.json.id}`, { amount: 125 }, A) : { status: 0 };
ok('Fee Ledger accepts scoped payments, aggregates balances, and protects admin-only edits', badFeePayment.status === 400 &&
  feePayment.status === 201 && feeLedgerScoped.status === 200 && feeLedgerScoped.json.rows.some((row) => row.clientId === alpha.id && row.paid === 100) &&
  feeLedgerDenied.status === 403 && feePaymentEditDenied.status === 403 && feePaymentEdited.status === 200 && feePaymentEdited.json.amount === 125,
JSON.stringify({ payment: feePayment.json, ledger: feeLedgerScoped.json }));
const templateDefaults = await req('GET', '/api/comm-templates', undefined, U);
const templateWriteDenied = await req('PUT', '/api/comm-templates', templateDefaults.json, U);
const templateSaved = await req('PUT', '/api/comm-templates', { ...templateDefaults.json, data_request: 'Hello {client_name} — data needed for {period}.' }, A);
const commLog = await req('POST', '/api/comm-logs', { client_id: alpha.id, period: '2026-11', channel: 'WhatsApp', template_key: 'data_request', message: 'Please share the register.' }, U);
const commHistory = await req('GET', `/api/comm-logs?clientId=${alpha.id}&period=2026-11`, undefined, U);
const commDenied = await req('GET', `/api/comm-logs?clientId=${alpha.id}`, undefined, R);
ok('Communication templates default, admin writes, and scoped logs persist', templateDefaults.status === 200 &&
  templateWriteDenied.status === 403 && templateSaved.status === 200 && commLog.status === 201 &&
  commHistory.status === 200 && commHistory.json.some((row) => row.message === 'Please share the register.') && commDenied.status === 403,
JSON.stringify({ defaults: templateDefaults.status, log: commLog.json }));
const noticeCreated = await req('POST', '/api/notices', { client_id: alpha.id, notice_type: 'DRC-01 Show Cause', notice_no: 'DRC/TEST/1',
  received_date: '2026-11-25', response_due_date: '2000-01-01', related_period: '2026-11', demand_tax: 100, demand_interest: 5,
  demand_penalty: 2, priority: 'High', assigned_user: 'priya', notes: 'Integration test notice' }, U);
const noticeDenied = noticeCreated.status === 201 ? await req('GET', `/api/notices/${noticeCreated.json.id}`, undefined, R) : { status: 0 };
const noticeUpdated = noticeCreated.status === 201 ? await req('PUT', `/api/notices/${noticeCreated.json.id}`, { ...noticeCreated.json, status: 'In Progress', status_note: 'Response preparation started' }, U) : { status: 0 };
const noticeDetail = noticeCreated.status === 201 ? await req('GET', `/api/notices/${noticeCreated.json.id}`, undefined, U) : { status: 0 };
const noticeFile = noticeCreated.status === 201 ? await uploadNoticeFile(`/api/notices/${noticeCreated.json.id}/documents`, U) : { status: 0 };
const noticeDownload = noticeFile.status === 201 ? await req('GET', noticeFile.json.downloadUrl, undefined, U) : { status: 0 };
const noticesSummary = await req('GET', '/api/notices/summary', undefined, U);
ok('Notices persist demand/status history, enforce client scope, and safely upload/download documents', noticeCreated.status === 201 &&
  noticeCreated.json.demandTotal === 107 && noticeCreated.json.isOverdue && noticeDenied.status === 403 && noticeUpdated.status === 200 &&
  noticeDetail.status === 200 && noticeDetail.json.statusHistory.length === 2 && noticeFile.status === 201 && noticeDownload.status === 200 &&
  noticesSummary.status === 200 && noticesSummary.json.totalOpen >= 1 && noticesSummary.json.overdueCount >= 1,
JSON.stringify({ notice: noticeCreated.json, upload: noticeFile.json, summary: noticesSummary.json }));
const monthlyAdmin = await req('GET', '/api/monthly-run?period=2026-11', undefined, A);
const monthlyAlpha = monthlyAdmin.json.clients.find((row) => row.clientId === alpha.id);
ok('Monthly Run includes filed fees, payment totals, notice KPIs, and latest communication', monthlyAdmin.status === 200 && !!monthlyAlpha &&
  monthlyAlpha.fees.billed === 750 && monthlyAlpha.fees.paid === 125 && monthlyAlpha.fees.balance === 625 &&
  monthlyAlpha.notices.openCount >= 1 && monthlyAlpha.notices.overdueCount >= 1 && monthlyAlpha.lastCommunication?.channel === 'WhatsApp',
JSON.stringify(monthlyAlpha));

console.log('— period close and fee invoice register —');
const closePeriod = '2030-01';
const closeG1 = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: closePeriod }, A)).json;
const closeG3 = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-3B', period: closePeriod }, A)).json;
const filedCloseG1 = await req('PUT', `/api/filings/${closeG1.id}`, sup({ status: 'Filed', filingDate: '2027-02-05' }), A);
const filedCloseG3 = await req('PUT', `/api/filings/${closeG3.id}`, sup({ status: 'Filed', filingDate: '2027-02-08', amount: '0', paymentStatus: 'NIL', profFee: '1000' }), A);
const pendingCloseIntake = await req('POST', `/api/intake/${alpha.id}/${closePeriod}/upload`, {
  intake_type: 'sales', rows: [{ gstin: '', invoice_no: '', taxable_value: '50', rate: '', pos: 'Maharashtra' }],
}, A);
const pendingCloseRows = await req('GET', `/api/intake/${alpha.id}/${closePeriod}?intake_type=sales`, undefined, A);
const pendingCloseRow = pendingCloseRows.json.rows?.[0];
const closeStatusBefore = await req('GET', `/api/period-close/${closePeriod}/status`, undefined, A);
const blockedClose = await req('POST', `/api/period-close/${closePeriod}`, { generate_invoices: true }, A);
ok('period checklist blocks unfiled/no-filing clients and only Admin can view or close', filedCloseG1.status === 200 && filedCloseG3.status === 200 &&
  pendingCloseIntake.status === 200 && pendingCloseRows.status === 200 && pendingCloseRow?.status === 'needs_clarification' &&
  closeStatusBefore.status === 200 && closeStatusBefore.json.summary.blockersCount > 0 && closeStatusBefore.json.clients.some(row=>row.clientId===alpha.id&&row.gstr1.status==='Filed'&&row.gstr3b.status==='Filed'&&row.intakePending===1) &&
  blockedClose.status === 409 && (await req('GET', `/api/period-close/${closePeriod}/status`, undefined, U)).status === 403 &&
  (await req('POST', `/api/period-close/${closePeriod}`, {}, U)).status === 403,
JSON.stringify({status:closeStatusBefore.json.summary,blocked:blockedClose.json}));
const toExclude = closeStatusBefore.json.clients.filter(row=>row.clientId!==alpha.id).map(row=>row.clientId);
const excluded = await req('POST', `/api/period-close/${closePeriod}/exclude`, { client_ids: toExclude, reason: 'Not applicable for this return period' }, A);
const closeStatusExcluded = await req('GET', `/api/period-close/${closePeriod}/status`, undefined, A);
const rejectedCloseIntake = await req('PUT', `/api/intake/${pendingCloseRow.id}`, { status: 'rejected' }, A);
const closeStatusReady = await req('GET', `/api/period-close/${closePeriod}/status`, undefined, A);
ok('exclusions remove other clients’ blockers while pending intake blocks until resolved', excluded.status === 200 && excluded.json.excluded === toExclude.length &&
  closeStatusExcluded.json.summary.readyToClose === false && closeStatusExcluded.json.clients.find(row=>row.clientId===alpha.id)?.intakePending===1 &&
  closeStatusExcluded.json.clients.find(row=>row.clientId===alpha.id)?.blockers.some(reason=>reason.includes('intake')) && rejectedCloseIntake.status === 200 &&
  closeStatusReady.json.summary.readyToClose === true && closeStatusReady.json.summary.excludedClients === toExclude.length &&
  closeStatusReady.json.clients.filter(row=>row.excluded).every(row=>row.exclusionReason==='Not applicable for this return period') &&
  (await req('POST', `/api/period-close/${closePeriod}/exclude`, { client_ids: [beta.id] }, U)).status === 403,
JSON.stringify(closeStatusReady.json.summary));
const closedPeriod = await req('POST', `/api/period-close/${closePeriod}`, { generate_invoices: true, notes: 'January close test' }, A);
const invoice = closedPeriod.json.snapshot?.clients.find(row=>row.clientId===alpha.id)?.invoice;
const invoiceListAdmin = await req('GET', `/api/fee-invoices?period=${closePeriod}`, undefined, A);
const invoiceListUser = await req('GET', `/api/fee-invoices?period=${closePeriod}`, undefined, U);
const existingInvoiceSkipped = await req('POST', '/api/fee-invoices/generate', { period: closePeriod }, A);
const invoiceFyYear = Number(invoiceListAdmin.json[0]?.invoiceDate?.slice(0,4)), invoiceFyMonth = Number(invoiceListAdmin.json[0]?.invoiceDate?.slice(5,7));
const invoiceFyStart = invoiceFyMonth >= 4 ? invoiceFyYear : invoiceFyYear - 1;
const expectedInvoiceNo = `INV/${invoiceFyStart}-${String(invoiceFyStart+1).slice(-2)}/0001`;
ok('close stores a snapshot and creates a sequential IGST invoice from Filed GSTR-3B fees', closedPeriod.status === 200 && closedPeriod.json.invoices_generated === 1 &&
  invoice?.invoiceNo === expectedInvoiceNo && invoiceListAdmin.status === 200 && invoiceListAdmin.json.length === 1 &&
  invoiceListAdmin.json[0].baseAmount === 1000 && invoiceListAdmin.json[0].igst === 180 && invoiceListAdmin.json[0].totalAmount === 1180 &&
  closedPeriod.json.snapshot.totals.invoicesTotal === 1180 && invoiceListUser.status === 200 && invoiceListUser.json.length === 1 &&
  existingInvoiceSkipped.status === 200 && existingInvoiceSkipped.json.count === 0 && existingInvoiceSkipped.json.skipped.some(row=>row.reason==='Invoice already exists'),
JSON.stringify({invoice,totals:closedPeriod.json.snapshot?.totals}));
const invoiceId = invoiceListAdmin.json[0]?.id;
const invoiceDetail = await req('GET', `/api/fee-invoices/${invoiceId}`, undefined, A);
const invoiceDetailDenied = await req('GET', `/api/fee-invoices/${invoiceId}`, undefined, R);
const invoiceEditDenied = await req('PUT', `/api/fee-invoices/${invoiceId}`, { status: 'Paid' }, U);
const invoicePaid = await req('PUT', `/api/fee-invoices/${invoiceId}`, { status: 'Paid', notes: 'Marked paid in register' }, A);
const invoiceLedger = await req('GET', `/api/fees/ledger?period=${closePeriod}&clientId=${alpha.id}`, undefined, A);
ok('invoice details are assignment-scoped; Admin controls status and invoice Paid does not record payment', invoiceDetail.status === 200 && invoiceDetail.json.invoiceNo === expectedInvoiceNo &&
  invoiceDetailDenied.status === 403 && invoiceEditDenied.status === 403 && invoicePaid.status === 200 && invoicePaid.json.status === 'Paid' &&
  invoiceLedger.status === 200 && invoiceLedger.json.rows[0]?.paid === 0,
JSON.stringify({detail:invoiceDetail.json,ledger:invoiceLedger.json}));
const paidDeleteBlocked = await req('DELETE', `/api/fee-invoices/${invoiceId}`, undefined, A);
const paidDelete = await req('DELETE', `/api/fee-invoices/${invoiceId}`, { confirm_paid: true }, A);
const regenerated = await req('POST', '/api/fee-invoices/generate', { period: closePeriod, client_ids: [alpha.id] }, A);
const regeneratedInvoice = regenerated.json.generated?.[0];
ok('Paid invoice deletion requires confirmation and regeneration advances the FY sequence', paidDeleteBlocked.status === 409 && paidDelete.status === 200 &&
  regenerated.status === 200 && regenerated.json.count === 1 && regeneratedInvoice?.invoiceNo === expectedInvoiceNo.replace('/0001','/0002') &&
  (await req('POST', '/api/fee-invoices/generate', { period: closePeriod }, U)).status === 403,
JSON.stringify({blocked:paidDeleteBlocked.json,regenerated:regeneratedInvoice}));
const reclosedPeriod = await req('POST', `/api/period-close/${closePeriod}`, { generate_invoices: true }, A);
const snapshotAfterReclose = await req('GET', `/api/period-close/${closePeriod}/snapshot`, undefined, A);
const closeHistory = await req('GET', '/api/period-closes', undefined, A);
ok('re-close refreshes snapshot without duplicating invoices; snapshot/list are Admin-only', reclosedPeriod.status === 200 && reclosedPeriod.json.invoices_generated === 0 &&
  snapshotAfterReclose.status === 200 && snapshotAfterReclose.json.clients.find(row=>row.clientId===alpha.id)?.invoice.invoiceNo === regeneratedInvoice.invoiceNo &&
  closeHistory.status === 200 && closeHistory.json.some(row=>row.period===closePeriod) &&
  (await req('GET', `/api/period-close/${closePeriod}/snapshot`, undefined, U)).status === 403,
JSON.stringify({snapshot:snapshotAfterReclose.json.totals,history:closeHistory.json}));
console.log('— tokenized client portal —');
const portalPageResponse = await fetch(BASE + `/portal/${alphaPortalToken}`);
const portalPageHtml = await portalPageResponse.text();
const alphaPortalHome = await req('GET', `/api/public/portal/${alphaPortalToken}`);
const alphaPortalFeeLedger = await req('GET', `/api/fees/ledger?clientId=${alpha.id}`, undefined, A);
const alphaPortalFilings = await req('GET', `/api/public/portal/${alphaPortalToken}/filings`);
const alphaPortalInvoices = await req('GET', `/api/public/portal/${alphaPortalToken}/invoices`);
const alphaPortalNotices = await req('GET', `/api/public/portal/${alphaPortalToken}/notices`);
const alphaPublicNotice = alphaPortalNotices.json.rows?.find((row) => row.id === noticeCreated.json.id);
const alphaPublicDoc = alphaPublicNotice?.documents?.find((doc) => doc.id === noticeFile.json.id);
const publicNoticeFile = alphaPublicDoc ? await fetch(BASE + alphaPublicDoc.downloadUrl) : null;
const betaPortalCreated = await req('POST', `/api/clients/${beta.id}/portal-token`, {}, A);
const betaPortalHome = await req('GET', `/api/public/portal/${betaPortalCreated.json?.token}`);
const betaPortalInvoices = await req('GET', `/api/public/portal/${betaPortalCreated.json?.token}/invoices`);
const crossClientNoticeDocument = await req('GET', `/api/public/portal/${betaPortalCreated.json?.token}/notices/${noticeCreated.json.id}/documents/${noticeFile.json.id}`);
const alphaPortalMessageEmpty = await req('POST', `/api/public/portal/${alphaPortalToken}/message`, { subject: 'Help' });
const alphaPortalMessageTooLong = await req('POST', `/api/public/portal/${alphaPortalToken}/message`, { message: 'x'.repeat(2001) });
const alphaPortalMessage = await req('POST', `/api/public/portal/${alphaPortalToken}/message`, { subject: 'Invoice question', message: 'Please confirm this invoice.' });
const alphaPortalCommHistory = await req('GET', `/api/comm-logs?clientId=${alpha.id}`, undefined, U);
const alphaPortalUpload = await uploadPortalFile(`/api/public/portal/${alphaPortalToken}/upload`, '2026-11', 'portal-register.csv',
  'Invoice No,Taxable Value\nPORTAL-1,100\n', 'Sales Register');
const alphaPortalUploads = await req('GET', `/api/public/portal/${alphaPortalToken}/uploads`);
const alphaFirmUploads = await req('GET', `/api/clients/${alpha.id}/uploads?period=2026-11`, undefined, U);
const alphaPortalUploadRow = alphaFirmUploads.json.find((row) => row.original_filename === 'portal-register.csv');
ok('portal page and public datasets load without login and expose only scoped filing, invoice, notice, and fee data',
  portalPageResponse.status === 200 && portalPageHtml.includes('Client Portal') && alphaPortalHome.status === 200 &&
  alphaPortalHome.json.client.name === 'Alpha Traders' && !('email' in alphaPortalHome.json.client) && !('notes' in alphaPortalHome.json.client) &&
  alphaPortalHome.json.summary.noticesOpen >= 1 && alphaPortalFeeLedger.status === 200 &&
  alphaPortalHome.json.fees.billedTotal === alphaPortalFeeLedger.json.summary.totalBilled &&
  alphaPortalHome.json.fees.paidTotal === alphaPortalFeeLedger.json.summary.totalPaid &&
  alphaPortalHome.json.fees.outstanding === alphaPortalFeeLedger.json.summary.totalOutstanding &&
  alphaPortalFilings.status === 200 && alphaPortalFilings.json.rows.some((row) => row.returnType === 'GSTR-1') &&
  alphaPortalInvoices.status === 200 && alphaPortalInvoices.json.rows.some((row) => row.invoiceNo === regeneratedInvoice.invoiceNo) &&
  alphaPortalNotices.status === 200 && alphaPublicNotice?.demandTotal === 107 && !('notes' in alphaPublicNotice) &&
  !('assignedUser' in alphaPublicNotice) && !Object.hasOwn(alphaPublicDoc || {}, 'stored_path') && publicNoticeFile?.status === 200 &&
  betaPortalHome.status === 200 && betaPortalHome.json.client.name === 'Beta & Sons' &&
  !JSON.stringify(betaPortalHome.json).includes('Alpha Traders') && betaPortalInvoices.status === 200 && betaPortalInvoices.json.rows.length === 0 &&
  crossClientNoticeDocument.status === 404,
JSON.stringify({ home: alphaPortalHome.json.summary, beta: betaPortalHome.json.client, notices: alphaPortalNotices.json.rows?.length }));
ok('portal messages validate length and appear in firm communication history with the Portal Message channel',
  alphaPortalMessageEmpty.status === 400 && alphaPortalMessageTooLong.status === 400 && alphaPortalMessage.status === 200 &&
  alphaPortalCommHistory.status === 200 && alphaPortalCommHistory.json.some((row) => row.channel === 'Portal Message' &&
    row.sentBy === 'Client (Portal)' && row.message.includes('[Subject: Invoice question]')));
const portalUploadVisible = alphaPortalUploads.json.rows?.some((row) => row.filename === 'portal-register.csv' && !('notes' in row));
ok('portal uploads use the existing file inbox with no link id and a portal note; public uploads list only safe metadata',
  alphaPortalUpload.status === 201 && alphaPortalUpload.json.id && portalUploadVisible && alphaPortalUploadRow?.linkId === null &&
  alphaPortalUploadRow.notes.includes('via portal') && alphaPortalUploadRow.status === 'Received');
const alphaPortalUploadDelete = alphaPortalUploadRow
  ? await req('DELETE', `/api/uploads/${alphaPortalUploadRow.id}`, undefined, A) : { status: 0 };
ok('portal token routes return a clear invalid-link response and upload periods are validated',
  (await req('GET', `/api/public/portal/${'a'.repeat(48)}`)).status === 404 &&
  (await uploadPortalFile(`/api/public/portal/${alphaPortalToken}/upload`, '2026-13', 'bad-period.csv', 'x\ny')).status === 400 &&
  alphaPortalUploadDelete.status === 200);
const tamilNaduClient = (await req('POST', '/api/clients', { name: 'Tamil Nadu Tax Test', state: 'Tamil Nadu', category: 'Regular' }, A)).json;
const tamilG1 = (await req('POST', '/api/filings', { clientId: tamilNaduClient.id, returnType: 'GSTR-1', period: '2030-02' }, A)).json;
const tamilG3 = (await req('POST', '/api/filings', { clientId: tamilNaduClient.id, returnType: 'GSTR-3B', period: '2030-02' }, A)).json;
const tamilFiledG1 = await req('PUT', `/api/filings/${tamilG1.id}`, sup({ status: 'Filed', filingDate: '2030-03-05' }), A);
const tamilFiledG3 = await req('PUT', `/api/filings/${tamilG3.id}`, sup({ status: 'Filed', filingDate: '2030-03-08', amount: '0', paymentStatus: 'NIL', profFee: '200' }), A);
const tamilInvoiceResult = await req('POST', '/api/fee-invoices/generate', { period: '2030-02', client_ids: [tamilNaduClient.id] }, A);
const tamilInvoice = tamilInvoiceResult.json.generated?.[0];
const tamilClientDeleted = await req('DELETE', `/api/clients/${tamilNaduClient.id}`, undefined, A);
ok('Tamil Nadu fee invoice applies split CGST/SGST at nine percent each', tamilFiledG1.status === 200 && tamilFiledG3.status === 200 &&
  tamilInvoiceResult.status === 200 && tamilInvoice?.baseAmount === 200 && tamilInvoice.cgst === 18 && tamilInvoice.sgst === 18 &&
  tamilInvoice.igst === 0 && tamilInvoice.totalAmount === 236 && tamilClientDeleted.status === 200,
JSON.stringify({invoice:tamilInvoice,deleted:tamilClientDeleted.status}));
const docDeleted = noticeFile.status === 201 ? await req('DELETE', `/api/notice-documents/${noticeFile.json.id}`, undefined, A) : { status: 0 };
const noticeDeleted = noticeCreated.status === 201 ? await req('DELETE', `/api/notices/${noticeCreated.json.id}`, undefined, A) : { status: 0 };
const paymentDeleted = feePayment.status === 201 ? await req('DELETE', `/api/fee-payments/${feePayment.json.id}`, undefined, A) : { status: 0 };
ok('Admin can remove notice documents, notices and payment records', docDeleted.status === 200 && noticeDeleted.status === 200 && paymentDeleted.status === 200,
  JSON.stringify({ docDeleted: docDeleted.status, noticeDeleted: noticeDeleted.status, paymentDeleted: paymentDeleted.status }));

console.log('— user workflow: Security Code to file, then locked —');
const u1 = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2026-10', dueDate: '2026-11-11' }, A)).json;
const u3 = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-3B', period: '2026-10', dueDate: '2026-11-20' }, A)).json;
ok('employee can edit a pending filing without any code', (await req('PUT', `/api/filings/${u1.id}`, { notes: 'working on it' }, U)).status === 200);
r = await req('PUT', `/api/filings/${u1.id}`, { status: 'Filed' }, U);
ok('marking a return Filed needs the Security Code', r.status === 403 && /Security Code/.test(r.json.error), JSON.stringify(r.json));
ok('a wrong Security Code is refused', (await req('PUT', `/api/filings/${u1.id}`, { status: 'Filed', securityCode: 'Wrong123' }, U)).status === 403);
ok("another user's Security Code is refused", (await req('PUT', `/api/filings/${u1.id}`, { status: 'Filed', securityCode: 'Ravi456' }, U)).status === 403);
ok('the Supreme Code is refused from a User', (await req('PUT', `/api/filings/${u1.id}`, { status: 'Filed', securityCode: SUPREME }, U)).status === 403);
r = await req('PUT', `/api/filings/${u1.id}`, { status: 'Filed', filingDate: '2026-12-05', securityCode: 'Priya123' }, U);
ok('with their own Security Code the return is Filed', r.status === 200 && r.json.status === 'Filed' && r.json.filingDate === '2026-12-05', JSON.stringify(r.json));
ok('assigned User can record ARN on a Filed return', (await req('POST', `/api/filings/${u1.id}/arn`, {
  arn: 'USER12345678901', acknowledgmentDate: '2026-12-05',
}, U)).status === 200);
ok('ARN validation rejects invalid dates and unassigned Users', await (async () => {
  const invalidDate = await req('POST', `/api/filings/${u1.id}/arn`, { arn: 'USER12345678901', acknowledgmentDate: '2026-02-31' }, U);
  const unassigned = await req('POST', `/api/filings/${u1.id}/arn`, { arn: 'USER12345678901', acknowledgmentDate: '2026-12-05' }, R);
  return invalidDate.status === 400 && unassigned.status === 403;
})());
const invalidAckPdf = await uploadPdf(`/api/filings/${u1.id}/acknowledgment`, U, 'not a pdf file');
const largeAckPdf = await uploadPdf(`/api/filings/${u1.id}/acknowledgment`, U, 'x'.repeat(5 * 1024 * 1024 + 1));
ok('acknowledgment uploads reject non-PDF content and files over 5 MB', invalidAckPdf.status === 400 && largeAckPdf.status === 413,
  JSON.stringify({ invalid: invalidAckPdf.status, large: largeAckPdf.status }));
const ackUpload = await uploadPdf(`/api/filings/${u1.id}/acknowledgment`, U);
ok('assigned User can upload a PDF acknowledgment after filing', ackUpload.status === 200 && ackUpload.json.hasAcknowledgmentPdf === true, JSON.stringify(ackUpload.json));
const portalAckFilings = await req('GET', `/api/public/portal/${alphaPortalToken}/filings`);
const portalAckRow = portalAckFilings.json.rows?.find((row) => row.id === u1.id);
const portalAckFile = portalAckRow?.acknowledgmentUrl ? await fetch(BASE + portalAckRow.acknowledgmentUrl) : null;
const foreignPortalAck = await req('GET', `/api/public/portal/${betaPortalCreated.json.token}/filings/${u1.id}/acknowledgment`);
ok('portal acknowledgment download is available only through the matching client token', portalAckFilings.status === 200 &&
  portalAckRow?.acknowledgmentAvailable === true && portalAckFile?.status === 200 &&
  portalAckFile.headers.get('content-type') === 'application/pdf' && foreignPortalAck.status === 404);
const alphaPortalDeactivated = await req('PUT', `/api/clients/${alpha.id}/portal-token`, { active: false }, A);
const alphaPortalDisabled = await req('GET', `/api/public/portal/${alphaPortalToken}`);
const alphaPortalReactivated = await req('PUT', `/api/clients/${alpha.id}/portal-token`, { active: true }, A);
const alphaPortalRegenerated = await req('POST', `/api/clients/${alpha.id}/portal-token`, { regenerate: true }, A);
const alphaPortalOldAfterRegen = await req('GET', `/api/public/portal/${alphaPortalToken}`);
const alphaPortalNewAfterRegen = await req('GET', `/api/public/portal/${alphaPortalRegenerated.json?.token}`);
const alphaPortalDeleted = await req('DELETE', `/api/clients/${alpha.id}/portal-token`, undefined, A);
const alphaPortalAfterDelete = await req('GET', `/api/public/portal/${alphaPortalRegenerated.json?.token}`);
const betaPortalDeleted = await req('DELETE', `/api/clients/${beta.id}/portal-token`, undefined, A);
ok('deactivation, reactivation, regeneration and deletion invalidate portal tokens immediately',
  alphaPortalDeactivated.status === 200 && alphaPortalDeactivated.json.active === false && alphaPortalDisabled.status === 410 &&
  alphaPortalReactivated.status === 200 && alphaPortalReactivated.json.active === true && alphaPortalRegenerated.status === 200 &&
  alphaPortalRegenerated.json.token !== alphaPortalToken && alphaPortalOldAfterRegen.status === 404 &&
  alphaPortalNewAfterRegen.status === 200 && alphaPortalDeleted.status === 200 && alphaPortalAfterDelete.status === 404 &&
  betaPortalDeleted.status === 200);
const proofFiling = await req('GET', `/api/filings/${u1.id}`, undefined, U);
ok('filing detail maps ARN, acknowledgment date and PDF presence', proofFiling.status === 200 &&
  proofFiling.json.arn === 'USER12345678901' && proofFiling.json.acknowledgmentDate === '2026-12-05' &&
  proofFiling.json.hasAcknowledgmentPdf === true, JSON.stringify(proofFiling.json));
const ackDownload = await fetch(BASE + `/api/filings/${u1.id}/acknowledgment`, { headers: { Authorization: 'Bearer ' + R } });
const ackBytes = Buffer.from(await ackDownload.arrayBuffer());
ok('any authenticated User can download the stored acknowledgment PDF', ackDownload.status === 200 &&
  ackDownload.headers.get('content-type') === 'application/pdf' && ackBytes.subarray(0, 5).toString() === '%PDF-', String(ackDownload.status));
r = await req('PUT', `/api/filings/${u1.id}`, { notes: 'change after filing' }, U);
ok('once Filed it is locked for the user', r.status === 403 && /locked/.test(r.json.error), JSON.stringify(r.json));
ok('the user cannot un-file it either', (await req('PUT', `/api/filings/${u1.id}`, { status: 'Pending', securityCode: 'Priya123' }, U)).status === 403);
ok('employee blocked from an unassigned client filing', (await req('PUT', '/api/filings/1', { status: 'Filed' }, R)).status === 403);
ok('employee cannot change a filing period', (await req('PUT', `/api/filings/${u3.id}`, { period: '2026-09' }, U)).status === 403);
ok('employee cannot move a filing to another client', (await req('PUT', `/api/filings/${u3.id}`, { clientId: beta.id }, U)).status === 403);
r = await req('PUT', `/api/filings/${u3.id}`, { status: 'Filed', paymentStatus: 'NIL', profFee: '900', securityCode: 'Priya123' }, U);
ok('employee files the matching GSTR-3B with the same code, incl. its fee', r.status === 200 && r.json.status === 'Filed' && Number(r.json.profFee) === 900, JSON.stringify(r.json));
ok('employee sees only assigned client filings', (await allFilings(U)).every((f) => f.clientId === alpha.id));

console.log('— admin corrections with the Supreme Code —');
r = await req('PUT', `/api/filings/${u1.id}`, sup({ status: 'Pending' }), A);
ok('admin can un-file a locked return with the Supreme Code', r.status === 200 && r.json.status === 'Pending', JSON.stringify(r.json));
ok('...after which the user may edit it again', (await req('PUT', `/api/filings/${u1.id}`, { notes: 'back in work' }, U)).status === 200);
ok('...and the admin can file it again', (await req('PUT', `/api/filings/${u1.id}`, sup({ status: 'Filed' }), A)).status === 200);

console.log('— GSTR-1 B2B entries (Sprint 1) —');
const g1e = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2027-03', dueDate: '2027-04-11' }, A)).json;
ok('legacy invoice read route is retired', (await req('GET', `/api/filings/${g1e.id}/invoices`, undefined, A)).status === 404);
ok('legacy invoice create route is retired', (await req('POST', '/api/invoices', {}, A)).status === 404);
ok('legacy invoice delete route is retired', (await req('DELETE', '/api/invoices/1', undefined, A)).status === 404);
const b2bData = {
  gstin: '27AAAAA0001A1Z5', receiverName: 'Alpha Traders', invoiceNumber: 'INV-S1-1',
  invoiceDate: '2027-03-05', invoiceValue: 11800, placeOfSupply: '27-Maharashtra',
  reverseCharge: 'N', applicableTaxRate: '', invoiceType: 'Regular B2B',
  ecommerceGstin: '', rate: 18, taxableValue: 10000, cess: 0,
};
ok('entry section must be known', (await req('POST', `/api/filings/${g1e.id}/gstr1-entries`, { section: 'nope', data: b2bData }, A)).status === 400);
ok('entry data must be a JSON object', (await req('POST', `/api/filings/${g1e.id}/gstr1-entries`, { section: 'b2b', data: [] }, A)).status === 400);
ok('admin needs the Supreme Code to add an entry', (await req('POST', `/api/filings/${g1e.id}/gstr1-entries`, { section: 'b2b', data: b2bData }, A)).status === 403);
let e1 = (await req('POST', `/api/filings/${g1e.id}/gstr1-entries`, sup({ section: 'b2b', data: b2bData }), A)).json;
ok('admin with the code adds a B2B entry', !!e1.id && e1.section === 'b2b' && e1.data.invoiceNumber === 'INV-S1-1', JSON.stringify(e1));
const b2clData = {
  invoice_no: 'B2CL/001', invoice_date: '2027-03-06', pos: '33-Tamil Nadu',
  rate: 18, taxable_value: 200000, applicable_tax_pct: '', cess_amount: 0, ecom_gstin: '',
};
r = await req('POST', `/api/filings/${g1e.id}/gstr1/b2cl`, sup({ data: b2clData }), A);
const b2clEntry = r.json;
ok('B2CL create computes missing IGST and invoice value', r.status === 201 && b2clEntry.section === 'b2cl' &&
  b2clEntry.data.igst === 36000 && b2clEntry.data.invoice_value === 236000 &&
  b2clEntry.data.cgst === 0 && b2clEntry.data.sgst === 0 && b2clEntry.data.cess_amount === 0, JSON.stringify(r.json));
const syncG3b = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-3B', period: '2027-03' }, A)).json;
const initialG3bSync = await req('POST', `/api/filings/${syncG3b.id}/gstr3b/sync-from-gstr1`, {}, U);
ok('Sync from GSTR-1 fills B2B/B2CL taxable value and tax heads with status warning',
  initialG3bSync.status === 200 && initialG3bSync.json.gstr1Found &&
  initialG3bSync.json.outward.taxable.taxable_value === 210000 &&
  initialG3bSync.json.outward.taxable.igst === 36000 &&
  initialG3bSync.json.outward.taxable.cgst === 900 && initialG3bSync.json.outward.taxable.sgst === 900 &&
  initialG3bSync.json.warnings.some((warning) => warning.includes('not yet Filed')), JSON.stringify(initialG3bSync.json));
ok('B2CL rejects intra-state POS', (await req('POST', `/api/filings/${g1e.id}/gstr1/b2cl`, sup({ data: { ...b2clData, invoice_no: 'B2CL/INTRA', pos: '27-Maharashtra' } }), A)).status === 400);
ok('B2CL rejects invoice values at the threshold', (await req('POST', `/api/filings/${g1e.id}/gstr1/b2cl`, sup({ data: { ...b2clData, invoice_no: 'B2CL/SMALL', invoice_value: 100000 } }), A)).status === 400);
ok('B2CL rejects invalid date, precision, rate, POS, GSTIN, and applicable percentage', await (async () => {
  const invalidCases = [
    { invoice_date: '2027-02-30' }, { taxable_value: '200000.001' }, { rate: 100.01 },
    { pos: '99-Unknown' }, { ecom_gstin: 'abc' }, { applicable_tax_pct: '50%' },
  ];
  for (let i = 0; i < invalidCases.length; i++) {
    const response = await req('POST', `/api/filings/${g1e.id}/gstr1-entries`,
      sup({ section: 'b2cl', data: { ...b2clData, invoice_no: `B2CL/BAD${i}`, ...invalidCases[i] } }), A);
    if (response.status !== 400) return false;
  }
  return true;
})());
ok('B2CL duplicate invoice number and rate are rejected', (await req('POST', `/api/filings/${g1e.id}/gstr1-entries`,
  sup({ section: 'b2cl', data: { ...b2clData, invoice_value: 236000, igst: 36000, cgst: 0, sgst: 0 } }), A)).status === 400);
ok('B2CL shared create route also computes missing tax and value', await (async () => {
  const response = await req('POST', `/api/filings/${g1e.id}/gstr1-entries`,
    sup({ section: 'b2cl', data: { ...b2clData, invoice_no: 'B2CL/002' } }), A);
  return response.status === 201 && response.json.data.igst === 36000 && response.json.data.invoice_value === 236000;
})());
ok('B2CL update alias allows the assigned User on a Pending filing', await (async () => {
  const response = await req('PUT', `/api/gstr1/${b2clEntry.id}`, {
    data: { ...b2clEntry.data, invoice_value: 240000 },
  }, U);
  return response.status === 200 && response.json.data.invoice_value === 240000;
})());
ok('B2CL update rejects invalid values on the shared route too', (await req('PUT', `/api/gstr1-entries/${b2clEntry.id}`, {
  data: { ...b2clEntry.data, invoice_value: 100000 },
}, U)).status === 400);
const b2csIntraData = { supply_type: 'OE', pos: '27-Maharashtra', rate: 18, taxable_value: 10000 };
r = await req('POST', `/api/filings/${g1e.id}/gstr1/b2cs`, sup({ data: b2csIntraData }), A);
const b2csIntraEntry = r.json;
ok('B2CS create computes intra-state CGST and SGST and defaults cess', r.status === 201 &&
  b2csIntraEntry.section === 'b2cs' && b2csIntraEntry.data.igst === 0 &&
  b2csIntraEntry.data.cgst === 900 && b2csIntraEntry.data.sgst === 900 &&
  b2csIntraEntry.data.cess_amount === 0 && b2csIntraEntry.data.ecom_gstin === '', JSON.stringify(r.json));
const b2csInterData = {
  supply_type: 'OE', pos: '33-Tamil Nadu', applicable_tax_pct: '65%',
  rate: 18, taxable_value: 50000,
};
r = await req('POST', `/api/filings/${g1e.id}/gstr1-entries`,
  sup({ section: 'b2cs', data: b2csInterData }), A);
const b2csInterEntry = r.json;
ok('B2CS shared create allows small inter-state supply and computes IGST', r.status === 201 &&
  b2csInterEntry.data.igst === 9000 && b2csInterEntry.data.cgst === 0 &&
  b2csInterEntry.data.sgst === 0 && b2csInterEntry.data.applicable_tax_pct === '65%', JSON.stringify(r.json));
r = await req('POST', `/api/filings/${g1e.id}/gstr1/b2cs`, sup({ data: {
  ...b2csInterData, taxable_value: 150000,
} }), A);
ok('B2CS rejects inter-state taxable value above ₹1,00,000', r.status === 400 &&
  /B2C Large \(b2cl\)/.test(r.json.error), JSON.stringify(r.json));
ok('B2CS E-Commerce requires a GSTIN and OE rejects a supplied GSTIN', await (async () => {
  const missing = await req('POST', `/api/filings/${g1e.id}/gstr1/b2cs`, sup({ data: {
    ...b2csIntraData, supply_type: 'E',
  } }), A);
  const other = await req('POST', `/api/filings/${g1e.id}/gstr1/b2cs`, sup({ data: {
    ...b2csIntraData, ecom_gstin: '27AAAAA0001A1Z5',
  } }), A);
  return missing.status === 400 && /required for E-Commerce/.test(missing.json.error) && other.status === 400;
})());
const b2csEcomData = {
  ...b2csIntraData, supply_type: 'E', taxable_value: 8000, ecom_gstin: '27AAAAA0001A1Z5',
};
r = await req('POST', `/api/filings/${g1e.id}/gstr1/b2cs`, sup({ data: b2csEcomData }), A);
const b2csEcomEntry = r.json;
ok('B2CS accepts an E-Commerce row with a valid GSTIN', r.status === 201 &&
  b2csEcomEntry.data.supply_type === 'E' && b2csEcomEntry.data.ecom_gstin === b2csEcomData.ecom_gstin, JSON.stringify(r.json));
console.log('— document intake wizard API —');
const intakeFiling = (await req('POST', '/api/filings', {
  clientId: alpha.id, returnType: 'GSTR-1', period: '2027-09', dueDate: '2027-10-11',
}, A)).json;
const intakeSalesPath = `/api/intake/${alpha.id}/2027-09`;
const intakeSalesRows = [
  { gstin: '29BBBBB0002B1Z6', party_name: 'Intake Buyer', invoice_no: 'INTAKE-B2B', invoice_date: '2027-04-04',
    taxable_value: '100', rate: '18', igst: '18', cgst: '0', sgst: '0', invoice_value: '118', pos: 'Karnataka' },
  { gstin: '', invoice_no: 'INTAKE-B2CL', invoice_date: '2027-04-05', taxable_value: '101000', rate: '18',
    igst: '18180', cgst: '0', sgst: '0', invoice_value: '119180', pos: '33-Tamil Nadu' },
  { gstin: '', invoice_no: 'INTAKE-B2CS', invoice_date: '2027-04-06', taxable_value: '100', rate: '5',
    invoice_value: '105', pos: 'Maharashtra' },
  { gstin: '', invoice_no: '', invoice_date: '', taxable_value: '50', rate: '', pos: 'Maharashtra' },
].map((row) => ({ ...row, _raw_row: { ...row } }));
const intakeSalesUpload = await req('POST', `${intakeSalesPath}/upload`, {
  intake_type: 'sales', source_filename: 'Tally Sales.csv', rows: intakeSalesRows,
}, U);
const intakeSalesList = await req('GET', `${intakeSalesPath}?intake_type=sales`, undefined, U);
const intakeBlocked = await req('POST', `${intakeSalesPath}/apply`, {
  intake_type: 'sales', filing_id: intakeFiling.id,
}, U);
const intakeBad = intakeSalesList.json.rows?.find((row) => row.parsed_data.invoice_no === '');
const intakeFixed = intakeBad ? await req('PUT', `/api/intake/${intakeBad.id}`, {
  parsed_data: { ...intakeBad.parsed_data, rate: '12' },
}, U) : { status: 0 };
ok('assigned User stages sales rows, receives normalized preview and cannot apply unresolved errors',
  intakeSalesUpload.status === 200 && intakeSalesUpload.json.summary.ready === 3 &&
  intakeSalesUpload.json.summary.needs_clarification === 1 && intakeSalesList.status === 200 &&
  intakeSalesList.json.rows.some((row) => row.suggested_section === 'b2b' && row.parsed_data.pos === '29-Karnataka') &&
  intakeBlocked.status === 400 && intakeBlocked.json.clarifications?.length === 1 && intakeFixed.status === 200 &&
  intakeFixed.json.status === 'ready', JSON.stringify({ upload: intakeSalesUpload.json, blocked: intakeBlocked.json }));
const intakeSalesApply = await req('POST', `${intakeSalesPath}/apply`, {
  intake_type: 'sales', filing_id: intakeFiling.id,
}, U);
const intakeSalesEntries = await req('GET', `/api/filings/${intakeFiling.id}/gstr1-entries`, undefined, U);
ok('assigned User applies validated B2B, B2CL and aggregated B2CS through existing validators without a filing code',
  intakeSalesApply.status === 200 && intakeSalesApply.json.imported.b2b === 1 &&
  intakeSalesApply.json.imported.b2cl === 1 && intakeSalesApply.json.imported.b2cs === 2 &&
  intakeSalesEntries.status === 200 && intakeSalesEntries.json.filter((entry) => entry.section === 'b2b').length === 1 &&
  intakeSalesEntries.json.filter((entry) => entry.section === 'b2cl').length === 1 &&
  intakeSalesEntries.json.filter((entry) => entry.section === 'b2cs').length === 2,
JSON.stringify({ apply: intakeSalesApply.json, entries: intakeSalesEntries.json }));
const intakeDeniedScope = await req('GET', `${intakeSalesPath}?intake_type=sales`, undefined, R);
const intakeImportedEdit = await req('DELETE', `/api/intake/${intakeSalesList.json.rows[0].id}`, undefined, U);
ok('intake is assignment-scoped and imported rows cannot be deleted', intakeDeniedScope.status === 403 && intakeImportedEdit.status === 409);
const adminIntakeFiling = (await req('POST', '/api/filings', {
  clientId: alpha.id, returnType: 'GSTR-1', period: '2027-10', dueDate: '2027-11-11',
}, A)).json;
const adminIntakePath = `/api/intake/${alpha.id}/2027-10`;
const adminIntakeRow = { gstin: '', invoice_no: '', taxable_value: '100', rate: '5', invoice_value: '105', pos: 'Maharashtra' };
const adminIntakeUpload = await req('POST', `${adminIntakePath}/upload`, {
  intake_type: 'sales', rows: [adminIntakeRow],
}, A);
const adminIntakeNoCode = await req('POST', `${adminIntakePath}/apply`, {
  intake_type: 'sales', filing_id: adminIntakeFiling.id,
}, A);
const adminIntakeApplied = await req('POST', `${adminIntakePath}/apply`, {
  intake_type: 'sales', filing_id: adminIntakeFiling.id, supremeCode: SUPREME,
}, A);
ok('Admin may stage without a code but must supply Supreme Code when applying GSTR-1',
  adminIntakeUpload.status === 200 && adminIntakeNoCode.status === 403 && adminIntakeApplied.status === 200 &&
  adminIntakeApplied.json.imported.b2cs === 1, JSON.stringify({ noCode: adminIntakeNoCode.json, applied: adminIntakeApplied.json }));
const filedIntakePath = `/api/intake/${alpha.id}/2026-11`;
const filedIntakeUpload = await req('POST', `${filedIntakePath}/upload`, {
  intake_type: 'sales', rows: [{ gstin: '', taxable_value: '100', rate: '5', pos: 'Maharashtra' }],
}, U);
const filedIntakeApply = await req('POST', `${filedIntakePath}/apply`, {
  intake_type: 'sales', filing_id: g1.id,
}, U);
ok('Filed GSTR-1 blocks an assigned User from applying staged intake', filedIntakeUpload.status === 200 && filedIntakeApply.status === 403);
const duplicateIntakePath = `/api/intake/${alpha.id}/2027-06`;
const duplicateIntake = await req('POST', `${duplicateIntakePath}/upload`, {
  intake_type: 'sales', rows: [
    { gstin: '29BBBBB0002B1Z6', invoice_no: 'DUP-INTAKE', invoice_date: '2027-06-01', taxable_value: 100, rate: 18, invoice_value: 118, pos: 'Karnataka' },
    { gstin: '29BBBBB0002B1Z6', invoice_no: 'DUP-INTAKE', invoice_date: '2027-06-01', taxable_value: 100, rate: 18, invoice_value: 118, pos: 'Karnataka' },
  ],
}, U);
const duplicateIntakeList = await req('GET', `${duplicateIntakePath}?intake_type=sales`, undefined, U);
ok('duplicate invoice keys in one file are flagged on both intake rows', duplicateIntake.status === 200 &&
  duplicateIntakeList.json.rows.length === 2 && duplicateIntakeList.json.rows.every((row) =>
    row.status === 'needs_clarification' && row.clarifications.some((entry) => /Duplicate in file/.test(entry.issue))));
const purchaseIntakePath = `/api/intake/${alpha.id}/2027-08`;
const purchaseIntakeRow = { gstin: '29BBBBB0002B1Z6', party_name: 'Books Vendor', invoice_no: 'INTAKE-PUR-1',
  invoice_date: '2027-08-04', doc_type: 'Invoice', taxable_value: '500', igst: '90', cgst: '0', sgst: '0', cess: '0', itc_eligible: 'true' };
const purchaseIntakeUpload = await req('POST', `${purchaseIntakePath}/upload`, {
  intake_type: 'purchase', source_filename: 'Tally Purchase.csv', rows: [purchaseIntakeRow],
}, U);
const purchaseIntakeApply = await req('POST', `${purchaseIntakePath}/apply`, { intake_type: 'purchase', mode: 'append' }, U);
const purchaseIntakeBooks = await req('GET', `/api/recon/${alpha.id}/2027-08/books`, undefined, U);
const purchaseDuplicateUpload = await req('POST', `${purchaseIntakePath}/upload`, {
  intake_type: 'purchase', rows: [purchaseIntakeRow],
}, U);
const purchaseDuplicateApply = await req('POST', `${purchaseIntakePath}/apply`, { intake_type: 'purchase', mode: 'append' }, U);
ok('purchase intake applies to the Purchase Register and append skips an existing supplier invoice',
  purchaseIntakeUpload.status === 200 && purchaseIntakeUpload.json.summary.ready === 1 && purchaseIntakeApply.status === 200 &&
  purchaseIntakeApply.json.imported.purchase === 1 && purchaseIntakeBooks.status === 200 && purchaseIntakeBooks.json.length === 1 &&
  purchaseDuplicateUpload.status === 200 && purchaseDuplicateApply.status === 200 &&
  purchaseDuplicateApply.json.imported.skipped_dup === 1 && purchaseDuplicateApply.json.imported.purchase === 0,
JSON.stringify({ upload: purchaseIntakeUpload.json, apply: purchaseIntakeApply.json, duplicate: purchaseDuplicateApply.json }));
const quickSalesFiling = (await req('POST', '/api/filings', {
  clientId: alpha.id, returnType: 'GSTR-1', period: '2028-01', dueDate: '2028-02-11',
}, A)).json;
const quickSalesPath = `/api/intake/${alpha.id}/2028-01`;
const quickB2bRow = { gstin: '29BBBBB0002B1Z6', party_name: 'Quick Buyer', invoice_no: 'QUICK-001', invoice_date: '2028-01-03',
  taxable_value: '100', rate: '18', igst: '18', cgst: '0', sgst: '0', invoice_value: '118', pos: '29-Karnataka' };
const quickB2csRow = { invoice_no: '', invoice_date: '', taxable_value: '100', rate: '5', cgst: '2.5', sgst: '2.5', invoice_value: '105', pos: 'Maharashtra' };
const quickBadRow = { gstin: '29BBBBB0002B1Z6', invoice_no: '', invoice_date: '', taxable_value: '50', rate: '18', invoice_value: '59', pos: '29-Karnataka' };
const quickSalesImport = await req('POST', `${quickSalesPath}/quick-import`, {
  intake_type: 'sales', filing_id: quickSalesFiling.id, rows: [quickB2bRow, quickB2csRow, quickBadRow],
}, U);
const quickSalesReview = await req('GET', `${quickSalesPath}?intake_type=sales`, undefined, U);
const quickSalesEntries = await req('GET', `/api/filings/${quickSalesFiling.id}/gstr1-entries`, undefined, U);
const quickDuplicate = await req('POST', `${quickSalesPath}/quick-import`, {
  intake_type: 'sales', filing_id: quickSalesFiling.id, rows: [quickB2bRow],
}, U);
const quickDuplicateFile = await req('POST', `${quickSalesPath}/quick-import`, {
  intake_type: 'sales', filing_id: quickSalesFiling.id, rows: [
    { ...quickB2bRow, invoice_no: 'QUICK-DUP-2' }, { ...quickB2bRow, invoice_no: 'QUICK-DUP-2' },
  ],
}, U);
ok('one-shot sales import routes valid B2B/B2CS rows, retains an invalid invoice for attention, and skips existing duplicates',
  quickSalesImport.status === 200 && quickSalesImport.json.imported.b2b === 1 && quickSalesImport.json.imported.b2cs === 1 &&
  quickSalesImport.json.failed === 1 && quickSalesReview.json.rows.some((row) => row.status === 'needs_clarification' && row.parsed_data.invoice_no === '') &&
  quickSalesEntries.json.filter((entry) => entry.section === 'b2b').length === 1 &&
  quickSalesEntries.json.filter((entry) => entry.section === 'b2cs').length === 1 &&
  quickDuplicate.status === 200 && quickDuplicate.json.imported.skipped_dup === 1 && quickDuplicate.json.failed === 0,
JSON.stringify({ imported: quickSalesImport.json.imported, failed: quickSalesImport.json.errors, duplicate: quickDuplicate.json }));
ok('one-shot import flags both copies of a duplicate invoice within the same file', quickDuplicateFile.status === 200 &&
  quickDuplicateFile.json.failed === 2 && quickDuplicateFile.json.errors.length === 2 &&
  quickDuplicateFile.json.errors.every((row) => row.clarifications.some((entry) => /Duplicate invoice in this file/.test(entry.issue))),
JSON.stringify(quickDuplicateFile.json));
const quickAdminFiling = (await req('POST', '/api/filings', {
  clientId: alpha.id, returnType: 'GSTR-1', period: '2028-02', dueDate: '2028-03-11',
}, A)).json;
const quickAdminPath = `/api/intake/${alpha.id}/2028-02`;
const quickAdminNoCode = await req('POST', `${quickAdminPath}/quick-import`, {
  intake_type: 'sales', filing_id: quickAdminFiling.id, rows: [quickB2csRow],
}, A);
const quickAdminWithCode = await req('POST', `${quickAdminPath}/quick-import`, {
  intake_type: 'sales', filing_id: quickAdminFiling.id, rows: [quickB2csRow], supremeCode: SUPREME,
}, A);
ok('quick sales import preserves the Admin Supreme Code requirement', quickAdminNoCode.status === 403 &&
  quickAdminWithCode.status === 200 && quickAdminWithCode.json.imported.b2cs === 1,
JSON.stringify({ noCode: quickAdminNoCode.json, withCode: quickAdminWithCode.json }));
const quickPurchasePath = `/api/intake/${alpha.id}/2028-03`;
const quickPurchaseRow = { gstin: '29BBBBB0002B1Z6', party_name: 'Direct Books Vendor', invoice_no: 'QUICK-PUR-1',
  invoice_date: '2028-03-04', doc_type: 'Invoice', taxable_value: '500', igst: '90', cgst: '0', sgst: '0', cess: '0', itc_eligible: 'true' };
const quickPurchaseImport = await req('POST', `${quickPurchasePath}/quick-import`, {
  intake_type: 'purchase', source_filename: 'Books.csv', rows: [quickPurchaseRow],
}, U);
const quickPurchaseBooks = await req('GET', `/api/recon/${alpha.id}/2028-03/books`, undefined, U);
const quickPurchaseDuplicate = await req('POST', `${quickPurchasePath}/quick-import`, {
  intake_type: 'purchase', rows: [quickPurchaseRow],
}, U);
ok('one-shot Purchase Register import is assigned-user accessible and duplicate-safe', quickPurchaseImport.status === 200 &&
  quickPurchaseImport.json.imported.purchase === 1 && quickPurchaseBooks.status === 200 && quickPurchaseBooks.json.length === 1 &&
  quickPurchaseDuplicate.status === 200 && quickPurchaseDuplicate.json.imported.skipped_dup === 1,
JSON.stringify({ imported: quickPurchaseImport.json, duplicate: quickPurchaseDuplicate.json }));
const quickFiledBlocked = await req('POST', `${filedIntakePath}/quick-import`, {
  intake_type: 'sales', filing_id: g1.id, rows: [quickB2bRow],
}, U);
ok('quick import remains blocked for User on a Filed GSTR-1', quickFiledBlocked.status === 403, JSON.stringify(quickFiledBlocked.json));
console.log('— GST Vision invoice extraction —');
const visionStatusDefault = await req('GET', '/api/ai-vision/status', undefined, U);
const visionConfigDenied = await req('GET', '/api/ai-vision/config', undefined, U);
const visionNoConfig = await uploadVision(`/api/intake/${alpha.id}/2027-12/vision-extract`, U);
const visionEnableWithoutKey = await req('PUT', '/api/ai-vision/config', {
  enabled: true, provider: 'openai_compatible', model: 'mock-model', dailyLimit: 1,
}, A);
ok('AI Vision starts disabled, hides secrets behind Admin-only config, and refuses enabling without an API key',
  visionStatusDefault.status === 200 && visionStatusDefault.json.enabled === false && visionConfigDenied.status === 403 &&
  visionNoConfig.status === 400 && /not configured/i.test(visionNoConfig.json.error) && visionEnableWithoutKey.status === 400);
let visionMockRequests = 0, visionMockAuthorization = '', visionMockSawImage = false, visionMockError = false;
const visionFields = {
  gstin: '', party_name: 'Vision Buyer', invoice_no: 'VISION-TEST-1', invoice_date: '2027-12-01',
  taxable_value: 100, rate: 5, igst: 0, cgst: 2.5, sgst: 2.5, cess: 0, invoice_value: 105,
  hsn: '', uqc: '', quantity: 0, pos: 'Maharashtra', doc_type: 'Invoice', reverse_charge: 'N',
  itc_eligible: null, confidence_notes: ['Confirm printed tax split'],
};
const visionMock = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    visionMockRequests++;
    visionMockAuthorization = request.headers.authorization || '';
    visionMockSawImage = Buffer.concat(chunks).toString().includes('data:image/png;base64,');
    response.writeHead(visionMockError ? 503 : 200, { 'Content-Type': 'application/json' });
    response.end(visionMockError ? JSON.stringify({ error: { message: 'mock provider unavailable' } })
      : JSON.stringify({ choices: [{ message: { content: ['```json', JSON.stringify(visionFields), '```'].join('\n') } }] }));
  });
});
await new Promise((resolve) => visionMock.listen(0, '127.0.0.1', resolve));
const visionBaseUrl = `http://127.0.0.1:${visionMock.address().port}/v1`;
const visionConfigSaved = await req('PUT', '/api/ai-vision/config', {
  enabled: true, provider: 'openai_compatible', model: 'mock-vision-model', apiKey: 'mock-secret-key',
  baseUrl: visionBaseUrl, dailyLimit: 1,
}, A);
const visionConfigRead = await req('GET', '/api/ai-vision/config', undefined, A);
const visionStatusUser = await req('GET', '/api/ai-vision/status', undefined, U);
const visionDeniedOtherClient = await uploadVision(`/api/intake/${beta.id}/2027-12/vision-extract`, U);
const visionFiling = (await req('POST', '/api/filings', {
  clientId: alpha.id, returnType: 'GSTR-1', period: '2027-12', dueDate: '2028-01-11',
}, A)).json;
const visionPath = `/api/intake/${alpha.id}/2027-12/vision-extract`;
const visionExtracted = await uploadVision(visionPath, U);
const visionRows = await req('GET', `/api/intake/${alpha.id}/2027-12?intake_type=sales`, undefined, U);
const visionDraft = visionExtracted.json.row;
const visionSourceResponse = visionDraft ? await fetch(`${BASE}/api/intake/${visionDraft.id}/source`, {
  headers: { Authorization: 'Bearer ' + U },
}) : null;
const visionSourceBytes = visionSourceResponse ? Buffer.from(await visionSourceResponse.arrayBuffer()) : Buffer.alloc(0);
const visionFiledEntries = await req('GET', `/api/filings/${visionFiling.id}/gstr1-entries`, undefined, U);
const visionRateLimited = await uploadVision(visionPath, U, 'invoice-second.png');
visionMockError = true;
const visionProviderFailure = await uploadVision(visionPath, A, 'invoice-error.png');
const visionAudit = await req('GET', '/api/audit?limit=100', undefined, A);
const visionDeleted = visionDraft ? await req('DELETE', `/api/intake/${visionDraft.id}`, undefined, U) : { status: 0 };
const visionSourceAfterDelete = visionDraft ? await req('GET', `/api/intake/${visionDraft.id}/source`, undefined, U) : { status: 0 };
const visionConfigDisabled = await req('PUT', '/api/ai-vision/config', { enabled: false }, A);
await new Promise((resolve) => visionMock.close(resolve));
ok('AI Vision config is masked and extraction creates only a validated staged draft with authenticated source preview',
  visionConfigSaved.status === 200 && visionConfigSaved.json.hasKey && !('apiKey' in visionConfigSaved.json) &&
  visionConfigRead.json.hasKey && !JSON.stringify(visionConfigRead.json).includes('mock-secret-key') && visionStatusUser.json.enabled &&
  visionDeniedOtherClient.status === 403 && visionExtracted.status === 201 && visionDraft.status === 'ready' &&
  visionDraft.suggested_section === 'b2cs' && visionDraft.parsed_data.invoice_no === 'VISION-TEST-1' &&
  visionDraft.raw_row._ai_meta?.provider === 'openai_compatible' && visionDraft.has_source_file &&
  visionDraft.clarifications.some((item) => item.field === 'ai_review' && item.severity === 'warning') &&
  !Object.hasOwn(visionDraft, 'source_file_path') && visionRows.json.rows.some((row) => row.id === visionDraft.id) &&
  visionSourceResponse?.status === 200 && visionSourceResponse.headers.get('content-type')?.includes('image/png') &&
  visionSourceBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && visionFiledEntries.json.length === 0 &&
  visionMockRequests === 2 && visionMockAuthorization === 'Bearer mock-secret-key' && visionMockSawImage &&
  visionAudit.json.some((entry) => entry.action === 'AI_VISION_EXTRACT' && entry.details?.provider === 'openai_compatible' && entry.details?.status === 'ready') &&
  visionAudit.json.some((entry) => entry.action === 'AI_VISION_EXTRACT' && entry.details?.status === 'provider_error'));
ok('AI Vision daily limit returns 429, and staged source can be removed',
  visionRateLimited.status === 429 && /Daily AI Vision limit reached/.test(visionRateLimited.json.error) &&
  visionProviderFailure.status === 502 && /provider returned HTTP 503/i.test(visionProviderFailure.json.error) &&
  visionDeleted.status === 200 && visionSourceAfterDelete.status === 404 && visionConfigDisabled.status === 200);
ok('B2CS rejects malformed values and duplicate summary keys', await (async () => {
  const invalidCases = [
    { supply_type: 'X' }, { pos: '99-Unknown' }, { rate: '18.001' }, { rate: 100.01 },
    { taxable_value: '10000.001' }, { taxable_value: '1000000000000' }, { cess_amount: -1 },
    { applicable_tax_pct: '50%' }, { supply_type: 'E', ecom_gstin: 'invalid' },
  ];
  for (const [index, invalid] of invalidCases.entries()) {
    const response = await req('POST', `/api/filings/${g1e.id}/gstr1-entries`,
      sup({ section: 'b2cs', data: { ...b2csIntraData, ...invalid } }), A);
    if (response.status !== 400) return false;
  }
  const duplicate = await req('POST', `/api/filings/${g1e.id}/gstr1/b2cs`,
    sup({ data: { ...b2csIntraData, taxable_value: 15000 } }), A);
  return duplicate.status === 400 && /already exists/.test(duplicate.json.error);
})());
ok('B2CS update recomputes taxes and ignores its own row for duplicate checks', await (async () => {
  const response = await req('PUT', `/api/gstr1/${b2csIntraEntry.id}`, {
    data: { ...b2csIntraEntry.data, taxable_value: 20000, cgst: 0, sgst: 0, igst: 99999 },
  }, U);
  return response.status === 200 && response.json.data.taxable_value === 20000 &&
    response.json.data.cgst === 1800 && response.json.data.sgst === 1800 && response.json.data.igst === 0;
})());
ok('B2CS update rejects a duplicate summary key', (await req('PUT', `/api/gstr1-entries/${b2csIntraEntry.id}`, {
  data: { ...b2csEcomEntry.data, taxable_value: 20000 },
}, U)).status === 400);
ok('entries are listed with their filing and section', (await req('GET', `/api/filings/${g1e.id}/gstr1-entries`, undefined, A)).json.length === 6);
ok('entries can be filtered by section',
  (await req('GET', `/api/filings/${g1e.id}/gstr1-entries?section=b2b`, undefined, A)).json.length === 1 &&
  (await req('GET', `/api/filings/${g1e.id}/gstr1-entries?section=b2cs`, undefined, A)).json.length === 3 &&
  (await req('GET', `/api/filings/${g1e.id}/gstr1-entries?section=cdnr`, undefined, A)).json.length === 0);
ok('an employee reads entries of an assigned client', (await req('GET', `/api/filings/${g1e.id}/gstr1-entries`, undefined, U)).status === 200);
ok('an employee cannot read another client’s entries', (await req('GET', `/api/filings/${g1e.id}/gstr1-entries`, undefined, R)).status === 403);
const remainingSectionFixtures = {
  cdnr: { recipient_gstin:'27AAAAA0001A1Z5', receiver_name:'Recipient', note_no:'CN-001', note_date:'2027-03-10', note_type:'C', pos:'27-Maharashtra', reverse_charge:'N', note_supply_type:'Regular B2B', note_value:1180, applicable_tax_pct:'', rate:18, taxable_value:1000, cess_amount:0 },
  cdnur: { ur_type:'B2CL', note_no:'UR-CN-001', note_date:'2027-03-10', note_type:'C', pos:'33-Tamil Nadu', note_value:1180, applicable_tax_pct:'', rate:18, taxable_value:1000, cess_amount:0 },
  exp: { export_type:'WPAY', invoice_no:'EXP-001', invoice_date:'2027-03-10', invoice_value:1180, port_code:'', shipping_bill_no:'', shipping_bill_date:'', applicable_tax_pct:'', rate:18, taxable_value:1000 },
  at: { pos:'27-Maharashtra', applicable_tax_pct:'', rate:18, gross_advance:1000, cess_amount:0 },
  atadj: { pos:'27-Maharashtra', applicable_tax_pct:'', rate:18, gross_advance_adj:1000, cess_amount:0 },
  exemp: { description:'Inter-State Supplies to Registered Persons', nil_rated:100, exempted:200, non_gst:300 },
  eco: { nature_of_supply:'TCS_52', eco_gstin:'27AAAAA0001A1Z5', eco_name:'Operator', net_value:1000, igst:0, cgst:90, sgst:90, cess_amount:0 },
  b2ba: { recipient_gstin:'27AAAAA0001A1Z5', receiver_name:'Recipient', invoice_no:'INV-A-001', invoice_date:'2027-03-10', invoice_value:1180, pos:'27-Maharashtra', reverse_charge:'N', applicable_tax_pct:'', invoice_type:'Regular B2B', ecom_gstin:'', rate:18, taxable_value:1000, cess_amount:0, original_invoice_no:'INV-OLD-001', original_invoice_date:'2027-02-10', revised_invoice_no:'INV-A-001', revised_invoice_date:'2027-03-10' },
  b2cla: { invoice_no:'B2CLA-001', invoice_date:'2027-03-10', invoice_value:118000, applicable_tax_pct:'', pos:'33-Tamil Nadu', rate:18, taxable_value:100000, cess_amount:0, ecom_gstin:'', original_pos:'29-Karnataka', original_invoice_no:'B2CL-OLD-001', original_invoice_date:'2027-02-10', revised_invoice_no:'B2CLA-001', revised_invoice_date:'2027-03-10' },
  b2csa: { supply_type:'OE', financial_year:'2026-27', original_month:'2026-04', original_pos:'27-Maharashtra', revised_pos:'27-Maharashtra', applicable_tax_pct:'', original_rate:18, taxable_value:1000, cess_amount:0, ecom_gstin:'' },
  cdra: { recipient_gstin:'27AAAAA0001A1Z5', receiver_name:'Recipient', note_no:'CNA-001', note_date:'2027-03-10', note_type:'C', pos:'27-Maharashtra', reverse_charge:'N', note_supply_type:'Regular B2B', note_value:1180, applicable_tax_pct:'', rate:18, taxable_value:1000, cess_amount:0, original_note_no:'CN-OLD-001', original_note_date:'2027-02-10', revised_note_no:'CNA-001', revised_note_date:'2027-03-10' },
  cdnura: { ur_type:'B2CL', note_no:'UR-CNA-001', note_date:'2027-03-10', note_type:'C', pos:'33-Tamil Nadu', note_value:1180, applicable_tax_pct:'', rate:18, taxable_value:1000, cess_amount:0, original_note_no:'UR-CN-OLD-001', original_note_date:'2027-02-10', revised_note_no:'UR-CNA-001', revised_note_date:'2027-03-10' },
  expa: { export_type:'WPAY', invoice_no:'EXPA-001', invoice_date:'2027-03-10', invoice_value:1180, port_code:'', shipping_bill_no:'', shipping_bill_date:'', applicable_tax_pct:'', rate:18, taxable_value:1000, original_invoice_no:'EXP-OLD-001', original_invoice_date:'2027-02-10', revised_invoice_no:'EXPA-001', revised_invoice_date:'2027-03-10' },
  ata: { financial_year:'2026-27', original_month:'2026-04', original_pos:'27-Maharashtra', applicable_tax_pct:'', rate:18, gross_advance:1000, cess_amount:0 },
  atadja: { financial_year:'2026-27', original_month:'2026-04', original_pos:'27-Maharashtra', applicable_tax_pct:'', rate:18, gross_advance_adj:1000, cess_amount:0 },
  ecoa: { nature_of_supply:'TCS_52', financial_year:'2026-27', original_month:'2026-04', eco_gstin:'27AAAAA0001A1Z5', eco_name:'Operator', net_value:1000, igst:0, cgst:90, sgst:90, cess_amount:0 },
  hsn: { category:'B2B', hsn:'1234', description:'Goods', uqc:'PCS', total_quantity:2, rate:18, taxable_value:1000, igst:0, cgst:90, sgst:90, cess_amount:0 },
  docs: { nature_of_document:'Invoices for outward supply', sr_no_from:'INV-1', sr_no_to:'INV-10', total_number:10, cancelled:1 },
};
ok('all 18 remaining GSTR-1 sections support validated add, edit and delete', await (async () => {
  for (const [section, data] of Object.entries(remainingSectionFixtures)) {
    const created = await req('POST', `/api/filings/${g1e.id}/gstr1/${section}`, sup({ data }), A);
    if (created.status !== 201 || created.json.section !== section) return false;
    const listed = await req('GET', `/api/filings/${g1e.id}/gstr1/${section}`, undefined, A);
    if (listed.status !== 200 || !listed.json.some((entry) => entry.id === created.json.id)) return false;
    const updated = await req('PUT', `/api/gstr1/${created.json.id}`, sup({ data: created.json.data }), A);
    if (updated.status !== 200) return false;
    const removed = await req('DELETE', `/api/gstr1/${created.json.id}`, sup(), A);
    if (removed.status !== 200) return false;
  }
  return true;
})());
ok('new-section validations block malformed notes, export decimals, and duplicate HSN keys', await (async () => {
  const badNote = await req('POST', `/api/filings/${g1e.id}/gstr1/cdnr`, sup({ data: { ...remainingSectionFixtures.cdnr, recipient_gstin:'00BAD', note_no:'bad note' } }), A);
  const badExport = await req('POST', `/api/filings/${g1e.id}/gstr1/exp`, sup({ data: { ...remainingSectionFixtures.exp, invoice_no:'EXP-BAD', rate:'18.001' } }), A);
  const hsn1 = await req('POST', `/api/filings/${g1e.id}/gstr1/hsn`, sup({ data: remainingSectionFixtures.hsn }), A);
  const hsnDuplicate = await req('POST', `/api/filings/${g1e.id}/gstr1/hsn`, sup({ data: remainingSectionFixtures.hsn }), A);
  if (hsn1.status === 201) await req('DELETE', `/api/gstr1/${hsn1.json.id}`, sup(), A);
  return badNote.status === 400 && badExport.status === 400 && hsnDuplicate.status === 400;
})());
ok('new-section taxes are recomputed from POS and exports with no payment carry no IGST', await (async () => {
  const note = await req('POST', `/api/filings/${g1e.id}/gstr1/cdnr`, sup({ data: remainingSectionFixtures.cdnr }), A);
  const exportNoPay = await req('POST', `/api/filings/${g1e.id}/gstr1/exp`, sup({ data: { ...remainingSectionFixtures.exp, export_type:'WOPAY', invoice_no:'EXP-WOPAY', rate:0 } }), A);
  const interNote = await req('POST', `/api/filings/${g1e.id}/gstr1/cdnur`, sup({ data: remainingSectionFixtures.cdnur }), A);
  const okay = note.status === 201 && note.json.data.cgst === 90 && note.json.data.sgst === 90 && note.json.data.igst === 0 &&
    exportNoPay.status === 201 && exportNoPay.json.data.igst === 0 &&
    interNote.status === 201 && interNote.json.data.igst === 180 && interNote.json.data.cgst === 0;
  if (note.status === 201) await req('DELETE', `/api/gstr1/${note.json.id}`, sup(), A);
  if (exportNoPay.status === 201) await req('DELETE', `/api/gstr1/${exportNoPay.json.id}`, sup(), A);
  if (interNote.status === 201) await req('DELETE', `/api/gstr1/${interNote.json.id}`, sup(), A);
  return okay;
})());
console.log('— HSN auto-aggregation from outward entries —');
const hsnFiling = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2027-05' }, A)).json;
const addHsnSource = (section, data) => req('POST', `/api/filings/${hsnFiling.id}/gstr1/${section}`, sup({ data }), A);
const hsnSourceResponses = await Promise.all([
  addHsnSource('b2b', { ...b2bData, gstin:'33BBBBB0001B1Z6', receiverName:'Service Buyer', invoiceNumber:'HSN-SVC-1', placeOfSupply:'33-Tamil Nadu', hsn:'9983', uqc:'', quantity:'' }),
  addHsnSource('b2b', { ...b2bData, invoiceNumber:'HSN-GOODS-1', invoiceValue:5250, rate:5, taxableValue:5000, hsn:'1006', uqc:'kgs', quantity:50 }),
  addHsnSource('b2cl', { invoice_no:'HSN-B2CL-1', invoice_date:'2027-05-05', invoice_value:157500, pos:'33-Tamil Nadu', rate:5, taxable_value:150000, hsn:'1006', uqc:'KGS', quantity:20 }),
  addHsnSource('b2cs', { supply_type:'OE', pos:'27-Maharashtra', rate:5, taxable_value:2000, hsn:'1006', uqc:'KGS', quantity:10 }),
  addHsnSource('b2cs', { supply_type:'OE', pos:'29-Karnataka', rate:5, taxable_value:100, hsn:'1006', uqc:'', quantity:3 }),
  addHsnSource('b2cs', { supply_type:'OE', pos:'08-Rajasthan', rate:5, taxable_value:500, quantity:1 }),
  addHsnSource('exp', { export_type:'WPAY', invoice_no:'HSN-EXP-1', invoice_date:'2027-05-06', invoice_value:1050, port_code:'', shipping_bill_no:'', shipping_bill_date:'', applicable_tax_pct:'', rate:5, taxable_value:1000, hsn:'3004', uqc:'PCS', quantity:2 }),
]);
ok('outward invoice validators accept and normalize optional HSN/UQC/quantity fields', hsnSourceResponses.every((response) => response.status === 201) &&
  hsnSourceResponses[0].json.data.hsn === '9983' && hsnSourceResponses[1].json.data.uqc === 'KGS' && hsnSourceResponses[1].json.data.quantity === 50 &&
  (await addHsnSource('b2b', { ...b2bData, invoiceNumber:'HSN-BAD-1', hsn:'ABC', uqc:'PCS', quantity:1 })).status === 400);
const hsnAmendment = await addHsnSource('b2ba', { ...remainingSectionFixtures.b2ba, invoice_no:'HSN-AMEND-1', revised_invoice_no:'HSN-AMEND-1', original_invoice_no:'HSN-OLD-1', hsn:'9983', uqc:'', quantity:4 });
ok('amendment validators preserve optional outward HSN fields', hsnAmendment.status === 201 && hsnAmendment.json.data.hsn === '9983' && hsnAmendment.json.data.quantity === 4);
const hsnCreditNote = await addHsnSource('cdnr', { ...remainingSectionFixtures.cdnr, note_no:'HSN-CN-1' });
const hsnAggregatePath = `/api/filings/${hsnFiling.id}/gstr1/hsn/aggregate`;
const hsnPreview = await req('GET', hsnAggregatePath, undefined, A);
const hsnB2cGoods = hsnPreview.json?.rows?.find((row) => row.category === 'B2C' && row.hsn === '1006' && row.uqc === 'KGS');
ok('aggregation groups by category/HSN/rate/UQC and sums quantity, taxable value and taxes', hsnPreview.status === 200 &&
  hsnPreview.json.rows.length === 5 && hsnPreview.json.rows.some((row) => row.category === 'B2B' && row.hsn === '9983' && row.uqc === '' && row.quantity === 0 && row.igst === 1800) &&
  hsnB2cGoods?.quantity === 30 && hsnB2cGoods.taxable_value === 152000 && hsnB2cGoods.igst === 7500 && hsnB2cGoods.cgst === 50 && hsnB2cGoods.sgst === 50 &&
  hsnPreview.json.summary.totalTaxable === 168100 && hsnPreview.json.summary.totalIgst === 9355 &&
  hsnPreview.json.summary.totalCgst === 175 && hsnPreview.json.summary.totalSgst === 175 && hsnPreview.json.summary.totalQuantity === 85,
JSON.stringify(hsnPreview.json));
ok('aggregation reports missing HSN/UQC and excluded amendment/note sources', hsnPreview.json.skipped.missingHsn === 1 && hsnPreview.json.skipped.missingUqc === 1 &&
  hsnPreview.json.warnings.some((warning) => warning.includes('Amendment entries')) && hsnPreview.json.warnings.some((warning) => warning.includes('Credit/Debit Notes')) &&
  hsnPreview.json.rows.some((row) => row.category === 'B2C' && row.hsn === '1006' && row.uqc === 'OTH'));
ok('HSN aggregate read access allows assigned Users and blocks unassigned Users',
  (await req('GET', hsnAggregatePath, undefined, U)).status === 200 && (await req('GET', hsnAggregatePath, undefined, R)).status === 403);
const existingHsnRow = await req('POST', `/api/filings/${hsnFiling.id}/gstr1/hsn`, sup({ data:{ category:'B2B', hsn:'8888', description:'Manual', uqc:'PCS', total_quantity:1, rate:5, taxable_value:100, igst:0, cgst:0, sgst:0, cess_amount:0 } }), A);
const hsnApplyPath = `/api/filings/${hsnFiling.id}/gstr1/hsn/apply`;
ok('HSN replace apply requires Admin Supreme Code and accepts assigned User writes', existingHsnRow.status === 201 &&
  (await req('POST', hsnApplyPath, { mode:'replace' }, A)).status === 403 &&
  (await req('POST', hsnApplyPath, { mode:'replace' }, U)).status === 200);
let appliedHsn = await req('GET', `/api/filings/${hsnFiling.id}/gstr1/hsn`, undefined, A);
ok('replace apply removes prior HSN rows and inserts recomputed aggregates', appliedHsn.status === 200 && appliedHsn.json.length === 5 &&
  !appliedHsn.json.some((entry) => entry.data.hsn === '8888'));
const clearedHsnRows = await Promise.all(appliedHsn.json.map((entry) => req('DELETE', `/api/gstr1/${entry.id}`, undefined, U)));
const manualMatchingHsn = await req('POST', `/api/filings/${hsnFiling.id}/gstr1/hsn`, { data:{ category:'B2B', hsn:'1006', description:'Manual match', uqc:'KGS', total_quantity:1, rate:5, taxable_value:100, igst:0, cgst:0, sgst:0, cess_amount:0 } }, U);
const mergedHsn = await req('POST', hsnApplyPath, { mode:'merge' }, U);
appliedHsn = await req('GET', `/api/filings/${hsnFiling.id}/gstr1/hsn`, undefined, A);
const mergedB2bGoods = appliedHsn.json?.find((entry) => entry.data.category === 'B2B' && entry.data.hsn === '1006' && entry.data.uqc === 'KGS');
ok('HSN merge sums matching values and keeps existing rows', clearedHsnRows.every((response) => response.status === 200) && manualMatchingHsn.status === 201 && mergedHsn.status === 200 &&
  mergedHsn.json.updated === 1 && mergedHsn.json.inserted === 4 && appliedHsn.json.length === 5 &&
  mergedB2bGoods?.data.total_quantity === 51 && mergedB2bGoods.data.taxable_value === 5100,
JSON.stringify({ cleared:clearedHsnRows.map((response)=>response.status), manual:manualMatchingHsn, merge:mergedHsn, rows:appliedHsn.json }));
ok('HSN apply accepts only replace/merge and is locked for User on Filed returns', await (async () => {
  if ((await req('POST', hsnApplyPath, { mode:'truncate' }, U)).status !== 400) return false;
  const filed = await req('PUT', `/api/filings/${hsnFiling.id}`, sup({ status:'Filed', filingDate:'2027-05-15' }), A);
  const userApply = await req('POST', hsnApplyPath, { mode:'replace' }, U);
  const adminLocked = await req('POST', hsnApplyPath, { mode:'replace' }, A);
  const adminUnlocked = await req('POST', hsnApplyPath, sup({ mode:'replace' }), A);
  return filed.status === 200 && userApply.status === 403 && adminLocked.status === 403 && adminUnlocked.status === 200;
})());
const genericLockEntryResponse = await req('POST', `/api/filings/${g1e.id}/gstr1/eco`, sup({ data: {
  ...remainingSectionFixtures.eco, nature_of_supply:'SEC_9_5', eco_gstin:'29BBBBB0001B1Z6',
} }), A);
const genericLockEntry = genericLockEntryResponse.json;
ok('assigned User can create and edit a new-section entry while Pending', await (async () => {
  const data = { ...remainingSectionFixtures.cdnr, note_no:'USER-CN-001' };
  const created = await req('POST', `/api/filings/${g1e.id}/gstr1/cdnr`, { data }, U);
  if (created.status !== 201) return false;
  const updated = await req('PUT', `/api/gstr1/${created.json.id}`, { data: { ...created.json.data, taxable_value:1500 } }, U);
  const removed = await req('DELETE', `/api/gstr1/${created.json.id}`, undefined, U);
  return updated.status===200&&updated.json.data.cgst===135&&removed.status===200;
})());
r = await req('PUT', `/api/gstr1-entries/${e1.id}`, { data: { ...b2bData, invoiceValue: 23600 } }, U);
ok('an employee updates an entry on a pending return', r.status === 200 && r.json.data.invoiceValue === 23600, JSON.stringify(r.json));
ok('admin entry updates still need the Supreme Code', (await req('PUT', `/api/gstr1-entries/${e1.id}`, { data: b2bData }, A)).status === 403);
ok('entry ids must be numeric', (await req('PUT', '/api/gstr1-entries/abc', { data: b2bData }, A)).status === 400);
const g3e = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-3B', period: '2027-03' }, A)).json;
ok('a non-GSTR-1 filing rejects the entries API', (await req('GET', `/api/filings/${g3e.id}/gstr1-entries`, undefined, A)).status === 400);
const syncG1 = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2027-04' }, A)).json;
const syncG3 = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-3B', period: '2027-04' }, A)).json;
const addSyncEntry = (section, data) => req('POST', `/api/filings/${syncG1.id}/gstr1/${section}`, sup({ data }), A);
const syncEntryResponses = await Promise.all([
  addSyncEntry('b2b', { ...b2bData, invoiceNumber:'SYNC-B2B-1' }),
  addSyncEntry('b2cl', { ...b2clData, invoice_no:'SYNC-B2CL-1', invoice_value:118000, taxable_value:100000 }),
  addSyncEntry('b2cs', { supply_type:'OE', pos:'27-Maharashtra', rate:18, taxable_value:1000 }),
  addSyncEntry('cdnr', { ...remainingSectionFixtures.cdnr, note_no:'SYNC-D-1', note_type:'D', note_value:118, taxable_value:100 }),
  addSyncEntry('cdnr', { ...remainingSectionFixtures.cdnr, note_no:'SYNC-C-1', note_type:'C', note_value:236, taxable_value:200 }),
  addSyncEntry('cdnr', { ...remainingSectionFixtures.cdnr, note_no:'SYNC-R-1', note_type:'R', note_value:1180, taxable_value:1000 }),
  addSyncEntry('cdnur', { ...remainingSectionFixtures.cdnur, note_no:'SYNC-UR-D-1', note_type:'D', note_value:59, taxable_value:50 }),
  addSyncEntry('exp', { ...remainingSectionFixtures.exp, export_type:'WOPAY', invoice_no:'SYNC-WOPAY', invoice_value:200, rate:0, taxable_value:200 }),
  addSyncEntry('at', { pos:'27-Maharashtra', rate:18, gross_advance:100 }),
  addSyncEntry('atadj', { pos:'27-Maharashtra', rate:18, gross_advance_adj:20 }),
  addSyncEntry('b2ba', { ...remainingSectionFixtures.b2ba, invoice_no:'SYNC-B2BA', revised_invoice_no:'SYNC-B2BA' }),
  addSyncEntry('exemp', { ...remainingSectionFixtures.exemp }),
  addSyncEntry('eco', { ...remainingSectionFixtures.eco }),
  addSyncEntry('hsn', { ...remainingSectionFixtures.hsn }),
  addSyncEntry('docs', { ...remainingSectionFixtures.docs }),
]);
ok('sync computation fixtures were accepted', syncEntryResponses.every((response) => response.status === 201),
  JSON.stringify(syncEntryResponses.filter((response) => response.status !== 201).map((response) => response.json)));
let syncResponse = await req('GET', `/api/filings/${syncG3.id}/sync-from-gstr1`, undefined, A);
ok('GSTR-3B sync computes turnover, signed credit notes, zero-rated exports, and net advances', syncResponse.status === 200 &&
  syncResponse.json.found === true && syncResponse.json.gstr1FilingId === syncG1.id && syncResponse.json.gstr1Status === 'Pending' &&
  syncResponse.json.turnover === 111150 && syncResponse.json.liability.igst === 18009 && syncResponse.json.liability.cgst === 988.2 &&
  syncResponse.json.liability.sgst === 988.2 && syncResponse.json.liability.cess === 0 && syncResponse.json.liability.total === 19985.4 &&
  syncResponse.json.advance.cgst === 7.2 && syncResponse.json.advance.sgst === 7.2 && syncResponse.json.advance.total === 14.4 &&
  syncResponse.json.breakdown.find((row) => row.section === 'cdnr')?.taxable === -100 &&
  syncResponse.json.breakdown.find((row) => row.section === 'cdnr')?.sign === '-' &&
  syncResponse.json.breakdown.find((row) => row.section === 'cdnr')?.entryCount === 3 &&
  syncResponse.json.breakdown.find((row) => row.section === 'cdnur')?.taxable === 50 &&
  syncResponse.json.breakdown.find((row) => row.section === 'b2b')?.taxable === 10000 &&
  syncResponse.json.breakdown.find((row) => row.section === 'b2cl')?.taxable === 100000 &&
  syncResponse.json.breakdown.find((row) => row.section === 'exp')?.igst === 0 &&
  syncResponse.json.breakdown.find((row) => row.section === 'atadj')?.taxable === -20 &&
  ['eco','hsn','docs'].every((section) => syncResponse.json.breakdown.find((row) => row.section === section)?.taxable === 0) &&
  syncResponse.json.warnings.some((warning) => warning.includes('not yet Filed')) &&
  syncResponse.json.warnings.some((warning) => warning.includes('Amendments are not included')) &&
  syncResponse.json.warnings.some((warning) => warning.includes('Nil/Exempt/Non-GST')),
JSON.stringify(syncResponse.json));
const fullG3bSync = await req('POST', `/api/filings/${syncG3.id}/gstr3b/sync-from-gstr1`, {}, U);
ok('full outward sync separates WOPAY exports, EXEMP groups and amendments', fullG3bSync.status === 200 &&
  fullG3bSync.json.gstr1Found && fullG3bSync.json.gstr1Status === 'Pending' &&
  fullG3bSync.json.outward.taxable.taxable_value === 110950 &&
  fullG3bSync.json.outward.zero_rated.taxable_value === 200 &&
  fullG3bSync.json.outward.nil_exempt.taxable_value === 600 &&
  fullG3bSync.json.outward.nongst.taxable_value === 300 &&
  fullG3bSync.json.warnings.some((warning) => warning.includes('amendments')), JSON.stringify(fullG3bSync.json));
const validSyncValidation = await req('POST', `/api/filings/${syncG1.id}/gstr1/validate`, {}, A);
ok('Validate All passes valid multi-section entries and returns section counts', validSyncValidation.status === 200 &&
  validSyncValidation.json.ok === true && validSyncValidation.json.summary.totalErrors === 0 &&
  validSyncValidation.json.summary.totalEntries === syncEntryResponses.length &&
  validSyncValidation.json.bySection.some((section) => section.section === 'b2b' && section.entryCount === 1),
JSON.stringify(validSyncValidation.json));
const syncEntriesBeforeJson = await req('GET', `/api/filings/${syncG1.id}/gstr1-entries`, undefined, A);
const adminGstr1Json = await req('POST', `/api/filings/${syncG1.id}/gstr1/generate-json`, {}, A);
const userGstr1Json = await req('POST', `/api/filings/${syncG1.id}/gstr1/generate-json`, {}, U);
const legacyGstr1Json = await req('GET', `/api/filings/${syncG1.id}/gstr1-json`, undefined, A);
const syncEntriesAfterJson = await req('GET', `/api/filings/${syncG1.id}/gstr1-entries`, undefined, A);
ok('GSTR-1 JSON generation emits valid multi-section portal shape without code or DB writes',
  adminGstr1Json.status === 200 && adminGstr1Json.json.ok === true && adminGstr1Json.json.filename === 'GSTR1_Alpha_Traders_2027-04.json' &&
  adminGstr1Json.json.json.gstin === '27AAAAA0001A1Z5' && adminGstr1Json.json.json.fp === '042027' && adminGstr1Json.json.json.version === 'GST3.2.1' &&
  adminGstr1Json.json.json.b2b[0].inv[0].idt === '05-03-2027' &&
  adminGstr1Json.json.json.b2b[0].inv[0].itms[0].itm_det.txval === 10000 &&
  adminGstr1Json.json.json.exp[0].inv[0].itms[0].txval === 200 &&
  adminGstr1Json.json.json.hsn.hsn_b2b.length === 1 && adminGstr1Json.json.json.doc_issue.doc_det.length === 1 &&
  Array.isArray(adminGstr1Json.json.warnings) && legacyGstr1Json.status === 200 && legacyGstr1Json.json.json.fp === '042027' &&
  JSON.stringify(syncEntriesBeforeJson.json) === JSON.stringify(syncEntriesAfterJson.json), JSON.stringify(adminGstr1Json.json));
ok('GSTR-1 JSON read access works for an assigned User without a filing code and rejects others',
  userGstr1Json.status === 200 && userGstr1Json.json.json.fp === '042027' &&
  (await req('POST', `/api/filings/${syncG1.id}/gstr1/generate-json`, {}, R)).status === 403 &&
  (await req('POST', `/api/filings/${syncG1.id}/gstr1/generate-json`, {})).status === 401);
const summaryResponse = await req('GET', `/api/filings/${syncG1.id}/gstr1/summary`, undefined, A);
ok('consolidated summary reports section totals and grand total to read-authorized users', summaryResponse.status === 200 &&
  summaryResponse.json.sections.some((section) => section.section === 'b2b' && section.entries === 1 && section.taxableValue === 10000) &&
  summaryResponse.json.grandTotal.entries === syncEntryResponses.length && summaryResponse.json.grandTotal.cgst > 0 &&
  (await req('GET', `/api/filings/${syncG1.id}/gstr1/summary`, undefined, U)).status === 200 &&
  (await req('GET', `/api/filings/${syncG1.id}/gstr1/summary`, undefined, R)).status === 403);

const importTarget = (await req('POST', '/api/filings', { clientId: alpha.id, returnType:'GSTR-1', period:'2027-07' }, A)).json;
const importDocument = { gstin:'27AAAAA0001A1Z5', fp:'072027', version:'GST3.2.1', b2b:[{
  ctin:'29BBBBB0002B1Z6', inv:[{ inum:'JSON-IMPORT-1', idt:'05-07-2027', val:1180, pos:'27', rchrg:'N', inv_typ:'R',
    itms:[{ num:1, itm_det:{ rt:18, txval:1000, iamt:0, camt:90, samt:90, csamt:0 } }] }],
}] };
const importUrl = `/api/filings/${importTarget.id}/gstr1/import-json`;
const importNeedsCode = await req('POST', importUrl, { json:importDocument, mode:'replace' }, A);
const importWrongGstin = await req('POST', importUrl, sup({ json:{ ...importDocument, gstin:'29BBBBB0002B1Z6' }, mode:'replace' }), A);
const importUnassigned = await req('POST', importUrl, sup({ json:importDocument, mode:'replace' }), R);
let importResult = await req('POST', importUrl, sup({ json:importDocument, mode:'replace' }), A);
const importEntriesOnce = await req('GET', `/api/filings/${importTarget.id}/gstr1-entries`, undefined, A);
const mergeResult = await req('POST', importUrl, { json:importDocument, mode:'merge' }, U);
const invalidImport = JSON.parse(JSON.stringify(importDocument));
invalidImport.b2b[0].inv[0].itms[0].itm_det.txval = -1;
const invalidReplace = await req('POST', importUrl, sup({ json:invalidImport, mode:'replace' }), A);
const importEntriesAfterInvalid = await req('GET', `/api/filings/${importTarget.id}/gstr1-entries`, undefined, A);
const changedImport = JSON.parse(JSON.stringify(importDocument));
changedImport.b2b[0].inv[0].idt = '06-07-2027';
changedImport.b2b[0].inv[0].val = 1120;
changedImport.b2b[0].inv[0].itms[0].itm_det.rt = 12;
changedImport.b2b[0].inv[0].itms[0].itm_det.camt = 60;
changedImport.b2b[0].inv[0].itms[0].itm_det.samt = 60;
importResult = await req('POST', importUrl, sup({ json:changedImport, mode:'replace' }), A);
const importEntriesAfterReplace = await req('GET', `/api/filings/${importTarget.id}/gstr1-entries`, undefined, A);
ok('GSTR-1 JSON import enforces Admin Supreme Code and assigned User write access', importNeedsCode.status === 403 &&
  importWrongGstin.status === 400 && importUnassigned.status === 403 &&
  importResult.status === 200 && importResult.json.inserted === 1 && importResult.json.updated === 0 && importResult.json.errors.length === 0 &&
  mergeResult.status === 200 && mergeResult.json.inserted === 0 && mergeResult.json.skipped === 1 &&
  importEntriesOnce.json[0].data.invoiceDate === '2027-07-05');
ok('invalid replace import returns 422 and leaves existing entries unchanged', invalidReplace.status === 422 &&
  invalidReplace.json.errors.length > 0 && JSON.stringify(importEntriesOnce.json) === JSON.stringify(importEntriesAfterInvalid.json));
ok('valid replace import is transactional and replaces entries after validation', importResult.status === 200 &&
  importResult.json.inserted === 1 && importEntriesAfterReplace.json.length === 1 &&
  importEntriesAfterReplace.json[0].data.invoiceNumber === 'JSON-IMPORT-1' &&
  importEntriesAfterReplace.json[0].data.invoiceDate === '2027-07-06' && importEntriesAfterReplace.json[0].data.rate === 12);

const syncG3Before = (await allFilings(A)).find((filing) => filing.id === syncG3.id);
const assignedSyncResponse = await req('GET', `/api/filings/${syncG3.id}/sync-from-gstr1`, undefined, U);
const syncG3After = (await allFilings(A)).find((filing) => filing.id === syncG3.id);
ok('GSTR-3B sync is read-only and available to assigned Users without a filing code',
  assignedSyncResponse.status === 200 && JSON.stringify(syncG3Before) === JSON.stringify(syncG3After));
ok('GSTR-3B sync rejects unassigned Users and unauthenticated callers',
  (await req('GET', `/api/filings/${syncG3.id}/sync-from-gstr1`, undefined, R)).status === 403 &&
  (await req('GET', `/api/filings/${syncG3.id}/sync-from-gstr1`)).status === 401);
const noSyncPair = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-3B', period: '2027-06' }, A)).json;
const noSyncResult = await req('GET', `/api/filings/${noSyncPair.id}/sync-from-gstr1`, undefined, A);
ok('GSTR-3B sync reports no matching GSTR-1 and rejects non-GSTR-3B IDs', noSyncResult.status === 200 &&
  noSyncResult.json.found === false && /No GSTR-1 filing exists/.test(noSyncResult.json.message) &&
  (await req('GET', `/api/filings/${syncG1.id}/sync-from-gstr1`, undefined, A)).status === 400);
ok('sync status warning disappears once the linked GSTR-1 is Filed',
  (await req('PUT', `/api/filings/${syncG1.id}`, sup({ status:'Filed', filingDate:'2027-05-01' }), A)).status === 200 &&
  await (async () => {
    const response = await req('GET', `/api/filings/${syncG3.id}/sync-from-gstr1`, undefined, A);
    return response.status === 200 && response.json.gstr1Status === 'Filed' &&
      !response.json.warnings.some((warning) => warning.includes('not yet Filed'));
  })());
ok('admin files the 2027-03 GSTR-1', (await req('PUT', `/api/filings/${g1e.id}`, sup({ status: 'Filed', filingDate: '2027-04-01' }), A)).status === 200);
const validateG1Path = `/api/filings/${g1e.id}/gstr1/validate`;
const validateFiledAdmin = await req('POST', validateG1Path, {}, A);
ok('Validate All is read-only for Admin and reports current sections without a Supreme Code', validateFiledAdmin.status === 200 &&
  validateFiledAdmin.json.summary.totalEntries > 0 && Array.isArray(validateFiledAdmin.json.bySection) &&
  validateFiledAdmin.json.crossSectionWarnings.some((warning) => warning.includes('already marked Filed')),
JSON.stringify(validateFiledAdmin.json));
ok('Validate All remains available to assigned Users on Filed returns and denies unassigned Users',
  (await req('POST', validateG1Path, {}, U)).status === 200 && (await req('POST', validateG1Path, {}, R)).status === 403);
const emptyFiledValidation = await req('POST', `/api/filings/${u1.id}/gstr1/validate`, {}, U);
ok('Validate All on an empty Filed return passes with zero entries and an informational status note', emptyFiledValidation.status === 200 &&
  emptyFiledValidation.json.ok === true && emptyFiledValidation.json.summary.totalEntries === 0 &&
  emptyFiledValidation.json.summary.totalErrors === 0 && emptyFiledValidation.json.crossSectionWarnings.some((warning) => warning.includes('already marked Filed')),
JSON.stringify(emptyFiledValidation.json));
ok('a Filed return locks writes to new sections for the User', (await req('PUT', `/api/gstr1/${genericLockEntry.id}`, { data: genericLockEntry.data }, U)).status === 403);
ok('an Admin still needs Supreme Code for a new-section correction', (await req('PUT', `/api/gstr1/${genericLockEntry.id}`, { data: genericLockEntry.data }, A)).status === 403);
ok('Admin with Supreme Code can correct and delete the locked new-section entry', await (async () => {
  const updated = await req('PUT', `/api/gstr1/${genericLockEntry.id}`, sup({ data: genericLockEntry.data }), A);
  const removed = await req('DELETE', `/api/gstr1/${genericLockEntry.id}`, sup(), A);
  return updated.status===200&&removed.status===200;
})());
ok('a Filed return locks entry writes for the employee', (await req('PUT', `/api/gstr1-entries/${e1.id}`, { data: b2bData }, U)).status === 403);
ok('a Filed return locks B2CL update alias for the employee', (await req('PUT', `/api/gstr1/${b2clEntry.id}`, { data: b2clEntry.data }, U)).status === 403);
ok('a Filed return locks B2CS update alias for the employee', (await req('PUT', `/api/gstr1/${b2csIntraEntry.id}`, { data: b2csIntraEntry.data }, U)).status === 403);
ok('a Filed return needs the code for an admin correction', (await req('PUT', `/api/gstr1-entries/${e1.id}`, { data: b2bData }, A)).status === 403);
ok('admin with the code corrects a Filed entry', (await req('PUT', `/api/gstr1-entries/${e1.id}`, sup({ data: b2bData }), A)).status === 200);
ok('B2CL alias update still requires Supreme Code for an Admin', (await req('PUT', `/api/gstr1/${b2clEntry.id}`, { data: b2clEntry.data }, A)).status === 403);
ok('B2CL alias update works for an unlocked Admin', (await req('PUT', `/api/gstr1/${b2clEntry.id}`, sup({ data: b2clEntry.data }), A)).status === 200);
ok('B2CS update still requires Supreme Code for an Admin', (await req('PUT', `/api/gstr1/${b2csIntraEntry.id}`, { data: b2csIntraEntry.data }, A)).status === 403);
ok('admin with the code deletes a B2CS entry through its alias', (await req('DELETE', `/api/gstr1/${b2csEcomEntry.id}`, sup(), A)).status === 200);
ok('admin with the code deletes the entry', (await req('DELETE', `/api/gstr1-entries/${e1.id}`, sup(), A)).status === 200);
ok('admin with the code deletes a B2CL entry through its alias', (await req('DELETE', `/api/gstr1/${b2clEntry.id}`, sup(), A)).status === 200);
ok('deleting the filing cascades its entries', await (async () => {
  const e2 = await req('POST', `/api/filings/${g1e.id}/gstr1-entries`, sup({ section: 'b2b', data: b2bData }), A);
  if (e2.status !== 201) return false;
  if ((await req('DELETE', `/api/filings/${g1e.id}`, sup(), A)).status !== 200) return false;
  // The filing itself is gone, so its entry must be gone too (404 on update).
  return (await req('PUT', `/api/gstr1-entries/${e2.json.id}`, sup({ data: b2bData }), A)).status === 404;
})(), 'entry should disappear with its filing');

console.log('— audit trail —');
ok('audit needs a session', (await req('POST', '/api/audit', { action: 'FILE_FILING' })).status === 401);
ok('unknown audit actions refused', (await req('POST', '/api/audit', { action: 'HACKED' }, A)).status === 400);
r = await req('POST', '/api/audit', { action: 'FILE_FILING', details: { filingId: u1.id, returnType: 'GSTR-1', period: '2026-10' } }, U);
ok('the page logs a return marked Filed', r.status === 200 && r.json.ok === true, JSON.stringify(r.json));
r = await req('POST', '/api/audit', { action: 'SUPREME_UNLOCK', details: { filingId: u1.id } }, A);
ok('the page logs a Supreme Code unlock', r.status === 200 && r.json.ok === true, JSON.stringify(r.json));
r = await req('GET', '/api/audit?limit=10', undefined, A);
ok('admin reads the trail with stamped users and timestamps',
  r.status === 200 && Array.isArray(r.json) && r.json.length >= 2 &&
  r.json[0].action === 'SUPREME_UNLOCK' && r.json[0].username === 'admin' && !!r.json[0].at &&
  r.json.some((e) => e.username === 'priya' && e.action === 'FILE_FILING'), JSON.stringify(r.json));
ok('employees cannot read the audit trail', (await req('GET', '/api/audit', undefined, U)).status === 403);

console.log('— MIS reports, export feeds, backup mirror and automation —');
const clientMis = await req('GET', `/api/reports/mis/client/${alpha.id}?period=2026-11`, undefined, U);
ok('assigned User can read a client MIS report with client-scoped turnover, fees and flags', clientMis.status === 200 &&
  clientMis.json.client?.name === 'Alpha Traders' && clientMis.json.period === '2026-11' && clientMis.json.filings?.gstr1 &&
  typeof clientMis.json.turnover?.gstr1Taxable === 'number' && Array.isArray(clientMis.json.kpis?.flags), JSON.stringify(clientMis.json));
ok('unassigned User cannot read another client MIS and cannot access firm MIS',
  (await req('GET', `/api/reports/mis/client/${beta.id}?period=2026-11`, undefined, U)).status === 403 &&
  (await req('GET', '/api/reports/mis/firm?period=2026-11', undefined, U)).status === 403);
const firmMis = await req('GET', '/api/reports/mis/firm?period=2026-11', undefined, A);
ok('Admin firm MIS returns aggregate KPIs, per-client rows and assigned-user breakdown', firmMis.status === 200 &&
  typeof firmMis.json.kpis?.totalClients === 'number' && firmMis.json.clients.some((row) => row.clientId === alpha.id) &&
  Array.isArray(firmMis.json.byAssignedUser) && Array.isArray(firmMis.json.topOutstanding), JSON.stringify(firmMis.json.kpis));
ok('MIS period input is server-validated', (await req('GET', '/api/reports/mis/firm?period=bad', undefined, A)).status === 400);
ok('MIS report history is Admin-only', (await req('GET', '/api/reports/mis/log', undefined, U)).status === 403 &&
  (await req('POST', '/api/reports/mis/log', { report_type: 'client_monthly', client_id: alpha.id, period: '2026-11' }, U)).status === 403);
const misLog = await req('POST', '/api/reports/mis/log', { report_type: 'client_monthly', client_id: alpha.id, period: '2026-11', notes: 'Downloaded PDF' }, A);
ok('Admin records and lists MIS download metadata without storing the report file', misLog.status === 201 &&
  (await req('GET', '/api/reports/mis/log', undefined, A)).json.some((row) => row.id === String(misLog.json.id) && row.client_name === 'Alpha Traders'));
ok('bulk export feeds are Admin-only and provide compact rows',
  (await req('GET', '/api/exports/gstr1-entries?period=2026-11', undefined, U)).status === 403 &&
  (await req('GET', '/api/exports/gstr3b?period=2026-11', undefined, U)).status === 403 &&
  (await req('GET', '/api/exports/intake-summary?period=2026-11', undefined, U)).status === 403 &&
  Array.isArray((await req('GET', '/api/exports/gstr1-entries?period=2026-11', undefined, A)).json) &&
  Array.isArray((await req('GET', '/api/exports/gstr3b?period=2026-11', undefined, A)).json));

const automationDefault = await req('GET', '/api/automation/config', undefined, A);
ok('automation settings are Admin-only and default to enabled GSTR-1/GSTR-3B reminders', automationDefault.status === 200 &&
  automationDefault.json.enabled === true && automationDefault.json.task_lead_days === 3 &&
  (await req('GET', '/api/automation/config', undefined, U)).status === 403);
const automationConfig = await req('PUT', '/api/automation/config', {
  enabled: true, task_lead_days: 3, auto_task_for: ['GSTR-1', 'GSTR-3B'], escalate_after_due_days: 1,
}, A);
ok('automation validates and saves configured lead days and escalation threshold', automationConfig.status === 200 &&
  automationConfig.json.task_lead_days === 3 && automationConfig.json.escalate_after_due_days === 1 &&
  (await req('PUT', '/api/automation/config', { enabled: true, task_lead_days: 100 }, A)).status === 400);
const dateOffset = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const autoReminderFiling = await req('POST', '/api/filings', {
  clientId: alpha.id, returnType: 'GSTR-1', period: '2098-01', dueDate: dateOffset(2),
}, A);
const autoEscalationFiling = await req('POST', '/api/filings', {
  clientId: alpha.id, returnType: 'GSTR-3B', period: '2098-02', dueDate: dateOffset(-2),
}, A);
const automationRun = await req('POST', '/api/automation/run', {}, A);
const automationAgain = await req('POST', '/api/automation/run', {}, A);
const automationRuns = await req('GET', '/api/automation/runs', undefined, A);
const reminderKey = `task:GSTR-1:2098-01:client:${alpha.id}`;
const escalationKey = `escalation:GSTR-3B:2098-02:client:${alpha.id}`;
ok('manual automation creates due-soon reminders and overdue escalations exactly once', autoReminderFiling.status === 201 &&
  autoEscalationFiling.status === 201 && automationRun.status === 200 && automationRun.json.created >= 1 &&
  automationRun.json.escalations >= 1 && automationAgain.status === 200 && automationAgain.json.skipped >= 2 &&
  automationRuns.status === 200 && automationRuns.json.filter((row) => row.run_key === reminderKey).length === 1 &&
  automationRuns.json.filter((row) => row.run_key === escalationKey).length === 1,
JSON.stringify({ automationRun: automationRun.json, automationAgain: automationAgain.json }));
ok('Morning Briefing is authenticated and returns role-scoped dashboard metrics',
  (await req('GET', '/api/briefing')).status === 401 && (await req('GET', '/api/briefing', undefined, U)).status === 200 &&
  typeof (await req('GET', '/api/briefing', undefined, U)).json.feeOutstandingTotal === 'number' &&
  (await req('GET', '/api/briefing', undefined, A)).json.items.some((item) => item.link === 'intake'));

const mirrorConfigGet = await req('GET', '/api/backup-mirror/config', undefined, A);
ok('backup mirror settings are Admin-only and expose only safe configuration metadata', mirrorConfigGet.status === 200 &&
  mirrorConfigGet.json.enabled === true && mirrorConfigGet.json.mirror_path &&
  (await req('GET', '/api/backup-mirror/config', undefined, U)).status === 403);
const blockedMirrorPath = mirrorConfigGet.json.mirror_path + path.sep + '..' + path.sep + 'not-allowed';
ok('backup mirror rejects parent traversal and leaves the configured path unchanged',
  (await req('PUT', '/api/backup-mirror/config', { enabled: true, mirror_path: blockedMirrorPath }, A)).status === 400);
const mirrorSync = await req('POST', '/api/backup-mirror/sync', {}, A);
ok('manual backup mirror sync writes and verifies both local and mirrored backup files', mirrorSync.status === 200 &&
  mirrorSync.json.copied === true && existsSync(mirrorSync.json.localFile) && existsSync(mirrorSync.json.mirrorFile), JSON.stringify(mirrorSync.json));
ok('employees cannot change or trigger backup mirroring',
  (await req('PUT', '/api/backup-mirror/config', { enabled: false }, U)).status === 403 &&
  (await req('POST', '/api/backup-mirror/sync', {}, U)).status === 403);

console.log('— auto-backup —');
ok('employees cannot trigger backups', (await req('POST', '/api/backup', undefined, U)).status === 403);
r = await req('POST', '/api/backup', undefined, A);
ok('backup runs on demand (same export the cron uses)', r.status === 200 && r.json.ok === true && /gst-backup-\d{4}-\d{2}-\d{2}\.json$/.test(r.json.file) && r.json.clients > 0, JSON.stringify(r.json));
ok('the backup file is written and parses into a restorable shape', (() => {
  try {
    const d = JSON.parse(readFileSync(r.json.file, 'utf8'));
    return Array.isArray(d.clients) && Array.isArray(d.filings) && Array.isArray(d.tasks) && Array.isArray(d.gstr1Entries) &&
      !!d.exportedAt && d.settings && d.settings.firmName !== undefined &&
      d.clients.every((c) => 'name' in c) && d.filings.every((f) => 'returnType' in f);
  } catch (e) { return false; }
})(), r.json.file);

console.log('— deleting filings —');
const tmp = (await req('POST', '/api/filings', { clientId: alpha.id, returnType: 'GSTR-1', period: '2027-01' }, A)).json;
ok('admin deletes a pending filing without a code', (await req('DELETE', `/api/filings/${tmp.id}`, undefined, A)).status === 200);
ok('deleting a Filed return needs the Supreme Code', (await req('DELETE', `/api/filings/${u3.id}`, undefined, A)).status === 403);
ok('a wrong Supreme Code cannot delete it', (await req('DELETE', `/api/filings/${u3.id}`, { supremeCode: 'Nope1234' }, A)).status === 403);
ok('with the Supreme Code a Filed return can be deleted', (await req('DELETE', `/api/filings/${u3.id}`, { supremeCode: SUPREME }, A)).status === 200);
ok('user cannot delete a filing', (await req('DELETE', `/api/filings/${u1.id}`, undefined, U)).status === 403);

console.log('— settings, passwords, cascade —');
ok('firm name round-trip', ((await req('PUT', '/api/settings', { firmName: 'Sharma & Co.' }, A)).status === 200) && (await req('GET', '/api/settings', undefined, A)).json.firmName === 'Sharma & Co.');
const updatedPublicInfo = await req('GET', '/api/public-info');
ok('public firm info reflects configured firm name', updatedPublicInfo.status === 200 && updatedPublicInfo.json.firmName === 'Sharma & Co.');
ok('employee cannot change settings', (await req('PUT', '/api/settings', { firmName: 'x' }, U)).status === 403);
ok('employee cannot restore a backup', (await req('POST', '/api/restore', { clients: [] }, U)).status === 403);
ok('employee cannot download a full backup', (await req('GET', '/api/backup/export', undefined, U)).status === 403);
ok('employee can change own password', (await req('POST', '/api/users/me/password', { currentPassword: 'pw1234', newPassword: 'newpw99' }, U)).status === 200);
ok('wrong current password rejected', (await req('POST', '/api/users/me/password', { currentPassword: 'nope', newPassword: 'x1x1x1' }, U)).status === 400);
ok('login with new password', (await req('POST', '/api/login', { username: 'priya', password: 'newpw99' })).status === 200);
ok('a changed password does not change the Security Code', (await vc(U, 'Priya123')).status === 200);
ok('delete client cascades filings', (await req('DELETE', `/api/clients/${beta.id}`, undefined, A)).status === 200 &&
  (await allFilings(A)).every((f) => f.clientId !== beta.id));
r = await req('DELETE', '/api/users/priya', undefined, A);
const alphaNow = (await req('GET', '/api/clients', undefined, A)).json.find((c) => c.name === 'Alpha Traders');
ok('deleting a user clears their assignments', r.status === 200 && alphaNow.assignedUsers.length === 0, JSON.stringify({ r, alphaNow }));
ok('unknown api route → 404 json', (await req('GET', '/api/nope', undefined, A)).status === 404);
const html = await fetch(BASE + '/gst-desk.html').then((x) => x.text());
ok('frontend served by backend', html.includes('<title>GST Desk'));
ok('Analytics tab includes responsive reports and graceful Chart.js fallback',
  html.includes('data-tab="analytics"') && html.includes('chart.umd.min.js') &&
  ['analyticsCompliance','analyticsRevenue','analyticsTurnover','analyticsAssignments'].every((id) => html.includes(`id="${id}"`)) &&
  html.includes('Charts are unavailable while Chart.js cannot be loaded') && html.includes('/api/analytics/overview'));
ok('Reports & MIS includes role-scoped previews, PDF/Excel downloads, history and the full workbook export',
  html.includes('data-tab="reports"') && html.includes("reports:['Reports & MIS'") &&
  html.includes('/api/reports/mis/client/') && html.includes('/api/reports/mis/firm?period=') &&
  html.includes('function downloadMisPdf()') && html.includes('function downloadMisExcel()') &&
  html.includes('function exportFullWorkbook()') && html.includes('GSTR3B_Summary') && html.includes('Audit_Summary'));
ok('Morning Briefing panel and Admin backup/automation settings are wired to authenticated APIs',
  html.includes('id="morningBriefing"') && html.includes("apiFetch('/api/briefing')") &&
  html.includes('/api/backup-mirror/config') && html.includes('/api/backup-mirror/sync') &&
  html.includes('/api/automation/config') && html.includes('/api/automation/run') &&
  html.includes('loadBackupMirrorSettings()') && html.includes('loadAutomationSettings()'));
ok('ITC Recon UI exposes authenticated import, matching, filtering, status and export controls',
  html.includes('data-tab="recon"') && html.includes("recon:['ITC Reconciliation'") &&
  html.includes('function importPurchaseRegister()') && html.includes("/import-books") &&
  html.includes("/export.csv") && html.includes('function editReconItem') &&
  html.includes('Missing in Books') && html.includes('GSTR-3B / Import 2B') &&
  html.includes('id="reconClientSearch"') && html.includes("date:find('invoicedate','invoicedateyyyymmdd')") &&
  html.includes('data-lock-hide="1" onclick="runRecon()'));
ok('Document Intake UI includes SheetJS, column mapping, clarification review and lock-aware apply controls',
  html.includes('data-tab="intake"') && html.includes("intake:['Document Intake'") &&
  html.includes('xlsx.full.min.js') && html.includes('function intakeReadFile') &&
  html.includes('function intakeAutoMapping') && html.includes('function intakeApply') &&
  html.includes('invoice-level detail is discarded when applied') && html.includes('_duplicate_in_file=true') &&
  html.includes('start+=2000') && html.includes('data-lock-hide="1" onclick="intakeApply()"'));
ok('Document Intake accepts PDF and images with client-side extraction, progress, safeguards and mapping preview',
  html.includes('pdf.min.js') && html.includes('pdf.worker.min.js') && html.includes('tesseract.min.js') &&
  html.includes('accept=".csv,.xlsx,.xls,.pdf,.png,.jpg,.jpeg"') && html.includes('function intakeExtractRowsFromPdf') &&
  html.includes('function intakeExtractRowsFromImage') && html.includes('function intakeBuildRowsFromLines') &&
  html.includes('Only first 10 pages processed.') && html.includes('file.size>10*1024*1024') &&
  html.includes('first 5 data rows') && html.includes('Running OCR page') && html.includes('start+=2000'));
ok('AI Vision settings, draft upload, protected image review and privacy notices are wired to the matching API',
  html.includes('const API_VERSION=22;') && html.includes('/api/ai-vision/config') && html.includes('/api/ai-vision/status') &&
  html.includes('Single Invoice via AI Vision') && html.includes('function intakeVisionFile(input)') &&
  html.includes('function intakePdfFirstPageImage(file)') && html.includes('AI extracted — verify every field') &&
  html.includes('intakeAiPreview') && html.includes('/source') && html.includes('selected invoice image is sent to the configured AI provider') &&
  html.includes('external AI provider for extraction') && html.includes("method:'PUT',body") && html.includes('AI_VISION_EXTRACT'));
const intakeHelpersStart = html.indexOf('const INTAKE_FIELDS=[');
const intakeHelpersEnd = html.indexOf('function intakeSetSetup(){', intakeHelpersStart);
ok('Document Intake table reconstruction maps aligned text columns and makes duplicate headers unique', (() => {
  try {
    if (intakeHelpersStart < 0 || intakeHelpersEnd <= intakeHelpersStart) return false;
    const helpers = new Function(`${html.slice(intakeHelpersStart, intakeHelpersEnd)};return {intakeBuildRowsFromLines,intakeUniqueHeaders};`)();
    const table = helpers.intakeBuildRowsFromLines([
      'GSTIN    Invoice No    Invoice Date    Taxable Value    Rate',
      '27AAAAA0001A1Z5    INV-001    01-04-2026    1200.00    18',
      '29BBBBB0001B1Z6    INV-002    02-04-2026    950.00    5',
    ]);
    const unique = helpers.intakeUniqueHeaders(['GSTIN', '', 'GSTIN']);
    const valid = table.headers.length === 5 && table.rows.length === 2 && table.rows[0]['Invoice No'] === 'INV-001' &&
      table.rows[1]['Taxable Value'] === '950.00' && unique[1] === 'Column 2' && unique[2] === 'GSTIN_2';
    return valid;
  } catch { return false; }
})());
ok('smart invoice parser extracts the Bill To party instead of seller details and normalizes invoice totals', (() => {
  try {
    const helpers = new Function(`const GST_STATE_CODES={'29':'Karnataka','33':'Tamil Nadu'};${html.slice(intakeHelpersStart, intakeHelpersEnd)};return {intakeBuildRowsFromLines};`)();
    const invoice = helpers.intakeBuildRowsFromLines([
      'SOVEGA TRADERS', 'GSTIN: 33AAAAA0001A1Z5', 'PAN: AAAAA0000A', 'Hosur, Krishnagiri District',
      'TAX INVOICE', 'Invoice # 26/556', 'Date 02/11/26', 'Bill To:', 'VIGNESHWARA ENTERPRISES',
      'GSTIN: 29BBBBB0002B1Z6', 'Address: Market Road', 'Place of Supply: Karnataka',
      'Taxable Value: ₹ 10,000.00', 'CGST @ 9%: 900.00', 'SGST @ 9%: 900.00',
      'Invoice Total: ₹ 11,800.00', 'HSN/SAC: 123456', 'Fax: 044-22223333', 'Page 1 of 1',
    ], [], 'sales', { gstin: '33AAAAA0001A1Z5', state: 'Tamil Nadu' });
    const row = invoice.rows[0];
    return invoice.mode === 'single-invoice' && invoice.rows.length === 1 && row.GSTIN === '29BBBBB0002B1Z6' &&
      row['Invoice No'] === '26/556' && row['Invoice Date'] === '2026-11-02' && row['Party Name'] === 'VIGNESHWARA ENTERPRISES' &&
      row['Taxable Value'] === 10000 && row.Rate === 18 && row.CGST === 900 && row.SGST === 900 &&
      row['Invoice Value'] === 11800 && row.POS === '29-Karnataka' && row.HSN === '123456' && invoice.rows.length === 1;
  } catch { return false; }
})(), JSON.stringify((() => {
  try {
    const helpers = new Function(`const GST_STATE_CODES={'29':'Karnataka','33':'Tamil Nadu'};${html.slice(intakeHelpersStart, intakeHelpersEnd)};return {intakeBuildRowsFromLines};`)();
    return helpers.intakeBuildRowsFromLines(['SOVEGA TRADERS', 'GSTIN: 33AAAAA0001A1Z5', 'TAX INVOICE', 'Invoice # 26/556', 'Date 02/11/26',
      'Bill To:', 'VIGNESHWARA ENTERPRISES', 'GSTIN: 29BBBBB0002B1Z6', 'Place of Supply: Karnataka',
      'Taxable Value: ₹ 10,000.00', 'CGST @ 9%: 900.00', 'SGST @ 9%: 900.00', 'Invoice Total: ₹ 11,800.00'], [], 'sales',
      { gstin: '33AAAAA0001A1Z5', state: 'Tamil Nadu' });
  } catch (error) { return { error: error.message }; }
})()));
ok('PDF line reconstruction keeps valid multi-row registers and rejects one-column invoice text', (() => {
  try {
    const helpers = new Function(`${html.slice(intakeHelpersStart, intakeHelpersEnd)};return {intakeBuildRowsFromLines};`)();
    const table = helpers.intakeBuildRowsFromLines([
      'GSTIN    Invoice No    Invoice Date    Taxable Value    Rate',
      '27AAAAA0001A1Z5    INV-001    01-04-2026    1200.00    18',
      '29BBBBB0001B1Z6    INV-002    02-04-2026    950.00    5',
      'Fax: 044-22223333', 'Page 1 of 1',
    ]);
    const fallback = helpers.intakeBuildRowsFromLines(['SOVEGA TRADERS', 'Hosur, Krishnagiri District', 'Fax: 044-22223333', 'Bill To:']);
    const valid=table.mode === 'table' && table.headers.length === 5 && table.rows.length === 2 &&
      table.rows[0]['Invoice No'] === 'INV-001' && fallback.mode === 'unrecognized' && fallback.rows.length === 0;
    return valid;
  } catch { return false; }
})());
ok('Doc Intake now uses one-shot import, retains an advanced-only mapping fallback and presents a compact results tray',
  html.includes('/quick-import') && html.includes('function intakeQuickImport') && html.includes('function intakeMappingConfidence') &&
  html.includes('Fix Columns / Advanced Mapping') && html.includes('Needs Attention') && html.includes('Recognized Invoice') &&
  html.includes('Show raw text (debug)') && html.includes('Could not detect a standard invoice table') &&
  html.includes('function intakeRunSingleRowImport') && html.includes('Open GSTR-1 Workspace') &&
  html.includes('parseInvoiceTextSmart'));
ok('Period Close and Fee Invoice Register UI use the matching API and record-backed PDF generator',
  html.includes('const API_VERSION=22;') && html.includes('data-tab="periodclose"') &&
  html.includes("periodclose:['Period Close'") && html.includes('function renderPeriodClose()') &&
  html.includes('/api/period-close/') && html.includes('function renderFeeInvoiceRegister()') &&
  html.includes('/api/fee-invoices') && html.includes('function generateInvoicePdfFromRecord(invoice)'));
const publicUploadHtml = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'public', 'upload.html'), 'utf8');
ok('Data Collection UI exposes secure link, WhatsApp, inbox, download, update and Purchase Register import controls',
  html.includes('data-tab="collection"') && html.includes("collection:['Data Collection'") &&
  html.includes('function renderCollection()') && html.includes('/api/clients/${encodeURIComponent(collectionClientId)}/upload-links') &&
  html.includes('function shareCollectionLink') && html.includes('function downloadCollectionUpload') &&
  html.includes('function importCollectionPurchase') && html.includes('data-lock-hide="1"') &&
  publicUploadHtml.includes('api/public/upload-info/'));
ok('public upload page inline script parses and validates accepted file types and the 10 MB limit', (() => {
  try {
    const script = publicUploadHtml.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
    if (!script) return false;
    new Function(script);
    return script.includes("'xlsx'") && script.includes('10*1024*1024');
  } catch { return false; }
})());
const clientPortalHtml = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'public', 'client-portal.html'), 'utf8');
ok('Client Portal page is token-scoped, contains no authenticated API calls, and its standalone script parses', (() => {
  try {
    const script = clientPortalHtml.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
    if (!script) return false;
    new Function(script);
    return clientPortalHtml.includes('My Filings') && clientPortalHtml.includes('My Invoices') &&
      clientPortalHtml.includes('Upload Documents') && clientPortalHtml.includes('Contact Firm') &&
      script.includes('/api/public/portal/') && !script.includes('/api/clients/') &&
      !script.includes('/api/filings/') && !script.includes('Authorization:');
  } catch { return false; }
})());
ok('Clients UI exposes Admin-only portal link generation, copy/share/open, regeneration and revocation actions',
  html.includes('manageClientPortal') && html.includes('clientPortalAccessHtml') &&
  html.includes('data-portal-action="regenerate"') && html.includes('data-portal-action="toggle"') &&
  html.includes('data-portal-action="delete"') && html.includes('https://wa.me/?text=') &&
  html.includes('The existing link will stop working'));
ok('late-fee settings and advisory UI are wired without auto-mutating GSTR-3B',
  html.includes('lateFee_gstr1TaxablePerDay') && html.includes('/api/settings/late-fee') &&
  html.includes('/api/analytics/late-fee?filingId=') && html.includes('does not change any GSTR-3B tax, interest or late-fee fields'));
ok('inline frontend scripts parse', (() => {
  try {
    for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))
      if (match[1].trim()) new Function(match[1]);
    return true;
  } catch { return false; }
})());
const g3bUiStart = html.indexOf('const G3B_TAB_LIST=');
const g3bUiEnd = html.indexOf('async function saveDetailEdit(', g3bUiStart);
const g3bUi = g3bUiStart >= 0 && g3bUiEnd > g3bUiStart ? html.slice(g3bUiStart, g3bUiEnd) : '';
ok('GSTR-3B workspace includes all requested tabs, live controls, and lock-hidden mutations', g3bUi.includes('3.1 Outward Supplies') &&
  g3bUi.includes('4. ITC Available') && g3bUi.includes('5. Exempt Inward') && g3bUi.includes('6.1 Payment of Tax') &&
  g3bUi.includes('7–8 TDS/TCS') && g3bUi.includes('data-g3b-path=') && g3bUi.includes('g3bKpis') &&
  g3bUi.includes('g3b-sticky-footer') && g3bUi.includes('data-lock-hide="1"') && g3bUi.includes('saveG3bWorkspace'));
const gstr2bRendererStart = html.indexOf('function g3bTabHtml(tab,data,filingId){');
const gstr2bRendererEnd = html.indexOf('function viewG3BDetails(id){', gstr2bRendererStart);
const gstr2bRenderer = gstr2bRendererStart >= 0 && gstr2bRendererEnd > gstr2bRendererStart
  ? html.slice(gstr2bRendererStart, gstr2bRendererEnd) : '';
const gstr2bToolbarStart = gstr2bRenderer.indexOf("if(tab==='itc')");
const gstr2bToolbarEnd = gstr2bRenderer.indexOf("if(tab==='exempt')", gstr2bToolbarStart);
const gstr2bToolbar = gstr2bToolbarStart >= 0 && gstr2bToolbarEnd > gstr2bToolbarStart
  ? gstr2bRenderer.slice(gstr2bToolbarStart, gstr2bToolbarEnd) : '';
const importButton = gstr2bToolbar.match(/<button class="btn primary"([^>]*)>[^<]*<i[^>]*><\/i> Import GSTR-2B JSON/);
const gstr2bUiChecks = [gstr2bToolbar.includes('Import GSTR-2B JSON'), !!importButton && !importButton[1].includes('data-lock-hide'),
  html.includes("/gstr2b/import`"), html.includes("/gstr2b/apply`"), gstr2bToolbar.includes('Apply · Replace'),
  gstr2bToolbar.includes('Apply · Merge'), html.includes("if(isAdmin()&&FILING_ACCESS==='admin-locked'){await unlockWithSupreme()")];
ok('GSTR-2B import remains visible while locked and exposes preview, merge, apply, and Supreme unlock flows',
  gstr2bUiChecks.every(Boolean), JSON.stringify(gstr2bUiChecks));
const syncUiStart = html.indexOf('async function syncGstr3bFromG1(');
const syncUiEnd = html.indexOf('async function generateGstr3bJson(', syncUiStart);
const syncUi = syncUiStart >= 0 && syncUiEnd > syncUiStart ? html.slice(syncUiStart, syncUiEnd) : '';
ok('GSTR-3B sync asks for confirmation, then updates outward fields without saving automatically',
  syncUi.includes('/gstr3b/sync-from-gstr1') && syncUi.includes('result.outward') &&
  syncUi.includes("'Stage these values'") && syncUi.includes('preview.isConfirmed') &&
  syncUi.includes('renderGstr3bWorkspace(filingId)') && syncUi.includes('save GSTR-3B to persist') && !syncUi.includes("method:'PUT'"));
const uiStart = html.indexOf('const GST_STATE_CODES = {');
const uiEnd = html.indexOf('/* ---------- B2B form ---------- */', uiStart);
const b2clUiStart = html.indexOf('function g1B2CLFormData(){');
const b2clUiEnd = html.indexOf('function g1TabsHtml(){', b2clUiStart);
if (uiStart < 0 || uiEnd < 0 || b2clUiStart < 0 || b2clUiEnd < 0) {
  ok('B2B browser checks can be loaded for regression tests', false);
} else {
  const formElements = {
    b2cl_taxable_value: { value: '200000' }, b2cl_rate: { value: '18' },
    b2cl_cess_amount: { value: '0' }, b2cl_invoice_value: { value: '0' },
    b2cl_igst: { value: '' }, b2cl_pos: { value: '33-Tamil Nadu' },
    b2cl_invoice_no: { value: 'B2CL/001' }, b2cl_invoice_date: { value: '2026-11-01' },
    b2cl_applicable_tax_pct: { value: '' }, b2cl_ecom_gstin: { value: '' },
    b2cl_auto_value_hint: { textContent: '' }, b2cl_warnings: { innerHTML: '' },
    b2cs_supply_type: { value: 'OE' }, b2cs_pos: { value: '27-Maharashtra' },
    b2cs_taxable_value: { value: '10000' }, b2cs_rate: { value: '18' },
    b2cs_cess_amount: { value: '0' }, b2cs_applicable_tax_pct: { value: '' },
    b2cs_ecom_gstin: { value: '', required: false, disabled: true },
    b2cs_ecom_wrap: { style: { display: 'none' } },
    b2cs_igst: { value: '' }, b2cs_cgst: { value: '' }, b2cs_sgst: { value: '' },
    b2cs_threshold_hint: { textContent: '' },
  };
  const b2clUiEntries = [{ id: 'b2cl-1', section: 'b2cl', data: {
    invoice_no: 'B2CL/001', invoice_date: '2026-11-01', invoice_value: 236000,
    applicable_tax_pct: '', pos: '33-Tamil Nadu', rate: 18, taxable_value: 200000,
    cess_amount: 0, ecom_gstin: '', igst: 36000,
  } }];
  const ui = {
    G1_ENTRIES: b2clUiEntries,
    G1_EDIT_ID: null,
    G1_TAB: 'cdnr',
    G1_B2CL_VALUE_MANUAL: false,
    G1_VALIDATION: null,
    G1_VALIDATION_FILING_ID: null,
    G1_VALIDATED_AT: '',
    currentG1FilingId: 'f1',
    today: () => '2027-03-10',
    DB: { clients: [{ id: 'c1', gstin: '27AAAAA0001A1Z5', state: 'Maharashtra' }], filings: [{ id: 'f1', clientId: 'c1' }] },
    document: { getElementById: (id) => formElements[id] || null },
    esc: (value) => String(value == null ? '' : value),
    g1Money: (value) => '₹ ' + Number(value).toFixed(2),
  };
  runInNewContext(html.slice(uiStart, uiEnd) + html.slice(b2clUiStart, b2clUiEnd) + `
    this.__g1 = {
      GSTR1_GROUPS, B2B_INVOICE_TYPES, g1B2BErrors, g1B2BTax, g1B2BSummary,
      g1B2CLNormalize, g1B2CLTax, g1B2CLSummary, g1B2CLDisplayDate, g1TotalTurnover,
      g1B2CLCalc, g1B2CLManualValueChanged, g1RenderB2CLTab, g1B2CLFormHtml,
      g1B2CSSupplierStateCode, g1B2CSNormalize, g1B2CSTax, g1B2CSSummary,
      g1B2CSFormHtml, g1B2CSCalc, g1B2CSToggleEcom, g1RenderB2CSTab,
      G1_OVERVIEW_TITLES, G1_SECTION_FIELDS, g1GenericFormHtml, g1GenericRender,
      g1GenericTaxes, g1GenericValidate, g1OverviewSummary, g1OverviewCardHtml, g1OverviewHtml,
      g1ValidationReportHtml, validateAllGstr1,
      g1SectionDetailHtml, g1BackToSections,
    };
    this.__b2clForm = g1B2CLFormHtml(g1B2CLNormalize({
      invoice_no: '', invoice_date: '2026-11-01', pos: '', rate: 18,
      taxable_value: 0, cess_amount: 0, ecom_gstin: '',
    }));
    this.__b2clTable = g1RenderB2CLTab();
    this.__b2csForm = g1B2CSFormHtml(g1B2CSNormalize({ supply_type: 'OE', rate: 18 }));
    this.__b2csEcomForm = g1B2CSFormHtml(g1B2CSNormalize({ supply_type: 'E', rate: 18, ecom_gstin: '27AAAAA0001A1Z5' }));
  `, ui);
  const { GSTR1_GROUPS, B2B_INVOICE_TYPES, g1B2BErrors, g1B2BTax, g1B2BSummary,
    g1B2CLTax, g1B2CLSummary, g1B2CLDisplayDate, g1TotalTurnover,
    g1B2CSSupplierStateCode, g1B2CSTax, g1B2CSSummary } = ui.__g1;
  const groupKeys = GSTR1_GROUPS.map((group) => group.key);
  ok('GSTR-1 groups contain the requested section counts', JSON.stringify(groupKeys) === JSON.stringify(['additions', 'amendments', 'summary']) && GSTR1_GROUPS.map((group) => group.sections.length).join(',') === '10,9,2');
  ok('B2B is the default section and only the four requested invoice types are selectable', html.includes("let G1_TAB = 'b2b';") && JSON.stringify(B2B_INVOICE_TYPES) === JSON.stringify(['Regular B2B', 'SEZWP', 'SEZWOP', 'DE']));
  ui.G1_ENTRIES = [
    { section:'b2b', data:{ taxableValue:10000 } },
    { section:'cdnr', data:{ note_value:1180, taxable_value:1000 } },
    { section:'exp', data:{ invoice_value:2360, taxable_value:2000 } },
    { section:'exemp', data:{ nil_rated:100, exempted:200, non_gst:300 } },
    { section:'eco', data:{ net_value:800 } },
    { section:'docs', data:{ total_number:12, cancelled:2 } },
  ];
  const overviewHtml = ui.__g1.g1OverviewHtml();
  ok('section overview renders all 21 cards, validation action, and section totals',
    (overviewHtml.match(/class="gstr1-card"/g) || []).length === 21 &&
    ['Additions','Amendments','Summary','Credit/Debit Notes (Reg) — 9B','B2BA — 9A','HSN Summary — 12','Documents Issued — 13']
      .every((label) => overviewHtml.includes(label)) && overviewHtml.includes('12 documents') && overviewHtml.includes('10 net issued') &&
    overviewHtml.includes('role="button"') && overviewHtml.includes('id="btnValidateAll"') &&
    overviewHtml.includes('Validate All Sections') && overviewHtml.includes('id="btnDownloadGstr1Json"') &&
    overviewHtml.includes('Download GSTR-1 JSON') && overviewHtml.includes('View GSTR-1 Summary') &&
    overviewHtml.includes('Import GSTR-1 JSON') && overviewHtml.includes('data-lock-hide="1"'));
  ui.G1_VALIDATION = { bySection:[{ section:'b2b', errorCount:2, warningCount:0 },{ section:'cdnr', errorCount:0, warningCount:1 }] };
  ui.G1_VALIDATION_FILING_ID = 'f1';
  ui.G1_VALIDATED_AT = 'test time';
  const validatedOverview = ui.__g1.g1OverviewHtml();
  const validationReport = ui.__g1.g1ValidationReportHtml({ ok:false,
    summary:{ totalEntries:3, totalErrors:1, totalWarnings:2 },
    bySection:[{ section:'b2b', label:'B2B', entryCount:3, errorCount:1, warningCount:1 }],
    errors:[{ section:'b2b', entryIndex:2, message:'Invalid GSTIN' }], warnings:[],
    crossSectionWarnings:['Documents Issued are empty.'] });
  ok('validation badges distinguish errors from warnings and report markup includes all report sections',
    validatedOverview.includes('has-validation-error') && validatedOverview.includes('⚠ 2') &&
    validatedOverview.includes('g1-validation-badge warning') && validatedOverview.includes('Last validated: test time') &&
    validationReport.includes('FAIL ❌') && validationReport.includes('Invalid GSTIN') &&
    validationReport.includes('Cross-section warnings') && validationReport.includes('Per-section summary'));
  ok('JSON download uses the server filename and displays the validation response on 422',
    html.includes('result.filename') && html.includes("method:'POST',body:{}") &&
    html.includes("error.status===422&&error.body") && html.includes("title:'GSTR-1 JSON Generation Blocked'") &&
    html.includes('g1ValidationReportHtml(report)'));
  ok('import and summary controls call their APIs and mark import as lock-hidden',
    html.includes('/gstr1/import-json') && html.includes('/gstr1/summary') &&
    html.includes('function g1SummaryReportHtml') && html.includes('function startGstr1JsonImport') &&
    html.includes('data-lock-hide="1" onclick="startGstr1JsonImport'));
  ok('section box totals use section-specific value fields',
    ui.__g1.g1OverviewSummary('b2b', ui.G1_ENTRIES.filter((entry) => entry.section === 'b2b')).value === '₹ 10,000.00' &&
    ui.__g1.g1OverviewSummary('cdnr', ui.G1_ENTRIES.filter((entry) => entry.section === 'cdnr')).value === '₹ 1,180.00' &&
    ui.__g1.g1OverviewSummary('exemp', ui.G1_ENTRIES.filter((entry) => entry.section === 'exemp')).value === '₹ 600.00' &&
    ui.__g1.g1OverviewSummary('eco', ui.G1_ENTRIES.filter((entry) => entry.section === 'eco')).value === '₹ 800.00');
  ok('workspace opens the overview first and only renders section detail on selection',
    html.includes("let G1_VIEW = 'overview';") && html.includes('id="g1OverviewContent"') &&
    !overviewHtml.includes('Back to Sections') && !html.includes('${g1TabsHtml()}'));
  const g1WorkspaceStart = html.indexOf('async function viewG1Details(id){');
  const g1WorkspaceEnd = html.indexOf('async function saveG1Status(', g1WorkspaceStart);
  const g1Workspace = g1WorkspaceStart >= 0 && g1WorkspaceEnd > g1WorkspaceStart
    ? html.slice(g1WorkspaceStart, g1WorkspaceEnd) : '';
  ok('filing status and turnover banners show only on the overview while lock controls remain shared',
    g1Workspace.includes('id="g1TurnoverBanner" style="${G1_VIEW === \'overview\' ? \'\' : \'display:none;\'}margin-bottom:15px"') &&
    g1Workspace.includes('id="g1FilingStatusBar" style="${G1_VIEW === \'overview\' ? \'\' : \'display:none;\'}"') &&
    g1Workspace.includes('id="g1_status"') && g1Workspace.includes('id="g1_filed"') &&
    g1Workspace.includes('id="g1_notes"') && g1Workspace.includes('saveG1Status') &&
    g1Workspace.indexOf('${lockBar()}') > g1Workspace.indexOf('id="g1FilingStatusBar"'));
  const sectionKeys = GSTR1_GROUPS.flatMap((group) => group.sections.map((section) => section.key));
  ui.g1RenderB2BTab = () => '<div>B2B detail</div>';
  const detailMarkup = sectionKeys.map((section) => {
    ui.G1_TAB = section;
    return ui.__g1.g1SectionDetailHtml({ id:'f1', clientId:'c1' });
  });
  ok('every section detail has exactly one visible, lock-safe Back button before its content',
    detailMarkup.length === 21 && detailMarkup.every((markup) => {
      const buttons = markup.match(/<button class="btn" onclick="g1BackToSections\(\)">[\s\S]*?<\/button>/g) || [];
      return buttons.length === 1 && buttons[0].includes('Back to Sections') && !buttons[0].includes('data-lock-hide') &&
        markup.indexOf(buttons[0]) < markup.indexOf('class="g1-section-detail-body"') &&
        !markup.includes('g1-groups') && !markup.includes('g1-tabs');
    }));
  const backRefreshIds = [];
  ui.currentG1FilingId = 'f1';
  ui.G1_VIEW = 'detail';
  ui.viewG1Details = async (id) => { backRefreshIds.push(id); };
  await ui.__g1.g1BackToSections();
  ok('Back returns to overview and refreshes the current filing entries',
    ui.G1_VIEW === 'overview' && backRefreshIds.length === 1 && backRefreshIds[0] === 'f1' &&
    html.includes("const entries = await apiCall(`/api/filings/${id}/gstr1-entries`, 'GET');"));
  ok('all remaining section tabs have fields, forms, and no soon badges', (() => {
    const sections = Object.keys(ui.__g1.G1_SECTION_FIELDS);
    return sections.length === 18 && sections.every((section) => ui.__g1.G1_SECTION_FIELDS[section].length > 0) &&
      !html.includes('<span class="soon">') && !html.includes('g1Placeholder');
  })());
  ok('generic section forms contain schema inputs and lock-hidden save actions', (() => {
    const form = ui.__g1.g1GenericFormHtml('cdnr', { note_no:'CN-001' });
    return form.includes('id="g1x_recipient_gstin"') && form.includes('id="g1x_note_no"') && form.includes('data-lock-hide="1"');
  })());
  ok('outward invoice forms expose optional HSN/UQC/quantity and HSN toolbar stays lock-hidden', (() => {
    const hsnToolbar = ui.__g1.g1GenericRender('hsn', true);
    const exportForm = ui.__g1.g1GenericFormHtml('exp', {});
    const amendmentForm = ui.__g1.g1GenericFormHtml('b2ba', {});
    return html.includes('id="b2b_hsn"') && html.includes('id="b2b_uqc"') && html.includes('id="b2b_quantity"') &&
      ui.__b2clForm.includes('id="b2cl_hsn"') && ui.__b2csForm.includes('id="b2cs_hsn"') &&
      exportForm.includes('id="g1x_hsn"') && exportForm.includes('id="g1x_uqc"') && exportForm.includes('id="g1x_quantity"') &&
      amendmentForm.includes('id="g1x_hsn"') && amendmentForm.includes('id="g1x_quantity"') &&
      hsnToolbar.includes('Auto-Aggregate from Invoices') && hsnToolbar.includes('data-lock-hide="1"') && hsnToolbar.includes('Add HSN Row') &&
      html.includes('/gstr1/hsn/aggregate') && html.includes('/gstr1/hsn/apply');
  })());
  ok('generic note tax preview follows same-state and cross-state POS', (() => {
    const intra = ui.__g1.g1GenericTaxes('cdnr', { pos:'27-Maharashtra', rate:18, taxable_value:1000, note_supply_type:'Regular B2B' });
    const inter = ui.__g1.g1GenericTaxes('cdnur', { pos:'33-Tamil Nadu', rate:18, taxable_value:1000, ur_type:'B2CL' });
    return intra.cgst===90&&intra.sgst===90&&intra.igst===0&&inter.igst===180&&inter.cgst===0&&inter.sgst===0;
  })());

  const validB2B = {
    gstin: '27AAAAA0001A1Z5', receiverName: 'Recipient', invoiceNumber: 'INV-001',
    invoiceDate: '2026-03-05', invoiceValue: '11800.00', placeOfSupply: '27-Maharashtra',
    reverseCharge: 'N', applicableTaxRate: '', invoiceType: 'Regular B2B', ecommerceGstin: '',
    rate: '18', taxableValue: '10000', cess: '0'
  };
  const supplierGstin = '27BBBBB0001A1Z5';
  const errors = (entry) => g1B2BErrors(entry, '27', null, supplierGstin);
  ok('valid B2B entry passes browser validation', errors(validB2B).length === 0, JSON.stringify(errors(validB2B)));
  ok('same-state sales split tax into CGST and SGST', (() => {
    const tax = g1B2BTax(validB2B, '27');
    return tax.cgst === 900 && tax.sgst === 900 && tax.igst === 0;
  })());
  ok('cross-state sales calculate IGST', (() => {
    const tax = g1B2BTax({ ...validB2B, placeOfSupply: '33-Tamil Nadu' }, '27');
    return tax.cgst === 0 && tax.sgst === 0 && tax.igst === 1800;
  })());
  ok('SEZ without payment has no tax and SEZ with payment uses IGST', (() => {
    const without = g1B2BTax({ ...validB2B, invoiceType: 'SEZWOP' }, '27');
    const withPayment = g1B2BTax({ ...validB2B, invoiceType: 'SEZWP' }, '27');
    const legacy = g1B2BTax({ ...validB2B, invoiceType: 'Intra-State supplies attracting IGST' }, '27');
    return without.totalTax === 0 && withPayment.igst === 1800 && legacy.igst === 1800;
  })());
  ok('invalid calendar dates, POS, invoice types, and excessive decimals are rejected', (() => {
    const invalid = errors({ ...validB2B, invoiceDate: '2026-02-31', placeOfSupply: '99-Unknown', invoiceType: 'Unknown', rate: '18.001' });
    return invalid.some((error) => error.includes('real date')) && invalid.some((error) => error.includes('Place of Supply'))
      && invalid.some((error) => error.includes('Invoice Type')) && invalid.some((error) => error.includes('two decimal'));
  })());
  ui.G1_ENTRIES = [{ id: 1, section: 'b2b', data: validB2B }];
  ok('duplicate invoice rows are rejected while distinct multi-rate rows are permitted', (() => {
    const duplicateErrors = errors(validB2B);
    const multiRate = errors({ ...validB2B, rate: '5', taxableValue: '3000' });
    return duplicateErrors.some((error) => error.includes('Invoice Number must be unique'))
      && !multiRate.some((error) => error.includes('Invoice Number must be unique'));
  })());
  ok('invoice summaries count distinct recipients/invoices and group multi-rate values once', (() => {
    const summary = g1B2BSummary([
      { id: 1, data: validB2B },
      { id: 2, data: { ...validB2B, rate: 5, taxableValue: 5000, cess: 3 } },
      { id: 3, data: { ...validB2B, gstin: '29AAAAA0001A1Z5', invoiceNumber: 'INV-002', placeOfSupply: '29-Karnataka', invoiceValue: 2360, taxableValue: 2000 } }
    ], '27');
    return summary.recipients === 2 && summary.invoices === 2 && summary.invoiceValue === 14160
      && summary.taxableValue === 17000 && summary.cess === 3;
  })());
  const b2clEntry = b2clUiEntries[0];
  const b2clTax = g1B2CLTax(b2clEntry.data);
  ok('B2CL auto-calculates inter-state IGST and invoice value',
    b2clTax.igst === 36000 && b2clTax.cgst === 0 && b2clTax.sgst === 0 && b2clTax.invoiceValue === 236000, JSON.stringify(b2clTax));
  const b2clSummary = g1B2CLSummary([b2clEntry, { id: 'b2cl-2', data: {
      ...b2clEntry.data, invoice_no: 'B2CL/002', invoice_value: 101205,
      rate: 1.18, taxable_value: 100000, cess_amount: 25, igst: 1180,
    } }]);
  ok('B2CL summary totals invoices, value, taxable amount, IGST, and cess',
    b2clSummary.invoices === 2 && b2clSummary.invoiceValue === 337205 && b2clSummary.taxableValue === 300000
      && b2clSummary.igst === 37180 && b2clSummary.cess === 25, JSON.stringify(b2clSummary));
  ok('B2CL table uses the required columns, date format, and lock-hidden mutations', (() => {
    const headers = ui.__b2clTable.match(/<th[^>]*>(.*?)<\/th>/g).map((header) => header.replace(/<[^>]*>/g, ''));
    return headers.join('|') === 'Invoice Number|Invoice Date|HSN|Invoice Value|Place of Supply|Rate (%)|Taxable Value|IGST|Cess|E-Commerce GSTIN|Action'
      && ui.__b2clTable.includes('01-Nov-2026') && (ui.__b2clTable.match(/data-lock-hide="1"/g) || []).length === 3;
  })());
  ok('B2CL form has the state dropdown, required data fields, and readonly IGST', (() =>
    ['b2cl_invoice_no', 'b2cl_invoice_date', 'b2cl_hsn', 'b2cl_uqc', 'b2cl_quantity', 'b2cl_pos', 'b2cl_taxable_value', 'b2cl_rate',
      'b2cl_cess_amount', 'b2cl_applicable_tax_pct', 'b2cl_ecom_gstin', 'b2cl_invoice_value', 'b2cl_igst']
      .every((id) => ui.__b2clForm.includes('id="' + id + '"')) &&
      ui.__b2clForm.includes('27-Maharashtra') && /id="b2cl_igst" class="ro" readonly/.test(ui.__b2clForm)
  )());
  ok('B2CL form calculation keeps manual Invoice Value and displays the auto-value hint', (() => {
    ui.__g1.g1B2CLCalc();
    const automaticallyCalculated = formElements.b2cl_invoice_value.value === '236000.00'
      && formElements.b2cl_igst.value === '36000.00';
    formElements.b2cl_invoice_value.value = '250000';
    ui.__g1.g1B2CLManualValueChanged();
    return automaticallyCalculated && formElements.b2cl_invoice_value.value === '250000'
      && formElements.b2cl_auto_value_hint.textContent.includes('Auto-calculated:');
  })());
  ok('B2CL form warns about intra-state POS and invoice values at or below ₹1 lakh', (() => {
    formElements.b2cl_pos.value = '27-Maharashtra';
    formElements.b2cl_taxable_value.value = '50000';
    formElements.b2cl_invoice_value.value = '50000';
    ui.__g1.g1B2CLManualValueChanged();
    return formElements.b2cl_warnings.innerHTML.includes('intra-state')
      && formElements.b2cl_warnings.innerHTML.includes('B2C Large requires invoice value');
  })());
  ok('B2CS uses the client state before GSTIN fallback', (() => {
    ui.DB.clients[0].state = 'Tamil Nadu';
    const stateCode = g1B2CSSupplierStateCode(ui.DB.filings[0]);
    ui.DB.clients[0].state = 'Maharashtra';
    return stateCode === '33';
  })());
  ok('B2CS calculates intra-state CGST/SGST and inter-state IGST', (() => {
    const intra = g1B2CSTax({ pos: '27-Maharashtra', rate: 18, taxable_value: 10000 }, '27');
    const inter = g1B2CSTax({ pos: '33-Tamil Nadu', rate: 18, taxable_value: 50000 }, '27');
    return intra.cgst === 900 && intra.sgst === 900 && intra.igst === 0
      && inter.igst === 9000 && inter.cgst === 0 && inter.sgst === 0;
  })());
  const b2csUiEntries = [
    { id: 'b2cs-oe', section: 'b2cs', data: { supply_type: 'OE', pos: '27-Maharashtra', rate: 18, taxable_value: 10000, cess_amount: 10 } },
    { id: 'b2cs-inter', section: 'b2cs', data: { supply_type: 'OE', pos: '33-Tamil Nadu', rate: 18, taxable_value: 50000, cess_amount: 5 } },
    { id: 'b2cs-e', section: 'b2cs', data: { supply_type: 'E', pos: '27-Maharashtra', rate: 18, taxable_value: 8000, cess_amount: 0, ecom_gstin: '27AAAAA0001A1Z5' } },
  ];
  const b2csSummary = g1B2CSSummary(b2csUiEntries, '27');
  ok('B2CS summary totals rows, taxable value, taxes, and cess', b2csSummary.rows === 3 &&
    b2csSummary.taxableValue === 68000 && b2csSummary.igst === 9000 &&
    b2csSummary.cgst === 1620 && b2csSummary.sgst === 1620 && b2csSummary.cess === 15, JSON.stringify(b2csSummary));
  ok('B2CS forms include required summary fields and conditionally require E-Commerce GSTIN', (() =>
    ['b2cs_supply_type', 'b2cs_hsn', 'b2cs_uqc', 'b2cs_quantity', 'b2cs_pos', 'b2cs_taxable_value', 'b2cs_rate', 'b2cs_cess_amount',
      'b2cs_applicable_tax_pct', 'b2cs_ecom_gstin', 'b2cs_igst', 'b2cs_cgst', 'b2cs_sgst']
      .every((id) => ui.__b2csForm.includes('id="' + id + '"')) &&
      ui.__b2csForm.includes('33-Tamil Nadu') && /id="b2cs_igst" class="ro" readonly/.test(ui.__b2csForm) &&
      /id="b2cs_ecom_gstin"[^>]*disabled/.test(ui.__b2csForm) &&
      /id="b2cs_ecom_gstin"[^>]*required/.test(ui.__b2csEcomForm)
  )());
  ok('B2CS GSTIN toggle hides, disables and clears OE field while enabling it for E', (() => {
    ui.__g1.g1B2CSToggleEcom();
    const otherHidden = formElements.b2cs_ecom_wrap.style.display === 'none'
      && formElements.b2cs_ecom_gstin.disabled && !formElements.b2cs_ecom_gstin.required;
    formElements.b2cs_supply_type.value = 'E';
    ui.__g1.g1B2CSToggleEcom();
    const eEnabled = formElements.b2cs_ecom_wrap.style.display === 'block'
      && !formElements.b2cs_ecom_gstin.disabled && formElements.b2cs_ecom_gstin.required;
    formElements.b2cs_ecom_gstin.value = '27AAAAA0001A1Z5';
    formElements.b2cs_supply_type.value = 'OE';
    ui.__g1.g1B2CSToggleEcom();
    return otherHidden && eEnabled && formElements.b2cs_ecom_gstin.value === '';
  })());
  ok('B2CS live form calculations update taxes and show the inter-state threshold hint', (() => {
    formElements.b2cs_supply_type.value = 'OE';
    formElements.b2cs_pos.value = '27-Maharashtra';
    formElements.b2cs_taxable_value.value = '10000';
    ui.__g1.g1B2CSCalc();
    const intra = formElements.b2cs_cgst.value === '900.00' && formElements.b2cs_sgst.value === '900.00'
      && formElements.b2cs_igst.value === '0.00';
    formElements.b2cs_pos.value = '33-Tamil Nadu';
    formElements.b2cs_taxable_value.value = '150000';
    ui.__g1.g1B2CSCalc();
    return intra && formElements.b2cs_igst.value === '27000.00'
      && formElements.b2cs_threshold_hint.textContent.includes('belongs in B2C Large');
  })());
  ui.G1_ENTRIES = b2csUiEntries;
  ui.__b2csTable = ui.__g1.g1RenderB2CSTab();
  ok('B2CS table uses requested columns, E/OE labels, and lock-hidden mutations', (() => {
    const headers = ui.__b2csTable.match(/<th[^>]*>(.*?)<\/th>/g).map((header) => header.replace(/<[^>]*>/g, ''));
    return headers.join('|') === 'Type|HSN|Place of Supply|Rate (%)|Taxable Value|IGST|CGST|SGST|Cess|E-Commerce GSTIN|Action' &&
      ui.__b2csTable.includes('E-Commerce') && ui.__b2csTable.includes('Other') &&
      ui.__b2csTable.includes('27AAAAA0001A1Z5') && (ui.__b2csTable.match(/data-lock-hide="1"/g) || []).length === 7;
  })());
  ui.G1_ENTRIES = [
      { section: 'b2b', data: validB2B },
      b2clEntry,
      { section: 'b2cs', data: { taxable_value: 500 } },
      { section: 'exp', data: { taxableValue: 50 } },
  ];
  const totalTurnover = g1TotalTurnover();
  ok('B2CS and all-section taxable values feed the workspace turnover total', totalTurnover === 210550, String(totalTurnover));
  ok('B2CS detail renders without a placeholder and remains part of the lock-aware workspace',
    html.includes('g1RenderB2CLTab(true)') &&
    html.includes('g1RenderB2CSTab(true)') &&
    html.includes('All GSTR-1 sections active (B2B, B2CL, B2CS, CDNR, CDNUR, EXP, AT, ATADJ, EXEMP, ECO, Amendments, HSN, DOCS).') &&
    html.includes('g1GenericRender(G1_TAB,true)') &&
    html.includes("querySelectorAll('input,select,textarea')"));
}

console.log('— brute-force lockout —');
await req('POST', '/api/users', { username: 'locky', password: 'pw1234', role: 'User', securityCode: 'Locky123' }, A);
const L = await tok('locky', 'pw1234');
for (let i = 0; i < 5; i++) await vc(L, 'Wrong' + i + '99');
r = await vc(L, 'Locky123');
ok('after 5 wrong codes the account is locked out, even for the right code', r.status === 429, JSON.stringify(r.json));
ok('a different account is not affected', (await vc(A, SUPREME)).status === 200);

console.log('— restore from backup —');
const backup2b = await req('GET', `/api/filings/${g3.id}/gstr2b`, undefined, A);
const rst = await req('POST', '/api/restore', {
  clients: [
    { id: 'c77', name: 'Restored Co', gstin: '29CCCCC0003C1Z6', state: 'Rajasthan', category: 'Regular', registrationDate: '01/04/2019', authorizedPerson: 'Old Auth', contactName: 'Old Contact', email: 'old@x.com', phone: '9000000000', notes: 'from backup', assignedUsers: ['priya'] },
    { id: 'c78', name: 'Restored Two', category: 'Composition' },
    { id: 'c79', name: 'Restored Three', category: 'Regular' },
  ],
  filings: [
    { id: 'f90', clientId: 'c77', returnType: 'GSTR-1', period: '2026-10', dueDate: '2026-11-11', status: 'Filed', filingDate: '2026-11-10', paymentStatus: 'N/A', profFee: '500', turnover: '100000', arn: 'RESTOREARN12345', acknowledgmentDate: '2026-11-11' },
    { id: 'f91', clientId: 'c77', returnType: 'GSTR-3B', period: '2026-10', dueDate: '2026-11-20', status: 'Filed', paymentStatus: 'NIL', profFee: '300', turnover: '1000', amount: '120' },
    { clientId: 'c77', returnType: 'GSTR-1', period: '2026-10', status: 'Filed' },                 // duplicate → skipped
    { clientId: 'c79', returnType: 'GSTR-1', period: '2026-09', status: 'Filed', profFee: '250' }, // no matching 3B
  ],
  tasks: [{ title: 'Restored task', clientId: 'c78', dueDate: '2026-12-25', priority: 'High', status: 'Open' }],
  gstr1Entries: [
    { filingId: 'f90', section: 'b2b', data: { ...b2bData, invoiceNumber: 'INV-R1' } },
    { filingId: 'f90', section: 'b2b', data: { ...b2bData, invoiceNumber: 'INV-R1', taxableValue: '10000.001' } },
    { filingId: 'f90', section: 'b2b', data: { ...b2bData, invoiceNumber: 'INV-BAD-GSTIN', gstin: '00BAD' } },
  ],
  gstr3bData: [{ filingId: 'f91', data: g3bData }],
  gstr2bImports: [{ filingId: 'f91', period: '2026-10', importedAt: '2026-11-20T12:00:00.000Z',
    rawJson: { gstin: '29CCCCC0003C1Z6', fp: '102026' }, itcSummary: backup2b.json.itc_summary }],
  settings: { firmName: 'Restored Firm' },
}, A);
ok('restore reports counts (duplicate skipped)', rst.status === 200 && rst.json.clients === 3 && rst.json.filings === 3 &&
  rst.json.entries === 3 && rst.json.gstr3bRows === 1 && rst.json.gstr2bRows === 1, JSON.stringify(rst));
const rf = await allFilings(A);
const pair = rf.filter((f) => f.period === '2026-10');
ok('fee on an old GSTR-1 moves onto the GSTR-3B (300 + 500 = 800)', pair.length === 2 && Number(pair.find((f) => f.returnType === 'GSTR-3B').profFee) === 800 && Number(pair.find((f) => f.returnType === 'GSTR-1').profFee) === 0, JSON.stringify(pair.map((f) => f.returnType + ':' + f.profFee)));
ok('a fee with no matching GSTR-3B is left where it is', Number(rf.find((f) => f.period === '2026-09').profFee) === 250);
const restoredG1 = rf.find((f) => f.period === '2026-10' && f.returnType === 'GSTR-1');
const restoredG3 = rf.find((f) => f.period === '2026-10' && f.returnType === 'GSTR-3B');
const restoredG3bData = await req('GET', `/api/filings/${restoredG3.id}/gstr3b`, undefined, A);
ok('GSTR-3B JSONB data and ARN metadata survive restore', restoredG3bData.status === 200 &&
  restoredG3bData.json.gstr3b.outward.taxable.taxable_value === 1000 &&
  restoredG3bData.json.gstr3b.itc_available.net_itc.igst === 60 &&
  restoredG3bData.json.filing.hasGstr2b === true &&
  restoredG1.arn === 'RESTOREARN12345' && restoredG1.acknowledgmentDate === '2026-11-11', JSON.stringify(restoredG3bData.json));
const restored2b = await req('GET', `/api/filings/${restoredG3.id}/gstr2b`, undefined, A);
ok('GSTR-2B raw JSON and summary survive backup restore', restored2b.status === 200 && restored2b.json.imported &&
  restored2b.json.period === '2026-10' && restored2b.json.itc_summary.supplier_count === backup2b.json.itc_summary.supplier_count,
JSON.stringify(restored2b.json));
const restoredEntries = await req('GET', `/api/filings/${restoredG1.id}/gstr1-entries`, undefined, A);
ok('GSTR-1 entries are restored onto their filing', restoredEntries.status === 200 && restoredEntries.json.length === 3 &&
  restoredEntries.json[0].data.invoiceNumber === 'INV-R1', JSON.stringify(restoredEntries.json));
const restoredValidation = await req('POST', `/api/filings/${restoredG1.id}/gstr1/validate`, {}, A);
ok('Validate All reports bypassed GSTIN, precision, and duplicate errors plus cross-section warnings', restoredValidation.status === 200 &&
  restoredValidation.json.ok === false && restoredValidation.json.summary.totalEntries === 3 &&
  restoredValidation.json.errors.some((issue) => issue.section === 'b2b' && /GSTIN/i.test(issue.message)) &&
  restoredValidation.json.errors.some((issue) => issue.section === 'b2b' && /decimal places/i.test(issue.message)) &&
  restoredValidation.json.errors.some((issue) => issue.section === 'b2b' && /duplicate/i.test(issue.message)) &&
  restoredValidation.json.crossSectionWarnings.some((warning) => warning.includes('HSN Summary is empty')) &&
  restoredValidation.json.crossSectionWarnings.some((warning) => warning.includes('Documents Issued')),
JSON.stringify(restoredValidation.json));
const blockedGstr1Json = await req('POST', `/api/filings/${restoredG1.id}/gstr1/generate-json`, {}, A);
ok('GSTR-1 JSON generation blocks invalid entries with structured HTTP 422 report',
  blockedGstr1Json.status === 422 && blockedGstr1Json.json.ok === false &&
  blockedGstr1Json.json.message === 'Fix validation errors before generating GSTR-1 JSON' &&
  blockedGstr1Json.json.summary.totalErrors === blockedGstr1Json.json.errors.length &&
  blockedGstr1Json.json.errors.some((issue) => /decimal places/i.test(issue.message)) &&
  Array.isArray(blockedGstr1Json.json.bySection) && Array.isArray(blockedGstr1Json.json.warnings),
JSON.stringify(blockedGstr1Json.json));
const rcs = (await req('GET', '/api/clients', undefined, A)).json;
ok('restored clients present', rcs.some((c) => c.name === 'Restored Co') && rcs.some((c) => c.name === 'Restored Two'));
ok('dd/mm/yyyy registration date converted', (rcs.find((c) => c.name === 'Restored Co') || {}).registrationDate === '2019-04-01');
ok('restored task present', (await req('GET', '/api/tasks', undefined, A)).json.some((t) => t.title === 'Restored task'));
ok('firm name restored', (await req('GET', '/api/settings', undefined, A)).json.firmName === 'Restored Firm');
ok('id sequence continues after restore', (await req('POST', '/api/clients', { name: 'Post Restore Co' }, A)).status === 201);

console.log('— full backup export/restore round-trip —');
const savedBackup = await req('POST', '/api/backup', {}, A);
let mirroredBackup = null;
try { mirroredBackup = JSON.parse(readFileSync(savedBackup.json.mirrorFile, 'utf8')); } catch {}
ok('manual backup writes its mirror copy with the same snapshot', savedBackup.status === 200 && !!savedBackup.json.file &&
  !!savedBackup.json.mirrorFile && !savedBackup.json.mirrorError && mirroredBackup?.exportedAt &&
  mirroredBackup.exportedAt === JSON.parse(readFileSync(savedBackup.json.file, 'utf8')).exportedAt, JSON.stringify(savedBackup.json));
const updatedSystemInfo = await req('GET', '/api/system-info', undefined, A);
ok('system info reports the most recent backup path and timestamp', updatedSystemInfo.status === 200 &&
  updatedSystemInfo.json.lastBackupFile === savedBackup.json.file && !!updatedSystemInfo.json.lastBackupAt,
JSON.stringify(updatedSystemInfo.json));
const exported = await req('GET', '/api/backup/export', undefined, A);
const fullBackup = exported.json;
ok('full backup export includes every restorable data group and GSTR-1 entries',
  exported.status === 200 && Array.isArray(fullBackup.clients) && Array.isArray(fullBackup.filings) &&
  Array.isArray(fullBackup.tasks) && Array.isArray(fullBackup.gstr1Entries) &&
  Array.isArray(fullBackup.gstr2bImports) && fullBackup.gstr2bImports.some((entry) => entry.itcSummary?.supplier_count >= 0) &&
  Array.isArray(fullBackup.gstr3bData) && fullBackup.gstr3bData.some((entry) => entry.data.outward?.taxable?.taxable_value === 1000) &&
  fullBackup.settings && fullBackup.settings.firmName === 'Restored Firm' &&
  fullBackup.settings.lateFeeConfig?.gstr3bTaxablePerDay === 80 && fullBackup.settings.lateFeeConfig?.interestRateAnnual === 12 &&
  fullBackup.clients.some((client) => client.name === 'Restored Co') &&
  fullBackup.filings.some((filing) => filing.returnType === 'GSTR-1' && filing.period === '2026-10') &&
  fullBackup.filings.some((filing) => filing.arn === 'RESTOREARN12345' && filing.acknowledgmentDate === '2026-11-11') &&
  fullBackup.tasks.some((task) => task.title === 'Restored task') &&
  fullBackup.gstr1Entries.some((entry) => entry.data.invoiceNumber === 'INV-R1'), JSON.stringify(fullBackup));
if (exported.status === 200) {
  const roundTrip = await req('POST', '/api/restore', fullBackup, A);
  ok('restoring a full exported backup succeeds', roundTrip.status === 200 && roundTrip.json.ok === true, JSON.stringify(roundTrip.json));
  const clientsAfterRoundTrip = (await req('GET', '/api/clients', undefined, A)).json;
  const filingsAfterRoundTrip = await allFilings(A);
  const tasksAfterRoundTrip = (await req('GET', '/api/tasks', undefined, A)).json;
  const settingsAfterRoundTrip = (await req('GET', '/api/settings', undefined, A)).json;
  const lateFeeAfterRoundTrip = (await req('GET', '/api/settings/late-fee', undefined, A)).json;
  const restoredClient = clientsAfterRoundTrip.find((client) => client.name === 'Restored Co');
  const restoredFiling = filingsAfterRoundTrip.find((filing) => filing.clientId === restoredClient?.id &&
    filing.returnType === 'GSTR-1' && filing.period === '2026-10');
  const restored3b = filingsAfterRoundTrip.find((filing) => filing.clientId === restoredClient?.id &&
    filing.returnType === 'GSTR-3B' && filing.period === '2026-10');
  const entriesAfterRoundTrip = restoredFiling
    ? await req('GET', `/api/filings/${restoredFiling.id}/gstr1-entries`, undefined, A)
    : { status: 404, json: [] };
  ok('backup restore preserves the filing and its GSTR-1 entries',
    roundTrip.status === 200 && !!restoredFiling && entriesAfterRoundTrip.status === 200 &&
    entriesAfterRoundTrip.json.some((entry) => entry.data.invoiceNumber === 'INV-R1') &&
    restoredFiling.arn === 'RESTOREARN12345' && !!restored3b, JSON.stringify(entriesAfterRoundTrip.json));
  const restored3bJson = restored3b ? await req('GET', `/api/filings/${restored3b.id}/gstr3b`, undefined, A) : { status: 404 };
  ok('backup restore preserves GSTR-3B data and derived totals', restored3bJson.status === 200 &&
    restored3bJson.json.gstr3b.outward.taxable.taxable_value === 1000 &&
    Number(restored3bJson.json.filing.amount) === 120, JSON.stringify(restored3bJson.json));
  ok('backup restore preserves tasks and firm settings',
    roundTrip.status === 200 && tasksAfterRoundTrip.some((task) => task.title === 'Restored task') &&
    settingsAfterRoundTrip.firmName === 'Restored Firm' && lateFeeAfterRoundTrip.gstr3bTaxablePerDay === 80 &&
    lateFeeAfterRoundTrip.interestRateAnnual === 12);
}

for (const filename of readdirSync(ACK_DIR)) {
  if (!ACK_FILES_BEFORE.has(filename)) unlinkSync(path.join(ACK_DIR, filename));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
