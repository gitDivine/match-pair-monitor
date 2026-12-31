#!/usr/bin/env node
/**
 * Proves the "throttling flags missing" warning reaches a client.
 *
 * Starts a Chrome *without* the anti-throttle switches, attaches the server to it
 * (CDP mode), connects a dashboard socket and asserts the connect snapshot carries
 * a throttle note. Then repeats the read of Browser.getBrowserCommandLine against
 * a Chrome that has the switches to show the note stays away.
 *
 *   node scripts/flags-note.js
 */
'use strict';

const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const CHROME = process.env.MPM_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 3124;
const CDP = 'http://127.0.0.1:9344';
const PROFILE = path.join(os.tmpdir(), 'mpm-flags-note-profile');
const FLAGS = ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'];
const FEATURES = ['AutomaticTabDiscarding', 'CalculateNativeWinOcclusion'];

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function chrome(withFlags) {
  try {
    fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch {
    /* a chrome that is still shutting down holds the dir; the next launch reuses it */
  }
  const proc = spawn(CHROME, [`--remote-debugging-port=${new URL(CDP).port}`, `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check', ...(withFlags ? [...FLAGS, `--disable-features=${FEATURES.join(',')}`] : []), 'about:blank'], {
    stdio: 'ignore',
    detached: false
  });
  return proc;
}

function getCommandLine() {
  return new Promise((resolve) => {
    const req = require('http').get(`${CDP}/json/version`, { timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (c) => {
        body += c;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body).webSocketDebuggerUrl || null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

/** Ask the *server* for its connect snapshot and return payload.browser. */
async function browserFromServer(expectNote = true) {
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, CDP_URL: CDP, PORT: String(PORT), MPM_PROFILE: PROFILE },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logs = [];
  server.stdout.on('data', (d) => logs.push(String(d)));
  server.stderr.on('data', (d) => logs.push(String(d)));
  await sleep(3500);
  const info = await new Promise((resolve) => {
    let info = null;
    let frames = 0;
    let ws = null;
    const open = () => {
      ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
      ws.on('message', (raw) => {
        frames += 1;
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (msg.type === 'state' && msg.payload && msg.payload.browser) {
          info = msg.payload.browser;
          if (!expectNote) return done(info); // nothing to wait for
        }
        // The flag check is async, so the connect snapshot can carry a null note
        // and the note arrives in the following 'browser' frame. Accept either.
        if (msg.type === 'browser' && msg.payload && msg.payload.throttleNote) done({ ...info, ...msg.payload });
      });
      ws.on('error', (err) => {
        if (err.code === 'ECONNREFUSED' && attempts < 3) {
          attempts += 1;
          setTimeout(open, 1200);
          return;
        }
        logs.push(`[test] ws error ${err.message}`);
        done(info);
      });
    };
    let attempts = 0;
    const done = (value) => {
      clearTimeout(timer);
      if (ws) ws.terminate();
      resolve(value);
    };
    const timer = setTimeout(() => {
      logs.push(`[test] no throttle note after ${frames} frames`);
      done(info);
    }, 9000);
    open();
  });
  server.kill();
  await sleep(600);
  return { info, logs: logs.join('') };
}

(async () => {
  let proc = chrome(false);
  try {
    let wsUrl = null;
    for (let i = 0; i < 20 && !wsUrl; i += 1) {
      await sleep(400);
      wsUrl = await getCommandLine();
    }
    check('test chrome came up without the switches', Boolean(wsUrl));

    const bare = await browserFromServer();
    check('server attached over CDP, not by launching its own profile', bare.info && bare.info.mode === 'cdp', bare.info && bare.info.mode);
    if (!bare.info) console.log('--- server log ---\n' + bare.logs.slice(-1500));
    check('connect snapshot carries a throttle note', Boolean(bare.info && bare.info.throttleNote), bare.info && bare.info.throttleNote);
    check(
      'the note names the missing switches, not just "something is missing"',
      Boolean(bare.info && [...FLAGS, ...FEATURES].every((f) => String(bare.info.throttleNote).includes(f))),
      bare.info && bare.info.throttleNote
    );
    check(
      'both feature names share one --disable-features switch, since Chrome keeps only the last',
      Boolean(bare.info && String(bare.info.throttleNote).includes(`--disable-features=${FEATURES.join(',')}`)),
      bare.info && bare.info.throttleNote
    );
  } finally {
    proc.kill();
    await sleep(800);
  }

  proc = chrome(true);
  try {
    let wsUrl = null;
    for (let i = 0; i < 20 && !wsUrl; i += 1) {
      await sleep(400);
      wsUrl = await getCommandLine();
    }
    const withFlags = await browserFromServer(false);
    check('a chrome started with the switches reports no note', Boolean(withFlags.info && !withFlags.info.throttleNote), withFlags.info && withFlags.info.throttleNote);
  } finally {
    proc.kill();
    await sleep(800);
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      /* held by a dying chrome */
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(`  FAILED: ${f.name}`);
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
