'use strict';

/**
 * In-page instrumentation.
 *
 * Everything here is scoped by a rectangle that belongs to exactly one pair.
 * The rectangle is sampled with elementFromPoint, so only elements physically
 * inside the pair's Watch Zone can ever produce a number. Pair A's zone cannot
 * read pair B's digits.
 *
 * Skeleton / refresh immunity comes from parsing only real digit text nodes and
 * from reporting an empty token list when the zone holds no valid digits, which
 * drives the RECONNECTING -> silent re-baseline path in watcher.js.
 */

const exposed = new WeakSet();

function pageInit() {
  if (window.__mpm && window.__mpm.v === 5) return true;

  const api = {
    v: 5,
    pairs: new Map(),
    lastSent: new Map(),
    raf: 0,
    timer: 0,
    observer: null,
    pending: false,
    vis: null,
    // Zone-scoped dirty set. A page that ticks a clock in its header mutates all
    // the time; only mutations that actually intersect a Watch Zone are allowed
    // to schedule a collect, or the watchdog would pay the full grid walk for
    // every ticker frame.
    dirty: new Set(),
    lastScanAt: new Map(),
    lastText: new WeakMap(),
    // Records collapsed to distinct nodes for the current batch, reused so a
    // hydration storm does not allocate (see markDirty).
    batch: new Set()
  };
  window.__mpm = api;

  const SKIP = '#mpm-picker, #mpm-hud, script, style, noscript';

  function visible(el) {
    if (!el || !(el instanceof Element)) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) < 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  }

  function parseColor(raw) {
    const m = /rgba?\(([^)]+)\)/.exec(raw || '');
    if (!m) return null;
    const parts = m[1].split(',').map((n) => parseFloat(n));
    const a = parts.length > 3 ? parts[3] : 1;
    if (a === 0) return null;
    return { r: parts[0], g: parts[1], b: parts[2] };
  }

  function luminance(c) {
    return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
  }

  function backgroundOf(el) {
    let node = el;
    while (node && node instanceof Element) {
      const bg = parseColor(getComputedStyle(node).backgroundColor);
      if (bg) return bg;
      node = node.parentElement;
    }
    return { r: 255, g: 255, b: 255 };
  }

  function strongToken(el) {
    const fg = parseColor(getComputedStyle(el).color);
    if (!fg) return false;
    return Math.abs(luminance(fg) - luminance(backgroundOf(el))) > 0.12;
  }

  function tokenFromRange(node, start, len) {
    const range = document.createRange();
    try {
      range.setStart(node, start);
      range.setEnd(node, start + len);
    } catch {
      return null;
    }
    const r = range.getBoundingClientRect();
    if (r.width < 0.5 || r.height < 0.5) return null;
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }

  function bounds(rect) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // The window may have been resized since the box was drawn. Scale the
    // rectangle by the viewport ratio so it keeps covering the same spot.
    if (rect.vw && rect.vh && (rect.vw !== vw || rect.vh !== vh)) {
      const kx = vw / rect.vw;
      const ky = vh / rect.vh;
      rect = { x: rect.x * kx, y: rect.y * ky, width: rect.width * kx, height: rect.height * ky };
    }
    const x0 = Math.max(0, rect.x);
    const y0 = Math.max(0, rect.y);
    const x1 = Math.min(vw, rect.x + rect.width);
    const y1 = Math.min(vh, rect.y + rect.height);
    if (x1 - x0 < 2 || y1 - y0 < 2) return null;
    return { x0, y0, x1, y1, vw, vh };
  }

  function hitsIn(b) {
    const hits = [];
    // 4x3 samples. Twice that density bought nothing: the roots are taken two
    // hops above each hit, so neighbouring samples collapse onto the same nodes
    // while every extra sample costs a hit test.
    const stepX = Math.max(4, (b.x1 - b.x0) / 4);
    const stepY = Math.max(4, (b.y1 - b.y0) / 3);
    for (let x = b.x0 + 1; x < b.x1; x += stepX) {
      for (let y = b.y0 + 1; y < b.y1; y += stepY) {
        const el = document.elementFromPoint(Math.min(x, b.vw - 1), Math.min(y, b.vh - 1));
        if (el && !el.closest(SKIP)) hits.push(el);
      }
    }
    return hits;
  }

  function rootsIn(b) {
    const roots = new Set();
    for (const hit of hitsIn(b)) {
      let el = hit;
      let hops = 0;
      while (el && hops < 2) {
        el = el.parentElement;
        hops += 1;
      }
      if (el && !el.closest(SKIP)) roots.add(el);
    }
    return roots;
  }

  function collect(rect) {
    const b = bounds(rect);
    if (!b) return { tokens: [], inView: false };
    const { x0, y0, x1, y1, vw, vh } = b;
    const roots = rootsIn(b);

    const seenNodes = new Set();
    const strongCache = new Map();
    const isStrong = (el) => {
      if (!strongCache.has(el)) strongCache.set(el, strongToken(el));
      return strongCache.get(el);
    };
    const tokens = [];
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const t = node.nodeValue;
          if (!t || !/\d/.test(t)) return NodeFilter.FILTER_REJECT;
          const host = node.parentElement;
          if (!host || host.closest(SKIP) || !visible(host)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      let node;
      while ((node = walker.nextNode())) {
        if (seenNodes.has(node)) continue;
        seenNodes.add(node);
        const isStrongToken = isStrong(node.parentElement);
        const re = /\d{1,4}/g;
        let m;
        while ((m = re.exec(node.nodeValue))) {
          const box = tokenFromRange(node, m.index, m[0].length);
          if (!box) continue;
          const inside = box.x >= x0 - 2 && box.x <= x1 + 2 && box.y >= y0 - 2 && box.y <= y1 + 2;
          if (!inside) continue;
          tokens.push({ text: m[0], x: Math.round(box.x), y: Math.round(box.y), strong: isStrongToken });
        }
      }
    }
    tokens.sort((a, b) => a.x - b.x || a.y - b.y);
    return { tokens, inView: true };
  }

  function report(pid, force) {
    const entry = api.pairs.get(pid);
    if (!entry) return;
    api.lastScanAt.set(pid, Date.now());
    api.dirty.delete(pid);
    const { tokens } = collect(entry.rect);
    const sig = tokens.map((t) => `${t.text}@${t.x},${t.y}`).join('|');
    const prev = api.lastSent.get(pid) || { sig: null, at: 0 };
    const now = Date.now();
    if (!force && sig === prev.sig && now - prev.at < 250) return;
    api.lastSent.set(pid, { sig, at: now });
    const fn = window.__mpmReport;
    if (typeof fn === 'function') {
      try {
        fn(pid, entry.gen, tokens, now);
      } catch {
        /* binding gone; the Node watchdog recovers */
      }
    }
  }

  // Browsers stop servicing requestAnimationFrame in a hidden or occluded tab
  // (roughly one frame per second, or none at all once frozen), so deferring a
  // change to the next frame can add a second or more of latency. A zero-delay
  // timer still runs there, which keeps a background score tab reporting at
  // timer speed. Visible tabs keep the frame-aligned path.
  function flush(force) {
    const now = Date.now();
    for (const pid of api.pairs.keys()) {
      // Untouched zones skip the collect entirely; this is what keeps a page
      // with a running clock from costing a grid walk per frame.
      if (!force && !api.dirty.has(pid) && now - (api.lastScanAt.get(pid) || 0) < 900) continue;
      report(pid, true);
    }
  }

  function schedule(force) {
    if (document.hidden) {
      if (api.pending) return;
      api.pending = true;
      setTimeout(() => {
        api.pending = false;
        flush(force);
      }, 0);
      return;
    }
    if (api.raf) return;
    api.raf = requestAnimationFrame(() => {
      api.raf = 0;
      flush(force);
    });
  }

  // Which pairs does this mutation batch touch? A real book throws tens of
  // thousands of records at the observer while it hydrates, so the cost per
  // record has to be near zero:
  //  - an unchanged rewrite is dropped by comparing a text node with its own
  //    oldValue (no string is built at all),
  //  - only small containers get a textContent compare; building one for a big
  //    container is an O(subtree) walk and the container will be visited again,
  //  - the batch is collapsed to distinct nodes first, so a node that flickers
  //    200 times costs one rect read, not 200,
  //  - past RECT_MAX distinct nodes the whole board is marked and the layout
  //    reads stop, because the page is obviously changing everywhere.
  const BULK = 400;
  const RECT_MAX = 60;

  function markDirty(records) {
    const pairs = api.pairs;
    if (!pairs.size) return;
    const nodes = api.batch;
    nodes.clear();
    const bulk = records.length > BULK;
    for (const rec of records) {
      const target = rec.target;
      if (!target) continue;
      if (target.nodeType === 3) {
        if (rec.oldValue === target.nodeValue) continue;
        if (target.parentElement) nodes.add(target.parentElement);
        continue;
      }
      if (target.nodeType !== 1 || !target.isConnected) continue;
      if (rec.type === 'childList' && !bulk && target.childElementCount <= 8) {
        const text = target.textContent;
        if (api.lastText.get(target) === text) continue;
        api.lastText.set(target, text);
      }
      nodes.add(target);
    }
    if (!nodes.size) return;

    let n = 0;
    for (const node of nodes) {
      if (n >= RECT_MAX) {
        for (const pid of pairs.keys()) api.dirty.add(pid);
        return;
      }
      if (!node.isConnected || node.closest(SKIP)) continue;
      n += 1;
      const r = node.getBoundingClientRect();
      for (const [pid, entry] of pairs) {
        const b = bounds(entry.rect);
        if (!b) continue;
        if (r.bottom >= b.y0 - 4 && r.top <= b.y1 + 4 && r.right >= b.x0 - 4 && r.left <= b.x1 + 4) api.dirty.add(pid);
      }
    }
  }

  api.setPair = (pid, gen, rect) => {
    api.pairs.set(pid, { gen, rect });
    api.lastSent.delete(pid);
    api.lastScanAt.delete(pid);
    api.dirty.delete(pid);
    setTimeout(() => report(pid, true), 30);
  };

  api.clearPair = (pid) => {
    api.pairs.delete(pid);
    api.lastSent.delete(pid);
    api.lastScanAt.delete(pid);
    api.dirty.delete(pid);
  };

  api.scanOne = (pid, staleMs) => {
    if (!api.pairs.has(pid)) return { fired: false, inst: true };
    const now = Date.now();
    const dirty = api.dirty.has(pid);
    const stale = now - (api.lastScanAt.get(pid) || 0) > (staleMs || 900);
    // A zone that animates constantly is still capped: the collect is cheap but
    // not free, and the Node side has its own cadence anyway.
    if (!dirty && !stale) return { fired: false, inst: true };
    if (dirty && now - (api.lastScanAt.get(pid) || 0) < 110) return { fired: false, inst: true };
    // Not forced: an unchanged number is deduped by the send path, so a page that
    // rewrites its DOM without changing the value cannot turn into a report storm.
    report(pid, false);
    return { fired: true, inst: true };
  };

  // Sample points for the text mirror: the middle first, then a grid. One
  // topmost sample per point used to give up the instant a sticky header, a
  // tooltip or a transparent veil sat over the box - that was the "it only reads
  // the text sometimes" behaviour.
  function probePoints(b) {
    const points = [{ x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 }];
    const stepX = Math.max(4, (b.x1 - b.x0) / 4);
    const stepY = Math.max(4, (b.y1 - b.y0) / 3);
    for (let y = b.y0 + 1; y < b.y1; y += stepY) {
      for (let x = b.x0 + 1; x < b.x1; x += stepX) {
        points.push({ x: Math.min(x, b.vw - 1), y: Math.min(y, b.vh - 1) });
      }
    }
    return points;
  }

  // A book that renders its slip inside a same-origin frame has no text on the
  // element the point lands on; read through it when the DOM allows. Cross-origin
  // frames throw on access and fall back to the element's own (empty) text.
  function frameText(fr) {
    try {
      const doc = fr.contentDocument;
      if (!doc || !doc.body) return '';
      return (doc.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    } catch {
      return '';
    }
  }

  // Read-only mirror of a zone: the rendered words the site shows there, so the
  // dashboard can show what the click would currently land on. It never touches
  // the click path - same sampling as collect(), no dispatch. The tightest
  // text-bearing element wins, so a zone over a button reads the button
  // ("PLACE BET"), not the whole panel behind it.
  api.readText = (rect) => {
    const b = bounds(rect);
    if (!b) return '';
    const textOf = (el) =>
      (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value || '' : el.innerText || '')
        .replace(/\s+/g, ' ')
        .trim();
    const texts = [];
    const keep = (text) => {
      // Prefer the tightest crop: a shorter reading of text we already hold wins,
      // a wider one of the same text is dropped. This is what keeps a zone on a
      // button reading "PLACE BET" instead of the whole panel behind it.
      for (let i = 0; i < texts.length; i += 1) {
        const have = texts[i];
        if (have === text) return;
        if (have.includes(text)) {
          texts[i] = text;
          return;
        }
        if (text.includes(have)) return;
      }
      texts.push(text);
    };
    // innerText forces layout, so this runs on a budget: stop at the first point
    // that yields a readable element - that topmost hit is exactly what a click
    // would land on anyway - and never grind through every point.
    const t0 = performance.now();
    for (const point of probePoints(b)) {
      for (const hit of document.elementsFromPoint(point.x, point.y)) {
        if (hit.closest(SKIP)) continue;
        // A frame's own text is not part of its parent's innerText, so climbing
        // out of it only loses detail.
        if (hit instanceof HTMLIFrameElement) {
          const inner = frameText(hit);
          if (inner) {
            keep(inner);
            break;
          }
        }
        let el = hit;
        let text = '';
        // Climb to the widest text that still fits in a readout: the tightest node
        // is often a badge ("0") while the useful words sit one level up ("BET 1
        // 0"). Anything past 40 characters is the panel behind the box.
        for (let hops = 0; el && hops <= 3; hops += 1, el = el.parentElement) {
          const t = textOf(el);
          if (!t) continue;
          if (t.length > 40) break;
          if (t.length > text.length) text = t.slice(0, 40);
          if (hops === 3) break;
        }
        if (!text) continue; // icon, canvas or empty box: try the element beneath
        keep(text);
        break;
      }
      if (texts.length || performance.now() - t0 > 25) break;
    }
    if (!texts.length) return '';
    return texts.slice(0, 2).join(' / ').slice(0, 120);
  };

  // Frame-independent proof that a dispatched input reached this document. The
  // browser acks Input.dispatchMouseEvent whether or not the renderer took it,
  // so the executor compares this counter instead of trusting the ack.
  api.inputs = 0;
  if (!api.beat) {
    api.beat = () => {
      api.inputs += 1;
    };
    document.addEventListener('mousedown', api.beat, true);
    document.addEventListener('pointerdown', api.beat, true);
  }

  api.stop = () => {
    api.pairs.clear();
    api.lastSent.clear();
    api.lastScanAt.clear();
    api.dirty.clear();
    api.batch.clear();
    api.pending = false;
    if (api.observer) api.observer.disconnect();
    api.observer = null;
    if (api.vis) document.removeEventListener('visibilitychange', api.vis);
    api.vis = null;
    if (api.timer) clearInterval(api.timer);
    api.timer = 0;
  };

  if (!api.observer) {
    api.observer = new MutationObserver((records) => {
      markDirty(records);
      if (api.dirty.size) schedule(false);
    });
    api.observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'data-score', 'data-value'],
      characterDataOldValue: true
    });
  }
  if (!api.vis) {
    // A tab that just became visible has been holding a stale view: sample it at
    // once instead of waiting for the next mutation.
    api.vis = () => {
      if (!document.hidden) {
        api.pending = false;
        flush(true);
      }
    };
    document.addEventListener('visibilitychange', api.vis);
  }
  if (!api.timer) {
    // Mostly a cheap no-op beat (untouched zones skip the collect), with a forced
    // one every sixth beat so a zone that changes without a DOM mutation - a
    // canvas scoreboard - still gets read out on this side.
    api.beats = 0;
    api.timer = setInterval(() => {
      api.beats += 1;
      flush(api.beats % 6 === 0);
    }, 700);
  }

  return true;
}

