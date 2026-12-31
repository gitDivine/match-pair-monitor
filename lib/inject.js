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
  if (window.__mpm && window.__mpm.v === 3) return true;

  const api = {
    v: 3,
    pairs: new Map(),
    lastSent: new Map(),
    raf: 0,
    timer: 0,
    observer: null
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

  function collect(rect) {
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
    if (x1 - x0 < 2 || y1 - y0 < 2) return { tokens: [], inView: false };

    const roots = new Set();
    const stepX = Math.max(4, (x1 - x0) / 5);
    const stepY = Math.max(4, (y1 - y0) / 4);
    for (let x = x0 + 1; x < x1; x += stepX) {
      for (let y = y0 + 1; y < y1; y += stepY) {
        let el = document.elementFromPoint(Math.min(x, vw - 1), Math.min(y, vh - 1));
        let hops = 0;
        while (el && hops < 2) {
          el = el.parentElement;
          hops += 1;
        }
        if (el && !el.closest(SKIP)) roots.add(el);
      }
    }

    const seenNodes = new Set();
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
        const isStrong = strongToken(node.parentElement);
        const re = /\d{1,4}/g;
        let m;
        while ((m = re.exec(node.nodeValue))) {
          const box = tokenFromRange(node, m.index, m[0].length);
          if (!box) continue;
          const inside = box.x >= x0 - 2 && box.x <= x1 + 2 && box.y >= y0 - 2 && box.y <= y1 + 2;
          if (!inside) continue;
          tokens.push({ text: m[0], x: Math.round(box.x), y: Math.round(box.y), strong: isStrong });
        }
      }
    }
    tokens.sort((a, b) => a.x - b.x || a.y - b.y);
    return { tokens, inView: true };
  }

  function report(pid, force) {
    const entry = api.pairs.get(pid);
    if (!entry) return;
    const { tokens } = collect(entry.rect);
    const sig = tokens.map((t) => `${t.text}@${t.x},${t.y}`).join('|');
    const prev = api.lastSent.get(pid) || { sig: null, at: 0 };
    const now = Date.now();
    if (!force && sig === prev.sig && now - prev.at < 400) return;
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

  function schedule(force) {
    if (api.raf) return;
    api.raf = requestAnimationFrame(() => {
      api.raf = 0;
      for (const pid of api.pairs.keys()) report(pid, Boolean(force));
    });
  }

  api.setPair = (pid, gen, rect) => {
    api.pairs.set(pid, { gen, rect });
    api.lastSent.delete(pid);
    setTimeout(() => report(pid, true), 30);
  };

  api.clearPair = (pid) => {
    api.pairs.delete(pid);
    api.lastSent.delete(pid);
  };

  api.scanOne = (pid) => {
    if (api.pairs.has(pid)) report(pid, true);
  };

  api.stop = () => {
    api.pairs.clear();
    api.lastSent.clear();
    if (api.observer) api.observer.disconnect();
    api.observer = null;
    if (api.timer) clearInterval(api.timer);
    api.timer = 0;
  };

  if (!api.observer) {
    api.observer = new MutationObserver(() => schedule(false));
    api.observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'data-score', 'data-value']
    });
  }
  if (!api.timer) api.timer = setInterval(() => schedule(true), 700);

  return true;
}

async function install(page) {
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
}

async function setPair(page, pid, gen, rect) {
  await install(page);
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

async function scanOne(page, pid) {
  if (!page || page.isClosed()) return;
  try {
    await page.evaluate((id) => {
      if (window.__mpm && window.__mpm.scanOne) window.__mpm.scanOne(id);
    }, pid);
  } catch {
    /* ignore */
  }
}

module.exports = { install, setPair, clearPair, scanOne, pageInit, exposed };

