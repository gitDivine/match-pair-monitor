'use strict';

/**
 * Live end-to-end run against independent browser tabs.
 *
 * Starts two throwaway match sites, drives the real dashboard API and draws the
 * zones with real mouse drags through CDP, then checks the fingers land on the
 * right target and nowhere else. Nothing is stubbed: the same picker, injection,
 * watcher and executor the UI uses are exercised.
 *
 *   node scripts/e2e-live.js
 *
 * Runs its own Chrome (port 9333, profile .mpm-e2e-profile) and its own app
 * server (port 3100) so a hand-run dashboard on 3000/9222 cannot interfere.
 * Set E2E_STACK=external with APP_URL/CDP_URL to target an existing stack.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');
const fixtures = require('./fixture-site');

const FIXTURES = { alpha: 'http://127.0.0.1:4101', bravo: 'http://127.0.0.1:4102' };
// The harness runs its own Chrome + app server on private ports unless asked to
// use an existing stack. Sharing Chrome with a hand-run app piles tabs up until
// connectOverCDP itself times out, so a private stack is the default.
const OWN_STACK = process.env.E2E_STACK !== 'external';
const APP = process.env.APP_URL || `http://127.0.0.1:${process.env.E2E_PORT || 3100}`;
const CDP = process.env.CDP_URL || `http://127.0.0.1:${process.env.E2E_CDP_PORT || 9333}`;
const PROFILE = path.join(os.homedir(), '.mpm-e2e-profile');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Kill leftovers from an aborted run: our port holders and our Chrome profile. */
function reclaim() {
  if (process.platform !== 'win32') return;
  const ps = [
    "-NoProfile -Command \"",
    "foreach ($p in 3100,9333) {",
    "  Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue |",
    "    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue } }",
    "Get-CimInstance Win32_Process -Filter \\\"Name='chrome.exe'\\\" |",
    "  Where-Object { $_.CommandLine -like '*mpm-e2e-profile*' } |",
    "  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }\""
  ].join('');
  try {
    execFileSync('powershell.exe', [ps], { stdio: 'ignore' });
  } catch {
    /* best effort */
  }
}
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
}

async function api(pathname, method = 'GET', body) {
  const res = await fetch(`${APP}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${data?.error || ''}`);
  return data;
}

const clicks = async (base) => (await fetch(`${base}/clicks`)).json();
const bump = async (base, side) => (await fetch(`${base}/bump?side=${side}`)).json();

async function overlayReady(page) {
  for (let i = 0; i < 60; i += 1) {
    const on = await page.evaluate(() => Boolean(document.getElementById('mpm-picker'))).catch(() => false);
    if (on) return true;
    await sleep(150);
  }
  return false;
}

async function dragZone(page, selector) {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`no box for ${selector}`);
  await page.mouse.move(Math.round(box.x + 3), Math.round(box.y + 3));
  await page.mouse.down();
  await page.mouse.move(Math.round(box.x + 14), Math.round(box.y + 8), { steps: 4 });
  await page.mouse.move(Math.round(box.x + box.width - 3), Math.round(box.y + box.height - 3), { steps: 8 });
  await page.mouse.up();
}

async function pickInto(page, pairId, which, selector) {
  const pending = api(`/api/pairs/${pairId}/pick`, 'POST', { which });
  if (!(await overlayReady(page))) throw new Error('picker overlay never appeared');
  await dragZone(page, selector);
  return pending;
}

async function waitStatus(pairId, want, ms = 10000) {
  const until = Date.now() + ms;
  let last = null;
  while (Date.now() < until) {
    const state = await api('/api/state');
    last = state.pairs.find((p) => p.id === pairId) || null;
    if (!last || last.status === want) return last;
    await sleep(200);
  }
  return last;
}

/** Wait until the pair's mirror reads exactly `want` - '' for a blank box. */
async function waitTargetExactly(pairId, want, ms = 6000) {
  const until = Date.now() + ms;
  let last = null;
  while (Date.now() < until) {
    const state = await api('/api/state');
    const pair = state.pairs.find((p) => p.id === pairId) || null;
    last = pair && pair.lastTargetRead ? pair.lastTargetRead.text : null;
    if (last === want) return last;
    await sleep(200);
  }
  return last;
}


