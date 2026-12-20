'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { execFileSync } = require('node:child_process');
const H = require('./helpers');
const { Ops } = require('../src/ops');
const ringlog = require('../src/ringlog');

const X = { 'X-Requested-With': 'printnimbus' };
const OWNER_PW = 'owner password here', DEV_PW = 'developer-password-123';
let ctx, owner, dev;
const cookieOf = r => r.headers.get('set-cookie').split(';')[0];
const as = c => ({ ...X, Cookie: c });

before(async () => {
  ctx = await H.start();
  const code = ctx.auth.ensureSetupCode();
  assert.equal((await ctx.api('POST', '/api/admin/setup', { code, password: OWNER_PW, username: 'shopowner' }, X)).status, 200);
  assert.equal(ctx.auth.setDevPassword(DEV_PW).ok, true);
  const o = await ctx.api('POST', '/api/admin/login', { username: 'shopowner', password: OWNER_PW }, X);
  const d = await ctx.api('POST', '/api/admin/login', { username: 'shopowner', password: DEV_PW }, X);
  assert.equal(o.json.role, 'owner'); assert.equal(d.json.role, 'dev');
  owner = cookieOf(o); dev = cookieOf(d);
});
after(async () => { await ctx.close(); });

test('two roles: the shopkeeper cannot reach developer features', async () => {
  assert.equal((await ctx.api('POST', '/api/admin/login', { username: 'shopowner', password: 'wrong wrong wrong' }, X)).status, 401);
  assert.equal((await ctx.api('POST', '/api/admin/login', { username: 'someoneelse', password: DEV_PW }, X)).status, 401, 'identity still has to match');
  assert.equal((await ctx.api('GET', '/api/admin/session', undefined, { Cookie: owner })).json.role, 'owner');
  assert.equal((await ctx.api('GET', '/api/admin/session', undefined, { Cookie: dev })).json.role, 'dev');
  for (const url of ['/api/admin/logs?source=app', '/api/admin/support-bundle']) {
    assert.equal((await ctx.api('GET', url, undefined, { Cookie: owner })).status, 403, url);
    assert.equal((await ctx.api('GET', url, undefined, { Cookie: dev })).status, 200, url);
  }
  assert.equal((await ctx.api('POST', '/api/admin/dev-password', { current: DEV_PW, next: 'another-dev-password-1' }, as(owner))).status, 403);
  assert.equal((await ctx.api('GET', '/api/admin/logs?source=app')).status, 401, 'signed-out users get nothing');
  // the browser cannot set or read the password hashes through the settings form
  await ctx.api('PUT', '/api/admin/settings', { dev_password_hash: 'x', admin_password_hash: 'x' }, as(owner));
  assert.notEqual(ctx.settings.get('dev_password_hash'), 'x'); assert.notEqual(ctx.settings.get('admin_password_hash'), 'x');
  const view = JSON.stringify((await ctx.api('GET', '/api/admin/settings', undefined, { Cookie: owner })).json);
  assert.ok(!/scrypt\$/.test(view) && !('dev_password_hash' in JSON.parse(view)));
});

test('developer password: strength rule, change needs the current one, old sessions end', async () => {
  const bad = await ctx.api('POST', '/api/admin/dev-password', { current: 'nope nope nope', next: 'another-dev-password-1' }, as(dev));
  assert.equal(bad.status, 400);
  assert.equal((await ctx.api('POST', '/api/admin/dev-password', { current: DEV_PW, next: 'short' }, as(dev))).status, 400);
  const ok = await ctx.api('POST', '/api/admin/dev-password', { current: DEV_PW, next: 'another-dev-password-1' }, as(dev));
  assert.equal(ok.status, 200);
  assert.equal((await ctx.api('GET', '/api/admin/logs', undefined, { Cookie: dev })).status, 401, 'the old developer session is closed');
  const again = await ctx.api('POST', '/api/admin/login', { username: 'shopowner', password: 'another-dev-password-1' }, X);
  assert.equal(again.json.role, 'dev'); dev = cookieOf(again);
  assert.equal((await ctx.api('GET', '/api/admin/logs', undefined, { Cookie: owner })).status, 403, 'the owner session survives and stays an owner');
});

