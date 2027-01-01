'use strict';

/**
 * Pair-scoped number-increase detector.
 *
 * One runtime per pairId, bound to the pair's own source tab and its own Watch
 * Zone rectangle, carrying the generation it was created with. A report that
 * arrives with an older generation is dropped, so editing a pair can never
 * resurrect a stale watcher.
 *
 * Refresh / skeleton handling: when the zone stops yielding valid digits the
 * pair goes RECONNECTING and the previous value is kept for a short grace
 * window. If digits come back inside that window an increase still fires; if it
 * expires the baseline is dropped silently. Returning from a reconnect never
 * fires by itself.
 */

const inject = require('./inject');

const GRACE_MS = 1200;
// Forced CDP scans. The page's own observer covers a visible tab within a frame,
// but a hidden tab has its timers clamped (about one second) and can be frozen
// outright, so Node sweeps all pairs on a fixed cadence instead of trusting the
// page to speak up. Each sweep step is cheap now: the page answers from its own
// zone-scoped dirty set and only pays a collect when that zone actually moved or
// when it has gone quiet for STALE_MS.
const WATCHDOG_MS = 125;
// How many pairs one sweep may touch. Without a cap, twenty pairs put twenty
// evaluates into the browser at once and the click path queues behind them.
const SWEEP_MAX = 6;
// No report for this long forces a collect even on a quiet zone: the liveness
// guarantee for clamped or frozen tabs.
const STALE_MS = 900;
// Target-zone text mirror. Deliberately slower than the watchdog: it is there
// for the human eye, and it stands down entirely while a click sequence runs.
// The interval also stretches with the pair count (see targetReadMs).
const TARGET_READ_MS = 500;
const REATTACH_TRIES = 24;
const REATTACH_DELAY = 500;
// Bounded re-reloads when a page comes back as an empty shell after a nav.
const RECOVER_MAX = 2;
// Gap between the two presses of a recovery double click: inside the browser's
// own double-click threshold, wide enough to be two presses and not one.
const CLICK_GAP = 140;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opt-in trace shared with the executor (MPM_LAT_DEBUG=somefile.log). */
function dbg(line) {
  if (!process.env.MPM_LAT_DEBUG) return;
  try {
    require('fs').appendFileSync(process.env.MPM_LAT_DEBUG, `${new Date().toISOString()} w ${line}\n`);
  } catch {
    /* ignore */
  }
}

function extractValues(tokens) {
  if (!Array.isArray(tokens)) return [];
  const strong = tokens.filter((t) => t && t.strong);
  const use = strong.length ? strong : tokens;
  return use
    .map((t) => ({ value: Number(t.text), x: Number(t.x) || 0 }))
    .filter((t) => Number.isFinite(t.value) && t.value >= 0 && t.value <= 9999)
    .sort((a, b) => a.x - b.x);
}

function splitSides(values) {
  if (!values.length) return null;
  if (values.length === 1) {
    // One number in the zone: home and away are the same number, so an increase
    // fires in every mode. `single` lets the UI hide the home/away choice.
    const only = values[0].value;
    return { home: only, away: only, count: 1, single: true, values: [only] };
  }
  return {
    home: values[0].value,
    away: values[values.length - 1].value,
    count: values.length,
    single: false,
    values: values.map((v) => v.value)
  };
}

function tracked(prev, next, mode) {
  if (mode === 'home') return { before: prev.home, after: next.home, side: 'home' };
  if (mode === 'away') return { before: prev.away, after: next.away, side: 'away' };
  return prev.home !== next.home
    ? { before: prev.home, after: next.home, side: 'home' }
    : { before: prev.away, after: next.away, side: 'away' };
}

class Watcher {
  constructor({ store, bridge, executor, broadcast }) {
    this.store = store;
    this.bridge = bridge;
    this.executor = executor;
    this.broadcast = broadcast;
    this.runtimes = new Map();
    this.restartTimers = new Map();
    this.sweeper = null;
  }

