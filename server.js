'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { WebSocketServer } = require('ws');

const { Store, ZONES_DIR } = require('./lib/store');
const { BrowserBridge, CDP_URL } = require('./lib/browser');
const { Watcher } = require('./lib/watcher');
const executor = require('./lib/executor');
const { pickZoneInPage } = require('./lib/picker');
const inject = require('./lib/inject');
const { extractValues, splitSides } = require('./lib/watcher');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const store = new Store();
const bridge = new BrowserBridge();
const watcher = new Watcher({ store, bridge, executor, broadcast: send });

fs.mkdirSync(ZONES_DIR, { recursive: true });

/* ------------------------------------------------------------------ ws ---- */

const server = http.createServer(handleHttp);
const wss = new WebSocketServer({ server, path: '/ws' });

function send(type, payload) {
  const msg = JSON.stringify({ type, payload, at: Date.now() });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(msg);
  }
}

function browserInfo() {
  return { mode: bridge.mode, state: bridge.state, lastError: bridge.lastError, cdpUrl: CDP_URL };
}

wss.on('connection', (socket) => {
  socket.send(JSON.stringify({ type: 'state', payload: { ...store.publicState(), browser: browserInfo() } }));
});

/* --------------------------------------------------------------- events ---- */

store.onChange((pair, kind) => {
  send('pair', { kind, pair });
  send('counters', store.publicState());
  if (kind === 'bump') scheduleRestart(pair.id);
});

const restartTimers = new Map();
function scheduleRestart(pairId) {
  clearTimeout(restartTimers.get(pairId));
  restartTimers.set(
    pairId,
    setTimeout(async () => {
      restartTimers.delete(pairId);
      const pair = store.get(pairId);
      if (!pair) return;
      if (pair.power !== 'ON') {
        watcher.stop(pairId, { status: 'OFF' });
        return;
      }
      await watcher.restart(pair);
    }, 120)
  );
}

bridge.on('state', () => send('browser', browserInfo()));
bridge.on('nav', (tabId) => {
  watcher.onNav(tabId);
  send('tabs', { reason: 'nav', tabId });
});
bridge.on('page-closed', (tabId) => {
  watcher.onPageClosed(tabId);
  send('tabs', { reason: 'closed', tabId });
});
bridge.on('page-attached', () => send('tabs', { reason: 'opened' }));

/* --------------------------------------------------------------- helpers ---- */

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error('body too large'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8'
  };
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(buf);
  });
}

async function snapshotPreview(pairId, which, zone) {
  const page = bridge.getPage(zone.tabId);
  if (!page) return null;
  const file = path.join(ZONES_DIR, `${pairId}-${which}.png`);
  try {
    await page.screenshot({
      path: file,
      clip: { x: zone.x, y: zone.y, width: Math.max(2, zone.width), height: Math.max(2, zone.height) },
      timeout: 8000
    });
    return `/zones/${path.basename(file)}?v=${crypto.randomBytes(4).toString('hex')}`;
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------- routes ---- */

async function handleHttp(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    if (pathname === '/api/state') {
      return json(res, 200, { ok: true, ...store.publicState(), browser: browserInfo() });
    }

    if (pathname === '/api/tabs') {
      if (!bridge.isReady()) await bridge.connect().catch(() => {});
      return json(res, 200, { ok: true, tabs: await bridge.listTabs(), browser: browserInfo() });
    }

    if (pathname === '/api/connect' && req.method === 'POST') {
      await bridge.connect();
      await bridge.syncExisting();
      return json(res, 200, { ok: true, browser: browserInfo() });
    }

    if (pathname === '/api/kill' && req.method === 'POST') {
      const touched = store.killAll();
      for (const pair of touched) {
        watcher.stop(pair.id, { status: 'OFF' });
        store.logEvent(pair.id, pair.generation, { kind: 'kill', message: 'emergency stop' });
      }
      send('killed', { count: touched.length });
      return json(res, 200, { ok: true, stopped: touched.length });
    }

    if (pathname === '/api/pairs' && req.method === 'POST') {
      const pair = store.create(`Pair ${store.list().length + 1}`);
      return json(res, 200, { ok: true, pair });
    }

    const m = pathname.match(/^\/api\/pairs\/([0-9a-f-]+)(?:\/([a-z0-9-]+))?$/i);
    if (m) {
      const pair = store.get(m[1]);
      if (!pair) return json(res, 404, { ok: false, error: 'pair not found' });
      return await handlePairAction(req, res, pair, m[2] || '');
    }

    if (pathname.startsWith('/zones/')) {
      return serveStatic(res, path.join(ZONES_DIR, path.basename(pathname)));
    }

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.resolve(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR)) return json(res, 403, { ok: false, error: 'forbidden' });
    return serveStatic(res, file);
  } catch (err) {
    console.error('[http]', req.method, pathname, err.message);
    return json(res, 500, { ok: false, error: err.message });
  }
}

