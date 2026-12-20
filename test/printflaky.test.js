'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');

let ctx;
before(async () => { ctx = await H.start(); ctx.settings.set({ payment_mode: 'free', printer_name: 'Test' }); ctx.jobs.pollMs = 5; });
after(async () => { await ctx.close(); });
const X = { 'X-Requested-With': 'printnimbus' };
async function send() {
  const id = (await ctx.upload(await H.makePdf(1), 'p.pdf')).json.job.id;
  await ctx.api('POST', '/api/checkout', { items: [{ id, copies: 1, color: false, duplex: false }] }, X);
  return id;
}

test('a few failed CUPS status checks do not fail a job that is printing', async () => {
  let calls = 0;
  const orig = ctx.printer.isActive;
  ctx.printer.isActive = async () => { if (++calls <= 3) throw new Error('lpstat timed out'); return false; };
  try {
    const id = await send();
    await H.waitFor(() => ['done', 'failed'].includes(ctx.jobs.get(id).status));
    assert.equal(ctx.jobs.get(id).status, 'done');
    assert.ok(calls >= 4);
  } finally { ctx.printer.isActive = orig; }
});

test('if CUPS never answers, the job fails and the message says it may have printed', async () => {
  const orig = ctx.printer.isActive;
  ctx.printer.isActive = async () => { throw new Error('lpstat timed out'); };
  try {
    const id = await send();
    await H.waitFor(() => ctx.jobs.get(id).status === 'failed');
    assert.match(ctx.jobs.get(id).error, /may still have printed/);
  } finally { ctx.printer.isActive = orig; }
});
