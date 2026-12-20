'use strict';
// Device operations for the System and Developer pages: health checks, fix actions, logs, update status.
// The app runs as an unprivileged user. Anything that needs root (restart, update, reboot) is requested by
// dropping a small file in DATA_DIR/ops; a root-owned systemd path unit runs deploy/ops-runner.sh, which only
// understands a fixed list of action names. The app can ask for these actions and nothing else.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const { execFile } = require('node:child_process');
const config = require('./config');
const ringlog = require('./ringlog');
const pkg = require('../package.json');

// who may run what
const ACTIONS = {
  'restart-app':    { role: 'owner', label: 'Restart the app' },
  'restart-cups':   { role: 'owner', label: 'Restart the printing service' },
  'resume-printer': { role: 'owner', label: 'Switch the printer back on' },
  'clear-queue':    { role: 'owner', label: 'Clear stuck print jobs' },
  'update-now':     { role: 'owner', label: 'Check for updates now' },
  'reboot':         { role: 'owner', label: 'Restart the device' },
  'force-update':   { role: 'dev',   label: 'Reinstall the latest version' },
  'rollback':       { role: 'dev',   label: 'Go back to the previous version' },
};
const REAL_ACTION_RE = /^[a-z-]{3,20}$/;

const run = (cmd, args, opts = {}) => new Promise(resolve => {
  execFile(cmd, args, { timeout: 8000, maxBuffer: 1 << 20, ...opts }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || (err && err.message) || '') }));
});

class Ops {
  constructor({ settings, printer, jobs, auth }) {
    Object.assign(this, { settings, printer, jobs, auth });
    this.opsDir = process.env.PN_OPS_DIR || path.join(config.DATA_DIR, 'ops');
    this.statusFile = process.env.PN_UPDATE_STATUS || path.join(config.DATA_DIR, 'update-status.json');
    this.updateLog = process.env.PN_UPDATE_LOG || '/var/log/printnimbus-update.log';
    this.isPi = config.EDITION === 'pi';
  }

  /** Fix buttons that need root only exist on the Pi, where the runner is installed. */
  get canRunActions() { return this.isPi && fs.existsSync(this.opsDir); }
  actionsFor(role) {
    return Object.entries(ACTIONS).filter(([, a]) => a.role === 'owner' || role === 'dev').map(([id, a]) => ({ id, label: a.label, dev: a.role === 'dev' }));
  }

  /** Asks the root helper to do one thing and waits briefly for its answer. */
  async runAction(name, role) {
    const a = ACTIONS[name];
    if (!a || !REAL_ACTION_RE.test(name)) return { ok: false, status: 404, error: 'Unknown action' };
    if (a.role === 'dev' && role !== 'dev') return { ok: false, status: 403, error: 'Developer sign-in needed' };
    if (!this.canRunActions) return { ok: false, status: 501, error: 'This action is only available on the Raspberry Pi unit.' };
    const id = crypto.randomBytes(8).toString('hex');
    const req = path.join(this.opsDir, `req-${id}.${name}`), res = path.join(this.opsDir, `res-${id}.txt`);
    await fsp.writeFile(req + '.tmp', ''); await fsp.rename(req + '.tmp', req);
    console.log(`ops: ${role} requested "${name}"`);
    const limit = this.timeoutMs || (name === 'update-now' || name === 'force-update' || name === 'rollback' ? 120_000 : 25_000);
    const t0 = Date.now();
    while (Date.now() - t0 < limit) {
      await new Promise(r => setTimeout(r, 500));
      try {
        const txt = await fsp.readFile(res, 'utf8');
        fsp.rm(res, { force: true }).catch(() => {});
        const [first, ...rest] = txt.split('\n');
        return { ok: first.trim() === 'ok', status: first.trim() === 'ok' ? 200 : 500, output: ringlog.redact(rest.join('\n')).slice(0, 4000).trim(), error: first.trim() === 'ok' ? undefined : (rest.join(' ').trim().slice(0, 200) || 'The action failed') };
      } catch {}
    }
    await fsp.rm(req, { force: true }).catch(() => {});
    return { ok: false, status: 504, error: 'The device did not answer in time. It may be busy; try again in a minute.' };
  }

