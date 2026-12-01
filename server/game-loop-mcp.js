#!/usr/bin/env node
//
// game-loop-mcp: an MCP server that lets an AI agent run YOUR game and look at it.
//
// Two halves. Inside the game, a small listener (listeners/unity, listeners/python, or your own,
// see PROTOCOL.md) runs text commands on the game's main thread. It exists only in development
// builds and only listens when the process was started with GAME_RPC=1. This file is the outside
// half: it launches the game with that environment, carries command lines to it over a localhost
// socket, photographs it, tails its log and closes it politely.
//
// Zero dependencies: MCP over stdio is newline-delimited JSON-RPC.
//
//   node game-loop-mcp.js <path/to/game.json>        (or GAME_LOOP_CONFIG=<path>)
//
// Rules this encodes (each one is a refusal, not a note):
//   * One instance at a time: launch refuses while the game already answers or runs.
//   * Never force-kill: close asks the window to close (WM_CLOSE / SIGTERM) and waits.
//   * Arming lives in the launched process's environment only; no flag files to leave behind.
'use strict';

const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const VERSION = '1.0.0';
const IS_WIN = process.platform === 'win32';

// ---------------------------------------------------------------- config
function loadConfig() {
  const file = process.argv[2] || process.env.GAME_LOOP_CONFIG;
  if (!file) throw new Error('no config: pass the path to game.json as the first argument or in GAME_LOOP_CONFIG');
  const dir = path.dirname(path.resolve(file));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const expand = (s) => s && String(s)
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, v) => process.env[v] || '')
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, v) => process.env[v] || '')
    .replace(/^~(?=$|[\\/])/, os.homedir());
  const abs = (s) => (s ? path.resolve(dir, expand(s)) : null);
  const cfg = {
    prefix: raw.prefix || 'game',
    title: raw.title || raw.prefix || 'the game',
    exe: raw.exe ? (/[\\/]/.test(raw.exe) ? abs(raw.exe) : raw.exe) : null,   // bare names go through PATH
    args: (raw.args || []).map(expand),
    cwd: abs(raw.cwd || '.'),
    env: Object.fromEntries(Object.entries(raw.env || {}).map(([k, v]) => [k, expand(v)])),
    host: raw.host || '127.0.0.1',
    port: Number(raw.port || 47817),
    processName: raw.processName || null,          // e.g. "MyGame" -> refuse launch while MyGame.exe runs
    log: abs(raw.log),
    launchTimeoutSeconds: Number(raw.launchTimeoutSeconds || 90),
    commandTimeoutMs: Number(raw.commandTimeoutMs || 15000),
  };
  return cfg;
}

