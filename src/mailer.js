'use strict';
// Minimal SMTP client (no dependencies): implicit TLS (port 465) or STARTTLS (587/25), AUTH PLAIN/LOGIN.
// Works with Gmail (app password), Outlook, Zoho, Brevo, SES SMTP, etc.
const net = require('node:net');
const tls = require('node:tls');

const clean = s => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim();
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
const enc = s => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
const b64lines = s => Buffer.from(s, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');

/** One SMTP conversation. Resolves on success, rejects with a readable message. */
function smtpSend({ host, port, user, pass, from, to, replyTo, subject, text, timeoutMs = 20000, tlsOptions = {}, implicitTls = null }) {
  return new Promise((resolve, reject) => {
    let sock, buf = '', waiting = null, finished = false;
    const done = err => { if (finished) return; finished = true; clearTimeout(timer); try { sock && sock.destroy(); } catch {} err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve(); };
    const timer = setTimeout(() => done(new Error('The mail server did not answer in time')), timeoutMs);
    const attach = s => {
      sock = s; sock.setEncoding('utf8');
      sock.on('data', chunk => { buf += chunk; pump(); });
      sock.on('error', e => done(e)); sock.on('close', () => { if (!finished) done(new Error('The mail server closed the connection')); });
    };
    // collect a full (possibly multi-line) SMTP reply
    function pump() {
      const lines = buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          const reply = lines.slice(0, i + 1).join('\n'); buf = lines.slice(i + 1).join('\r\n');
          const w = waiting; waiting = null; if (w) w({ code: Number(lines[i].slice(0, 3)), text: reply }); return pump();
        }
      }
    }
    const reply = () => new Promise(r => { waiting = r; pump(); });
    const send = line => sock.write(line + '\r\n');
    const cmd = async (line, ok) => { send(line); const r = await reply(); if (!ok.includes(r.code)) throw new Error(`Mail server said: ${r.text.slice(0, 160)}`); return r; };

    (async () => {
      const secure = implicitTls == null ? Number(port) === 465 : implicitTls;
      await new Promise((res, rej) => {
        const s = secure ? tls.connect({ host, port, servername: host, ...tlsOptions }, res) : net.connect({ host, port }, res);
        s.once('error', rej); attach(s);
      });
      let r = await reply(); if (r.code !== 220) throw new Error(`Mail server said: ${r.text.slice(0, 160)}`);
      let ehlo = await cmd('EHLO printnimbus.local', [250]);
      if (!secure) {
        if (!/STARTTLS/i.test(ehlo.text)) throw new Error('This mail server does not offer a secure connection. Use port 465 or 587.');
        await cmd('STARTTLS', [220]);
        const plain = sock; plain.removeAllListeners('data'); plain.removeAllListeners('close'); plain.removeAllListeners('error');
        const t = await new Promise((res, rej) => { const s = tls.connect({ socket: plain, servername: host, ...tlsOptions }, () => res(s)); s.once('error', rej); });
        buf = ''; attach(t);
        ehlo = await cmd('EHLO printnimbus.local', [250]);
      }
      if (user) {
        if (/AUTH[^\n]*PLAIN/i.test(ehlo.text)) await cmd('AUTH PLAIN ' + Buffer.from(`\0${user}\0${pass}`).toString('base64'), [235]);
        else { await cmd('AUTH LOGIN', [334]); await cmd(Buffer.from(user).toString('base64'), [334]); await cmd(Buffer.from(pass).toString('base64'), [235]); }
      }
      await cmd(`MAIL FROM:<${from}>`, [250]);
      await cmd(`RCPT TO:<${to}>`, [250, 251]);
      await cmd('DATA', [354]);
      const headers = [
        `From: ${from}`, `To: ${to}`, ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
        `Subject: ${enc(clean(subject))}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@printnimbus.local>`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64',
      ];
      const body = (headers.join('\r\n') + '\r\n\r\n' + b64lines(text)).replace(/\r\n\./g, '\r\n..');
      send(body + '\r\n.'); r = await reply(); if (r.code !== 250) throw new Error(`Mail server said: ${r.text.slice(0, 160)}`);
      try { send('QUIT'); } catch {}
      done();
    })().catch(done);
  });
}

/** Sends one email using the admin's SMTP settings. Never throws; returns { ok, error? }. */
async function sendMail(settings, { to, subject, text, replyTo }) {
  const s = settings.all();
  if (!s.smtp_host || !s.smtp_user || !s.smtp_pass) return { ok: false, error: 'Email is not set up. Add the mail server details in Settings.' };
  const rcpt = clean(to);
  if (!EMAIL_RE.test(rcpt)) return { ok: false, error: 'There is no valid email address to send to.' };
  const fromAddr = EMAIL_RE.test(clean(s.smtp_from)) ? clean(s.smtp_from) : clean(s.smtp_user);
  if (!EMAIL_RE.test(fromAddr)) return { ok: false, error: 'The sender address is not a valid email address.' };
  const reply = replyTo && EMAIL_RE.test(clean(replyTo)) ? clean(replyTo) : '';
  try { await smtpSend({ host: clean(s.smtp_host), port: s.smtp_port, user: clean(s.smtp_user), pass: s.smtp_pass, from: fromAddr, to: rcpt, replyTo: reply, subject, text }); return { ok: true }; }
  catch (e) { console.error('email failed:', e.message); return { ok: false, error: e.message }; }
}

module.exports = { sendMail, smtpSend, EMAIL_RE };