async function install(page, force = false) {
  // Cached per page: the target mirror calls this on every tick and must not
  // pay an extra evaluate. A navigation wipes the injected script, so the
  // callers that write a pair force it (and readText clears the flag on null).
  if (page.__mpmInstalled && !force) return;
  if (!exposed.has(page)) {
    try {
      await page.exposeFunction('__mpmReport', (pid, gen, tokens, ts) => {
        if (page.__mpmHandler) page.__mpmHandler(pid, gen, tokens, ts);
      });
      exposed.add(page);
    } catch (err) {
      if (!/already registered/i.test(err.message)) throw err;
      exposed.add(page);
    }
  }
  await page.evaluate(pageInit);
  page.__mpmInstalled = true;
}

async function setPair(page, pid, gen, rect) {
  await install(page, true);
  // Returns whether the pair really landed: against a document that is being
  // replaced the evaluate can succeed and still be thrown away with the old DOM.
  return page.evaluate(
    ([id, g, r]) => {
      if (!window.__mpm || !window.__mpm.setPair) return false;
      window.__mpm.setPair(id, g, r);
      return window.__mpm.pairs.has(id);
    },
    [pid, gen, rect]
  );
}

async function clearPair(page, pid) {
  if (!page || page.isClosed()) return;
  try {
    await page.evaluate((id) => {
      if (window.__mpm && window.__mpm.clearPair) window.__mpm.clearPair(id);
    }, pid);
  } catch {
    /* page busy or gone */
  }
}