  /** Mirror cadence stretches with the number of live pairs. */
  targetReadMs() {
    return Math.max(TARGET_READ_MS, 45 * this.runtimes.size);
  }

  /**
   * Debounced rebuild after a zone/URL write. Kept here (not in the HTTP layer)
   * so `start()` can drop a queued restart: a start already rebuilds, and letting
   * it fire afterwards would re-baseline the pair a moment later - which throws
   * away a score change that happened in between.
   */
  scheduleRestart(pairId) {
    clearTimeout(this.restartTimers.get(pairId));
    this.restartTimers.set(
      pairId,
      setTimeout(async () => {
        this.restartTimers.delete(pairId);
        const pair = this.store.get(pairId);
        if (!pair) return;
        if (pair.power !== 'ON') {
          this.stop(pairId, { status: 'OFF' });
          return;
        }
        await this.restart(pair);
      }, 120)
    );
  }

  cancelRestart(pairId) {
    clearTimeout(this.restartTimers.get(pairId));
    this.restartTimers.delete(pairId);
  }

  log(pairId, gen, entry) {
    this.store.logEvent(pairId, gen, entry);
  }

  stop(pairId, { status = 'OFF' } = {}) {
    this.cancelRestart(pairId);
    const rt = this.runtimes.get(pairId);
    if (!rt) return;
    clearInterval(rt.targetTimer);
    clearTimeout(rt.reattachTimer);
    rt.reattaching = false;
    this.runtimes.delete(pairId);
    if (!this.runtimes.size) this.#stopSweeper();
    if (rt.page && !rt.page.isClosed()) inject.clearPair(rt.page, pairId);
    this.store.setTargetRead(pairId, null);
    if (status) this.store.setStatus(pairId, status);
  }