test('logs hide secrets, and can be filtered', async () => {
  console.log('hello from test', 'rzp_live_ABCDEFGH123456', 'password=hunter2hunter2');
  console.error('something broke');
  const r = await ctx.api('GET', '/api/admin/logs?source=app&lines=100', undefined, { Cookie: dev });
  assert.match(r.json.text, /hello from test/);
  assert.doesNotMatch(r.json.text, /ABCDEFGH123456|hunter2hunter2/);
  const err = await ctx.api('GET', '/api/admin/logs?source=app&level=error', undefined, { Cookie: dev });
  assert.match(err.json.text, /something broke/); assert.doesNotMatch(err.json.text, /hello from test/);
  const q = await ctx.api('GET', '/api/admin/logs?source=app&q=SOMETHING', undefined, { Cookie: dev });
  assert.match(q.json.text, /something broke/);
  assert.equal((await ctx.api('GET', '/api/admin/logs?source=../../etc/passwd', undefined, { Cookie: dev })).json.source, 'app', 'unknown sources fall back, nothing is read from a path');
});

test('support bundle has the useful parts and none of the secrets', async () => {
  H.enableRazorpay(ctx);
  ctx.settings.set({ smtp_host: 'smtp.example.com', smtp_user: 'me@example.com', smtp_pass: 'my-smtp-password' });
  const r = await ctx.api('GET', '/api/admin/support-bundle', undefined, { Cookie: dev });
  assert.equal(r.status, 200); assert.match(r.headers.get('content-disposition'), /attachment/);
  for (const part of ['== System ==', '== Health ==', 'App log', 'Job events']) assert.ok(r.text.includes(part), part);
  for (const secret of [H.KEY_SECRET, H.WEBHOOK_SECRET, 'my-smtp-password', OWNER_PW, 'another-dev-password-1', 'scrypt$']) assert.ok(!r.text.includes(secret), 'leaked: ' + secret);
});

test('health check reports problems in plain words with the matching fix', async () => {
  ctx.settings.set({ payment_mode: 'free', test_mode: true, public_url: '' });
  const r = await ctx.api('GET', '/api/admin/health', undefined, { Cookie: owner });
  assert.equal(r.status, 200);
  const ids = r.json.items.map(i => i.id);
  for (const id of ['printer', 'internet', 'queue', 'testmode', 'payfree', 'url']) assert.ok(ids.includes(id), id);
  assert.notEqual(r.json.overall, 'ok');
  assert.equal(r.json.can_fix, false, 'no fix buttons without the Pi helper');
  assert.deepEqual(r.json.actions.filter(a => a.dev), [], 'the shopkeeper is not offered developer actions');
  assert.ok((await ctx.api('GET', '/api/admin/health', undefined, { Cookie: dev })).json.actions.some(a => a.id === 'rollback'));
  // a job stuck in the queue is noticed
  const up = await ctx.upload(await H.makePdf(1), 'stuck.pdf'); const id = up.json.job.id;
  ctx.jobs.db.prepare("UPDATE jobs SET status='queued', updated_at=? WHERE id=?").run(Date.now() - 20 * 60_000, id);
  const h2 = (await ctx.api('GET', '/api/admin/health', undefined, { Cookie: owner })).json.items.find(i => i.id === 'queue');
  assert.equal(h2.level, 'bad'); assert.equal(h2.fix, 'clear-queue');
  ctx.jobs.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(id);
});

test('fix actions: only known ones, role-checked, and not available off the Pi', async () => {
  assert.equal((await ctx.api('POST', '/api/admin/actions/rm-rf', {}, as(owner))).status, 404);
  assert.equal((await ctx.api('POST', '/api/admin/actions/rollback', {}, as(owner))).status, 403);
  assert.equal((await ctx.api('POST', '/api/admin/actions/restart-app', {}, as(owner))).status, 501, 'laptop edition');
  assert.equal((await ctx.api('POST', '/api/admin/actions/restart-app', {})).status, 401);
  assert.equal((await ctx.api('POST', '/api/admin/actions/restart-app', {}, { Cookie: owner })).status, 403, 'needs the CSRF header');
});