let CFG;
const P = (s) => `${CFG.prefix}_${s}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the wire
// One command per line. The listener answers with its output, then a line holding only ".".
// An output line that starts with "." is sent with one extra "." in front (dot-stuffing).
function exec(commands, timeoutMs = CFG.commandTimeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: CFG.host, port: CFG.port });
    let buf = '';
    let idx = 0;
    let done = false;
    const replies = [];
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err); else resolve(replies);
    };
    let timer = setTimeout(() => finish(new Error(
      `no answer to "${commands[idx]}" within ${timeoutMs} ms (loading, paused, or a modal dialog blocks the frame loop?)`)), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(commands[idx] + '\n'));
    sock.on('error', (e) => finish(new Error(
      `cannot reach ${CFG.title} on ${CFG.host}:${CFG.port} (${e.code || e.message}). The listener runs only in a development ` +
      `build started with GAME_RPC=1; ${P('launch')} does both.`)));
    sock.on('data', (chunk) => {
      buf += chunk;
      for (;;) {
        const lines = [];
        let pos = 0;
        let complete = false;
        for (;;) {
          const nl = buf.indexOf('\n', pos);
          if (nl < 0) break;
          const line = buf.slice(pos, nl).replace(/\r$/, '');
          pos = nl + 1;
          if (line === '.') { complete = true; break; }
          lines.push(line.startsWith('..') ? line.slice(1) : line);
        }
        if (!complete) break;
        buf = buf.slice(pos);
        replies.push({ cmd: commands[idx], out: lines.join('\n') });
        if (++idx >= commands.length) { finish(null); return; }
        clearTimeout(timer);
        timer = setTimeout(() => finish(new Error(`no answer to "${commands[idx]}" within ${timeoutMs} ms`)), timeoutMs);
        sock.write(commands[idx] + '\n');
      }
    });
    sock.on('close', () => finish(idx >= commands.length ? null : new Error('connection closed before every command was answered')));
  });
}

async function ping(timeoutMs = 2000) {
  try { return (await exec(['ping'], timeoutMs))[0].out.trim(); } catch { return null; }
}

const pidFromPing = (text) => { const m = /\bpid=(\d+)/.exec(text || ''); return m ? Number(m[1]) : null; };

// ---------------------------------------------------------------- processes
function ps(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
}

function processesByName(name) {
  if (!name) return [];
  try {
    if (IS_WIN) {
      const out = ps(`Get-Process -Name '${name.replace(/'/g, "''").replace(/\.exe$/i, '')}' -ErrorAction SilentlyContinue | ` +
        "ForEach-Object { \"$($_.Id)|$($_.MainWindowTitle)\" }");
      return out.split(/\r?\n/).filter(Boolean).map((l) => { const [pid, title] = l.split('|'); return { pid: Number(pid), title }; });
    }
    const out = execFileSync('pgrep', ['-x', name], { encoding: 'utf8' });
    return out.split(/\n/).filter(Boolean).map((pid) => ({ pid: Number(pid), title: '' }));
  } catch { return []; }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

let launchedPid = null;

async function resolvePid(explicit) {
  if (explicit) return Number(explicit);
  const fromPing = pidFromPing(await ping());
  if (fromPing) return fromPing;
  if (launchedPid && isAlive(launchedPid)) return launchedPid;
  const byName = processesByName(CFG.processName);
  if (byName.length === 1) return byName[0].pid;
  if (byName.length > 1) throw new Error(`${byName.length} ${CFG.processName} processes run (${byName.map((p) => p.pid).join(', ')}): pass pid`);
  throw new Error(`${CFG.title} is not running (${P('launch')} starts it)`);
}

function readLog(lines, filter) {
  if (!CFG.log) return '(no "log" set in the config)';
  if (!fs.existsSync(CFG.log)) return `(no log yet at ${CFG.log})`;
  let all = fs.readFileSync(CFG.log, 'utf8').split(/\r?\n/);
  if (filter) { const re = new RegExp(filter, 'i'); all = all.filter((l) => re.test(l)); }
  return all.slice(-lines).join('\n') || '(nothing matched)';
}

