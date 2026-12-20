'use strict';
// Keeps the last few hundred console lines in memory so the Developer page can show them (works on laptop and Pi).
const util = require('node:util');

const MAX = 600;
const lines = [];
let installed = false;

/** Removes anything that looks like a secret before text is shown or exported. */
function redact(text) {
  return String(text)
    .replace(/rzp_(live|test)_[A-Za-z0-9]{6,}/g, 'rzp_$1_[hidden]')
    .replace(/whsec_[A-Za-z0-9]+/g, 'whsec_[hidden]')
    .replace(/(pass(?:word)?|secret|token|authorization|cookie)(["'\s:=]+)([^\s"',;]+)/gi, '$1$2[hidden]')
    .replace(/scrypt\$[0-9a-f$]+/gi, 'scrypt$[hidden]');
}

function push(level, args) {
  const text = redact(util.format(...args)).slice(0, 2000);
  lines.push({ ts: Date.now(), level, text });
  if (lines.length > MAX) lines.splice(0, lines.length - MAX);
}

function install() {
  if (installed) return; installed = true;
  for (const [fn, level] of [['log', 'info'], ['info', 'info'], ['warn', 'warn'], ['error', 'error']]) {
    const orig = console[fn].bind(console);
    console[fn] = (...args) => { try { push(level, args); } catch {} orig(...args); };
  }
}

/** Newest last. */
function tail(n = 200, { level = '', q = '' } = {}) {
  const want = String(q || '').toLowerCase();
  let out = lines;
  if (level === 'warn') out = out.filter(l => l.level !== 'info');
  else if (level === 'error') out = out.filter(l => l.level === 'error');
  if (want) out = out.filter(l => l.text.toLowerCase().includes(want));
  return out.slice(-Math.max(1, Math.min(n, MAX))).map(l => `${new Date(l.ts).toISOString().replace('T', ' ').slice(0, 19)} ${l.level.toUpperCase().padEnd(5)} ${l.text}`);
}

module.exports = { install, tail, redact, push };
