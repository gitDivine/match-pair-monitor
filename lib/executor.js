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
const { inputStamp, inputSince } = require('./inject');

/** Opt-in timing trace (MPM_LAT_DEBUG=somefile.log) for the click path. */
function dbg(line) {
  if (!process.env.MPM_LAT_DEBUG) return;
  try {
    require('fs').appendFileSync(process.env.MPM_LAT_DEBUG, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* tracing must never break a fire */
  }
}

/**
 * A raw input channel for this page, cached. Playwright's mouse API awaits the
 * ack of every synthesized event; on four cores with a dozen renderers pumping,
 * that serialisation is most of the click latency. Over our own channel the
 * three events can be queued back to back and only the release awaited - CDP
 * preserves order on a session.
 */
async function inputChannel(page) {
  if (page.__mpmCdp) return page.__mpmCdp;
  try {
    page.__mpmCdp = await page.context().newCDPSession(page);
  } catch {
    page.__mpmCdp = null; // fall back to page.mouse
  }
  return page.__mpmCdp;
}

/**
 * Click a point and prove the input arrived.
 *
 * Chrome acks Input.dispatchMouseEvent from the browser process, so the promise
 * resolves even when the renderer never sees anything - reliably true for the
 * first click into a window that has just lost focus. The ack is therefore not
 * evidence; the page's own input counter is, and a click that never arrived is
 * safe to repeat because nothing reacted to it.
 *
 * The counter and the description of the point come back from one evaluate, so
 * the log line costs no extra round trip; the describe pass that used to run
 * beside the click is gone.
 *
 * @returns {{hit: object|null, attempts: number, delivered: boolean|undefined}}
 */
async function clickPoint(page, point, stamp) {
  // One mouse move is enough (hover handlers), and a 10 ms press keeps the
  // down/up pair visible to click handlers without adding latency.
  const before = stamp ? stamp.inputs : (await inputStamp(page, point)).inputs;
  const hit = stamp ? stamp.hit : null;
  dbg(`stamp=${before}`);
  const MAX = 3;
  let attempts = 0;
  let delivered;
  while (attempts < MAX) {
    attempts += 1;
    const t = Date.now();
    const channel = await inputChannel(page);
    if (channel) {
      const base = { x: point.centerX, y: point.centerY, button: 'left', clickCount: 1, pointerType: 'mouse' };
      const move = channel.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...base, buttons: 0, button: 'none' }).catch(() => {});
      const down = channel.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, buttons: 1 }).catch(() => {});
      await sleep(10);
      const up = channel.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 }).catch(() => {});
      await Promise.all([move, down, up]);
    } else {
      await page.mouse.move(point.centerX, point.centerY);
      await page.mouse.down();
      await sleep(10);
      await page.mouse.up();
    }
    const tSend = Date.now() - t;
    const t2 = Date.now();
    if (before < 0) {
      dbg(`attempt ${attempts}: send ${tSend}ms, uninstrumented`);
      break; // page not instrumented: trust the dispatch
    }
    delivered = await inputSince(page, before);
    dbg(`attempt ${attempts}: send ${tSend}ms, verify ${Date.now() - t2}ms -> ${delivered}`);
    if (delivered !== false) break;
    await sleep(20);
  }
  return { hit, attempts, delivered };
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
  // the rescaled centres rather than stale pixels. The stamp and the description
  // of the raw point run beside the viewport read, so the two evaluates overlap.
  const stamp1 = inputStamp(page, click1);
  const viewport = await page
    .evaluate(() => [window.innerWidth, window.innerHeight])
    .catch(() => [0, 0]);
  const stamp = await stamp1;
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
      const c1 = await clickPoint(page, p1, stamp);
      const hit1 = c1.hit;
      log({
        kind: 'click1',
        message: `click 1 at (${p1.centerX},${p1.centerY})${hit1 ? ` -> <${hit1.tag}> ${hit1.text}` : ' -> nothing under point'}${
          c1.attempts > 1 ? ` (delivery retry x${c1.attempts}, ${c1.delivered === false ? 'swallowed' : 'ok'})` : ''
        }`,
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
      const c2 = await clickPoint(page, p2);
      const hit2 = c2.hit;
      log({
        kind: 'click2',
        message: `click 2 at (${p2.centerX},${p2.centerY})${hit2 ? ` -> <${hit2.tag}> ${hit2.text}` : ' -> nothing under point'}${
          c2.attempts > 1 ? ` (delivery retry x${c2.attempts})` : ''
        }`,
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