  async updateStatus() {
    let s = {};
    try { s = JSON.parse(await fsp.readFile(this.statusFile, 'utf8')); } catch {}
    const deployed = String(s.deployed || ''), latest = String(s.latest || '');
    return {
      version: pkg.version, deployed: deployed.slice(0, 7) || null, latest: latest.slice(0, 7) || null,
      checked_at: Number(s.checked_at) || null, result: s.result || null, message: s.message || null,
      pending: !!(deployed && latest && deployed !== latest && s.result !== 'rolled_back'),
      auto: this.isPi, rolled_back: s.result === 'rolled_back',
    };
  }

  async health() {
    const out = [];
    const add = (id, level, title, detail, fix) => out.push({ id, level, title, detail, fix: fix || null });
    const s = this.settings.all();

    // printer
    const st = await this.printer.status(s.printer_name).catch(() => ({ ready: false, state: 'missing', detail: 'Could not ask the printer' }));
    if (this.printer.name === 'dryrun') add('printer', 'warn', 'No real printer connected', 'The app is in practice mode and does not print on paper.', null);
    else if (st.ready) add('printer', 'ok', 'Printer is ready', st.detail || st.state, null);
    else if (st.state === 'stopped') add('printer', 'bad', 'Printer is switched off in the system', 'Often caused by a paper jam, an open cover or the printer being turned off earlier.', 'resume-printer');
    else if (st.state === 'missing' && !s.printer_name) add('printer', 'bad', 'No printer chosen', 'Open the Dashboard and choose your printer.', null);
    else add('printer', 'bad', 'Printer not found', (st.detail || 'Check that it is on and connected.').slice(0, 160), 'restart-cups');

    // internet
    const net = await this.internet();
    add('internet', net ? 'ok' : 'bad', net ? 'Internet is working' : 'No internet', net ? '' : 'Customers cannot pay and updates cannot arrive. Check the Wi-Fi or the router.', null);

    // stuck jobs
    const st2 = this.jobs.stats();
    const stuck = this.jobs.db.prepare("SELECT COUNT(*) n FROM jobs WHERE status IN ('queued','printing') AND updated_at < ?").get(Date.now() - 10 * 60_000).n;
    if (stuck) add('queue', 'bad', `${stuck} job(s) stuck in the queue`, 'A job has been waiting more than 10 minutes. Clearing the queue lets new jobs through.', 'clear-queue');
    else add('queue', 'ok', 'Print queue is moving', `${st2.queued || 0} waiting`, null);
    if (st2.refund_requests) add('refunds', 'warn', `${st2.refund_requests} refund request(s) waiting`, 'Open Jobs, check the payment, then press Refund.', null);
    if (st2.needs_attention) add('refundfail', 'bad', `${st2.needs_attention} refund(s) failed`, 'Open Jobs and retry, or refund from the Razorpay dashboard.', null);

    // money & mode
    if (s.test_mode) add('testmode', 'warn', 'Test mode is ON', 'Customers see simulated payments. Turn it off in Test lab before going live.', null);
    if (s.payment_mode === 'free') add('payfree', 'warn', 'Payments are OFF', 'Anyone can print for free.', null);
    else if (this.jobs.razorpay().configured && !s.razorpay_webhook_secret) add('webhook', 'warn', 'Payment webhook not set', 'If a customer closes the page right after paying, their print may not start. See Settings → Payments.', null);
    if (!s.public_url) add('url', 'warn', 'Public web address not set', 'Customers need a link to reach this kiosk from outside the shop. Set it in Settings.', null);
    if (!(s.smtp_host && s.smtp_user && s.smtp_pass)) add('mail', 'warn', 'Email not set up', 'You will not get refund-request emails. See Settings → Email.', null);

    // device
    try { const d = await fsp.statfs(config.DATA_DIR); const free = d.bavail * d.bsize / 1048576; if (free < 300) add('disk', free < 100 ? 'bad' : 'warn', 'Storage is almost full', `${Math.round(free)} MB free. Delete old files in Settings → Files.`, null); } catch {}
    const memFree = os.freemem() / 1048576;
    if (this.isPi && memFree < 40) add('mem', 'warn', 'Memory is low', `${Math.round(memFree)} MB free. A restart may help.`, 'restart-app');
    try { const t = Number(fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8')) / 1000; if (t >= 75) add('temp', 'warn', 'Device is hot', `${t.toFixed(0)} °C. Give it air or move it away from the sun.`, null); } catch {}
    try { if (fs.readFileSync('/sys/devices/platform/soc/soc:firmware/get_throttled', 'utf8').trim() !== '0x0') add('power', 'warn', 'Weak power supply or overheating', 'The device slowed itself down. Use a 5 V / 2.5 A supply.', null); } catch {}

    // updates
    if (this.isPi) {
      const u = await this.updateStatus();
      if (u.rolled_back) add('update', 'warn', 'The last update did not work', 'The previous version was put back automatically. Your developer has been notified by the log.', null);
      else if (u.pending) add('update', 'warn', 'An update is waiting', 'It installs automatically within 15 minutes, or press “Check for updates now”.', 'update-now');
    }
    const worst = out.some(h => h.level === 'bad') ? 'bad' : out.some(h => h.level === 'warn') ? 'warn' : 'ok';
    return { overall: worst, items: out };
  }

  async internet() {
    try { await Promise.race([dns.lookup('api.razorpay.com'), new Promise((_, rej) => setTimeout(() => rej(new Error('t')), 3000))]); return true; } catch { return false; }
  }

  /** Text for the Developer log viewer. */
  async logs(source, n = 200, filters = {}) {
    n = Math.max(20, Math.min(Number(n) || 200, 1000));
    if (source === 'app') return ringlog.tail(n, filters).join('\n') || '(nothing logged yet)';
    if (source === 'events') {
      const rows = this.jobs.db.prepare('SELECT e.ts, e.kind, e.detail, substr(e.job_id,1,8) j FROM events e ORDER BY e.id DESC LIMIT ?').all(n).reverse();
      return ringlog.redact(rows.map(r => `${new Date(r.ts).toISOString().replace('T', ' ').slice(0, 19)} ${r.j} ${r.kind} ${r.detail || ''}`).join('\n')) || '(no job events yet)';
    }
    if (source === 'update') {
      try { const t = await fsp.readFile(this.updateLog, 'utf8'); return ringlog.redact(t.split('\n').slice(-n).join('\n')).trim() || '(empty)'; }
      catch { return this.isPi ? '(no update log yet)' : '(updates are managed by the launcher on the laptop edition)'; }
    }
    if (source === 'system' || source === 'cups') {
      if (!this.isPi) return '(system logs are available on the Raspberry Pi unit)';
      const args = source === 'system' ? ['-u', 'printnimbus', '-n', String(n), '--no-pager', '-o', 'short-iso'] : ['-u', 'cups', '-n', String(n), '--no-pager', '-o', 'short-iso'];
      const r = await run('journalctl', args);
      return ringlog.redact(r.ok ? r.out.trim() : `Could not read the system log: ${r.err.slice(0, 200)}`) || '(empty)';
    }
    return 'Unknown log';
  }

  /** One text file to paste into a chat with Claude when something needs fixing. Secrets are removed. */
  async bundle() {
    const s = this.settings.all();
    const sys = { version: pkg.version, node: process.version, edition: config.EDITION, backend: this.printer.name, platform: `${process.platform} ${os.arch()}`, uptime_h: Math.round(os.uptime() / 360) / 10, mem_free_mb: Math.round(os.freemem() / 1048576), mem_total_mb: Math.round(os.totalmem() / 1048576) };
    const keys = ['payment_mode', 'test_mode', 'test_print_outcome', 'printer_name', 'color_billing', 'retain_files', 'max_pages'];
    const cfg = Object.fromEntries(keys.map(k => [k, s[k]])); cfg.public_url_set = !!s.public_url; cfg.email_set = !!(s.smtp_host && s.smtp_user && s.smtp_pass); cfg.razorpay_keys_set = this.jobs.razorpay().configured;
    const h = await this.health(), u = await this.updateStatus();
    const section = async (t, src, n) => `\n===== ${t} =====\n${await this.logs(src, n)}\n`;
    return ringlog.redact([
      `Print Nimbus support bundle  ${new Date().toISOString()}`, '', '== System ==', JSON.stringify(sys, null, 1), '', '== Settings (no secrets) ==', JSON.stringify(cfg, null, 1),
      '', '== Updates ==', JSON.stringify(u, null, 1), '', '== Health ==', ...h.items.map(i => `[${i.level}] ${i.title} ${i.detail || ''}`),
    ].join('\n') + await section('App log', 'app', 300) + await section('Job events', 'events', 100) + await section('Update log', 'update', 80) + await section('System log', 'system', 200) + await section('Printing service log', 'cups', 80));
  }
}

module.exports = { Ops, ACTIONS };
