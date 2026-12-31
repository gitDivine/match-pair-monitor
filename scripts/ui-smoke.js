// UI smoke: drives the real dashboard in a headless browser (server must be up).
// Wipes existing pairs so it always starts from the empty state, then builds and
// deletes its own pair. Leaves ui-card.png behind so the card can be eyeballed.
const { chromium } = require('playwright');
const BASE = process.env.UI_BASE || 'http://127.0.0.1:3000';

let failures = 0;
function expect(label, actual, wanted) {
  const ok = actual === wanted;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  (${actual})`);
  if (!ok) failures += 1;
}

(async () => {
  // Clean slate: the smoke asserts the empty state, so drop whatever is loaded.
  for (const pair of ((await (await fetch(`${BASE}/api/state`)).json()).pairs || [])) {
    await fetch(`${BASE}/api/pairs/${pair.id}/delete`, { method: 'POST' });
  }

  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('.card').length === 0, null, { timeout: 5000 });
  expect('empty state visible', await page.isVisible('#empty'), true);

  await page.click('#add-pair');
  await page.waitForSelector('.card', { timeout: 5000 });
  const card = page.locator('.card').first();
  expect('card created', await page.locator('.card').count(), 1);
  expect('fresh pair badge', await card.locator('[data-role="status"]').innerText(), 'OFF');
  expect('power button label', await card.locator('[data-role="power"]').innerText(), 'OFF');
  expect('arm disabled while OFF', await card.locator('[data-action="arm"]').isDisabled(), true);
  expect('counter', await page.locator('#counter').innerText(), 'Active: 0 / 1 saved');

  await card.locator('[data-role="label"]').fill('UI smoke');
  await card.locator('[data-role="label"]').blur();
  await card.locator('[data-role="delayMs"]').fill('750');
  await card.locator('[data-role="delayMs"]').blur();
  await card.locator('[data-role="note"]').fill('watching 1X2 home score, stars vs wanderers');
  await card.locator('[data-role="note"]').blur();
  await page.waitForTimeout(500);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.card', { timeout: 5000 });
  expect('label persisted', await page.locator('.card [data-role="label"]').first().inputValue(), 'UI smoke');
  expect('delay persisted', await page.locator('.card [data-role="delayMs"]').first().inputValue(), '750');
  expect(
    'note persisted',
    await page.locator('.card [data-role="note"]').first().inputValue(),
    'watching 1X2 home score, stars vs wanderers'
  );

  await page.locator('.card [data-role="power"]').first().click();
  await page.waitForTimeout(800);
  expect('badge after power on', await page.locator('.card [data-role="status"]').first().innerText(), 'IDLE');
  expect('power button flipped', await page.locator('.card [data-role="power"]').first().innerText(), 'ON');
  expect('counter counts live', await page.locator('#counter').innerText(), 'Active: 1 / 1 saved');

  await page.locator('.card [data-action="arm"]').first().click();
  await page.waitForTimeout(600);
  const toasts = await page.locator('.toast').allInnerTexts();
  expect('arm guard blocks empty pair', toasts.some((t) => t.includes('cannot arm - missing Watch Zone')), true);
  expect('arm did not stick', await page.locator('.card [data-action="arm"]').first().innerText(), 'Arm single-shot');
  // The target-zone mirror is fed from the target tab, not from the picker, so
  // push a synthetic pair through the dashboard socket instead of clicking.
  const pairId = await page.locator('.card').first().getAttribute('data-id');
  const base = (await (await fetch(`${BASE}/api/state`)).json()).pairs.find((p) => p.id === pairId);
  const push = (extra) =>
    page.evaluate(([p]) => window.handle({ type: 'pair', payload: { kind: 'update', pair: p } }), [
      {
        ...base,
        targetUrl: 'https://example.test/event',
        clickZone1: { x: 10, y: 20, width: 100, height: 40, centerX: 60, centerY: 40, tabId: null },
        ...extra
      }
    ]);
  await push({ lastTargetRead: { at: new Date().toISOString(), text: 'PLACE BET' } });
  const readEl = page.locator('.card [data-role="click1Read"]').first();
  const readWords = page.locator('.card [data-role="click1ReadText"]').first();
  expect('target readout shows the site words', await readWords.innerText(), 'PLACE BET');
  expect('target readout is visible', await readEl.isVisible(), true);
  await push({ lastTargetRead: { at: new Date().toISOString(), text: 'ACCEPT ODDS' } });
  expect('target readout follows the site', await readWords.innerText(), 'ACCEPT ODDS');
  await push({ lastTargetRead: { at: new Date().toISOString(), text: '' } });
  expect('a box with no words reads as blank', await readWords.innerText(), '(blank box)');
  expect('  and is marked blank', await readEl.getAttribute('data-s'), 'blank');
  await push({ lastTargetRead: null });
  expect('empty target box says so', await readWords.innerText(), 'nothing readable there yet');
  expect('  and is marked unread', await readEl.getAttribute('data-s'), 'none');
  await page.locator('.card').first().screenshot({ path: 'ui-card.png' });


  await page.click('#kill');
  await page.waitForTimeout(700);
  expect('kill forces power OFF', await page.locator('.card [data-role="status"]').first().innerText(), 'OFF');
  expect('counter after kill', await page.locator('#counter').innerText(), 'Active: 0 / 1 saved');

  await page.locator('.card [data-action="delete"]').first().click();
  await page.waitForTimeout(600);
  expect('pair deleted', await page.locator('.card').count(), 0);
  expect('empty state back', await page.isVisible('#empty'), true);
  expect('no uncaught page errors', errors.length, 0);
  if (errors.length) console.log(errors);

  await browser.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nall UI checks passed');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('SMOKE FAIL:', err.message);
  process.exit(1);
});

