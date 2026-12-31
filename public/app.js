'use strict';

const grid = document.getElementById('grid');
const empty = document.getElementById('empty');
const counter = document.getElementById('counter');
const linkDot = document.getElementById('link-dot');
const linkState = document.getElementById('link-state');
const toasts = document.getElementById('toasts');
const tpl = document.getElementById('card-tpl');

const cards = new Map();
const logHash = new Map();
let socket = null;
let reconnectDelay = 700;

function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  toasts.append(el);
  setTimeout(() => el.remove(), 5200);
}

async function api(path, method = 'GET', body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok || data.ok === false) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

/* ------------------------------------------------------------- rendering ---- */

function setLink(info) {
  if (!info) return;
  if (info.state === 'connected') {
    linkDot.className = 'dot on';
    linkState.textContent = `${info.mode === 'cdp' ? 'attached to Chrome (CDP)' : 'persistent profile'} · single default context`;
    if (info.throttleNote) linkState.textContent += ' · throttling flags missing (hover)';
    linkState.title = info.throttleNote || '';
  } else if (info.state === 'connecting') {
    linkDot.className = 'dot';
    linkState.textContent = 'connecting…';
  } else {
    linkDot.className = 'dot bad';
    linkState.textContent = info.lastError || 'browser not attached — start Chrome with --remote-debugging-port=9222';
  }
}

function badgeText(pair) {
  if (pair.power === 'OFF') return 'OFF';
  return pair.status || 'IDLE';
}

function fmtZone(zone) {
  if (!zone) return '—';
  return `${zone.width}×${zone.height} @ ${zone.centerX},${zone.centerY}`;
}

function fmtNum(entry) {
  if (!entry) return '—';
  return `${entry.home}–${entry.away}`;
}

function fmtTime(entry) {
  if (!entry || !entry.at) return '—';
  return new Date(entry.at).toLocaleTimeString();
}