test('Ops: a request file is written and the answer is read back (simulated root helper)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-ops-'));
  process.env.PN_OPS_DIR = dir;
  const ops = new Ops({ settings: ctx.settings, printer: ctx.printer, jobs: ctx.jobs, auth: ctx.auth });
  delete process.env.PN_OPS_DIR; ops.isPi = true; ops.timeoutMs = 3000;
  const seen = [];
  const helper = setInterval(() => {
    for (const f of fs.readdirSync(dir)) {
      const m = /^req-([0-9a-f]{16})\.([a-z-]+)$/.exec(f); if (!m) continue;
      seen.push(m[2]); fs.rmSync(path.join(dir, f));
      fs.writeFileSync(path.join(dir, `res-${m[1]}.txt`), m[2] === 'clear-queue' ? 'fail\nnot allowed\n' : 'ok\nDone: ' + m[2] + ' password=abc12345\n');
    }
  }, 50);
  try {
    const a = await ops.runAction('restart-cups', 'owner');
    assert.equal(a.ok, true); assert.match(a.output, /Done: restart-cups/); assert.doesNotMatch(a.output, /abc12345/);
    const b = await ops.runAction('clear-queue', 'owner');
    assert.equal(b.ok, false); assert.match(b.error, /not allowed/);
    assert.equal((await ops.runAction('rollback', 'owner')).status, 403);
    assert.equal((await ops.runAction('rollback', 'dev')).ok, true);
    assert.deepEqual(seen, ['restart-cups', 'clear-queue', 'rollback']);
  } finally { clearInterval(helper); }
  clearInterval(helper);
  const slow = await ops.runAction('reboot', 'owner');
  assert.equal(slow.status, 504, 'no answer in time is reported, not hung');
  assert.deepEqual(fs.readdirSync(dir), [], 'unanswered requests are withdrawn');
});

test('ops-runner.sh only does the listed actions and ignores everything else', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-run-'));
  const env = { ...process.env, PN_TEST: '1', PN_OPS_DIR: dir, PN_APP: dir };
  const put = n => fs.writeFileSync(path.join(dir, n), '');
  const id = i => i.toString(16).padStart(16, '0');
  put(`req-${id(1)}.restart-cups`); put(`req-${id(2)}.clear-queue`); put(`req-${id(3)}.resume-printer`); put(`req-${id(4)}.update-now`);
  put(`req-${id(5)}.force-update`); put(`req-${id(6)}.rollback`); put(`req-${id(7)}.restart-app`); put(`req-${id(8)}.reboot`);
  put(`req-${id(9)}.format-disk`);                         // unknown action
  put('req-short.restart-app'); put(`req-${id(10)}.restart-app;reboot`); put(`req-${id(11)}.$(touch-evil)`);  // malformed names
  execFileSync('bash', [path.join(__dirname, '../deploy/ops-runner.sh')], { env });
  const res = n => fs.readFileSync(path.join(dir, `res-${id(n)}.txt`), 'utf8');
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) assert.match(res(n), /^ok\n/, 'action ' + n);
  assert.match(res(9), /^fail\nUnknown action/);
  const calls = fs.readFileSync(path.join(dir, 'test-calls.log'), 'utf8');
  for (const want of ['systemctl restart cups', 'cancel -a', 'update.sh --now', 'update.sh --now --force', 'rollback', 'systemctl restart printnimbus', 'systemctl reboot']) assert.ok(calls.includes(want), want);
  assert.ok(!/evil|format/.test(calls), 'nothing outside the list ran');
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.startsWith('req-')), [], 'all requests were consumed or discarded');
  assert.equal(fs.readdirSync(dir).filter(f => f.startsWith('res-')).length, 9, 'malformed names get no answer');
});