async function waitTarget(pairId, want, ms = 8000) {
  const until = Date.now() + ms;
  let last = null;
  while (Date.now() < until) {
    const state = await api('/api/state');
    const pair = state.pairs.find((p) => p.id === pairId) || null;
    last = (pair && pair.lastTargetRead && pair.lastTargetRead.text) || null;
    if (last && want.test(last)) return last;
    await sleep(200);
  }
  return last;
}

async function makePair(label, sourceUrl, targetUrl) {
  const { pair } = await api('/api/pairs', 'POST', { label });
  await api(`/api/pairs/${pair.id}/patch`, 'PATCH', { sourceUrl, targetUrl, delayMs: 250 });
  return pair;
}

/** Pin the pair to tabs the test already opened, so picks land in known pages. */
async function pin(pairId, role, exactUrl) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const { tabs } = await api('/api/tabs');
    const tab = tabs.find((t) => String(t.url) === exactUrl);
    if (tab) {
      await api(`/api/pairs/${pairId}/attach`, 'POST', { role, tabId: tab.tabId });
      return;
    }
    await sleep(300);
  }
  throw new Error(`no open tab for ${exactUrl}`);
}

// Chrome 159 can stall Playwright's newPage() for seconds; Target.createTarget
// answers immediately, so wait for the auto-attached page instead.
async function openTab(browser, ctx) {
  const before = new Set(ctx.pages());
  try {
    return await Promise.race([
      ctx.newPage(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('newPage stalled')), 4000))
    ]);
  } catch {
    // fall through to the raw command
  }
  const session = await browser.newBrowserCDPSession();
  const { targetId } = await session.send('Target.createTarget', { url: 'about:blank' });
  await session.detach().catch(() => {});
  for (let i = 0; i < 80; i += 1) {
    const fresh = ctx.pages().filter((p) => !before.has(p) && !p.isClosed());
    if (fresh.length) return fresh[fresh.length - 1];
    await sleep(100);
  }
  throw new Error('no tab after Target.createTarget');
}