function syncCard(card, pair) {
  const set = (role, value) => {
    const el = card.querySelector(`[data-role="${role}"]`);
    if (!el) return;
    if (document.activeElement === el) return;
    if (el.type === 'checkbox') el.checked = Boolean(value);
    else if (el.value !== String(value ?? '')) el.value = value ?? '';
  };

  card.classList.toggle('on', pair.power === 'ON');
  const badge = card.querySelector('[data-role="status"]');
  const text = badgeText(pair);
  badge.textContent = text;
  badge.dataset.s = text;

  card.querySelector('[data-role="gen"]').textContent = `g${pair.generation}`;

  set('label', pair.label);
  set('note', pair.note);
  set('sourceUrl', pair.sourceUrl);
  set('targetUrl', pair.targetUrl);
  set('delayMs', pair.delayMs);
  set('dryRun', pair.dryRun);

  const read = pair.watchZone ? pair.lastRead : null;
  const single = Boolean(read && read.count === 1);

  // Watch mode only matters when the box holds two numbers. With one number the
  // box is the watched number, so the choice is parked and explained.
  const modeEl = card.querySelector('[data-role="mode"]');
  set('mode', pair.mode);
  modeEl.disabled = single;
  card.querySelector('[data-role="modeHint"]').textContent = single ? 'not used (one number)' : '';

  const det = card.querySelector('[data-role="detector"]');
  const detText = card.querySelector('[data-role="detectorText"]');
  const detHint = card.querySelector('[data-role="detectorHint"]');
  det.dataset.s = read ? (single ? 'single' : 'multi') : pair.watchZone ? 'empty' : 'none';
  detText.textContent = read ? read.text : pair.watchZone ? 'Nothing readable in the box' : 'No number read yet';
  detHint.textContent = read
    ? single
      ? 'single number · any increase fires'
      : 'left number = first, right = second · an increase on the watched side fires'
    : pair.watchZone
      ? 'box the digits and press Re-check'
      : 'pick a box over the digits, then Re-check';

  const powerBtn = card.querySelector('[data-role="power"]');
  powerBtn.textContent = pair.power === 'ON' ? 'ON' : 'OFF';
  powerBtn.classList.toggle('on', pair.power === 'ON');

  const blockers = [];
  if (!pair.watchZone) blockers.push('watch zone');
  if (!pair.clickZone1) blockers.push('click zone 1');
  if (pair.watchZone && !read) blockers.push('a read number (Re-check)');
  const armBtn = card.querySelector('[data-role="arm"]');
  armBtn.textContent = pair.armed ? 'Disarm' : 'Arm single-shot';
  armBtn.disabled = pair.power !== 'ON';
  armBtn.title = blockers.length ? `needs ${blockers.join(', ')}` : 'fires once on the next increase, then disarms itself';

  // Say out loud what still stops arming - a title tooltip is easy to miss.
  const missing = [...blockers];
  if (pair.power !== 'ON') missing.push('power ON');
  const blockersEl = card.querySelector('[data-role="blockers"]');
  blockersEl.hidden = missing.length === 0;
  blockersEl.textContent = missing.length ? `to arm: needs ${missing.join(', ')}` : '';

  card.querySelector('[data-role="watchInfo"]').textContent = fmtZone(pair.watchZone);
  card.querySelector('[data-role="click1Info"]').textContent = fmtZone(pair.clickZone1);
  // Mirror of what the target zone currently says. Absent until a zone exists;
  // the text comes from the page, never from the click path.
  const readEl = card.querySelector('[data-role="click1Read"]');
  const readTextEl = card.querySelector('[data-role="click1ReadText"]');
  const targetRead = pair.clickZone1 ? pair.lastTargetRead : null;
  readEl.hidden = !pair.clickZone1;
  if (pair.clickZone1) {
    readTextEl.textContent = targetRead
      ? targetRead.text || '(blank box)'
      : pair.targetUrl
        ? 'nothing readable there yet'
        : 'no target selected';
    readEl.dataset.s = targetRead ? (targetRead.text ? 'text' : 'blank') : 'none';
    readEl.title = targetRead
      ? `target zone said "${targetRead.text}" at ${new Date(targetRead.at).toLocaleTimeString()}`
      : 'read straight off the target tab while powered on';
  }
  card.querySelector('[data-role="click2Info"]').textContent = pair.clickZone2
    ? fmtZone(pair.clickZone2)
    : 'optional → falls back to zone 1';

  const preview = (role, url) => {
    const img = card.querySelector(`[data-role="${role}"]`);
    if (!url) {
      img.hidden = true;
      img.removeAttribute('src');
      return;
    }
    if (img.getAttribute('src') !== url) img.src = url;
    img.hidden = false;
  };
  preview('watchPreview', pair.watchPreview);
  preview('click1Preview', pair.click1Preview);
  preview('click2Preview', pair.click2Preview);

  card.querySelector('[data-role="now"]').textContent = fmtNum(pair.lastDetected);
  card.querySelector('[data-role="prev"]').textContent = fmtNum(pair.previousDetected);
  card.querySelector('[data-role="lastAt"]').textContent = fmtTime(pair.lastDetected);

  const log = card.querySelector('[data-role="log"]');
  const hash = `${pair.log.length}:${pair.log.at(-1)?.at || ''}`;
  if (logHash.get(pair.id) !== hash) {
    logHash.set(pair.id, hash);
    log.textContent = '';
    for (const entry of [...pair.log].reverse()) {
      const li = document.createElement('li');
      li.dataset.k = entry.kind || '';
      const stamp = new Date(entry.at).toLocaleTimeString();
      const extra = entry.totalMs !== undefined ? `  (+${entry.totalMs}ms)` : '';
      li.textContent = `${stamp}  ${entry.message}${extra}`;
      log.append(li);
    }
  }
}

function buildCard(pair) {
  const node = tpl.content.firstElementChild.cloneNode(true);
  node.dataset.id = pair.id;
  cards.set(pair.id, node);
  syncCard(node, pair);
  return node;
}

