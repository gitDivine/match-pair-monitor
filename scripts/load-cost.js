// What does instrumenting a *real* book cost that book's own load?
//
// Book pages hydrate: the shell paints, then seconds of script run before the
// scores appear, and a tab can look hung or stay grey meanwhile. This measures
// how much main thread a load spends blocked and how much of it is ours.
// Compares a bare load against the same load with a pair armed over the middle
// of the viewport (observer + pin), and optionally against an armed load without
// pinning. Prints PASS/FAIL against a budget: instrumentation must not add more
// than BUDGET ms of blocked main thread over the bare median.
//
//   node scripts/load-cost.js <url> [rounds] [--nopin] [--budget=1500]
//
// Uses the dedicated profile on 9222 (and starts it with the anti-throttle
// switches if nothing is listening), so the numbers are comparable run to run.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');
const inject = require('../lib/inject');

const CDP = process.env.CDP_URL || 'http://127.0.0.1:9222';
const PROFILE = process.env.MPM_PROFILE || path.join(os.homedir(), '.mpm-chrome-profile');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const WINDOW = Number(process.env.WINDOW_MS || 12000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const args = process.argv.slice(2);
const URL = args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a));
const ROUNDS = Number(args.find((a) => /^\d+$/.test(a)) || 2);
const WITH_NOPIN = args.includes('--nopin');
const BUDGET = Number((args.find((a) => a.startsWith('--budget=')) || '').split('=')[1] || 1500);

const MARK = () => {
  window.__m = { dcl: null, load: null, long: [] };
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) window.__m.long.push(Math.round(e.duration));
  }).observe({ entryTypes: ['longtask'] });
  document.addEventListener('DOMContentLoaded', () => { window.__m.dcl = Math.round(performance.now()); });
  window.addEventListener('load', () => { window.__m.load = Math.round(performance.now()); });
};

async function reachable() {
  try {
    return (await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

async function round(ctx, shape, n) {
  const page = await ctx.newPage();
  await page.addInitScript(MARK);
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message.split('\n')[0]));
  // `bare` is the book on its own; every other shape arms a pair.
  if (shape !== 'bare') {
    if (!page.__mpmPin) page.__mpmPin = await ctx.newCDPSession(page);
    await page.__mpmPin.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await page.__mpmPin.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  }
  await page.goto(URL, { waitUntil: 'commit', timeout: 45000 }).catch(() => {});
  if (shape !== 'bare') {
    await inject.install(page, true).catch(() => {});
    // A zone over the middle of the viewport, where a score list renders. Only
    // used to exercise the mutation path; nothing here is a pick.
    await inject.setPair(page, 'p1', n, { x0: 200, y0: 200, x1: 900, y1: 520 }).catch(() => {});
    page.__mpmHandler = () => { page.__reports = (page.__reports || 0) + 1; };
  }
  await sleep(WINDOW);
  const st = await page.evaluate(() => ({
    ready: document.readyState,
    text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').length,
    m: window.__m || null
  })).catch((e) => ({ err: e.message, m: null }));
  const long = st.m ? st.m.long : [];
  const row = {
    blocked: long.reduce((a, b) => a + b, 0),
    worst: Math.max(0, ...long),
    load: st.m ? st.m.load : null,
    text: st.text,
    errs: errs.length,
    reports: page.__reports || 0
  };
  console.log(`  ${shape} ${n}: load ${row.load}ms, blocked ${row.blocked}ms in ${long.length} task(s) worst ${row.worst}ms, text ${row.text}, pageerrors ${row.errs}, reports ${row.reports}`);
  await page.close();
  return row;
}

const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

(async () => {
  if (!URL) {
    console.log('usage: node scripts/load-cost.js <url> [rounds] [--nopin] [--budget=1500]');
    process.exit(2);
  }
  if (!(await reachable())) {
    fs.mkdirSync(PROFILE, { recursive: true });
    const child = spawn(CHROME, [`--remote-debugging-port=${new URL(CDP).port || 9222}`, `--user-data-dir=${PROFILE}`,
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=AutomaticTabDiscarding,CalculateNativeWinOcclusion'], { detached: true, stdio: 'ignore' });
    child.unref();
    for (let i = 0; i < 40 && !(await reachable()); i += 1) await sleep(250);
  }
  const browser = await chromium.connectOverCDP(CDP, { timeout: 20000 });
  const ctx = browser.contexts()[0];
  console.log(`${URL}  (${ROUNDS} round(s) per shape, ${WINDOW} ms window)`);

  const shapes = WITH_NOPIN ? ['bare', 'armed', 'nopin'] : ['bare', 'armed'];
  const rows = {};
  for (const shape of shapes) {
    rows[shape] = [];
    for (let n = 1; n <= ROUNDS; n += 1) rows[shape].push(await round(ctx, shape, n));
  }

  const bare = median(rows.bare.map((r) => r.blocked));
  const armed = median(rows.armed.map((r) => r.blocked));
  console.log(`\nbare median ${bare} ms blocked | armed median ${armed} ms blocked | delta ${armed - bare} ms (budget ${BUDGET})`);
  if (WITH_NOPIN) console.log(`no-pin median ${median(rows.nopin.map((r) => r.blocked))} ms blocked`);
  const ok = armed - bare <= BUDGET;
  console.log(`${ok ? 'PASS' : 'FAIL'}  arming a pair stays within budget`);
  await browser.close();
  process.exit(ok ? 0 : 1);
})().catch((err) => {
  console.error('load-cost failed:', err.message);
  process.exit(1);
});
