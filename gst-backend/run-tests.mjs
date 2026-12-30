// Self-contained regression test:  npm test
//
// It creates a uniquely named throwaway database, loads schema.sql into it,
// starts the server ON THAT DATABASE, runs test-api.mjs, and removes
// everything afterwards. The database named in .env is never touched.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import net from 'node:net';
import dotenv from 'dotenv';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, '.env') });
const bcrypt = createRequire(import.meta.url)('bcryptjs');

const SCRATCH = 'gst_desk_test_' + process.pid;
const TEST_BACKUP_DIR = mkdtempSync(path.join(here, 'test-backups-'));
const TEST_MIRROR_DIR = mkdtempSync(path.join(here, 'test-backup-mirror-'));
const portProbe = net.createServer();
await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
const PORT = portProbe.address().port;
await new Promise((resolve) => portProbe.close(resolve));
const TEST_SUPREME = 'TestSupreme99';          // only for this throwaway run
const schema = readFileSync(path.join(here, 'schema.sql'), 'utf8');
const base = { host: process.env.PGHOST || 'localhost', port: Number(process.env.PGPORT || 5432), user: process.env.PGUSER || 'postgres', password: process.env.PGPASSWORD || '' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const admin = new pg.Client({ ...base, database: 'postgres' });
let server;
let scratchCreated = false;
try {
  await admin.connect();
  const existing = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [SCRATCH]);
  if (existing.rowCount) throw new Error(`Refusing to overwrite existing scratch database ${SCRATCH}`);
  await admin.query(`CREATE DATABASE ${SCRATCH}`);
  scratchCreated = true;
  const scratch = new pg.Client({ ...base, database: SCRATCH });
  await scratch.connect();
  await scratch.query(schema);                 // whole script in one go (simple query protocol)
  await scratch.end();

  server = spawn(process.execPath, [path.join(here, 'server.js')], {
    env: { ...process.env, PGDATABASE: SCRATCH, PORT: String(PORT), SUPREME_CODE: TEST_SUPREME, GST_BACKUP_DIR: TEST_BACKUP_DIR, BACKUP_MIRROR_DIR: TEST_MIRROR_DIR },   // overrides .env
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`http://localhost:${PORT}/api/health`)).ok; } catch { /* not yet */ } if (!up) await sleep(250); }
  if (!up) throw new Error('the server did not start on port ' + PORT);

  const code = await new Promise((resolve) => {
    const t = spawn(process.execPath, [path.join(here, 'test-api.mjs')], { stdio: 'inherit', env: { ...process.env, SUPREME_CODE: TEST_SUPREME, GST_TEST_PORT: String(PORT) } });
    t.on('exit', resolve);
  });
  process.exitCode = code;

  // An employee from before Security Codes existed has no code on file. They
  // must not be able to mark anything Filed until the admin gives them one.
  const fix = new pg.Client({ ...base, database: SCRATCH });
  await fix.connect();
  await fix.query(`INSERT INTO users (username, password, name, role, security_code) VALUES ('legacy', $1, 'Legacy User', 'User', NULL)`, [bcrypt.hashSync('legacy123', 4)]);
  const lc = await fix.query(`INSERT INTO clients (name, assigned_user) VALUES ('Legacy Client', 'legacy') RETURNING id`);
  const lf = await fix.query(`INSERT INTO filings (client_id, return_type, period, due_date) VALUES ($1, 'GSTR-1', '2026-11', '2026-12-11') RETURNING id`, [lc.rows[0].id]);
  const login = await (await fetch(`http://localhost:${PORT}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'legacy', password: 'legacy123' }) })).json();
  const tries = [];
  for (const body of [{ status: 'Filed' }, { status: 'Filed', securityCode: 'AnyCode1' }]) {
    const res = await fetch(`http://localhost:${PORT}/api/filings/${lf.rows[0].id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + login.token }, body: JSON.stringify(body) });
    tries.push({ status: res.status, error: (await res.json()).error });
  }
  const legacyBlocked = tries.every((t) => t.status === 403) && /no Security Code yet/.test(tries[1].error);
  console.log(`${legacyBlocked ? '  ✓' : '  ✖'} an employee without a Security Code cannot mark a return Filed (HTTP ${tries.map((t) => t.status).join(', ')}; "${tries[1].error}")`);
  if (!legacyBlocked) process.exitCode = 1;
  await fix.query('DELETE FROM clients WHERE id = $1', [lc.rows[0].id]);
  await fix.query(`DELETE FROM users WHERE username = 'legacy'`);
  await fix.end();

  // schema.sql must be harmless on a database that already holds data
  const check = new pg.Client({ ...base, database: SCRATCH });
  await check.connect();
  const before = (await check.query('SELECT (SELECT count(*) FROM clients) AS c, (SELECT count(*) FROM users) AS u')).rows[0];
  await check.query(schema);
  const after = (await check.query('SELECT (SELECT count(*) FROM clients) AS c, (SELECT count(*) FROM users) AS u')).rows[0];
  await check.end();
  const kept = before.c === after.c && before.u === after.u && Number(after.c) > 0;
  console.log(`${kept ? '  ✓' : '  ✖'} re-running schema.sql on a populated database keeps its data (${before.c} clients, ${before.u} users before → ${after.c}, ${after.u} after)`);
  if (!kept) process.exitCode = 1;
} catch (err) {
  console.error('\nTest run failed:', err.message);
  process.exitCode = 1;
} finally {
  if (server) server.kill();
  await sleep(700);
  if (scratchCreated) try { await admin.query(`DROP DATABASE ${SCRATCH} WITH (FORCE)`); } catch { /* ignore */ }
  rmSync(TEST_BACKUP_DIR, { recursive: true, force: true });
  rmSync(TEST_MIRROR_DIR, { recursive: true, force: true });
  await admin.end().catch(() => {});
}