function render(pairs) {
  const seen = new Set();
  for (const pair of pairs) {
    seen.add(pair.id);
    let card = cards.get(pair.id);
    if (!card) {
      card = buildCard(pair);
      grid.append(card);
    } else {
      syncCard(card, pair);
    }
  }
  for (const [id, card] of [...cards]) {
    if (seen.has(id)) continue;
    card.remove();
    cards.delete(id);
    logHash.delete(id);
  }
  empty.hidden = pairs.length > 0;
}

/* ---------------------------------------------------------------- actions ---- */

async function guard(fn, okMessage) {
  try {
    const result = await fn();
    if (okMessage) toast(okMessage, 'ok');
    return result;
  } catch (err) {
    toast(err.message, 'err');
    return null;
  }
}

async function patch(pairId, body) {
  await api(`/api/pairs/${pairId}/patch`, 'PATCH', body);
}

async function pick(pairId, which) {
  toast(`draw the ${which} box in the browser tab (Esc cancels)…`);
  const res = await api(`/api/pairs/${pairId}/pick`, 'POST', { which });
  if (res.cancelled) return toast('pick cancelled');
  if (res.detected && res.detected.count > 1) {
    return toast(`${res.detected.text} — left box = first number, right = second`, 'ok');
  }
  if (res.detected && res.detected.count === 1) return toast(`${res.detected.text} — single number zone`, 'ok');
  if (which === 'watch') return toast('box saved, but no number was readable in it', 'err');
  return toast('zone saved', 'ok');
}

async function fillTabSelect(select) {
  if (!select) return;
  try {
    const { tabs } = await api('/api/tabs');
    select.textContent = '';
    const head = document.createElement('option');
    head.value = '';
    head.textContent = 'pin open tab…';
    select.append(head);
    for (const tab of tabs) {
      const opt = document.createElement('option');
      opt.value = tab.tabId;
      opt.textContent = tab.title.slice(0, 30) || tab.tabId;
      opt.title = tab.url;
      select.append(opt);
    }
  } catch (err) {
    toast(err.message, 'err');
  }
}

grid.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-action]');
  if (!btn) return;
  const card = btn.closest('.card');
  const pairId = card.dataset.id;
  const action = btn.dataset.action;

  switch (action) {
    case 'power': {
      const isOn = btn.classList.contains('on');
      await guard(() => patch(pairId, { power: isOn ? 'OFF' : 'ON' }));
      break;
    }
    case 'arm':
      if (btn.textContent.startsWith('Disarm')) await guard(() => patch(pairId, { armed: false }));
      else await guard(() => patch(pairId, { armed: true, power: 'ON' }), 'armed — fires on next valid increase');
      break;
    case 'duplicate':
      await guard(() => api(`/api/pairs/${pairId}/duplicate`, 'POST'), 'pair duplicated (OFF)');
      break;
    case 'delete':
      await guard(() => api(`/api/pairs/${pairId}/delete`, 'POST'), 'pair deleted');
      break;
    case 'pick-watch':
      await guard(() => pick(pairId, 'watch'));
      break;
    case 'probe': {
      const res = await guard(() => api(`/api/pairs/${pairId}/probe`, 'POST'));
      if (res && res.detected) toast(res.detected.text, res.detected.count ? 'ok' : 'err');
      break;
    }
    case 'pick-click1':
      await guard(() => pick(pairId, 'click1'));
      break;
    case 'pick-click2':
      await guard(() => pick(pairId, 'click2'));
      break;
    case 'clear-watch':
      await guard(() => api(`/api/pairs/${pairId}/zone-clear`, 'POST', { which: 'watch' }));
      break;
    case 'clear-click1':
      await guard(() => api(`/api/pairs/${pairId}/zone-clear`, 'POST', { which: 'click1' }));
      break;
    case 'clear-click2':
      await guard(() => api(`/api/pairs/${pairId}/zone-clear`, 'POST', { which: 'click2' }));
      break;
    case 'open-source':
      await guard(() => api(`/api/pairs/${pairId}/open`, 'POST', { role: 'source' }));
      break;
    case 'open-target':
      await guard(() => api(`/api/pairs/${pairId}/open`, 'POST', { role: 'target' }));
      break;
    case 'test-click':
      await guard(() => api(`/api/pairs/${pairId}/test-click`, 'POST'), 'test dispatched');
      break;
    case 'clear-log':
      await guard(() => api(`/api/pairs/${pairId}/clear-log`, 'POST'));
      break;
    default:
      break;
  }
});

