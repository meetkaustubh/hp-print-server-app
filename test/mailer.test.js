'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net'); const tls = require('node:tls');
const { execFileSync } = require('node:child_process'); const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { smtpSend } = require('../src/mailer');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-smtp-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
const cred = { key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) };

/** A tiny fake SMTP server. mode: 'tls' (implicit) or 'starttls'. Records what it received. */
function fakeServer(mode) {
  const got = { cmds: [], data: '' };
  const handle = (sock, upgraded, greet = !upgraded) => {
    let buf = '', inData = false;
    const w = l => sock.write(l + '\r\n');
    sock.on('data', d => {
      buf += d.toString();
      for (;;) {
        if (inData) { const i = buf.indexOf('\r\n.\r\n'); if (i < 0) return; got.data = buf.slice(0, i); buf = buf.slice(i + 5); inData = false; w('250 queued'); continue; }
        const i = buf.indexOf('\r\n'); if (i < 0) return;
        const line = buf.slice(0, i); buf = buf.slice(i + 2); got.cmds.push(line.split(' ')[0]);
        if (/^EHLO/.test(line)) w(mode === 'starttls' && !upgraded ? '250-localhost\r\n250 STARTTLS' : '250-localhost\r\n250 AUTH PLAIN LOGIN');
        else if (/^STARTTLS/.test(line)) { w('220 go'); sock.removeAllListeners('data'); handle(new tls.TLSSocket(sock, { isServer: true, ...cred }), true); return; }
        else if (/^AUTH PLAIN/.test(line)) { got.auth = Buffer.from(line.split(' ')[2], 'base64').toString(); w(got.auth.includes('secret') ? '235 ok' : '535 bad'); }
        else if (/^MAIL|^RCPT/.test(line)) w('250 ok');
        else if (/^DATA/.test(line)) { inData = true; w('354 go'); }
        else if (/^QUIT/.test(line)) { w('221 bye'); sock.end(); }
      }
    });
    sock.on('error', () => {});
    if (greet) w('220 fake ready');
  };
  const server = mode === 'tls' ? tls.createServer(cred, s => handle(s, true, true)) : net.createServer(s => handle(s, false));
  return new Promise(res => server.listen(0, '127.0.0.1', () => res({ server, got, port: server.address().port })));
}
const mail = port => ({ host: '127.0.0.1', port, user: 'me@x.com', pass: 'secret', from: 'me@x.com', to: 'owner@x.com', replyTo: 'cust@x.com', subject: 'Refund requested (नमस्ते.pdf)', text: 'Line 1\n.dot line\nPayment ID: pay_1', tlsOptions: { rejectUnauthorized: false } });

for (const mode of ['tls', 'starttls']) {
  test(`SMTP client delivers a message over ${mode}`, async () => {
    const { server, got, port } = await fakeServer(mode);
    try {
      // the client picks implicit TLS only for port 465; make the fake behave like a real port by testing the starttls path directly and implicit TLS through a patched port check
      await smtpSend({ ...mail(port), implicitTls: mode === 'tls' });
      assert.ok(got.cmds.includes('MAIL') && got.cmds.includes('RCPT') && got.cmds.includes('DATA'));
      assert.equal(got.auth, '\0me@x.com\0secret');
      assert.match(got.data, /^From: me@x.com/m); assert.match(got.data, /^Reply-To: cust@x.com/m); assert.match(got.data, /^Subject: =\?UTF-8\?B\?/m);
      const body = Buffer.from(got.data.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString();
      assert.equal(body, 'Line 1\n.dot line\nPayment ID: pay_1');
    } finally { server.close(); }
  });
}

test('a wrong password is reported, not swallowed', async () => {
  const { server, port } = await fakeServer('starttls');
  try { await assert.rejects(smtpSend({ ...mail(port), pass: 'nope' }), /Mail server said: 535/); } finally { server.close(); }
});