/**
 * Conditional scan: the page decides from its own zone-scoped dirty set whether a
 * collect is warranted, so an untouched zone costs one tiny evaluate and no
 * layout work. `staleMs` is the liveness fallback - a page whose timers are
 * clamped (or frozen outright) still gets collected on Node's cadence.
 * Returns {fired, inst}; false means "no instrumentation in this document".
 */
async function scanOne(page, pid, staleMs) {
  if (!page || page.isClosed()) return false;
  const call = page
    .evaluate(([id, stale]) => {
      if (!window.__mpm || !window.__mpm.scanOne) return false;
      return window.__mpm.scanOne(id, stale);
    }, [pid, staleMs || 900])
    .catch(() => false);
  return Promise.race([call, new Promise((r) => setTimeout(() => r(undefined), 400))]);
}

/**
 * Read the page's input counter, and describe what sits at `point` while the same
 * evaluate is open. -1 means the page is not instrumented (or is mid-navigation),
 * so a caller can skip verification rather than retry blindly.
 */
async function inputStamp(page, point) {
  if (!page || page.isClosed()) return { inputs: -1, hit: null };
  try {
    return await page.evaluate(
      ([x, y]) => {
        let hit = null;
        if (x != null && y != null) {
          const el = document.elementFromPoint(x, y);
          if (el) {
            hit = {
              tag: el.tagName.toLowerCase(),
              text: (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60)
            };
          }
        }
        return { inputs: window.__mpm ? window.__mpm.inputs : -1, hit };
      },
      [point ? point.centerX : null, point ? point.centerY : null]
    );
  } catch {
    return { inputs: -1, hit: null };
  }
}

/** Has any input reached the page since `before`? Undefined when unknown. */
async function inputSince(page, before) {
  const now = (await inputStamp(page)).inputs;
  if (now < 0) return undefined;
  return now > before;
}

/**
 * The words rendered inside `rect` right now ('' when the box is empty, null
 * when the page cannot answer). Read-only: nothing is dispatched.
 */
async function readText(page, rect) {
  if (!page || page.isClosed()) return null;
  const call = page
    .evaluate((r) => (window.__mpm && window.__mpm.readText ? window.__mpm.readText(r) : null), rect)
    .catch(() => null);
  const text = await Promise.race([call, new Promise((r) => setTimeout(() => r(null), 400))]);
  // null means "this document has no instrumentation" (mid-navigation): forget
  // the cached install so the next tick reinjects instead of reading nothing.
  if (text === null) page.__mpmInstalled = false;
  return text;
}

module.exports = { install, setPair, clearPair, scanOne, readText, pageInit, inputStamp, inputSince, exposed };