grid.addEventListener('change', async (ev) => {
  const el = ev.target;
  const card = el.closest('.card');
  if (!card) return;
  const pairId = card.dataset.id;
  const role = el.dataset.role || '';

  if (role === 'label') return guard(() => patch(pairId, { label: el.value }));
  if (role === 'note') return guard(() => patch(pairId, { note: el.value }));
  if (role === 'sourceUrl') return guard(() => patch(pairId, { sourceUrl: el.value }));
  if (role === 'targetUrl') return guard(() => patch(pairId, { targetUrl: el.value }));
  if (role === 'mode') return guard(() => patch(pairId, { mode: el.value }));
  if (role === 'delayMs') return guard(() => patch(pairId, { delayMs: Number(el.value) }));
  if (role === 'dryRun') return guard(() => patch(pairId, { dryRun: el.checked }));

  if (role === 'tabs-source' && el.value) {
    return guard(() => api(`/api/pairs/${pairId}/attach`, 'POST', { role: 'source', tabId: el.value }), 'source tab pinned');
  }
  if (role === 'tabs-target' && el.value) {
    return guard(() => api(`/api/pairs/${pairId}/attach`, 'POST', { role: 'target', tabId: el.value }), 'target tab pinned');
  }
});

grid.addEventListener('focusin', (ev) => {
  const role = (ev.target.dataset || {}).role;
  if (role === 'tabs-source' || role === 'tabs-target') fillTabSelect(ev.target);
});

document.getElementById('add-pair').addEventListener('click', () => guard(() => api('/api/pairs', 'POST'), 'pair created (OFF)'));

document.getElementById('kill').addEventListener('click', async () => {
  const res = await guard(() => api('/api/kill', 'POST'));
  if (res) toast(`kill switch: ${res.stopped} pair(s) forced OFF`, 'err');
});

/* ------------------------------------------------------------------ socket ---- */

function handle(message) {
  const { type, payload } = message;
  if (type === 'state') {
    render(payload.pairs || []);
    setLink(payload.browser);
    counter.textContent = `Active: ${payload.activeCount || 0} / ${payload.total || 0} saved`;
    return;
  }
  if (type === 'pair') {
    if (payload.kind === 'delete') {
      const card = cards.get(payload.pair.id);
      if (card) card.remove();
      cards.delete(payload.pair.id);
      logHash.delete(payload.pair.id);
      empty.hidden = cards.size > 0;
      return;
    }
    let card = cards.get(payload.pair.id);
    if (!card) {
      card = buildCard(payload.pair);
      grid.append(card);
      empty.hidden = true;
    }
    syncCard(card, payload.pair);
    return;
  }
  if (type === 'counters') {
    counter.textContent = `Active: ${payload.activeCount} / ${payload.total} saved`;
    return;
  }
  if (type === 'browser') {
    setLink(payload);
    return;
  }
  if (type === 'killed') {
    toast(`emergency stop: ${payload.count} pair(s) OFF`, 'err');
  }
}

function connectSocket() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${proto}://${location.host}/ws`);
  socket.addEventListener('open', () => {
    reconnectDelay = 700;
  });
  socket.addEventListener('message', (ev) => {
    try {
      handle(JSON.parse(ev.data));
    } catch {
      /* ignore malformed frame */
    }
  });
  socket.addEventListener('close', () => {
    setLink({ state: 'disconnected', lastError: 'dashboard socket closed — retrying' });
    setTimeout(connectSocket, reconnectDelay);
    reconnectDelay = Math.min(6000, reconnectDelay * 1.6);
  });
}

connectSocket();
api('/api/connect', 'POST').catch((err) => toast(err.message, 'err'));