// ---------------------------------------------------------------- tools
function tools() {
  return [
    {
      name: P('status'),
      description: `Whether ${CFG.title} is running and whether its in-game listener answers (the ping line: scene, pid, fps...). Call first: an instance someone else started is theirs.`,
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: P('launch'),
      description: `Start ${CFG.title} with GAME_RPC=1 and GAME_RPC_PORT=${CFG.port} so its development-build listener comes up, and wait until it answers ping. Refuses while an instance already runs.`,
      inputSchema: {
        type: 'object',
        properties: {
          args: { type: 'array', items: { type: 'string' }, description: 'extra command-line arguments, after the configured ones' },
          env: { type: 'object', description: 'extra environment variables for this launch only (e.g. a test account, a level to load)' },
          waitSeconds: { type: 'number', description: `how long to wait for the listener (default ${CFG.launchTimeoutSeconds})` },
        },
      },
    },
    {
      name: P('exec'),
      description: `Run commands inside ${CFG.title} on its main thread and return what each printed. "help" lists them. Commands that change the game need "arm write" first.`,
      inputSchema: {
        type: 'object',
        properties: {
          commands: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'one command, an array, or newline-separated lines' },
          timeoutMs: { type: 'number', description: `per command (default ${CFG.commandTimeoutMs})` },
        },
        required: ['commands'],
      },
    },
    {
      name: P('wait'),
      description: 'Run a command (default "ping") every interval until its output matches a regular expression, e.g. match "scene=Level1" after loading a level.',
      inputSchema: {
        type: 'object',
        properties: {
          match: { type: 'string', description: 'regular expression the output must match' },
          command: { type: 'string', description: 'command to poll (default "ping")' },
          seconds: { type: 'number', description: 'give up after this long (default 60)' },
          intervalMs: { type: 'number', description: 'poll interval (default 1000)' },
        },
        required: ['match'],
      },
    },
    {
      name: P('screenshot'),
      description: `Photograph ${CFG.title} and return the image. Uses the game's own "shot" command when the listener has one (works covered or off-screen), else captures its window (Windows only).`,
      inputSchema: {
        type: 'object',
        properties: {
          out: { type: 'string', description: 'PNG path to keep (default: a temp file)' },
          maxWidth: { type: 'number', description: 'downscale wider images to this width (default 1280; 0 = full size)' },
          pid: { type: 'number' },
        },
      },
    },
    {
      name: P('log'),
      description: `Tail ${CFG.title}'s log file${CFG.log ? ` (${CFG.log})` : ''}, optionally only lines matching a regular expression.`,
      inputSchema: { type: 'object', properties: { lines: { type: 'number' }, filter: { type: 'string' } } },
    },
    {
      name: P('close'),
      description: `Ask ${CFG.title} to close (window close / SIGTERM) and wait. Never force-kills: a game that ignores it is left running and reported.`,
      inputSchema: { type: 'object', properties: { pid: { type: 'number' }, seconds: { type: 'number' } } },
    },
  ];
}