  #startSweeper() {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.#sweep(), WATCHDOG_MS);
  }

  #stopSweeper() {
    clearInterval(this.sweeper);
    this.sweeper = null;
  }

  /**
   * One sweep step. Only the pairs that have waited longest are touched, capped
   * at SWEEP_MAX, so the evaluate rate stays flat as pairs are added instead of
   * growing with them - twenty pairs no longer mean twenty messages at once.
   * A pair whose board is being verified after a reload is left alone: it has its
   * own recovery running and must not have a snapshot read through it.
   */
  #sweep() {
    const now = Date.now();
    const due = [];
    for (const [id, rt] of this.runtimes) {
      if (!rt.page || rt.page.isClosed() || rt.reattaching || rt.scanning) continue;
      if (rt.lostAt && rt.verifying) continue;
      if (now - rt.lastGateAt < WATCHDOG_MS) continue;
      due.push([id, rt]);
    }
    if (!due.length) return;
    due.sort((a, b) => a[1].lastGateAt - b[1].lastGateAt);
    for (const [id, rt] of due.slice(0, SWEEP_MAX)) this.#gate(id, rt);
  }

  #gate(id, rt) {
    rt.lastGateAt = Date.now();
    rt.scanning = true;
    const pair = this.store.get(id);
    void inject
      .scanOne(rt.page, id, STALE_MS)
      .then((res) => {
        // No instrumentation in the document and no navigation we were told
        // about: a reload raced a restart. Put the pair back ourselves.
        if (res === false && pair && Date.now() - rt.lastHealAt > 1000) void this.#heal(pair, rt);
      })
      .catch(() => {})
      .finally(() => {
        rt.scanning = false;
      });
  }

  /** One read-only sample of pair `id`'s target zone. Never creates a tab. */
  async #readTarget(id) {
    const rt = this.runtimes.get(id);
    if (!rt || rt.firing || rt.targetBusy) return;
    // A sequence is running somewhere: the mirror can wait a beat, the click
    // path must not queue behind a layout-forcing readText.
    for (const other of this.runtimes.values()) if (other.firing) return;
    const pair = this.store.get(id);
    if (!pair || !pair.clickZone1) return;
    const page = this.bridge.getPage(pair.clickZone1.tabId || pair.targetTabId);
    if (!page) return;
    const zone = pair.clickZone1;
    rt.targetBusy = true;
    try {
      await inject.install(page).catch(() => {});
      const rect = { x: zone.x, y: zone.y, width: zone.width, height: zone.height, vw: zone.vw, vh: zone.vh };
      const text = await inject.readText(page, rect);
      if (this.runtimes.get(id) !== rt) return;
      if (text === null) {
        // No instrumentation in that document: re-inject rather than mirroring
        // nothing until the next reload.
        await inject.install(page, true).catch(() => {});
        return;
      }
      this.store.setTargetRead(id, text);
    } finally {
      rt.targetBusy = false;
    }
  }

  stopAll() {
    for (const pairId of [...this.runtimes.keys()]) this.stop(pairId);
  }

  /** Bring a pair's watcher online. Only ever touches this pair's own tab. */
  async start(pair) {
    this.stop(pair.id, { status: null });
    if (!pair.watchZone) throw new Error('Watch Zone missing');
    if (!pair.clickZone1) throw new Error('Click Zone 1 missing');
    if (!pair.sourceUrl) throw new Error('Source URL missing');
    if (!pair.targetUrl) throw new Error('Target URL missing');

    const zone = pair.watchZone;
    const { page, tabId } = await this.bridge.ensurePage({
      preferredTabId: zone.tabId || pair.sourceTabId,
      url: pair.sourceUrl
    });
    // Prove the tab answers before wiring a handler into it; a reload that is
    // still in flight otherwise kills the very first evaluate.
    await this.bridge.revive(page);
    // Keep the tab rendering at full speed even while it sits in the background.
    await this.bridge.pin(page);

    if (tabId && pair.sourceTabId !== tabId) {
      pair.sourceTabId = tabId;
      this.store.save();
    }

    const rt = {
      gen: pair.generation,
      tabId,
      page,
      prev: null,
      lostAt: 0,
      reattaching: false,
      firing: false,
      scanning: false,
      lastGateAt: 0,
      targetTimer: null,
      targetBusy: false,
      healing: false,
      lastHealAt: 0,
      verifying: false,
      recoveries: 0,
      lastSeenAt: 0,
      lastReported: 0,
      hasBoard: 0
    };
    this.runtimes.set(pair.id, rt);

    page.__mpmHandler = (pid, gen, tokens, ts) => this.onReport(pid, gen, tokens, ts);
    // Hand the whole zone over, including the viewport it was drawn on: the
    // injected collector rescales it if the window has been resized since.
    const rect = { x: zone.x, y: zone.y, width: zone.width, height: zone.height, vw: zone.vw, vh: zone.vh };
    // A navigation started from the other side can still land between revive()
    // and this evaluate; the destroyed context is transient, so retry it (and
    // retry when the write landed in a document that was already going away).
    for (let attempt = 0; ; attempt += 1) {
      const stuck = await inject.setPair(page, pair.id, rt.gen, rect).catch(() => false);
      if (stuck) break;
      if (attempt >= 2) throw new Error('watch zone injection did not stick');
      await sleep(400);
    }

    rt.lastReported = Date.now();
    // Does this document carry board markup at all? A book does, our throwaway
    // fixtures do not - and the shell a dead match reloads into keeps the header
    // score while every market is gone, so digits alone prove nothing there.
    rt.hasBoard = (await this.#boardNodes(page)) > 0 ? 1 : 0;
    this.#startSweeper();
    // Mirror the target zone on the card so a human can see whether it says
    // "PLACE BET" or "ACCEPT ODDS" before arming. Separate idle cadence, and it
    // stands down while a sequence runs so the click path never queues behind it.
    rt.targetTimer = process.env.MPM_NO_TARGET_READ
      ? null
      : setInterval(() => this.#readTarget(pair.id), this.targetReadMs());

    this.store.setStatus(pair.id, pair.armed ? 'ARMED' : 'IDLE');
    this.broadcast('pair', pair);
    this.log(pair.id, rt.gen, { kind: 'watch', message: `watching (${pair.mode}) in tab ${tabId}` });
    return rt;
  }

  async restart(pair) {
    const waiting = [];
    if (!pair.sourceUrl) waiting.push('source URL');
    if (!pair.watchZone) waiting.push('Watch Zone');
    if (!pair.clickZone1) waiting.push('Click Zone 1');
    if (!pair.targetUrl) waiting.push('target URL');
    if (waiting.length) {
      this.stop(pair.id, { status: null });
      this.store.setStatus(pair.id, 'IDLE', { lastError: `waiting for ${waiting.join(' + ')}` });
      return;
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.start(pair);
        return;
      } catch (err) {
        const transient = /Execution context was destroyed|frame was detached|Target closed|navigat/i.test(err.message);
        if (transient && attempt < 1) {
          await sleep(600);
          continue;
        }
        this.stop(pair.id, { status: null });
        this.store.setStatus(pair.id, 'ERROR', { lastError: err.message });
        this.log(pair.id, pair.generation, { kind: 'error', message: `cannot watch: ${err.message}` });
        return;
      }
    }
  }

  /**
   * How many board-ish nodes the document has. Books name their markets and
   * fixtures; a shell left after a dead reload has none of them.
   */
  #boardNodes(page) {
    return page
      .evaluate(() => document.querySelectorAll('[class*=Market], [class*=Fixture], [class*=Participant]').length)
      .catch(() => 1);
  }

  /**
   * A book can reload into a document whose board never renders: the shell is
   * there, our instrumentation sticks, but the watch zone stays empty forever and
   * the score is frozen. Two empty reads on a zone that used to hold digits mean
   * the page dead-ended, so reload it again - a bounded number of times - instead
   * of sitting on a blank board.
   */
  async #verifyBoard(pair, rt) {
    const zone = pair.watchZone;
    if (!zone || !pair.lastRead || rt.verifying) return;
    rt.verifying = true;
    try {
      const rect = { x: zone.x, y: zone.y, width: zone.width, height: zone.height, vw: zone.vw, vh: zone.vh };
      for (let i = 0; i < 2; i += 1) {
        await sleep(2500);
        if (this.runtimes.get(pair.id) !== rt || !rt.page || rt.page.isClosed()) return;
        const t = await inject.readText(rt.page, rect);
        // A dead board still answers with the chrome behind the empty box, so the
        // test is "any digits", not "any text".
        if (!t || !/\d/.test(t)) continue;
        // Digits are not enough on their own: the shell keeps the header score, so
        // ask a document that had board markup for its markets back as well.
        if (!rt.hasBoard) return;
        if ((await this.#boardNodes(rt.page)) > 0) return;
      }
      if (rt.recoveries >= RECOVER_MAX) {
        this.log(pair.id, rt.gen, { kind: 'error', message: 'watch zone stayed empty - board never came back' });
        return;
      }
      rt.recoveries += 1;
      this.log(pair.id, rt.gen, { kind: 'recover', message: `board empty after reload - re-entering the match (${rt.recoveries}/${RECOVER_MAX})` });
      // The score may well have moved while the board was dead and a half-finished
      // route can show another match's digits first: whatever comes back is a new
      // baseline, not an increase over the old one.
      rt.prev = null;
      if (!(await this.#recoverRoute(pair, rt))) {
        await rt.page.reload({ waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      }
    } finally {
      rt.verifying = false;
    }
  }

  /**
   * A human double click: two presses CLICK_GAP apart, the second flagged as the
   * follow-up click. page.mouse.dblclick() fires both presses back to back, which
   * a slow router can swallow, and two plain clicks land as singles.
   */
  async #doubleClick(page, x, y) {
    // move + down/up once, then a second press flagged as the follow-up. A
    // clickCount:2 click on its own sends both presses back to back, which a
    // loading router can swallow; three presses would activate the row twice.
    await page.mouse.move(x, y).catch(() => {});
    await page.mouse.down().catch(() => {});
    await page.mouse.up().catch(() => {});
    await sleep(CLICK_GAP);
    await page.mouse.down({ clickCount: 2 }).catch(() => {});
    await page.mouse.up({ clickCount: 2 }).catch(() => {});
  }

  /**
   * The match route renders nothing when it is only ever reached by a document
   * load; the board comes up when the fixture row is clicked from a rendered
   * list. So: open the in-play list, click the rows until one lands on this
   * pair's own URL, and re-inject. Bounded by the caller.
   */
  async #recoverRoute(pair, rt) {
    const page = rt.page;
    const base = String(pair.sourceUrl || '').split('#')[0].replace(/\/+$/, '');
    if (!page || !base) return false;
    // A data: or about: page has no list route to walk; the caller's plain reload
    // is the only recovery there.
    if (!/^https?:/i.test(base)) return false;
    // The fixture's own id: another match is a decoy whose board still reads like
    // digits, so landing "somewhere on /IP/EV" is not good enough.
    const own = (String(pair.sourceUrl || '').match(/\/IP\/(EV[\w-]+)/i) || [])[1] || '';
    const isOwn = (url) => (own ? url.includes(`/IP/${own}`) : url.includes('/IP/EV'));
    const rowsIn = () =>
      page
        .evaluate(() =>
          [...document.querySelectorAll('[class*=ovm-Fixture]')]
            .filter((e) => (e.innerText || '').trim().length > 6 && e.getBoundingClientRect().height > 30)
            .map((e) => Math.round(e.getBoundingClientRect().y) + 20)
            .filter((y, i, all) => all.indexOf(y) === i)
            .filter((y) => y > 110)
        )
        .catch(() => []);

    await page.goto(`${base}/#/IP/B1`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    let rows = [];
    for (let i = 0; i < 20 && !rows.length; i += 1) {
      await sleep(1500);
      rows = await rowsIn();
    }
    if (!rows.length) return false;

    for (const y of rows.slice(0, 8)) {
      if (this.runtimes.get(pair.id) !== rt || page.isClosed()) return false;
      // The document under the click is still the old one and keeps reporting until
      // the new board mounts, so drop the baseline before the press: whatever the
      // next report shows is a fresh baseline, never an increase over the old board.
      rt.prev = null;
      await this.#doubleClick(page, 120, y);
      for (let i = 0; i < 4; i += 1) {
        await sleep(1000);
        const here = page.url();
        if (here !== `${base}/#/IP/B1` && isOwn(here)) {
          const zone = pair.watchZone;
          const rect = { x: zone.x, y: zone.y, width: zone.width, height: zone.height, vw: zone.vw, vh: zone.vh };
          const stuck = await inject.setPair(page, pair.id, rt.gen, rect).catch(() => false);
          if (stuck) {
            rt.prev = null; // silent baseline: this board is not a score change
            for (let k = 0; k < 3; k += 1) {
              await sleep(2500);
              if (await inject.readText(page, rect)) return true;
            }
          }
          break;
        }
      }
      await page.goto(`${base}/#/IP/B1`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(1500);
      rows = await rowsIn();
      if (!rows.length) return false;
    }
    return false;
  }

  /** Page navigated / reloaded under a live watcher. */
  onNav(tabId) {
    for (const [pairId, rt] of this.runtimes) {
      if (rt.tabId !== tabId) continue;
      const pair = this.store.get(pairId);
      if (!pair) continue;
      const first = !rt.lostAt;
      rt.lostAt = rt.lostAt || Date.now();
      this.store.setStatus(pairId, 'RECONNECTING');
      if (first) this.log(pairId, rt.gen, { kind: 'reconnect', message: 'page reloaded - re-attaching watcher' });
      if (rt.reattaching) continue;
      rt.reattaching = true;
      if (rt.page) {
        // The renderer has to build the new document first: an evaluate that lands
        // in a half-parsed one can hold it back, and a page that never finished
        // booting is exactly the dead board this watcher gets blamed for.
        void rt.page
          .waitForLoadState('domcontentloaded', { timeout: 15000 })
          .catch(() => {})
          .then(() => this.#reattach(pair, rt));
      } else void this.#reattach(pair, rt);
    }
  }

  async #reattach(pair, rt) {
    const zone = pair.watchZone;
    if (!zone) return;
    for (let i = 0; i < REATTACH_TRIES; i += 1) {
      if (this.runtimes.get(pair.id) !== rt) return;
      try {
        if (!rt.page || rt.page.isClosed()) throw new Error('tab closed');
        const stuck = await inject.setPair(rt.page, pair.id, rt.gen, {
          x: zone.x,
          y: zone.y,
          width: zone.width,
          height: zone.height,
          vw: zone.vw,
          vh: zone.vh
        });
        if (!stuck) throw new Error('injection did not stick');
        rt.reattaching = false;
        // The first document may still have been building when the pair started;
        // now that one has fully loaded, learn whether it has board markup at all.
        if (!rt.hasBoard) rt.hasBoard = (await this.#boardNodes(rt.page)) > 0 ? 1 : 0;
        await inject.scanOne(rt.page, pair.id);
        void this.#verifyBoard(pair, rt);
        return;
      } catch {
        await sleep(REATTACH_DELAY);
      }
    }
    rt.reattaching = false;
    if (this.runtimes.get(pair.id) === rt) {
      this.store.setStatus(pair.id, 'ERROR', { lastError: 're-attach failed' });
      this.log(pair.id, rt.gen, { kind: 'error', message: 're-attach failed after page reload' });
    }
  }

  /**
   * Put a pair back into a document that lost its instrumentation without a
   * navigation. One attempt per tick: the watchdog calls this again about a
   * second later if the page is still blank, and the RECONNECTING status keeps
   * the baseline honest while it happens.
   */
  async #heal(pair, rt) {
    const zone = pair.watchZone;
    if (rt.healing || !zone || !rt.page || rt.page.isClosed()) return;
    if (this.runtimes.get(pair.id) !== rt) return;
    rt.healing = true;
    rt.lastHealAt = Date.now();
    this.store.setStatus(pair.id, 'RECONNECTING');
    try {
      const rect = { x: zone.x, y: zone.y, width: zone.width, height: zone.height, vw: zone.vw, vh: zone.vh };
      if (!(await inject.setPair(rt.page, pair.id, rt.gen, rect).catch(() => false))) return;
      if (this.runtimes.get(pair.id) !== rt) return;
      await inject.scanOne(rt.page, pair.id);
    } finally {
      rt.healing = false;
    }
  }

  onPageClosed(tabId) {
    for (const [pairId, rt] of this.runtimes) {
      if (rt.tabId !== tabId) continue;
      const pair = this.store.get(pairId);
      if (!pair) continue;
      rt.page = null;
      this.store.setStatus(pairId, 'ERROR', { lastError: 'watched tab closed' });
      this.log(pairId, rt.gen, { kind: 'error', message: 'watched tab was closed' });
    }
  }

  onReport(pairId, gen, tokens) {
    const rt = this.runtimes.get(pairId);
    if (!rt || rt.gen !== gen) return; // stale report from an old generation
    const pair = this.store.get(pairId);
    if (!pair) return;
    dbg(`report n=${Array.isArray(tokens) ? tokens.length : 'x'} armed=${pair.armed} power=${pair.power} firing=${rt.firing} prev=${Boolean(rt.prev)}`);

    rt.lastSeenAt = Date.now();
    rt.lastReported = Date.now();
    const sides = splitSides(extractValues(tokens));

    if (!sides) {
      this.#markLost(pair, rt);
      return;
    }

    // Confirmation readout for the UI. Recorded on every read so a zone that is
    // moved onto different digits shows the new numbers immediately.
    const prevRead = pair.lastRead;
    const readText = sides.values.join(', ');
    if (!prevRead || prevRead.text !== (sides.single ? `number detected (${readText})` : `numbers detected (${readText})`)) {
      this.store.setRead(pair.id, sides.values);
      if (!prevRead) {
        this.log(pair.id, rt.gen, {
          kind: 'read',
          message: `${sides.single ? 'number detected' : 'numbers detected'} (${readText}) - not armed until you turn power on`
        });
        this.broadcast('pair', pair);
      }
    }

    if (rt.firing) {
      pair.lastDetected = { at: new Date().toISOString(), home: sides.home, away: sides.away };
      return;
    }

    if (rt.lostAt) {
      rt.lostAt = 0;
      rt.recoveries = 0;
      this.store.setStatus(pair.id, pair.armed && pair.power === 'ON' ? 'ARMED' : 'IDLE');
      this.log(pair.id, rt.gen, { kind: 'reconnect', message: 'digits back in watch zone - re-baselined' });
    }

    if (!rt.prev) {
      rt.prev = sides;
      pair.lastDetected = { at: new Date().toISOString(), home: sides.home, away: sides.away, baseline: true };
      this.store.setStatus(pair.id, pair.armed && pair.power === 'ON' ? 'ARMED' : 'IDLE');
      this.broadcast('pair', pair);
      return;
    }

    const delta = tracked(rt.prev, sides, pair.mode);
    const increased = delta.after > delta.before;
    const before = rt.prev;
    rt.prev = sides;

    if (sides.home !== before.home || sides.away !== before.away) {
      pair.previousDetected = { at: new Date().toISOString(), home: before.home, away: before.away };
      pair.lastDetected = { at: new Date().toISOString(), home: sides.home, away: sides.away };
      this.broadcast('pair', pair);
    }
    if (!increased) return;

    if (pair.power !== 'ON' || !pair.armed) {
      this.log(pair.id, rt.gen, {
        kind: 'increase',
        message: `increase ${delta.before}->${delta.after} (not armed, nothing clicked)`
      });
      return;
    }
    void this.#fire(pair, rt);
  }

  #markLost(pair, rt) {
    const now = Date.now();
    if (!rt.lostAt) {
      rt.lostAt = now;
      this.store.setStatus(pair.id, 'RECONNECTING');
      return;
    }
    if (now - rt.lostAt > GRACE_MS && rt.prev) {
      rt.prev = null; // long gap: drop the baseline, next read is a silent baseline
    }
  }

  async #fire(pair, rt) {
    rt.firing = true;
    // Atomic single-shot lock. No generation bump here: the snapshot has to stay
    // valid while the sequence runs.
    pair.armed = false;
    this.store.save();

    // Clicks belong to the target tab, which may differ from the watched one.
    // If the target tab is gone we keep the watched page (single-tab workflows).
    let clickPage = rt.page;
    const targetTabId = pair.clickZone1?.tabId || pair.targetTabId;
    if (targetTabId && targetTabId !== rt.tabId) {
      const candidate = this.bridge.getPage(targetTabId);
      if (candidate && !candidate.isClosed()) clickPage = candidate;
    }

    const snapshot = {
      gen: pair.generation,
      page: clickPage,
      click1: { ...pair.clickZone1 },
      click2: pair.clickZone2 ? { ...pair.clickZone2 } : null,
      delayMs: pair.delayMs,
      dryRun: pair.dryRun,
      detectedAt: new Date().toISOString()
    };

    this.store.setStatus(pair.id, 'TRIGGERED');
    this.broadcast('pair', pair);
    this.log(pair.id, snapshot.gen, {
      kind: 'detected',
      message: `increase detected -> fire step 1 (delay ${snapshot.delayMs}ms${snapshot.dryRun ? ', dry-run' : ''})`,
      detectedAt: snapshot.detectedAt,
      totalMs: 0
    });

    await this.executor.runTwoStep({
      pair,
      snapshot,
      log: (entry) => this.log(pair.id, snapshot.gen, entry),
      onDone: () => {
        rt.firing = false;
      }
    });

    if (this.runtimes.get(pair.id) !== rt) return;
    this.store.setStatus(pair.id, pair.power === 'ON' ? 'IDLE' : 'OFF');
    this.broadcast('pair', pair);
  }
}

module.exports = { Watcher, extractValues, splitSides };
