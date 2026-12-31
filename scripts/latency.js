'use strict';

/**
 * Detection latency probe.
 *
 * Measures how fast a digit change in the Watch Zone turns into a click on the
 * Click Zone, with the watched tab in front and again with it hidden behind
 * another tab (the case Chrome throttles). The probe page is self-timing: it
 * records when its own number changed and when the click landed, so the number
 * reported is the monitor's chain (detect -> fire) and nothing else.
 *
 *   node scripts/latency.js
 *
 * Runs its own Chrome (9334) and app server (3101), so a hand-run dashboard
 * cannot interfere.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const { chromium } = require('playwright');

const APP = 'http://127.0.0.1:3101';
const SITE = 'http://127.0.0.1:3102/';
const CDP = 'http://127.0.0.1:9334';
const CDP2 = 'http://127.0.0.1:9335';
const PROFILE = path.join(os.homedir(), '.mpm-lat-profile');
const PROFILE2 = path.join(os.homedir(), '.mpm-lat-profile2');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BUDGET_MS = 500;

// Mirrors the anti-throttle set the README ships, so these numbers are the ones
// the app runs with.
const FLAGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion,AutomaticTabDiscarding',
  'about:blank'
];

const PAGE = `<!doctype html><meta charset="utf-8"><title>lat</title>
<style>
 body{margin:0;padding:26px;font:600 15px system-ui;background:#0d1117;color:#e6edf3}
 #h{display:inline-block;min-width:90px;padding:10px;font:700 44px ui-monospace;background:#1f2937;border-radius:8px;text-align:center}
 #b1{margin-top:34px;padding:30px 44px;font:700 20px system-ui;border:2px solid #334155;border-radius:10px;background:#111827;color:#e6edf3}
</style>
<div id="h">0</div>
<div><button id="b1">BET</button></div>
<script>
  window.bumpAt = 0;
  window.clickedAt = 0;
  window.docId = Math.random();
  window.ev = [];
  for (const t of ['mousedown', 'mouseup', 'click']) {
    document.addEventListener(t, (e) => window.ev.push(t + ':' + Math.round(e.clientX) + ',' + Math.round(e.clientY) + ':' + (e.target.id || e.target.tagName)), true);
  }
  window.raf = 0;
  window.tick = 0;
  const spin = () => { window.raf += 1; requestAnimationFrame(spin); };
  requestAnimationFrame(spin);
  setInterval(() => { window.tick += 1; }, 50);
  window.bump = () => { window.bumpAt = Date.now(); h.textContent = Number(h.textContent) + 1; };
  b1.addEventListener('click', () => { window.clickedAt = Date.now(); });
</script>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function reclaim() {
  if (process.platform !== 'win32') return;
  const ps = [
    '-NoProfile -Command "',
    'foreach ($p in 3101,9334,9335) {',
    '  Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue |',
    '    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue } }',
    "Get-CimInstance Win32_Process -Filter \\\"Name='chrome.exe'\\\" |",
    "  Where-Object { $_.CommandLine -like '*mpm-lat-profile*' } |",
    '  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"'
  ].join('');
  try {
    execFileSync('powershell.exe', [ps], { stdio: 'ignore' });
  } catch {
    /* best effort */
  }
}

async function api(pathname, method = 'GET', body) {
  const res = await fetch(`${APP}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${data?.error || ''}`);
  return data;
}

async function waitStatus(pairId, want, ms = 8000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const pair = (await api('/api/state')).pairs.find((p) => p.id === pairId);
    if (pair && pair.status === want) return pair;
    await sleep(100);
  }
  throw new Error(`pair never reached ${want}`);
}

/** Trace lines the app wrote at or after `iso` (needs MPM_LAT_DEBUG set). */
function traceSince(iso) {
  const file = process.env.MPM_LAT_DEBUG;
  if (!file) return [];
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line && line.slice(0, 24) >= iso)
      .slice(0, 30);
  } catch {
    return [];
  }
}

async function drag(page, selector) {
  const box = await page.locator(selector).first().boundingBox();
  await page.mouse.move(box.x + 3, box.y + 3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 3, box.y + box.height - 3, { steps: 6 });
  await page.mouse.up();
  await sleep(400);
}

/** Bump the watched digit and wait for the click the page records itself. */
async function timeBump(page) {
  await page.evaluate(() => {
    window.clickedAt = 0;
    window.bump();
  });
  for (let i = 0; i < 300; i += 1) {
    const [at, clicked] = await page.evaluate(() => [window.bumpAt, window.clickedAt]);
    if (clicked) return clicked - at;
    await sleep(10);
  }
  return -1;
}