async function callTool(name, args) {
  args = args || {};
  const text = (t) => [{ type: 'text', text: String(t) }];

  if (name === P('status')) {
    const answer = await ping();
    const byName = processesByName(CFG.processName);
    const rows = [];
    rows.push(answer ? `listener on ${CFG.host}:${CFG.port} answers: ${answer}` : `no listener on ${CFG.host}:${CFG.port}`);
    if (CFG.processName) rows.push(byName.length ? `${CFG.processName} processes: ${byName.map((p) => `${p.pid} "${p.title}"`).join(', ')}` : `no ${CFG.processName} process`);
    if (launchedPid) rows.push(`launched by this server: pid ${launchedPid} (${isAlive(launchedPid) ? 'running' : 'exited'})`);
    return text(rows.join('\n'));
  }

  if (name === P('launch')) {
    const answer = await ping();
    const byName = processesByName(CFG.processName);
    if (answer || byName.length) {
      return text(`REFUSED: ${CFG.title} is already running (${answer ? `listener: ${answer}` : byName.map((p) => `pid ${p.pid}`).join(', ')}). ` +
        `It may be someone else's. Use it (${P('status')}), or close it first; never kill it.`);
    }
    if (!CFG.exe) return text('FAILED: no "exe" in the config.');
    if (/[\\/]/.test(CFG.exe) && !fs.existsSync(CFG.exe)) return text(`FAILED: ${CFG.exe} does not exist. Build a development build there first.`);
    const env = { ...process.env, ...CFG.env, ...(args.env || {}), GAME_RPC: '1', GAME_RPC_PORT: String(CFG.port) };
    const child = spawn(CFG.exe, [...CFG.args, ...(args.args || [])], { cwd: CFG.cwd, env, detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {});
    child.unref();
    launchedPid = child.pid;
    const deadline = Date.now() + (args.waitSeconds || CFG.launchTimeoutSeconds) * 1000;
    while (Date.now() < deadline) {
      await sleep(1000);
      if (!isAlive(launchedPid)) return text(`pid ${launchedPid} exited before its listener came up.\n${readLog(20)}`);
      const up = await ping();
      if (up) return text(`launched pid ${launchedPid}; listener answers: ${up}`);
    }
    return text(`launched pid ${launchedPid}, but nothing answered on ${CFG.host}:${CFG.port} within ${args.waitSeconds || CFG.launchTimeoutSeconds}s. ` +
      `Is it a development build with the listener? (${P('log')})`);
  }

  if (name === P('exec')) {
    let cmds = args.commands;
    if (typeof cmds === 'string') cmds = cmds.split(/\r?\n/);
    cmds = cmds.map((s) => String(s).trim()).filter((s) => s && !s.startsWith('#'));
    if (!cmds.length) return text('no commands');
    const replies = await exec(cmds, args.timeoutMs || CFG.commandTimeoutMs);
    return text(replies.map((r) => `> ${r.cmd}\n${r.out}`).join('\n\n'));
  }

  if (name === P('wait')) {
    const re = new RegExp(args.match);
    const cmd = args.command || 'ping';
    const deadline = Date.now() + (args.seconds || 60) * 1000;
    let last = '';
    while (Date.now() < deadline) {
      try { last = (await exec([cmd], 5000))[0].out; if (re.test(last)) return text(last); } catch (e) { last = e.message; }
      await sleep(args.intervalMs || 1000);
    }
    return text(`timed out after ${args.seconds || 60}s; last output of "${cmd}":\n${last}`);
  }

  if (name === P('screenshot')) {
    const maxWidth = args.maxWidth === undefined ? 1280 : Number(args.maxWidth);
    const out = path.resolve(args.out || path.join(os.tmpdir(), `${CFG.prefix}-${Date.now()}.png`));
    let how = null;
    try {
      const r = (await exec([`shot ${out} ${maxWidth}`], 20000))[0].out;
      if (/^saved\b/m.test(r) && fs.existsSync(out)) how = 'the game\'s own shot command';
    } catch { /* no listener or no shot verb: fall back to the window */ }
    if (!how) {
      if (!IS_WIN) return text('The listener has no working "shot" command and window capture is Windows-only here. Add "shot" to the listener (see PROTOCOL.md).');
      const pid = await resolvePid(args.pid);
      ps(`& '${path.join(__dirname, 'grab-window.ps1')}' -ProcessId ${pid} -Out '${out.replace(/'/g, "''")}' -MaxWidth ${maxWidth}`);
      how = `the window of pid ${pid}`;
    }
    const data = fs.readFileSync(out).toString('base64');
    return [{ type: 'image', data, mimeType: 'image/png' }, { type: 'text', text: `saved ${out} (from ${how})` }];
  }

  if (name === P('log')) return text(readLog(args.lines || 60, args.filter));

  if (name === P('close')) {
    const pid = await resolvePid(args.pid);
    const wait = (args.seconds || 20);
    if (IS_WIN) ps(`$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $null = $p.CloseMainWindow() }`);
    else { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
    for (let i = 0; i < wait; i++) {
      await sleep(1000);
      if (!isAlive(pid)) { if (pid === launchedPid) launchedPid = null; return text(`pid ${pid} exited after ${i + 1}s.`); }
    }
    return text(`pid ${pid} did not exit within ${wait}s (a quit-confirmation dialog? take a screenshot, or "arm write" + "quit"). Not force-killed.`);
  }

  throw new Error(`unknown tool ${name}`);
}

// ---------------------------------------------------------------- MCP over stdio
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

async function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;            // notifications need no answer
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: `game-loop-mcp (${CFG.prefix})`, version: VERSION } } });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: tools() } });
    if (method === 'tools/call') {
      const content = await callTool(params.name, params.arguments);
      return send({ jsonrpc: '2.0', id, result: { content } });
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  } catch (e) {
    if (method === 'tools/call') return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ERROR: ' + e.message }], isError: true } });
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
  }
}

if (require.main === module) {
  try { CFG = loadConfig(); } catch (e) { process.stderr.write(`game-loop-mcp: ${e.message}\n`); process.exit(2); }
  let inbuf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    inbuf += chunk;
    let nl;
    while ((nl = inbuf.indexOf('\n')) >= 0) {
      const line = inbuf.slice(0, nl).trim();
      inbuf = inbuf.slice(nl + 1);
      if (line) handle(line);
    }
  });
}

module.exports = { loadConfig, setConfig: (c) => { CFG = c; }, callTool, exec };
