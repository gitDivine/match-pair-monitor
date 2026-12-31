'use strict';

/**
 * Persistent config store.
 *
 * Every pair owns its own zones, watch mode and delay. Nothing is shared, so a
 * watcher belonging to pair A can never reach pair B's click zones.
 *
 * `generation` is the isolation primitive: any state-changing operation on a
 * pair bumps it, and every async step (in-page report, queued click, pending
 * timer) carries the generation it was born with and is discarded when it no
 * longer matches.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIG_PATH = path.join(__dirname, '..', 'config.json');
const ZONES_DIR = path.join(__dirname, '..', 'zones');
const LOG_LIMIT = 40;
const NOTE_LIMIT = 2000;

const MODES = new Set(['home', 'away', 'both']);

function nowIso() {
  return new Date().toISOString();
}

function clampDelay(value, fallback = 500) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(60000, Math.max(0, Math.round(n)));
}

function emptyPair(label) {
  return {
    id: crypto.randomUUID(),
    label: label || 'New pair',
    generation: 1,
    power: 'OFF',
    armed: false,
    dryRun: false,
    mode: 'both',
    note: '',
    delayMs: 500,
    sourceUrl: '',
    targetUrl: '',
    sourceTabId: null,
    targetTabId: null,
    watchZone: null,
    clickZone1: null,
    clickZone2: null,
    lastDetected: null,
    previousDetected: null,
    lastRead: null,
    lastTargetRead: null,
    lastEvent: null,
    log: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
}

function normalizeZone(zone) {
  if (!zone || typeof zone !== 'object') return null;
  const x = Number(zone.x);
  const y = Number(zone.y);
  const width = Number(zone.width);
  const height = Number(zone.height);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width < 2 || height < 2) return null;
  const rx = Math.max(0, Math.round(x));
  const ry = Math.max(0, Math.round(y));
  const rw = Math.max(2, Math.round(width));
  const rh = Math.max(2, Math.round(height));
  return {
    tabId: zone.tabId || null,
    x: rx,
    y: ry,
    width: rw,
    height: rh,
    centerX: Math.round(rx + rw / 2),
    centerY: Math.round(ry + rh / 2),
    // Viewport the rectangle was drawn on; lets reads and clicks follow a
    // resized window instead of pointing at the old layout.
    vw: Number(zone.vw) > 0 ? Math.round(Number(zone.vw)) : null,
    vh: Number(zone.vh) > 0 ? Math.round(Number(zone.vh)) : null,
    capturedAt: zone.capturedAt || nowIso()
  };
}

class Store {
  constructor() {
    this.pairs = [];
    this.listeners = new Set();
    this.saveTimer = null;
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(CONFIG_PATH)) {
        // Strip a UTF-8 BOM: PowerShell's Set-Content adds one and JSON.parse chokes on it.
        const text = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
        const raw = JSON.parse(text);
        const list = Array.isArray(raw) ? raw : Array.isArray(raw.pairs) ? raw.pairs : [];
        this.pairs = list.map((p) => this.#hydrate(p));
      }
    } catch (err) {
      console.error('[store] config.json unreadable, starting empty:', err.message);
      this.pairs = [];
    }
    // Nothing is ever auto-armed across a restart.
    for (const pair of this.pairs) {
      pair.power = 'OFF';
      pair.armed = false;
      pair.lastTargetRead = null;
    }
  }

  #hydrate(raw) {
    const base = emptyPair(raw.label);
    return {
      ...base,
      ...raw,
      id: raw.id || base.id,
      generation: Number.isFinite(Number(raw.generation)) ? Number(raw.generation) : 1,
      power: raw.power === 'ON' ? 'ON' : 'OFF',
      armed: Boolean(raw.armed),
      dryRun: Boolean(raw.dryRun),
      mode: MODES.has(raw.mode) ? raw.mode : 'both',
      note: typeof raw.note === 'string' ? raw.note.slice(0, NOTE_LIMIT) : '',
      delayMs: clampDelay(raw.delayMs),
      sourceUrl: typeof raw.sourceUrl === 'string' ? raw.sourceUrl : '',
      targetUrl: typeof raw.targetUrl === 'string' ? raw.targetUrl : '',
      sourceTabId: raw.sourceTabId || null,
      targetTabId: raw.targetTabId || null,
      watchZone: normalizeZone(raw.watchZone),
      clickZone1: normalizeZone(raw.clickZone1),
      clickZone2: normalizeZone(raw.clickZone2),
      log: Array.isArray(raw.log) ? raw.log.slice(-LOG_LIMIT) : []
    };
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #emit(pair, kind = 'update') {
    for (const fn of this.listeners) {
      try {
        fn(pair, kind);
      } catch (err) {
        console.error('[store] listener failed:', err.message);
      }
    }
  }

  save() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 150);
  }

  flush() {
    const payload = JSON.stringify({ version: 1, updatedAt: nowIso(), pairs: this.pairs }, null, 2);
    const tmp = `${CONFIG_PATH}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, CONFIG_PATH);
    } catch (err) {
      console.error('[store] save failed:', err.message);
    }
  }

  /** Cancel any pending debounced write (used by tests that own the file). */
  dispose() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  list() {
    return this.pairs;
  }

  get(id) {
    return this.pairs.find((p) => p.id === id) || null;
  }

  create(label) {
    const pair = emptyPair(label);
    // New pairs are always born disarmed and OFF.
    this.pairs.push(pair);
    this.save();
    this.#emit(pair, 'create');
    return pair;
  }

  duplicate(id) {
    const src = this.get(id);
    if (!src) return null;
    const copy = {
      ...JSON.parse(JSON.stringify(src)),
      id: crypto.randomUUID(),
      label: `${src.label} (copy)`,
      generation: 1,
      power: 'OFF',
      armed: false,
      status: 'OFF',
      lastError: null,
      lastDetected: null,
      previousDetected: null,
      lastEvent: null,
      log: [],
      createdAt: nowIso(),
      updatedAt: nowIso()
    };
    this.pairs.push(copy);
    this.save();
    this.#emit(copy, 'create');
    return copy;
  }

  remove(id) {
    const idx = this.pairs.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    const [pair] = this.pairs.splice(idx, 1);
    this.save();
    this.#emit(pair, 'delete');
    return pair;
  }

  bump(pair) {
    pair.generation += 1;
    pair.updatedAt = nowIso();
    return pair.generation;
  }

  /** Patch config/UI fields. Power, url, mode and dry-run changes bump generation. */
  patch(id, patch, { silent = false } = {}) {
    const pair = this.get(id);
    if (!pair) return null;
    let bumped = false;

    if (typeof patch.label === 'string') pair.label = patch.label.slice(0, 120);

    // A note is free text for the human only: never bumps the generation, so
    // writing one while an armed pair runs does not disturb the watcher.
    if (typeof patch.note === 'string') {
      pair.note = patch.note.slice(0, NOTE_LIMIT);
      this.save();
    }

    if (typeof patch.sourceUrl === 'string' && patch.sourceUrl.trim() !== pair.sourceUrl) {
      pair.sourceUrl = patch.sourceUrl.trim();
      pair.watchZone = null; // the zone is page-specific, must be re-picked
      pair.sourceTabId = null;
      this.bump(pair);
      bumped = true;
    }

    if (typeof patch.targetUrl === 'string' && patch.targetUrl.trim() !== pair.targetUrl) {
      pair.targetUrl = patch.targetUrl.trim();
      pair.clickZone1 = null;
      pair.clickZone2 = null;
      pair.targetTabId = null;
      pair.lastTargetRead = null;
      this.bump(pair);
      bumped = true;
    }

    if (typeof patch.mode === 'string' && MODES.has(patch.mode) && patch.mode !== pair.mode) {
      pair.mode = patch.mode;
      this.bump(pair);
      bumped = true;
    }

    if (patch.delayMs !== undefined) {
      pair.delayMs = clampDelay(patch.delayMs, pair.delayMs);
    }

    if (typeof patch.dryRun === 'boolean' && patch.dryRun !== pair.dryRun) {
      pair.dryRun = patch.dryRun;
      this.bump(pair);
      bumped = true;
    }

    if (patch.armed !== undefined) {
      const want = Boolean(patch.armed);
      if (want !== pair.armed) {
        pair.armed = want;
        this.bump(pair);
        bumped = true;
      }
    }

    if (patch.power !== undefined) {
      const want = patch.power === 'ON' ? 'ON' : 'OFF';
      if (want !== pair.power) {
        pair.power = want;
        if (want === 'OFF') pair.armed = false;
        this.bump(pair);
        bumped = true;
      }
    }

    pair.updatedAt = nowIso();
    this.save();
    if (!silent) this.#emit(pair, bumped ? 'bump' : 'update');
    return pair;
  }

  setZone(id, which, zone) {
    const pair = this.get(id);
    if (!pair) return null;
    const key = which === 'watch' ? 'watchZone' : which === 'click2' ? 'clickZone2' : 'clickZone1';
    pair[key] = normalizeZone(zone);
    if (pair[key] && pair[key].tabId) {
      if (which === 'watch') pair.sourceTabId = pair[key].tabId;
      else pair.targetTabId = pair[key].tabId;
    }
    if (which !== 'watch') pair.lastTargetRead = null;
    pair.updatedAt = nowIso();
    this.bump(pair);
    this.save();
    this.#emit(pair, 'bump');
    return pair;
  }

  /**
   * Readout of the last successful watch-zone read. This is what the UI shows
   * for confirmation: "number detected (7)" for one token, "numbers detected
   * (2, 1)" for two. Values are ordered left to right.
   */
  setRead(id, values, extra = {}) {
    const pair = this.get(id);
    if (!pair) return null;
    const nums = (values || []).map(Number).filter((n) => Number.isFinite(n));
    pair.lastRead = nums.length
      ? {
          at: nowIso(),
          count: nums.length,
          values: nums,
          text: `${nums.length > 1 ? 'numbers detected' : 'number detected'} (${nums.join(', ')})`,
          ...extra
        }
      : null;
    this.#emit(pair, 'read');
    return pair;
  }

  /**
   * What the target zone currently shows, straight off the page ("PLACE BET",
   * "ACCEPT ODDS"). A readout only - detection never looks at it. Emits only on
   * an actual change so a 3/s poll does not flood the socket.
   */
  setTargetRead(id, text) {
    const pair = this.get(id);
    if (!pair) return null;
    // null means "not reading at all" (stopped, or nothing instrumented there);
    // an empty string is a real read of a box that holds no text, so the card can
    // say "blank" instead of forever showing an old value.
    const isClear = text === null;
    const clean = typeof text === 'string' ? text.trim().slice(0, 120) : '';
    const prevText = pair.lastTargetRead ? pair.lastTargetRead.text : null;
    if ((isClear ? null : clean) === prevText) return pair;
    pair.lastTargetRead = isClear ? null : { at: nowIso(), text: clean };
    this.#emit(pair, 'read');
    return pair;
  }

  setStatus(id, status, extra = {}) {
    const pair = this.get(id);
    if (!pair) return null;
    pair.status = status;
    Object.assign(pair, extra);
    this.#emit(pair, 'status');
    return pair;
  }

  logEvent(id, generation, entry) {
    const pair = this.get(id);
    if (!pair) return null;
    const row = { at: nowIso(), generation, ...entry };
    pair.log.push(row);
    if (pair.log.length > LOG_LIMIT) pair.log.splice(0, pair.log.length - LOG_LIMIT);
    pair.lastEvent = row;
    this.save();
    this.#emit(pair, 'log');
    return row;
  }

  killAll() {
    const touched = [];
    for (const pair of this.pairs) {
      if (pair.power === 'ON' || pair.armed) {
        pair.power = 'OFF';
        pair.armed = false;
        this.bump(pair);
        touched.push(pair);
      }
    }
    this.save();
    for (const pair of touched) this.#emit(pair, 'bump');
    return touched;
  }

  publicState() {
    return {
      pairs: this.pairs,
      activeCount: this.pairs.filter((p) => p.power === 'ON').length,
      armedCount: this.pairs.filter((p) => p.power === 'ON' && p.armed).length,
      total: this.pairs.length
    };
  }
}

module.exports = { Store, ZONES_DIR, clampDelay, CONFIG_PATH };
