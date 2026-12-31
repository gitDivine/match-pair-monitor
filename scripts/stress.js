'use strict';

/**
 * Multi-pair load run: N pairs watching, re-arming and firing at the same time.
 *
 *   node scripts/stress.js                 (10 pairs, 3 rounds each shape)
 *   STRESS_PAIRS=12 node scripts/stress.js
 *
 * Every pair gets its own source tab and target tab on the throwaway fixture, its
 * own zones read from the live boxes, and real CDP clicks. Rounds cover a burst
 * confined to half the pairs (the other half must stay silent), then a burst on
 * all pairs at once, repeated - so scheduling under contention is what is being
 * measured, not a single-tab happy path. Latency is taken from the pair's own
 * 'detected' log, click totals from the fixture, and the total RAM of the Chrome
 * we started is sampled throughout.
 *
 * Own profile (.mpm-stress-profile) and a dead CDP port, so the app launches its
 * own browser with the anti-throttle switches exactly like a normal start.
 */

process.env.PORT = process.env.PORT || '3201';
process.env.MPM_PROFILE = require('path').join(__dirname, '..', '.mpm-stress-profile');
process.env.CDP_URL = process.env.STRESS_CDP || 'http://127.0.0.1:9338';

const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const CONFIG = path.join(__dirname, '..', 'config.json');
const BACKUP = path.join(__dirname, '..', 'config.stress-backup.json');
const PROFILE = process.env.MPM_PROFILE;

const PAIRS = Number(process.env.STRESS_PAIRS || 10);
const ROUNDS = Number(process.env.STRESS_ROUNDS || 3);
const ARMED_SETTLE = 400;
const QUIET_MS = 1000;
const PORTS = [4101, 4102];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SAMPLE_RAM = process.env.STRESS_NO_RAM !== '1';
const READING = !process.env.MPM_NO_TARGET_READ;
const results = [];
const latencies = [];
let ramMax = 0;
let ramCur = 0;
let ramWatch = null;

function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

function chromeRamMb() {
  return ramCur;
}

// A single long-lived PowerShell samples the working set every 500 ms and streams
// it, so the detection loop never blocks on a WMI spawn.
function startRamWatch() {
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      'while ($true) { $s = (Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | ' +
        `Where-Object { $_.CommandLine -like '*${path.basename(PROFILE)}*' } | ` +
        'Measure-Object -Property WorkingSetSize -Sum).Sum; Write-Output ([int]$s); Start-Sleep -Milliseconds 500 }'
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] }
  );
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let cut;
    while ((cut = buf.indexOf('\n')) >= 0) {
      const mb = Math.round(Number(buf.slice(0, cut).trim()) / 1048576);
      buf = buf.slice(cut + 1);
      if (Number.isFinite(mb)) {
        ramCur = mb;
        if (mb > ramMax) ramMax = mb;
      }
    }
  });
  return child;
}

function reclaim() {
  const ps = [
    '-NoProfile -Command "',
    'foreach ($p in 3201,9338) {',
    '  Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue |',
    '    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue } }',
    'Get-CimInstance Win32_Process -Filter \\"Name=\'chrome.exe\'\\" |',
    `  Where-Object { $_.CommandLine -like '*${path.basename(PROFILE)}*' } |`,
    '  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"'
  ].join('');
  try {
    execFileSync('powershell.exe', [ps], { stdio: 'ignore', timeout: 20000 });
  } catch {
    /* best effort */
  }
}

const bump = (port) => fetch(`http://127.0.0.1:${port}/bump?side=home&by=1`).then((r) => r.json());
const clicks = (port) => fetch(`http://127.0.0.1:${port}/clicks`).then((r) => r.json());

async function box(page, selector) {
  const r = await page.evaluate((sel) => {
    const b = document.querySelector(sel).getBoundingClientRect();
    return { x: b.x, y: b.y, width: b.width, height: b.height, vw: innerWidth, vh: innerHeight };
  }, selector);
  return { ...r, centerX: r.x + r.width / 2, centerY: r.y + r.height / 2 };
}