(async () => {
  reclaim();
  // Serve the probe page on a real URL: a blank or data URL would be replaced
  // by the app's own navigation when the watch starts.
  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(PAGE);
  });
  await new Promise((r) => site.listen(3102, '127.0.0.1', r));
  fs.mkdirSync(PROFILE, { recursive: true });
  fs.mkdirSync(PROFILE2, { recursive: true });
  const launch = (port, profile) => {
    const proc = spawn(CHROME, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, ...FLAGS], {
      detached: true,
      stdio: 'ignore'
    });
    proc.unref();
    return proc;
  };
  // The watched page gets a Chrome of its own with nothing else in it: a lone
  // tab in its window never counts as hidden, which is the point of the test.
  launch(9334, PROFILE);
  launch(9335, PROFILE2);
  for (const url of [CDP, CDP2]) {
    for (let i = 0; i < 60; i += 1) {
      try {
        const list = await (await fetch(`${url}/json/list`, { signal: AbortSignal.timeout(1500) })).json();
        if (list.length) break;
      } catch {
        /* not up yet */
      }
      await sleep(250);
    }
  }
  const app = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    stdio: 'ignore',
    env: { ...process.env, CDP_URL: CDP, PORT: '3101' }
  });
  for (let i = 0; i < 80; i += 1) {
    try {
      await api('/api/state');
      break;
    } catch {
      await sleep(250);
    }
  }

  for (const stale of (await api('/api/state')).pairs) await api(`/api/pairs/${stale.id}/delete`, 'POST').catch(() => {});
  const browser = await chromium.connectOverCDP(CDP, { timeout: 20000 });
  const ctx = browser.contexts()[0];
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(SITE, { waitUntil: 'domcontentloaded' });
  // Second Chrome, second window: bringing this one up is what pushes the
  // watched window behind, exactly like a user switching to another browser.
  const browser2 = await chromium.connectOverCDP(CDP2, { timeout: 20000 });
  const ctx2 = browser2.contexts()[0];
  const other = ctx2.pages()[0] || (await ctx2.newPage());
  await other.goto(`${SITE}?other`, { waitUntil: 'domcontentloaded' });

  let pair = null;
  let failed = 0;
  try {
    pair = (await api('/api/pairs', 'POST', { label: 'latency' })).pair;
    const url = page.url();
    await api(`/api/pairs/${pair.id}/patch`, 'PATCH', { sourceUrl: url, targetUrl: url, delayMs: 250 });
    const { tabs } = await api('/api/tabs');
    const tab = tabs.find((t) => t.url === url);
    await api(`/api/pairs/${pair.id}/attach`, 'POST', { role: 'source', tabId: tab.tabId });
    await api(`/api/pairs/${pair.id}/attach`, 'POST', { role: 'target', tabId: tab.tabId });

    await page.bringToFront();
    // The pick route only answers once a rectangle lands, so it has to be in
    // flight while the drag runs.
    const watchPick = api(`/api/pairs/${pair.id}/pick`, 'POST', { which: 'watch' });
    await sleep(600);
    await drag(page, '#h');
    await watchPick;
    const clickPick = api(`/api/pairs/${pair.id}/pick`, 'POST', { which: 'click1' });
    await sleep(600);
    await drag(page, '#b1');
    await clickPick;

    const arm = async () => {
      await api(`/api/pairs/${pair.id}/patch`, 'PATCH', { armed: true, power: 'ON' });
      await waitStatus(pair.id, 'ARMED');
      await sleep(600);
    };

    const sample = async (label, { scored = true } = {}) => {
      const t0 = new Date().toISOString();
      const pinfo = (await api('/api/state')).pairs.find((p) => p.id === pair.id);
      const before = pinfo?.lastDetected || null;
      const docBefore = await page.evaluate(() => window.docId).catch(() => 'gone');
      await page.evaluate(() => {
        window.ev.length = 0;
      }).catch(() => {});
      const ms = await timeBump(page);
      const ok = ms >= 0 && ms < BUDGET_MS;
      if (!ok && scored) {
        failed += 1;
        const now = (await api('/api/state')).pairs.find((p) => p.id === pair.id);
        const rt = await page
          .evaluate((id) => {
            const r = window.__mpm?.pairs?.get(id);
            return r ? { tokens: r.tokens, status: r.status, fired: r.firing, attached: true } : { attached: false };
          }, pair.id)
          .catch((e) => ({ err: e.message.split('\n')[0] }));
        const now2 = await page.evaluate(() => ({ docId: window.docId, ready: document.readyState, ev: window.ev })).catch(() => ({}));
        console.log(
          `   diag: status ${now?.status}, lastDetected ${before === now?.lastDetected ? 'unchanged' : 'moved'}, doc ${docBefore === now2.docId ? 'same' : 'RELOADED'} (${now2.ready}), page ${JSON.stringify(rt)}`
        );
        console.log(`   mouse events seen by page: ${JSON.stringify(now2.ev)}`);
        for (const e of (now?.log || []).slice(-3)) console.log(`   log ${e.kind}: ${e.message}`);
        for (const line of traceSince(t0)) console.log(`   trace ${line}`);
      }
      console.log(`${scored ? (ok ? 'PASS' : 'FAIL') : 'WARM'}  ${label}: ${ms < 0 ? 'no click' : `${Math.round(ms)}ms`}  [budget ${BUDGET_MS}ms] @${t0}`);
      const settled = await waitStatus(pair.id, 'IDLE', 4000).catch(() => null);
      if (!settled) console.log('   pair never came back to IDLE');
      return ms;
    };

    // How fast does the renderer answer at all right now? A stalled task queue
    // looks identical to a slow monitor from the outside.
    const rtt = [];
    const ping = setInterval(async () => {
      const t = Date.now();
      await page.evaluate(() => 1).catch(() => {});
      rtt.push(Date.now() - t);
    }, 100);

    await arm();
    // First fire after injection pays for the cold renderer and the first CDP
    // round trip, so it is reported but not scored.
    await sample('warm-up', { scored: false });
    await arm();
    await sample('watched tab in front');
    await arm();
    await sample('watched tab in front (2)');

    // The real case: the watched tab is not the one on screen.
    await other.bringToFront();
    await sleep(1500);
    const raw = await page.evaluate(() => {
      window.clickedAt = 0;
      return [window.raf];
    });
    await page.mouse.click(90, 177);
    await sleep(700);
    const rawHit = await page.evaluate(() => Boolean(window.clickedAt));
    console.log(`   raw harness click right after the switch: ${rawHit ? 'registered' : 'SWALLOWED'} (frame counter ${raw[0]})`);
    // Same dispatch shape the executor uses, from the harness connection.
    await page.evaluate(() => {
      window.ev.length = 0;
    });
    await page.mouse.move(90, 177);
    await page.mouse.down();
    await sleep(10);
    await page.mouse.up();
    await sleep(300);
    const seqEv = await page.evaluate(() => window.ev.slice());
    console.log(`   move+down+up shape right after the switch: ${JSON.stringify(seqEv)}`);
    const probeA = await page.evaluate(() => ({ raf: window.raf, tick: window.tick }));
    const hidden = [];
    for (let i = 0; i < 5; i += 1) {
      await arm();
      hidden.push(await sample(`watched tab hidden (${i + 1})`));
    }
    clearInterval(ping);
    const probeB = await page.evaluate(() => ({ raf: window.raf, tick: window.tick, hidden: document.hidden, vis: document.visibilityState }));
    console.log(`   page seen as ${probeB.vis} (document.hidden=${probeB.hidden}); frames ${probeB.raf - probeA.raf}, 50ms ticks ${probeB.tick - probeA.tick}`);
    rtt.sort((a, b) => a - b);
    console.log(`   renderer round trip while hidden: median ${rtt[Math.floor(rtt.length / 2)]}ms, worst ${rtt[rtt.length - 1]}ms of ${rtt.length}`);

    const idleBefore = await page.evaluate(() => window.clickedAt);
    await sleep(2500);
    const idleAfter = await page.evaluate(() => window.clickedAt);
    const quiet = idleAfter === idleBefore;
    if (!quiet) failed += 1;
    console.log(`${quiet ? 'PASS' : 'FAIL'}  no false click while hidden and quiet`);

    const good = hidden.filter((ms) => ms >= 0);
    console.log(`\nhidden worst ${Math.round(good.length ? Math.max(...good) : -1)}ms, ${good.length}/${hidden.length} samples clicked`);
  } finally {
    if (pair) await api(`/api/pairs/${pair.id}/delete`, 'POST').catch(() => {});
    await browser.close().catch(() => {});
    await browser2.close().catch(() => {});
    site.close();
    try {
      execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* already gone */
    }
    reclaim();
  }

  console.log(failed ? `\n${failed} failure(s)` : '\nall latency checks passed');
  process.exit(failed ? 1 : 0);
})();
