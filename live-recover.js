'use strict';

/**
 * Live check of the dead-board recovery against the attached bet365 Chrome.
 * Not part of the gate suite: it needs a logged-in book on 9222.
 *
 *   node live-recover.js
 *
 * Walks the in-play list, opens a match, watches its score, reloads once and then
 * asserts: `recover` in the log, digits back, pair ARMED again, and no bet fired on
 * the return. config.json is backed up and restored.
 */

process.env.PORT = '3997';
process.env.CDP_URL = 'http://127.0.0.1:9222';

const fs = require('fs');
const path = require('path');

const CONFIG = path.join(__dirname, 'config.json');
const BACKUP = path.join(__dirname, 'cfg.live.bak');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

(async () => {
  const { store, bridge, watcher } = require('./server');
  if (fs.existsSync(CONFIG)) fs.copyFileSync(CONFIG, BACKUP);

  await bridge.connect();
  const page = bridge.ctx.pages().find((p) => /bet365/.test(p.url()));
  if (!page) throw new Error('no bet365 tab open in this Chrome');
  const tabId = bridge.tabIdOf(page);

  // --- already on a match? use it. otherwise walk the list. ---
  let matchUrl = /\/IP\/EV/i.test(page.url()) ? page.url() : '';

  if (!matchUrl) {
    await page.goto('https://www.bet365.com/#/IP/B1', { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {});
    const rowsIn = () =>
      page
        .evaluate(() =>
          [...document.querySelectorAll('[class*=ovm-Fixture]')]
            .filter((e) => (e.innerText || '').trim().length > 6 && e.getBoundingClientRect().height > 30)
            .map((e) => ({ y: Math.round(e.getBoundingClientRect().y) + 20, t: (e.innerText || '').replace(/\s+/g, ' ').slice(0, 50) }))
        )
        .catch(() => []);

    let rows = [];
    for (let i = 0; i < 30 && !rows.length; i += 1) {
      await sleep(1500);
      rows = await rowsIn();
    }
    check('the in-play list shows fixtures', rows.length > 0, `${rows.length} rows`);
    if (!rows.length) {
      const t = await page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 160));
      console.log('page says:', t);
      process.exit(1);
    }

    // open the first fixture: a real double click, the way the watcher does it
    const target = rows[0];
    console.log('opening row:', target.t, '@y', target.y);
    await page.mouse.move(120, target.y);
    await page.mouse.down();
    await page.mouse.up();
    await sleep(140);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });

    for (let i = 0; i < 20 && !/\/IP\/EV/i.test(matchUrl); i += 1) {
      await sleep(1000);
      matchUrl = page.url();
    }
    check('the row opened a match route', /\/IP\/EV/i.test(matchUrl), matchUrl);
  } else console.log('using the open match:', matchUrl);

  // --- the score: two digit leaves in the header strip, joined into one box ---
  const scoreBox = () =>
    page
      .evaluate(() => {
        let digs = [];
        for (const e of document.querySelectorAll('body *')) {
          const t = (e.innerText || '').trim();
          const r = e.getBoundingClientRect();
          if (/^\d{1,2}$/.test(t) && e.children.length === 0 && r.width > 4 && r.height > 6 && r.top > 55 && r.top < 130) {
            digs.push({ x: r.x, y: r.y, right: r.right, bottom: r.bottom, t });
          }
        }
        if (digs.filter((d) => d.t === '0').length >= 2) digs = digs.filter((d) => d.t === '0');
        if (!digs.length) return null;
        const left = Math.min(...digs.map((d) => d.x));
        const top = Math.min(...digs.map((d) => d.y));
        const right = Math.max(...digs.map((d) => d.right));
        const bottom = Math.max(...digs.map((d) => d.bottom));
        return { x: left - 6, y: top - 5, w: right - left + 12, h: bottom - top + 10, t: digs.map((d) => d.t).join(' ') };
      })
      .catch(() => null);

  let box = null;
  for (let i = 0; i < 25 && !box; i += 1) {
    await sleep(1500);
    box = await scoreBox();
  }
  check('the match page shows a score', Boolean(box), box ? `${box.t} at ${Math.round(box.x)},${Math.round(box.y)}` : 'none found');
  if (!box) {
    const t = await page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 200));
    console.log('page says:', t);
    process.exit(1);
  }
  console.log('score box:', JSON.stringify(box));

  // --- the pair, armed, dry run ---
  const pair = store.create('Live recover');
  Object.assign(pair, { sourceUrl: matchUrl, targetUrl: matchUrl, sourceTabId: tabId, targetTabId: tabId, mode: 'home', dryRun: true, delayMs: 120 });
  store.save();
  const zone = { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.w), height: Math.round(box.h), tabId };
  store.setZone(pair.id, 'watch', zone);
  store.setZone(pair.id, 'click1', zone);
  store.setZone(pair.id, 'click2', zone);
  store.patch(pair.id, { power: 'ON', armed: true });
  const live = store.get(pair.id);
  console.log('watch zone:', zone.x, zone.y, zone.width, zone.height);
  await watcher.start(live);

  const got = async (fn, ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (fn()) return true;
      await sleep(150);
    }
    return false;
  };
  const kinds = () => store.get(pair.id).log.map((e) => e.kind);
  check('the pair reaches a baseline', await got(() => Boolean(store.get(pair.id).lastDetected), 15000), String(store.get(pair.id).lastDetected || ''));
  const baseline = store.get(pair.id).lastDetected;
  const firesBefore = kinds().filter((k) => k === 'detected').length;
  console.log('baseline', baseline, '- detected events so far', firesBefore);

  // --- the trigger ---
  console.log('\nreloading the match tab ...');
  const at = Date.now();
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  const recovered = await got(() => kinds().includes('recover'), 40000);
  check('the reload triggers the recovery', recovered, `${Math.round((Date.now() - at) / 1000)} s`);

  const back = await got(() => /^\d/.test(String(store.get(pair.id).lastRead || '')), 40000);
  const after = store.get(pair.id);
  check('the board reads digits again', back, String(after.lastRead || ''));
  const markets = await page.evaluate(() => document.querySelectorAll('[class*=Market]').length).catch(() => 0);
  check('the document has its markets back', markets > 0, `${markets} market nodes`);
  check('the pair is ARMED again', after.status === 'ARMED', String(after.status));
  check('no error in the log', !kinds().includes('error'), kinds().slice(-3).join(','));
  const firesAfter = kinds().filter((k) => k === 'detected').length - firesBefore;
  check('no bet fired on the return', firesAfter <= 0, `detected after reload: ${firesAfter}, score now ${after.lastDetected}`);

  console.log('\n--- pair log');
  for (const e of after.log.slice(-14)) console.log(new Date(e.at).toISOString().slice(11, 19), e.kind, '-', e.message);
  console.log('--- page url now:', page.url());

  if (fs.existsSync(BACKUP)) fs.copyFileSync(BACKUP, CONFIG);
  watcher.stop(pair.id, { status: 'OFF' });
  console.log(failures ? `\n${failures} check(s) failed` : '\nlive recovery verified');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('LIVE FAIL:', e.message);
  if (fs.existsSync(BACKUP)) fs.copyFileSync(BACKUP, CONFIG);
  process.exit(1);
});