async function main() {
  if (fs.existsSync(CONFIG)) fs.copyFileSync(CONFIG, BACKUP);
  reclaim();

  require('./fixture-site').start();
  for (const port of PORTS) await fetch(`http://127.0.0.1:${port}/auto?on=0`);

  const { server, store, bridge, watcher } = require('../server');
  await bridge.connect();
  console.log(`browser up (${bridge.mode}) - opening ${PAIRS} pairs`);

  ramWatch = SAMPLE_RAM ? startRamWatch() : null;
  for (let i = 0; i < 50 && SAMPLE_RAM && ramCur === 0; i += 1) await sleep(100);

  const pages = [];
  const pairs = [];
  const expected = { 4101: 0, 4102: 0 };
  const expected2 = { 4101: 0, 4102: 0 };
  const ramBase = SAMPLE_RAM ? chromeRamMb() : 0;

  for (let i = 0; i < PAIRS; i += 1) {
    const port = PORTS[i % 2];
    const src = await bridge.ensurePage({ url: `http://127.0.0.1:${port}/?p=${i}` });
    const tgt = await bridge.ensurePage({ url: `http://127.0.0.1:${port}/target?p=${i}` });
    pages.push(src.page, tgt.page);

    const pair = store.create(`stress-${i + 1}`);
    Object.assign(pair, {
      sourceUrl: src.page.url(),
      targetUrl: tgt.page.url(),
      sourceTabId: src.tabId,
      targetTabId: tgt.tabId,
      mode: 'home',
      dryRun: false,
      delayMs: 120
    });
    store.setZone(pair.id, 'watch', { ...(await box(src.page, '#h')), tabId: src.tabId });
    store.setZone(pair.id, 'click1', { ...(await box(tgt.page, '#b1')), tabId: tgt.tabId });
    store.setZone(pair.id, 'click2', { ...(await box(tgt.page, '#b2')), tabId: tgt.tabId });
    store.patch(pair.id, { power: 'ON', armed: true });
    await watcher.start(store.get(pair.id));
    pairs.push({ id: pair.id, port, label: `stress-${i + 1}` });
  }

  const waitArmed = async (id, ms = 9000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const pair = store.get(id);
      if (pair && pair.status === 'ARMED' && !pair.busy) return true;
      await sleep(80);
    }
    return false;
  };

  const rearmAll = async () => {
    for (const p of pairs) {
      store.patch(p.id, { armed: true });
      if (!(await waitArmed(p.id))) check(`${p.label} re-armed`, false, store.get(p.id)?.status);
    }
    await sleep(ARMED_SETTLE);
  };

  // The reader breaks while a sequence runs and needs one idle beat per pair
  // after the restart to sample the button again.
  const waitMirror = async (id, ms = 3000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if ((store.get(id)?.lastTargetRead?.text || '').includes('BET')) return true;
      await sleep(100);
    }
    return false;
  };

  const logsSince = (id, iso) => (store.get(id)?.log || []).filter((row) => row.at >= iso);
  const detectedAt = (id, iso) => {
    const hit = logsSince(id, iso).find((row) => row.kind === 'detected');
    return hit ? Date.parse(hit.at) : null;
  };
  const waitKind = async (id, iso, kind, ms = 4000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (logsSince(id, iso).some((r) => r.kind === kind)) return true;
      await sleep(80);
    }
    return false;
  };

  /** One burst on `port`; every pair there must fire once, the rest must not. */
  const fireRound = async (port, tag) => {
    const group = pairs.filter((p) => p.port === port);
    const other = PORTS.find((x) => x !== port);
    const before = { 4101: (await clicks(4101))[1], 4102: (await clicks(4102))[1] };
    const startIso = new Date().toISOString();
    const t0 = Date.now();
    await bump(port);

    for (const p of group) {
      const until = Date.now() + QUIET_MS + 2600;
      while (Date.now() < until && detectedAt(p.id, startIso) === null) {
        if (SAMPLE_RAM) chromeRamMb();
        await sleep(90);
      }
      const at = detectedAt(p.id, startIso);
      check(`${tag} ${p.label} fired`, at !== null);
      if (at !== null) latencies.push(at - t0);
    }
    await sleep(QUIET_MS);
    const finished = (await Promise.all(group.map((p) => waitKind(p.id, startIso, 'done')))).filter(Boolean).length;
    check(`${tag}: every sequence reached done`, finished === group.length, `${finished}/${group.length}`);

    const clicksIn = group.filter((p) => logsSince(p.id, startIso).some((r) => r.kind === 'click1')).length;
    check(`${tag}: all ${group.length} pairs clicked once`, clicksIn === group.length, `${clicksIn}/${group.length}`);
    const after = { 4101: (await clicks(4101))[1], 4102: (await clicks(4102))[1] };
    check(`${tag}: exactly ${group.length} clicks on own port`, after[port] - before[port] === group.length, `${after[port] - before[port]}`);
    check(`${tag}: opposite port stayed silent`, after[other] === before[other], `${after[other] - before[other]} extra`);
    const second = (await clicks(port))[2];
    expected2[port] += group.length;
    check(`${tag}: step two landed on the second button`, second === expected2[port], `${second} vs ${expected2[port]}`);
    const noisy = pairs.flatMap((p) => logsSince(p.id, startIso).filter((r) => r.kind === 'abort' || r.kind === 'error'));
    check(`${tag}: no aborts or errors`, noisy.length === 0, noisy.map((r) => r.kind).join(','));
    expected[port] += group.length;

    await rearmAll();
    if (READING) {
      const mirrored = (await Promise.all(group.map((p) => waitMirror(p.id)))).filter(Boolean).length;
      check(`${tag}: mirror re-reads the target button`, mirrored === group.length, `${mirrored}/${group.length}`);
    }
  };

  await sleep(1500);
  console.log(`all pairs armed - ram ${chromeRamMb()} MB`);

  for (let round = 1; round <= ROUNDS; round += 1) {
    await fireRound(4101, `r${round}a half`);
    await fireRound(4102, `r${round}b half`);
    // whole board at once
    const allIso = new Date().toISOString();
    const t0 = Date.now();
    await Promise.all(PORTS.map(bump));
    for (const p of pairs) {
      const until = Date.now() + QUIET_MS + 4200;
      while (Date.now() < until && detectedAt(p.id, allIso) === null) {
        if (SAMPLE_RAM) chromeRamMb();
        await sleep(90);
      }
      const at = detectedAt(p.id, allIso);
      check(`r${round}c all ${p.label} fired`, at !== null);
      if (at !== null) latencies.push(at - t0);
    }
    await sleep(QUIET_MS);
    const doneAll = (await Promise.all(pairs.map((p) => waitKind(p.id, allIso, 'done')))).filter(Boolean).length;
    check(`r${round}c: every sequence reached done`, doneAll === pairs.length, `${doneAll}/${pairs.length}`);
    const totals = { 4101: (await clicks(4101))[1], 4102: (await clicks(4102))[1] };
    const seconds = { 4101: (await clicks(4101))[2], 4102: (await clicks(4102))[2] };
    const countOn = (which) => pairs.filter((p) => p.port === which).length;
    expected[4101] += countOn(4101);
    expected[4102] += countOn(4102);
    expected2[4101] += countOn(4101);
    expected2[4102] += countOn(4102);
    check(`r${round}c: board totals exact`, totals[4101] === expected[4101] && totals[4102] === expected[4102],
      `${totals[4101]}/${totals[4102]} vs ${expected[4101]}/${expected[4102]}`);
    check(`r${round}c: board second-click totals exact`, seconds[4101] === expected2[4101] && seconds[4102] === expected2[4102],
      `${seconds[4101]}/${seconds[4102]}`);
    await rearmAll();
  }

  if (READING) {
    const allMirrored = (await Promise.all(pairs.map((p) => waitMirror(p.id)))).filter(Boolean).length;
    check('every pair still shows the target button text', allMirrored === pairs.length,
      pairs.map((p) => store.get(p.id)?.lastTargetRead?.text || '-').join(' | '));
  }
  check('peak chrome ram under load recorded', ramMax > 0 || !SAMPLE_RAM, `${ramMax} MB`);

  latencies.sort((a, b) => a - b);
  const pct = (q) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * q))];
  console.log(`\nlatency over ${latencies.length} detections: p50 ${pct(0.5)} ms  p95 ${pct(0.95)} ms  worst ${latencies.at(-1)} ms`);
  console.log('(absolute latency includes the fixture page\'s own 700 ms score pull - it is not app overhead)');
  console.log(`chrome working set: ${ramBase} MB empty, ${ramMax} MB peak with ${PAIRS} pairs`);
  console.log(`=> about ${Math.round((ramMax - ramBase) / PAIRS)} MB per pair, ${Math.round(ramMax / PAIRS)} MB including base`);

  /* ---- teardown ---- */
  watcher.stopAll();
  for (const page of pages) {
    try {
      if (!page.isClosed()) await page.close();
    } catch {
      /* ignore */
    }
  }
  await bridge.disconnect();
  store.dispose();
  server.close();
  if (ramWatch) ramWatch.kill();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(`  FAILED: ${f.name}`);
  return failed.length === 0;
}

main()
  .then(async (ok) => {
    if (fs.existsSync(BACKUP)) {
      fs.copyFileSync(BACKUP, CONFIG);
      fs.unlinkSync(BACKUP);
    }
    await sleep(150);
    process.exit(ok ? 0 : 1);
  })
  .catch((err) => {
    console.error('\n[stress crashed]', err);
    if (ramWatch) ramWatch.kill();
    if (fs.existsSync(BACKUP)) fs.copyFileSync(BACKUP, CONFIG);
    process.exit(1);
  });






