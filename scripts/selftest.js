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
const http = require('http');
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
  // One fresh tab per fixture: ensurePage() is allowed to reuse a single tab, and
  // a scenario that navigates its page would otherwise take the next pair's tab.
  const newPage = async (html) => {
    const page = await bridge.ctx.newPage();
    const tabId = bridge.tabIdOf(page);
    await page.goto(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`, { waitUntil: 'domcontentloaded' });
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
  check('a healthy reload needs no recovery', !kinds(d.id).includes('recover'));

  /* ---- scenario C2: a reload that comes back as an empty shell ---- */
  // Matches the live book: the document loads, the zone never fills, and sitting
  // there means a frozen score. The watcher must treat it as a dead board.
  console.log('\n[C2] board never comes back');
  const f = await setup('F', 9, 0);
  const fPage = bridge.getPage(store.get(f.id).watchZone.tabId);
  check('F reaches a baseline', await waitFor(() => Boolean(store.get(f.id).lastDetected)));
  const shell = `data:text/html;charset=utf-8,${encodeURIComponent(TEMPLATE('', ''))}`;
  await fPage.goto(shell);
  const recovered = await waitFor(() => kinds(f.id).includes('recover'), 12000, 100);
  check('an empty board after a nav is treated as dead', recovered, kinds(f.id).slice(-3).join(','));
  check('no cross-purpose fire while the board is empty', fireCount(f.id) === 0);
  const bounded = await waitFor(() => kinds(f.id).includes('error'), 20000, 200);
  check('recovery is bounded and admits defeat in the log', bounded, kinds(f.id).slice(-3).join(','));

  /* ---- scenario C3: the recovery route itself (list -> row -> own fixture) ---- */
  // The data: shell in C2 can only fall back to a reload. This one is a real URL:
  // the match route stays empty on a document load and only fills once a list row
  // is double clicked, exactly like the book. The first row is a decoy whose board
  // still reads like digits, so landing on "some /IP/EV" must not count.
  console.log('\n[C3] re-entering through the list');
  const bookHtml = () => [
    '<meta charset="utf-8"><style>',
    'body{margin:0;font:700 42px ui-monospace,Consolas,monospace;color:#fff;background:#0b1220}',
    '.box{position:absolute;width:130px;height:70px;display:flex;align-items:center;justify-content:center}',
    '#h{left:40px;top:40px}#a{left:220px;top:40px}',
    '.ovm-Fixture-row{position:absolute;left:20px;right:20px;height:60px;font-size:18px;display:flex;align-items:center;color:#dbeafe}',
    '.ovm-Market{position:absolute;left:20px;right:20px;top:560px;height:50px;font-size:16px;display:flex;align-items:center;color:#fde68a}',
    '</style>',
    '<div class="box" id="h"></div><div class="box" id="a"></div><div id="list"></div><div id="board"></div>',
    '<script>',
    'window.act=[];window.downs=[];',
    'const ROWS=[{ev:"EV3",t:"Arsenal v Chelsea (decoy)"},{ev:"EV9",t:"Leeds v Hull (ours)"}];',
    'const $=(id)=>document.getElementById(id);',
    'const MARKETS=[1,2,3].map(()=>`<div class="ovm-Market">1.50 Over 2.5</div>`).join("");',
    'let booted=false;',
    'function render(){',
    '  const h=location.hash;',
    '  if(h==="#/IP/B1"){$("h").textContent="";$("a").textContent="";$("board").innerHTML="";',
    '    $("list").innerHTML=ROWS.map((r,i)=>`<div class="ovm-Fixture-row" data-ev="${r.ev}" style="top:${360+i*80}px">${r.t}</div>`).join("");',
    '    [...document.querySelectorAll("[data-ev]")].forEach((el)=>{el.addEventListener("mousedown",()=>{window.downs.push(Date.now());});el.addEventListener("click",(e)=>{',
    '      if(e.detail===1){window.act.push(1);window.lastDown=Date.now();return;}',
    '      if(e.detail===2){window.act.push(2);',
    '        location.hash="#/IP/"+el.dataset.ev;$("h").textContent=el.dataset.ev==="EV9"?"9":"3";$("a").textContent="0";$("board").innerHTML=MARKETS;}',
    '    });});return;}',
    // A match document that is *loaded* (not clicked through) is the dead shell: the
    // header score is still rendered, every market is gone. Exactly like the book.
    '  if(h.indexOf("#/IP/EV")===0){$("list").innerHTML="";$("h").textContent=h.indexOf("EV9")>0?"9":"3";$("a").textContent="0";',
    '    $("board").innerHTML=booted?MARKETS:"";}',
    '}',
    'window.addEventListener("hashchange",render);',
    'document.addEventListener("DOMContentLoaded",()=>{$("h").textContent="";$("a").textContent="";render();booted=true;});',
    '</script>'
  ].join('\n');
  const book = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(bookHtml());
  });
  await new Promise((r) => book.listen(3998, '127.0.0.1', r));
  const bookUrl = 'http://127.0.0.1:3998/';
  const gPage = await bridge.ctx.newPage();
  const gTab = bridge.tabIdOf(gPage);
  pages.push(gPage);
  // open the board the human way, so the pair starts armed on a live board
  await gPage.goto(`${bookUrl}#/IP/B1`, { waitUntil: 'domcontentloaded' });
  await sleep(400);
  let ownBox = await gPage.locator('.ovm-Fixture-row').nth(1).boundingBox();
  await gPage.mouse.move(ownBox.x + 60, ownBox.y + 30);
  await gPage.mouse.down();
  await gPage.mouse.up();
  await sleep(140);
  await gPage.mouse.down({ clickCount: 2 });
  await gPage.mouse.up({ clickCount: 2 });
  await sleep(600);
  const g = store.create('G');
  Object.assign(g, {
    sourceUrl: gPage.url(),
    targetUrl: gPage.url(),
    sourceTabId: gTab,
    targetTabId: gTab,
    mode: 'home',
    dryRun: true,
    delayMs: 120
  });
  store.save();
  store.setZone(g.id, 'watch', { ...WATCH_ZONE, tabId: gTab });
  store.setZone(g.id, 'click1', { ...CLICK_ZONE, tabId: gTab });
  store.setZone(g.id, 'click2', { ...CLICK_ZONE, tabId: gTab });
  store.patch(g.id, { power: 'ON', armed: true });
  const gPair = store.get(g.id);
  await watcher.start(gPair);
  check('G reaches a baseline on the clicked-through board', await waitFor(() => Boolean(store.get(gPair.id).lastDetected)));

  await gPage.reload({ waitUntil: 'domcontentloaded' });
  // The shell a dead reload leaves behind is not blank: the header score survives it,
  // so a digits-only liveness test would call this alive and never recover.
  const shellUp = await waitFor(async () => (await gPage.evaluate(() => document.body.innerText)).trim().length > 0, 5000, 100);
  const shellText = (await gPage.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').trim();
  check('the dead shell still shows the score', shellUp && /\d/.test(shellText), JSON.stringify(shellText));
  check('but no market markup survives it', (await gPage.evaluate(() => document.querySelectorAll('[class*=Market]').length)) === 0);
  const reG = await waitFor(() => kinds(gPair.id).includes('recover'), 14000, 100);
  const ownG = await waitFor(() => gPage.url().includes('/IP/EV9'), 24000, 200);
  const raw = await gPage.evaluate(() => ({ act: window.act, presses: window.downs }));
  const gesture = { act: raw.act, gaps: raw.presses.slice(1).map((t, i) => t - raw.presses[i]).filter((ms) => ms < 1000) };
  check('a dead http board triggers the list route', reG, kinds(gPair.id).slice(-2).join(','));
  check('the row press arrived as a double click', gesture.act.includes(2), gesture.act.join(''));
  check(
    'the presses are CLICK_GAP apart',
    gesture.gaps.length > 0 && gesture.gaps.every((ms) => ms >= 100 && ms <= 400),
    gesture.gaps.join(',')
  );
  check('the route landed on the pair\'s own fixture, not the decoy', ownG, gPage.url().slice(-12));
  let domG = '';
  const boardBack = await waitFor(() => { gPage.evaluate(() => document.body.innerText).then((t) => { domG = t; }); return /\d/.test(domG); }, 14000, 250);
  check('the re-entered board reads digits again', boardBack, JSON.stringify(domG.slice(0, 8)));
  check('the re-entered document has its markets back', (await gPage.evaluate(() => document.querySelectorAll('[class*=Market]').length)) > 0);
  check('the pair re-baselined on its own board', await waitFor(() => Number(store.get(gPair.id).lastDetected?.home) === 9, 8000, 200), String(store.get(gPair.id).lastDetected?.home));
  check('the pair is watching again', await waitFor(() => store.get(gPair.id).status === 'ARMED', 8000, 200), store.get(gPair.id).status);
  check('a successful route leaves no error', !kinds(gPair.id).includes('error'));
  book.close();

  /* ---- scenario D: dry-run never really clicks ---- */
  console.log('\n[D] dry-run lock');
  const e = await setup('E', 7, 0, { dryRun: true });
  const ePage = bridge.getPage(store.get(e.id).watchZone.tabId);
  check('E reaches a baseline', await waitFor(() => Boolean(store.get(e.id).lastDetected)));
  await ePage.evaluate(() => { document.getElementById('h').textContent = '8'; });
  const firedE = await waitFor(() => fireCount(e.id) > 0, 6000);
  check('dry-run pair E detected the increase', firedE);
  await sleep(400);
  check('dry-run produced no real click', (await ePage.evaluate(() => window.clicks || 0)) === 0);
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