async function pickFor(pair, which) {
  if (!['watch', 'click1', 'click2'].includes(which)) throw new Error('unknown zone');

  // Editing happens disarmed: power OFF first so nothing fires mid-draw.
  if (pair.power === 'ON') {
    store.patch(pair.id, { power: 'OFF' });
    watcher.stop(pair.id, { status: null });
  }

  const isWatch = which === 'watch';
  const url = isWatch ? pair.sourceUrl : pair.targetUrl;
  if (!url) throw new Error(isWatch ? 'Set the source URL first' : 'Set the target URL first');

  const preferred = isWatch ? pair.watchZone?.tabId || pair.sourceTabId : pair.clickZone1?.tabId || pair.targetTabId;
  // `stay`: pick on whatever the pinned tab shows right now. Only navigates when
  // that tab is gone or blank, so a page you clicked through to (a specific
  // match) is not yanked back to the stored URL underneath the picker.
  const { page, tabId } = await bridge.ensurePage({ preferredTabId: preferred, url, stay: true });
  if (isWatch) pair.sourceTabId = tabId;
  else pair.targetTabId = tabId;
  store.save();

  await bridge.bringToFront(tabId);
  await bridge.revive(page);
  await bridge.pin(page);
  store.setStatus(pair.id, 'PICKING');

  const title = isWatch ? 'Watch Zone - score digits' : `Click Zone ${which === 'click2' ? 2 : 1}`;
  const tint = isWatch ? '#38bdf8' : which === 'click2' ? '#f97316' : '#22c55e';
  const rect = await pickZoneInPage(page, { title, tint });

  if (!rect) {
    store.setStatus(pair.id, 'OFF');
    return { ok: true, cancelled: true, pair };
  }

  // The box may have been drawn on a page you clicked through to by hand.
  // Adopt that URL so arming / a restart reopens that match instead of the old
  // one. Written directly: store.patch() would null the zones we are re-picking.
  const landed = BrowserBridge.normalizeUrl(page.url());
  const urlKey = isWatch ? 'sourceUrl' : 'targetUrl';
  if (landed && !landed.startsWith('about:') && landed !== BrowserBridge.normalizeUrl(pair[urlKey])) {
    const was = pair[urlKey];
    pair[urlKey] = landed;
    store.save();
    store.logEvent(pair.id, pair.generation, {
      kind: 'attach',
      message: `${isWatch ? 'source' : 'target'} URL follows the page you picked on (was ${was || 'empty'})`
    });
  }

  store.setZone(pair.id, which, { ...rect, tabId });
  const preview = await snapshotPreview(pair.id, which, rect);
  store.setStatus(pair.id, 'OFF', { [`${which}Preview`]: preview });
  // Immediate readout so the draw itself proves what the box holds. A watch zone
  // that returns one number is a single-number zone; two numbers is home/away.
  const detected = isWatch ? await readZone(page, pair, rect) : null;
  return { ok: true, pair: store.get(pair.id), detected };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Read a watch-zone rectangle once, without a running watcher, and return the
 * numbers the zone currently holds. Used to answer the picker with
 * "numbers detected (2, 1)" so the zone can be confirmed before power is on.
 */
async function readZone(page, pair, rect) {
  const prevHandler = page.__mpmHandler;
  let settle = () => {};
  const got = new Promise((resolve) => {
    settle = resolve;
  });
  page.__mpmHandler = (pid, gen, tokens) => {
    if (pid === pair.id) settle(tokens);
  };
  try {
    await inject.install(page);
    for (let attempt = 0; ; attempt += 1) {
      const stuck = await inject.setPair(page, pair.id, pair.generation, rect).catch(() => false);
      if (stuck) break;
      if (attempt >= 2) throw new Error('read injection did not stick');
      await sleep(300);
    }
    const tokens = await Promise.race([got, sleep(2500).then(() => null)]);
    const sides = splitSides(extractValues(tokens || []));
    if (!sides) return { count: 0, values: [], text: 'no number found in that box' };
    store.setRead(pair.id, sides.values);
    return {
      count: sides.count,
      values: sides.values,
      text: `${sides.single ? 'number detected' : 'numbers detected'} (${sides.values.join(', ')})`
    };
  } finally {
    if (!prevHandler) await inject.clearPair(page, pair.id);
    page.__mpmHandler = prevHandler || (() => {});
  }
}

async function probePair(pair) {
  if (!pair.watchZone) throw new Error('pick the Watch Zone first');
  const { page } = await bridge.ensurePage({
    preferredTabId: pair.watchZone.tabId || pair.sourceTabId,
    url: pair.sourceUrl
  });
  await bridge.revive(page);
  await bridge.pin(page);
  return readZone(page, pair, {
    x: pair.watchZone.x,
    y: pair.watchZone.y,
    width: pair.watchZone.width,
    height: pair.watchZone.height,
    vw: pair.watchZone.vw,
    vh: pair.watchZone.vh
  });
}

async function handlePairAction(req, res, pair, action) {
  switch (action) {
    case '':
    case 'patch': {
      if (req.method !== 'PATCH' && req.method !== 'POST') return json(res, 405, { ok: false, error: 'method' });
      const body = await readBody(req);
      const patch = {};
      for (const key of ['label', 'note', 'sourceUrl', 'targetUrl', 'mode', 'delayMs', 'dryRun', 'armed', 'power']) {
        if (body[key] !== undefined) patch[key] = body[key];
      }
      const updated = store.patch(pair.id, patch);
      if (patch.armed === true) {
        if (updated.power !== 'ON') store.patch(pair.id, { power: 'ON' });
        const blockers = [];
        if (!updated.watchZone) blockers.push('Watch Zone');
        if (!updated.clickZone1) blockers.push('Click Zone 1');
        if (updated.watchZone && !updated.lastRead) blockers.push('a read number (press Re-check on the watch zone)');
        if (blockers.length) {
          store.patch(pair.id, { armed: false });
          return json(res, 400, { ok: false, error: `cannot arm - missing ${blockers.join(' + ')}`, pair: store.get(pair.id) });
        }
        store.logEvent(pair.id, store.get(pair.id).generation, { kind: 'arm', message: `armed single-shot (${updated.mode})` });
      }
      return json(res, 200, { ok: true, pair: store.get(pair.id) });
    }

    case 'duplicate':
      return json(res, 200, { ok: true, pair: store.duplicate(pair.id) });

    case 'probe': {
      const detected = await probePair(pair);
      return json(res, 200, { ok: true, detected, pair: store.get(pair.id) });
    }

    case 'delete':
      watcher.stop(pair.id, { status: null });
      store.remove(pair.id);
      return json(res, 200, { ok: true });

    case 'pick': {
      const body = await readBody(req);
      return json(res, 200, await pickFor(pair, body.which));
    }

    case 'open': {
      const body = await readBody(req);
      const url = body.role === 'source' ? pair.sourceUrl : pair.targetUrl;
      const { tabId } = await bridge.ensurePage({
        preferredTabId: body.role === 'source' ? pair.sourceTabId : pair.targetTabId,
        url
      });
      if (body.role === 'source') pair.sourceTabId = tabId;
      else pair.targetTabId = tabId;
      store.save();
      await bridge.bringToFront(tabId);
      return json(res, 200, { ok: true, tabId });
    }

    case 'attach': {
      const body = await readBody(req);
      const page = bridge.getPage(body.tabId);
      if (!page) return json(res, 400, { ok: false, error: 'tab not found' });
      const url = page.url();
      if (body.role === 'source') {
        store.patch(pair.id, { sourceUrl: url });
        store.get(pair.id).sourceTabId = body.tabId;
      } else {
        store.patch(pair.id, { targetUrl: url });
        store.get(pair.id).targetTabId = body.tabId;
      }
      store.save();
      store.logEvent(pair.id, store.get(pair.id).generation, { kind: 'attach', message: `pinned ${body.role} tab to ${url}` });
      return json(res, 200, { ok: true, pair: store.get(pair.id) });
    }

    case 'zone-clear': {
      const body = await readBody(req);
      const key = body.which === 'watch' ? 'watchZone' : body.which === 'click2' ? 'clickZone2' : 'clickZone1';
      const target = store.get(pair.id);
      target[key] = null;
      store.bump(target);
      store.save();
      return json(res, 200, { ok: true, pair: target });
    }

    case 'test-click': {
      if (!pair.clickZone1 || !pair.targetUrl) return json(res, 400, { ok: false, error: 'need target URL + Click Zone 1' });
      const existing = bridge.getPage(pair.clickZone1.tabId);
      const page = existing || (await bridge.ensurePage({ preferredTabId: pair.targetTabId, url: pair.targetUrl })).page;
      await bridge.pin(page);
      const snapshot = {
        gen: pair.generation,
        page,
        click1: { ...pair.clickZone1 },
        click2: { ...(pair.clickZone2 || pair.clickZone1) },
        delayMs: pair.delayMs,
        dryRun: pair.dryRun,
        detectedAt: new Date().toISOString()
      };
      store.setStatus(pair.id, 'TRIGGERED');
      store.logEvent(pair.id, snapshot.gen, { kind: 'test', message: `manual test click (${pair.dryRun ? 'dry-run' : 'live'})` });
      const result = await executor.runTwoStep({
        pair,
        snapshot,
        log: (entry) => store.logEvent(pair.id, snapshot.gen, entry)
      });
      store.setStatus(pair.id, pair.power === 'ON' ? 'IDLE' : 'OFF');
      return json(res, 200, { ok: true, result });
    }

    case 'clear-log':
      pair.log = [];
      pair.lastEvent = null;
      store.save();
      send('pair', { kind: 'log', pair });
      return json(res, 200, { ok: true });

    default:
      return json(res, 404, { ok: false, error: `unknown action ${action}` });
  }
}

/* ---------------------------------------------------------------- boot ---- */

server.listen(PORT, HOST, async () => {
  console.log(`\n  Match Pair Monitor  ->  http://localhost:${PORT}`);
  console.log(`  CDP target          ->  ${CDP_URL}`);
  console.log('  Single default browser context, all pairs start OFF.\n');
  // Chrome may still be starting: retry the first attach instead of giving up
  // until the next request happens to call connect().
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await bridge.connect();
      await bridge.syncExisting();
      send('browser', browserInfo());
      break;
    } catch (err) {
      if (attempt === 0) console.warn('[boot] browser not ready yet:', err.message.split('\n')[0]);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
});

process.on('unhandledRejection', (err) => console.error('[unhandled]', err && err.message ? err.message : err));
process.on('SIGINT', async () => {
  console.log('\nshutting down...');
  watcher.stopAll();
  store.flush();
  await bridge.disconnect();
  process.exit(0);
});

module.exports = { server, store, bridge, watcher, send };
