#!/usr/bin/env node
// End-to-end test: start the MCP server like a client would (stdio JSON-RPC), then launch,
// query, drive, photograph and close a game through it.
//
//   node test/selftest.js                                   the Python demo game (needs python + tkinter)
//   node test/selftest.js path/to/game.json [--write "cmd"]  any game: adds one write command of your choice
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const config = path.resolve(process.argv[2] || path.join(__dirname, '..', 'examples', 'python-demo', 'game.json'));
const isDemo = !process.argv[2];
const prefix = JSON.parse(fs.readFileSync(config, 'utf8').replace(/^﻿/, '')).prefix || 'game';
const server = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'game-loop-mcp.js'), config], { stdio: ['pipe', 'pipe', 'inherit'] });

let nextId = 1;
const pending = new Map();
let buf = '';
server.stdout.setEncoding('utf8');
server.stdout.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
  }
});
const rpc = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const tool = async (name, args) => {
  const r = await rpc('tools/call', { name: `${prefix}_${name}`, arguments: args || {} });
  const content = r.result ? r.result.content : [{ type: 'text', text: JSON.stringify(r.error) }];
  return { text: content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), image: content.find((c) => c.type === 'image'), error: r.result && r.result.isError };
};

let failures = 0;
const check = (label, ok, detail) => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `\n      ${String(detail).split('\n').join('\n      ')}` : ''}`);
};

(async () => {
  const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '1' } });
  check('initialize', init.result && init.result.serverInfo, init.result && init.result.serverInfo.name);
  const list = await rpc('tools/list', {});
  const names = list.result.tools.map((t) => t.name);
  check('tools/list has 7 tools', names.length === 7, names.join(', '));

  let r = await tool('status');
  check('status before launch: nothing answers', /no listener/.test(r.text), r.text);

  r = await tool('launch');
  check('launch', /listener answers/.test(r.text), r.text);
  if (!/listener answers/.test(r.text)) return done();

  r = await tool('launch');
  check('second launch is refused', /^REFUSED/.test(r.text), r.text.split('\n')[0]);

  r = await tool('exec', { commands: ['ping', 'help'] });
  check('exec ping + help', /pong/.test(r.text) && /arm/.test(r.text), r.text.split('\n').slice(0, 3).join('\n'));
  const pingLine = r.text.split('\n')[1] || '';
  // Single-number keys must use "." for decimals (a comma is fine in tuples such as pos=300,160).
  check('ping numbers are culture-invariant (no "time=1,5")', !/\b(time|fps|timeScale|uptime|frame)=[^ ]*,/.test(pingLine), pingLine);
  for (let i = 3; i < process.argv.length; i++) {
    if (process.argv[i] !== '--read') continue;
    r = await tool('exec', { commands: [process.argv[i + 1]] });
    check(`read command: ${process.argv[i + 1]}`, !/error:/.test(r.text), r.text);
  }

  if (isDemo) {
    r = await tool('exec', { commands: 'move 40 0' });
    check('write command refused before "arm write"', /arm write/.test(r.text), r.text);
    r = await tool('exec', { commands: ['arm write', 'move 40 -20', 'color #3aa0ff', 'pos'] });
    check('arm write, then move + color', /340 140\s*$/.test(r.text), r.text.split('\n').slice(-2).join(' | '));
    r = await tool('wait', { match: 'pos=340,140', seconds: 5 });
    check('wait for a state in ping', /pos=340,140/.test(r.text), r.text);
  } else {
    const w = process.argv.indexOf('--write');
    if (w > 0) {
      r = await tool('exec', { commands: ['arm write', process.argv[w + 1]] });
      check(`write command: ${process.argv[w + 1]}`, !/error:/.test(r.text), r.text);
    }
  }

  r = await tool('screenshot', { maxWidth: 640 });
  check('screenshot returns an image', r.image && r.image.data.length > 1000, r.text);

  r = await tool('log', { lines: 5 });
  check('log tail', r.text.length > 0, r.text);

  r = await tool('close');
  check('close (no force-kill)', /exited after/.test(r.text), r.text);

  r = await tool('status');
  check('status after close: nothing answers', /no listener/.test(r.text), r.text);
  done();
})().catch((e) => { console.error(e); failures++; done(); });

function done() {
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  server.kill();
  process.exit(failures ? 1 : 0);
}
