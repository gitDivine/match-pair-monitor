'use strict';

/**
 * Background two-step click executor.
 *
 * Uses Playwright's CDP input channel (page.mouse.*), which dispatches trusted
 * mouse events straight into the target renderer. The physical OS pointer never
 * moves and the tab does not have to be focused.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const { fitZone } = require('./zones');

async function describePoint(page, point) {
  try {
    return await page.evaluate(
      ([x, y]) => {
        const el = document.elementFromPoint(x, y);
        if (!el) return null;
        return {
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60)
        };
      },
      [point.centerX, point.centerY]
    );
  } catch {
    return null;
  }
}

async function clickPoint(page, point) {
  const hit = await describePoint(page, point);
  await page.mouse.move(point.centerX, point.centerY, { steps: 3 });
  await page.mouse.down();
  await sleep(25);
  await page.mouse.up();
  return hit;
}

/**
 * @param {object} args
 * @param {object} args.pair      live pair object (read for generation/power)
 * @param {object} args.snapshot  frozen copy of what must be executed
 * @param {(entry:object)=>void} args.log
 * @param {()=>void} args.onDone
 */
async function runTwoStep({ pair, snapshot, log, onDone }) {
  const { gen, page, click1, click2, delayMs, dryRun, detectedAt } = snapshot;
  const started = Date.now();
  let aborted = false;

  // The target window may have been resized since the zones were drawn; click
  // the rescaled centres rather than stale pixels.
  const viewport = await page
    .evaluate(() => [window.innerWidth, window.innerHeight])
    .catch(() => [0, 0]);
  const p1 = fitZone(click1, viewport[0], viewport[1]);
  const p2 = click2 ? fitZone(click2, viewport[0], viewport[1]) : null;
  if (p1.scaled || (p2 && p2.scaled)) {
    log({ kind: 'note', message: `window resized since pick - click zones scaled to ${viewport[0]}x${viewport[1]}`, detectedAt, totalMs: 0 });
  }

  const stale = () => pair.generation !== gen || pair.power !== 'ON';

  try {
    if (dryRun) {
      log({
        kind: 'dry',
        message: click2
          ? `dry-run: would click (${p1.centerX},${p1.centerY}) then (${p2.centerX},${p2.centerY}) +${delayMs}ms`
          : `dry-run: would click (${p1.centerX},${p1.centerY}) only - no Click Zone 2`,
        detectedAt,
        totalMs: 0
      });
    } else {
      const hit1 = await clickPoint(page, p1);
      log({
        kind: 'click1',
        message: `click 1 at (${p1.centerX},${p1.centerY})${hit1 ? ` -> <${hit1.tag}> ${hit1.text}` : ' -> nothing under point'}`,
        detectedAt,
        click1At: new Date().toISOString(),
        totalMs: Date.now() - started
      });
    }

    if (stale()) {
      aborted = true;
      log({ kind: 'abort', message: 'aborted after click 1: pair changed or killed (generation moved)', detectedAt, totalMs: Date.now() - started });
      return { aborted: true, reason: 'stale-after-click1' };
    }

    await sleep(delayMs);

    if (stale()) {
      aborted = true;
      log({ kind: 'abort', message: 'aborted before click 2: pair changed or killed (generation moved)', detectedAt, totalMs: Date.now() - started });
      return { aborted: true, reason: 'stale-before-click2' };
    }

    if (!click2) {
      // No second zone configured: one click is the whole sequence.
      log({ kind: 'done', message: `sequence complete in ${Date.now() - started}ms (single click, no Click Zone 2)`, detectedAt, totalMs: Date.now() - started });
      return { aborted: false, totalMs: Date.now() - started, single: true };
    }

    if (!dryRun) {
      const hit2 = await clickPoint(page, p2);
      log({
        kind: 'click2',
        message: `click 2 at (${p2.centerX},${p2.centerY})${hit2 ? ` -> <${hit2.tag}> ${hit2.text}` : ' -> nothing under point'}`,
        detectedAt,
        click2At: new Date().toISOString(),
        totalMs: Date.now() - started
      });
    } else {
      log({ kind: 'dry-done', message: `dry-run complete (no real clicks)`, detectedAt, click2At: new Date().toISOString(), totalMs: Date.now() - started });
    }

    if (stale()) {
      aborted = true;
      log({ kind: 'abort', message: 'sequence finished but generation moved before completion log', detectedAt, totalMs: Date.now() - started });
      return { aborted: true, reason: 'stale-after-click2' };
    }

    log({ kind: 'done', message: `sequence complete in ${Date.now() - started}ms`, detectedAt, totalMs: Date.now() - started });
    return { aborted: false, totalMs: Date.now() - started };
  } catch (err) {
    log({ kind: 'error', message: `click failed: ${err.message.split('\n')[0]}`, detectedAt, totalMs: Date.now() - started });
    return { aborted: true, reason: 'exception', error: err };
  } finally {
    if (onDone) onDone({ aborted, totalMs: Date.now() - started });
  }
}

module.exports = { runTwoStep, clickPoint };
