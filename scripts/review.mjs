#!/usr/bin/env node
// Review what readers publish (see src/moderation.js), from a terminal.
//
//   export WORKER_URL=https://the-driver-voice.<subdomain>.workers.dev
//   export ADMIN_TOKEN=…                      the same value as the Worker secret
//
//   node scripts/review.mjs                              what waits, texts and books
//   node scripts/review.mjs list texts [status]          pending, published, removed or all
//   node scripts/review.mjs show texts <id>              read it
//   node scripts/review.mjs approve texts <id>           publish it for everybody
//   node scripts/review.mjs remove books <id>            take it down for good
//   node scripts/review.mjs remove covers <id>           a cover, so that the app draws a new one
//
// --app <name> picks another app than italiano.

const args = process.argv.slice(2);
const appAt = args.indexOf('--app');
const APP = appAt >= 0 ? args.splice(appAt, 2)[1] : 'italiano';
const [cmd = 'pending', kind, idOrStatus] = args;
const BASE = (process.env.WORKER_URL || '').replace(/\/$/, '');
const TOKEN = process.env.ADMIN_TOKEN || '';

if (!BASE || !TOKEN) {
  console.error('Set WORKER_URL and ADMIN_TOKEN first (see the top of this file).');
  process.exit(1);
}

async function call(path, method = 'GET') {
  const res = await fetch(`${BASE}/admin/${APP}${path}`, { method, headers: { Authorization: `Bearer ${TOKEN}` } });
  if (res.status === 404) throw new Error('not found (or a wrong ADMIN_TOKEN)');
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return res;
}

function row(i) {
  const flags = [i.reports ? `${i.reports} report(s)` : '', i.hiddenBy ? `hidden by ${i.hiddenBy}` : ''].filter(Boolean).join(', ');
  return `  ${i.id.padEnd(28)} ${String(i.status).padEnd(9)} level ${i.level ?? '-'}  ${i.createdAt.slice(0, 16).replace('T', ' ')}  ${i.title}${flags ? `  [${flags}]` : ''}`;
}

async function list(k, status) {
  const { items } = await (await call(`/${k}?status=${status}`)).json();
  console.log(`${k} (${status}): ${items.length}`);
  for (const i of items) console.log(row(i));
}

function printText(t, indent = '') {
  console.log(`${indent}${t.title}${t.sv ? ` — ${t.sv}` : ''}${t.level ? ` (level ${t.level})` : ''}`);
  for (const s of t.sentences || []) console.log(`${indent}  ${s.it}\n${indent}    ${s.sv}`);
}

async function show(k, id) {
  const res = await call(`/${k}/${encodeURIComponent(id)}`);
  console.log(`status: ${res.headers.get('X-Status') || '?'}\n`);
  const type = res.headers.get('Content-Type') || '';
  if (!type.includes('json')) return console.log(`(${type}, ${(await res.arrayBuffer()).byteLength} bytes)`);
  const body = await res.json().catch(() => null);
  if (!body) return console.log('(empty: removed)');
  if (k === 'books') {
    console.log(`${body.title}${body.sv ? ` — ${body.sv}` : ''} (level ${body.own?.level})`);
    if (body.own?.topic) console.log(`asked for: ${body.own.topic}\n`);
    for (const c of body.chapters || []) {
      console.log(`Chapter ${c.n}`);
      for (const p of c.pages || []) printText(p, '  ');
    }
  } else {
    printText(body);
  }
}

try {
  if (cmd === 'pending') {
    await list('texts', 'pending');
    await list('books', 'pending');
  } else if (cmd === 'list' && kind) {
    await list(kind, idOrStatus || 'all');
  } else if (cmd === 'show' && kind && idOrStatus) {
    await show(kind, idOrStatus);
  } else if ((cmd === 'approve' || cmd === 'remove') && kind && idOrStatus) {
    const res = await call(`/${kind}/${encodeURIComponent(idOrStatus)}/${cmd}`, 'POST');
    console.log(await res.json());
  } else {
    console.error('Usage: node scripts/review.mjs [pending | list <kind> [status] | show <kind> <id> | approve <kind> <id> | remove <kind> <id>] [--app <name>]');
    process.exit(1);
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
