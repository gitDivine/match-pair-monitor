'use strict';

/**
 * End-to-end self-test for isolation, abort-on-toggle and reload re-baseline.
 * Boots the real server in-process on a spare port against throwaway data URL
 * tabs, so no site login is needed.
 *
 *   node scripts/selftest.js        (needs a browser: relaxed CDP or fallback)
 */

process.env.PORT = process.env.PORT || '3999';

const fs = require('fs');
const path = require('path');

// Isolated profile + deliberately dead CDP port so the test never touches the
// user's own Chrome window or login sessions.
process.env.MPM_PROFILE = path.join(__dirname, '..', '.selftest-profile');
process.env.CDP_URL = process.env.SELFTEST_CDP || 'http://127.0.0.1:9223';

const CONFIG = path.join(__dirname, '..', 'config.json');
const BACKUP = path.join(__dirname, '..', 'config.selftest-backup.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const TEMPLATE = (home, away) => `<meta charset="utf-8">
<style>
  body{margin:0;font:700 42px ui-monospace,Consolas,monospace;color:#fff;background:#0b1220}
  .box{position:absolute;width:130px;height:70px;display:flex;align-items:center;justify-content:center}
  #h{left:40px;top:40px}#a{left:220px;top:40px}
  #b1{left:40px;top:240px;width:150px;height:70px;background:#173a2a;border:1px solid #22c55e;font-size:16px}
</style>
<div class="box" id="h">${home}</div><div class="box" id="a">${away}</div>
<button id="b1" class="box" onclick="window.clicks=(window.clicks||0)+1">CLICK</button>`;

const WATCH_ZONE = { x: 30, y: 30, width: 320, height: 90 };
const CLICK_ZONE = { x: 40, y: 240, width: 150, height: 70 };

async function main() {
  if (fs.existsSync(CONFIG)) fs.copyFileSync(CONFIG, BACKUP);

  // pure zone-scaling checks first, no browser needed
  const { fitZone } = require('../lib/zones');
  const base = { x: 100, y: 200, width: 60, height: 40, centerX: 130, centerY: 220, vw: 1000, vh: 800 };
  const same = fitZone(base, 1000, 800);
  check('fitZone keeps a zone drawn in this window', same.x === 100 && !same.scaled);
  const half = fitZone(base, 500, 400);
  check(
    'fitZone halves a zone for a half-size window',
    half.x === 50 && half.y === 100 && half.width === 30 && half.height === 20 && half.scaled,
    `${half.x},${half.y} ${half.width}x${half.height}`
  );
  check('fitZone never goes negative', fitZone({ ...base, x: 10 }, 200, 100).x >= 0);
  const legacy = fitZone({ ...base, vw: null, vh: null }, 800, 600);
  check('fitZone leaves legacy zones unscaled', legacy.x === 100 && !legacy.scaled);

  const { server, store, bridge, watcher } = require('../server');
  await bridge.connect();

  const pages = [];
  const newPage = async (html) => {
    const { page, tabId } = await bridge.ensurePage({ url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` });
    pages.push(page);
    return { page, tabId };
  };

  const setup = async (label, home, away, extra = {}) => {
    const { page, tabId } = await newPage(TEMPLATE(home, away));
    const pair = store.create(label);
    const url = page.url();
    Object.assign(pair, {
      sourceUrl: url,
      targetUrl: url,
      sourceTabId: tabId,
      targetTabId: tabId,
      mode: 'home',
      dryRun: false,
      delayMs: extra.delayMs ?? 120
    });
    store.save();
    store.setZone(pair.id, 'watch', { ...WATCH_ZONE, tabId });
    store.setZone(pair.id, 'click1', { ...CLICK_ZONE, tabId });
    store.setZone(pair.id, 'click2', { ...CLICK_ZONE, tabId });
    if (extra.dryRun) store.patch(pair.id, { dryRun: true });
    store.patch(pair.id, { power: 'ON', armed: true });
    const fresh = store.get(pair.id);
    await watcher.start(fresh);
    return fresh;
  };

  const waitFor = async (predicate, ms = 5000, step = 100) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (predicate()) return true;
      await sleep(step);
    }
    return false;
  };

  const kinds = (pairId) => store.get(pairId).log.map((e) => e.kind);
  const fireCount = (pairId) => kinds(pairId).filter((k) => k === 'detected').length;

  /* ---- scenario A: two armed pairs must never cross-trigger ---- */
  console.log('\n[A] isolation between two simultaneous armed pairs');
  const a = await setup('A', 1, 0);
  const b = await setup('B', 3, 0);

  const baselineA = await waitFor(() => Boolean(store.get(a.id).lastDetected));
  const baselineB = await waitFor(() => Boolean(store.get(b.id).lastDetected));
  check('both pairs reach a baseline reading', baselineA && baselineB);
  check('both pairs are ARMED before the change', store.get(a.id).status === 'ARMED' && store.get(b.id).status === 'ARMED',
    `${store.get(a.id).status}/${store.get(b.id).status}`);

  await pages[0].evaluate(() => { document.getElementById('h').textContent = '2'; });
  const firedA = await waitFor(() => fireCount(a.id) > 0, 6000);
  await sleep(900);

  check('pair A detected its own increase', firedA);
  check('pair A ran both clicks', (await pages[0].evaluate(() => window.clicks || 0)) === 2);
  check('pair B stayed untouched', fireCount(b.id) === 0 && (await pages[1].evaluate(() => window.clicks || 0)) === 0);
  check('pair A disarmed itself single-shot', store.get(a.id).armed === false);

  const mirrored = await waitFor(() => /CLICK/.test((store.get(a.id).lastTargetRead || {}).text || ''));
  check('target zone text is mirrored onto the pair', mirrored,
    JSON.stringify(store.get(a.id).lastTargetRead));
  store.setZone(a.id, 'click1', null);
  check('clearing the click zone drops the mirror', store.get(a.id).lastTargetRead === null);

  /* ---- scenario B: power OFF mid-sequence aborts before click 2 ---- */
  console.log('\n[B] toggling OFF between the two steps');
  const c = await setup('C', 1, 0, { delayMs: 1400 });
  check('C reaches a baseline', await waitFor(() => Boolean(store.get(c.id).lastDetected)));
  // The zone writes in setup() queue a restart; it must not arrive after the
  // baseline, because a fresh runtime re-baselines and eats the next increase.
  await sleep(250);
  check('no second watcher start stole the baseline', kinds(c.id).filter((k) => k === 'watch').length === 1,
    `watch entries=${kinds(c.id).filter((k) => k === 'watch').length}`);

  await pages[2].evaluate(() => { document.getElementById('h').textContent = '4'; });
  const detectedC = await waitFor(() => fireCount(c.id) > 0, 6000);
  check('C detected the increase', detectedC);
  await sleep(350);
  store.patch(c.id, { power: 'OFF' });
  watcher.stop(c.id, { status: 'OFF' });

  const abortedC = await waitFor(() => kinds(c.id).includes('abort'), 6000);
  check('sequence aborted after click 1', abortedC);
  await sleep(1600);
  check('click 2 never landed', (await pages[2].evaluate(() => window.clicks || 0)) === 1,
    `clicks=${await pages[2].evaluate(() => window.clicks || 0)}`);

  /* ---- scenario C: reload re-baselines without a false fire ---- */
  console.log('\n[C] reload under a live watcher');
  const d = await setup('D', 5, 0);
  check('D reaches a baseline', await waitFor(() => Boolean(store.get(d.id).lastDetected)));

  await pages[3].reload();
  const reconnecting = await waitFor(() => store.get(d.id).status === 'RECONNECTING', 4000, 50);
  check('pair D shows RECONNECTING', reconnecting);

  const backArmed = await waitFor(() => store.get(d.id).status === 'ARMED', 9000, 100);
  check('pair D re-baselined back to ARMED', backArmed, store.get(d.id).status);
  await sleep(1200);
  check('no false fire across the reload', fireCount(d.id) === 0);
  check('no click happened across the reload', (await pages[3].evaluate(() => window.clicks || 0)) === 0);

  /* ---- scenario D: dry-run never really clicks ---- */
  console.log('\n[D] dry-run lock');
  const e = await setup('E', 7, 0, { dryRun: true });
  check('E reaches a baseline', await waitFor(() => Boolean(store.get(e.id).lastDetected)));
  await pages[4].evaluate(() => { document.getElementById('h').textContent = '8'; });
  const firedE = await waitFor(() => fireCount(e.id) > 0, 6000);
  check('dry-run pair E detected the increase', firedE);
  await sleep(400);
  check('dry-run produced no real click', (await pages[4].evaluate(() => window.clicks || 0)) === 0);
  check('dry-run logged its plan', kinds(e.id).includes('dry'));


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

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    for (const f of failed) console.log(`  FAILED: ${f.name}`);
  }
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
  .catch(async (err) => {
    console.error('\n[selftest crashed]', err);
    if (fs.existsSync(BACKUP)) fs.copyFileSync(BACKUP, CONFIG);
    process.exit(1);
  });