(async () => {
  const servers = fixtures.start();

  let chromeProc = null;
  let appProc = null;
  let browser = null;

  if (OWN_STACK) {
    reclaim();
    fs.mkdirSync(PROFILE, { recursive: true });
    chromeProc = spawn(
      CHROME,
      [
        '--remote-debugging-port=' + new URL(CDP).port,
        `--user-data-dir=${PROFILE}`,
        '--no-first-run',
        '--no-default-browser-check',
        'about:blank'
      ],
      { detached: true, stdio: 'ignore' }
    );
    chromeProc.unref();
    for (let i = 0; i < 60; i += 1) {
      try {
        await (await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(1500) })).text();
        const list = await (await fetch(`${CDP}/json/list`, { signal: AbortSignal.timeout(1500) })).json();
        if (list.length) break;
      } catch {
        /* not up yet */
      }
      await sleep(250);
    }
    appProc = spawn(process.execPath, ['server.js'], {
      cwd: path.join(__dirname, '..'),
      stdio: 'ignore',
      env: { ...process.env, CDP_URL: CDP, PORT: new URL(APP).port }
    });
    for (let i = 0; i < 80; i += 1) {
      try {
        await api('/api/state');
        break;
      } catch {
        await sleep(250);
      }
    }
  } else {
    await api('/api/state');
  }

  // A reused server may carry pairs from an earlier (aborted) run whose stale
  // zones or pins would otherwise compete with this run's tabs.
  for (const stale of (await api('/api/state')).pairs) {
    await api(`/api/pairs/${stale.id}/delete`, 'POST').catch(() => {});
  }

  browser = null;
  for (let attempt = 0; !browser; attempt += 1) {
    try {
      browser = await chromium.connectOverCDP(CDP, { timeout: 30000 });
    } catch (err) {
      if (attempt >= 2) throw err;
      await sleep(1500);
    }
  }
  const ctx = browser.contexts()[0];
  // Unique query per run: pins must never resolve to a tab a previous run left
  // behind (an old tab can still answer evaluate but hang on any argument).
  const TAG = Date.now().toString(36);
  const URLS = {
    a: `${FIXTURES.alpha}/?run=${TAG}`,
    at: `${FIXTURES.alpha}/target?run=${TAG}`,
    b: `${FIXTURES.bravo}/?run=${TAG}`,
    bt: `${FIXTURES.bravo}/target?run=${TAG}`
  };
  const pageA = await openTab(browser, ctx);
  await pageA.goto(URLS.a, { waitUntil: 'domcontentloaded' });
  const pageB = await openTab(browser, ctx);
  await pageB.goto(URLS.b, { waitUntil: 'domcontentloaded' });
  const tgtA = await openTab(browser, ctx);
  await tgtA.goto(URLS.at, { waitUntil: 'domcontentloaded' });
  const tgtB = await openTab(browser, ctx);
  await tgtB.goto(URLS.bt, { waitUntil: 'domcontentloaded' });

  let pairA = null;
  let pairB = null;
  let pairC = null;
  let pairD = null;
  let pairE = null;
  try {
    await fetch(`${FIXTURES.alpha}/auto?on=0`);
    await fetch(`${FIXTURES.bravo}/auto?on=0`);
    await sleep(300);

    pairA = await makePair('alpha two-number', URLS.a, URLS.at);
    pairB = await makePair('bravo two-number', URLS.b, URLS.bt);
    pairC = await makePair('alpha single-number', URLS.a, URLS.at);
    await pin(pairA.id, 'source', URLS.a);
    await pin(pairA.id, 'target', URLS.at);
    await pin(pairB.id, 'source', URLS.b);
    await pin(pairB.id, 'target', URLS.bt);
    await pin(pairC.id, 'source', URLS.a);
    await pin(pairC.id, 'target', URLS.at);

    const detA = (await pickInto(pageA, pairA.id, 'watch', '.score')).detected;
    const detB = (await pickInto(pageB, pairB.id, 'watch', '.score')).detected;
    const detC = (await pickInto(pageA, pairC.id, 'watch', '#counter')).detected;

    check('A readout is "numbers detected (x, y)"', /^numbers detected \(\d+, \d+\)$/.test(detA?.text || ''), detA?.text);
    check('B readout is "numbers detected (x, y)"', /^numbers detected \(\d+, \d+\)$/.test(detB?.text || ''), detB?.text);
    check('C readout is "number detected (x)"', /^number detected \(\d+\)$/.test(detC?.text || ''), detC?.text);
    check('A saw 2 numbers', detA?.count === 2, String(detA?.count));
    check('C saw 1 number', detC?.count === 1, String(detC?.count));

    await pickInto(tgtA, pairA.id, 'click1', '#b1');
    await pickInto(tgtB, pairB.id, 'click1', '#b1');
    await pickInto(tgtA, pairC.id, 'click1', '#b2');

    // Mirror coverage. The read-only target mirror used to sample one topmost
    // element per point and give up, so anything overlaying the box (a sticky
    // bar, a veil) or any button inside a frame read as blank. Both shapes are
    // reproduced here so the fallbacks stay honest.
    pairD = await makePair('alpha veiled target', URLS.a, URLS.at);
    pairE = await makePair('alpha framed target', URLS.a, URLS.at);
    await pin(pairD.id, 'source', URLS.a);
    await pin(pairD.id, 'target', URLS.at);
    await pin(pairE.id, 'source', URLS.a);
    await pin(pairE.id, 'target', URLS.at);
    await pickInto(pageA, pairD.id, 'watch', '.score');
    await pickInto(pageA, pairE.id, 'watch', '.score');
    await pickInto(tgtA, pairD.id, 'click1', '#b3');
    await pickInto(tgtA, pairE.id, 'click1', '#fr');
    await api(`/api/pairs/${pairD.id}/patch`, 'PATCH', { power: 'ON' });
    await api(`/api/pairs/${pairE.id}/patch`, 'PATCH', { power: 'ON' });
    // The mirror only runs while a pair is powered, so A goes on a moment early -
    // still unarmed, so nothing can fire yet.
    await api(`/api/pairs/${pairA.id}/patch`, 'PATCH', { power: 'ON' });

    const readA = await waitTarget(pairA.id, /BET 1/);
    check('target mirror reads the button text', /BET 1/.test(readA || ''), String(readA));
    const readD = await waitTarget(pairD.id, /BET 3/);
    check('mirror reads through a pointer-events overlay', /BET 3/.test(readD || ''), String(readD));
    const readE = await waitTarget(pairE.id, /ACCEPT ODDS/);
    check('mirror reads a word inside a same-origin frame', /ACCEPT ODDS/.test(readE || ''), String(readE));

    // A box with nothing behind it must come back as a blank read, not as stale
    // text from earlier. Emptying the whole body empties every ancestor in the
    // climb; a reload afterwards is what brings the click listeners back, since
    // the fixture binds them once at load.
    await tgtA.evaluate(() => {
      document.body.innerHTML = '';
    });
    const blanked = await waitTargetExactly(pairD.id, '');
    check('an empty box mirrors as a blank read', blanked === '', JSON.stringify(blanked));
    await tgtA.reload({ waitUntil: 'domcontentloaded' });
    const restored = await waitTarget(pairD.id, /BET 3/, 12000);
    check('and the mirror comes back when text returns', /BET 3/.test(restored || ''), String(restored));

    const recheck = await api(`/api/pairs/${pairA.id}/probe`, 'POST');
    check('Re-check re-reads the same numbers', recheck.detected?.count === 2, recheck.detected?.text);

    await api(`/api/pairs/${pairA.id}/patch`, 'PATCH', { armed: true, power: 'ON' });
    await api(`/api/pairs/${pairB.id}/patch`, 'PATCH', { armed: true, power: 'ON' });
    await api(`/api/pairs/${pairC.id}/patch`, 'PATCH', { armed: true, power: 'ON' });
    await sleep(1500);

    const beforeA = await clicks(FIXTURES.alpha);
    const beforeB = await clicks(FIXTURES.bravo);
    check('nothing fired while the numbers were still', beforeA['1'] === 0 && beforeB['1'] === 0 && beforeA['2'] === 0, `A=${beforeA['1']} B=${beforeB['1']} C=${beforeA['2']}`);

    await bump(FIXTURES.alpha, 'home');
    const firedA = await waitStatus(pairA.id, 'IDLE');
    const afterA = await clicks(FIXTURES.alpha);
    const afterB1 = await clicks(FIXTURES.bravo);
    check('A fired on its own increase', afterA['1'] - beforeA['1'] === 1, `clicks ${beforeA['1']}->${afterA['1']}`);
    check('A disarmed itself afterwards', firedA?.armed === false, String(firedA?.armed));
    check("B did not fire on A's increase", afterB1['1'] === beforeB['1'], `${beforeB['1']}->${afterB1['1']}`);
    check('C did not fire on the score bump', afterA['2'] === beforeA['2'], `C=${afterA['2']}`);

    await bump(FIXTURES.bravo, 'home');
    const firedB = await waitStatus(pairB.id, 'IDLE');
    const afterB2 = await clicks(FIXTURES.bravo);
    const afterA2 = await clicks(FIXTURES.alpha);
    check('B fired on its own increase', afterB2['1'] - beforeB['1'] === 1, `clicks ${beforeB['1']}->${afterB2['1']}`);
    check('A stayed at exactly one click', afterA2['1'] - beforeA['1'] === 1, `clicks ${beforeA['1']}->${afterA2['1']}`);
    check('no click crossed to the other site', afterA2['1'] === 1 && afterB2['1'] === 1, `A=${afterA2['1']} B=${afterB2['1']}`);

    await bump(FIXTURES.alpha, 'counter');
    const firedC = await waitStatus(pairC.id, 'IDLE');
    const afterC = await clicks(FIXTURES.alpha);
    check('single-number zone fired on its increase', afterC['2'] - beforeA['2'] === 1, `clicks ${beforeA['2']}->${afterC['2']}`);
    check('C disarmed after firing', firedC?.armed === false, String(firedC?.armed));

    await api(`/api/pairs/${pairA.id}/patch`, 'PATCH', { armed: true, power: 'ON' });
    await sleep(1800);
    const quiet = await api('/api/state');
    check('armed with no increase stays armed', quiet.pairs.find((p) => p.id === pairA.id)?.armed === true);
    await api(`/api/pairs/${pairA.id}/patch`, 'PATCH', { armed: false });

    const beforeReload = (await clicks(FIXTURES.bravo))['1'];
    await api(`/api/pairs/${pairB.id}/patch`, 'PATCH', { armed: true, power: 'ON' });
    await pageB.reload({ waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const reloadB = (await api('/api/state')).pairs.find((p) => p.id === pairB.id);
    check('reload re-baselines without firing', reloadB?.status !== 'TRIGGERED' && (await clicks(FIXTURES.bravo))['1'] === beforeReload, `status=${reloadB?.status}`);
    check('reload kept the pair armed', reloadB?.armed === true, String(reloadB?.armed));
    const probeB = await pageB.evaluate(() => ({
      api: Boolean(window.__mpm),
      pairs: window.__mpm ? window.__mpm.pairs.size : -1,
      binding: typeof window.__mpmReport,
      text: (document.querySelector('.score') || {}).textContent
    }));
    check('instrumentation alive after reload', probeB.api && probeB.pairs > 0 && probeB.binding === 'function', JSON.stringify(probeB));
    await bump(FIXTURES.bravo, 'away');
    const firedAfterReload = await waitStatus(pairB.id, 'IDLE');
    const afterReload = (await clicks(FIXTURES.bravo))['1'];
    check('increase after reload still fires', afterReload === beforeReload + 1, `clicks ${beforeReload}->${afterReload}`);
    check('  and disarms itself', firedAfterReload?.armed === false, String(firedAfterReload?.armed));

    await api(`/api/pairs/${pairA.id}/patch`, 'PATCH', { armed: true, power: 'ON' });
    await sleep(900);
    const beforeAway = await clicks(FIXTURES.alpha);
    await bump(FIXTURES.alpha, 'away');
    const firedAway = await waitStatus(pairA.id, 'IDLE');
    const afterAway = await clicks(FIXTURES.alpha);
    check(
      'away side of a two-number zone fires too',
      afterAway['1'] === beforeAway['1'] + 1 && firedAway?.armed === false,
      `clicks ${beforeAway['1']}->${afterAway['1']} armed=${firedAway?.armed}`
    );
  } catch (err) {
    check('unexpected error', false, err.message);
  } finally {
    for (const pair of [pairA, pairB, pairC, pairD, pairE]) {
      if (!pair) continue;
      await api(`/api/pairs/${pair.id}/patch`, 'PATCH', { power: 'OFF', armed: false }).catch(() => {});
    }
    await fetch(`${FIXTURES.alpha}/auto?on=1`).catch(() => {});
    await fetch(`${FIXTURES.bravo}/auto?on=1`).catch(() => {});
    for (const page of [pageA, pageB, tgtA, tgtB]) await page.close().catch(() => {});
    await browser.close().catch(() => {});
    for (const server of servers) server.close();
    if (appProc) appProc.kill();
    if (chromeProc) {
      // detached Chrome: kill the whole tree so the profile is not left locked
      spawn('taskkill', ['/PID', String(chromeProc.pid), '/T', '/F'], { stdio: 'ignore' });
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(` - ${f.name} ${f.detail}`);
  // The websocket and its timers keep node alive after the browser and fixture
  // servers are gone, which used to leave every run resident and starve the ports.
  setTimeout(() => process.exit(failed.length ? 1 : 0), 250);
})();

