'use strict';

// Two throwaway "match sites" on two ports, used by scripts/e2e-live.js.
// Each renders a score, a single-number ticker and a target page with two
// buttons, so a full pick -> detect -> fire round trip can be checked locally.
// /bump changes a number on demand, /clicks reports presses.

const http = require('http');

const THEMES = {
  4101: { name: 'alpha', bg: '#f6f7fb', ink: '#101828', accent: '#1d4ed8', tag: 'ALPHA-LIVE' },
  4102: { name: 'bravo', bg: '#101208', ink: '#eaf2c9', accent: '#a3e635', tag: 'BRAVO-LIVE' }
};

function state(seed) {
  return { home: seed, away: seed, counter: seed * 10, hits: { 1: 0, 2: 0 }, log: [] };
}

function page(theme, s) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${theme.tag} match</title>
<style>
  body{margin:0;font:15px/1.5 system-ui,Segoe UI,sans-serif;background:${theme.bg};color:${theme.ink}}
  header{padding:10px 18px;background:${theme.accent};color:#fff;font-weight:700;letter-spacing:.06em}
  main{padding:28px 22px;max-width:680px}
  .score{display:flex;gap:34px;align-items:baseline;font:700 44px/1 ui-monospace,Consolas,monospace}
  #h,#a{min-width:64px;text-align:center;padding:8px 4px;border-radius:8px;background:rgba(127,127,127,.12)}
  .lbl{font-size:12px;letter-spacing:.14em;opacity:.7}
  .tick{margin-top:26px;font:700 30px/1 ui-monospace,Consolas,monospace}
  .note{margin-top:14px;font-size:12px;opacity:.7}
</style></head><body>
<header>${theme.tag}</header>
<main>
  <div class="lbl">HOME</div>
  <div class="score"><span id="h">${s.home}</span><span class="lbl">–</span><span id="a">${s.away}</span></div>
  <div class="lbl" style="margin-top:22px">CORNERS</div><div class="tick" id="counter">${s.counter}</div>
  <div class="note">score and corners move on their own every 2500 ms</div>
</main>
<script>
  async function pull(){
    try{
      const r = await fetch('/nums'); const j = await r.json();
      document.getElementById('h').textContent = j.home;
      document.getElementById('a').textContent = j.away;
      document.getElementById('counter').textContent = j.counter;
    }catch(_){}
  }
  setInterval(pull, 700);
</script></body></html>`;
}
function targetPage(theme) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${theme.tag} target</title>
<style>
  body{margin:0;font:15px/1.5 system-ui;background:#0d1117;color:#e6edf3}
  header{padding:10px 18px;background:#1f2937;font-weight:700}
  main{padding:30px;display:flex;gap:16px;flex-wrap:wrap}
  button{padding:26px 30px;font:700 16px system-ui;border:2px solid #334155;border-radius:10px;background:#111827;color:#e6edf3;cursor:pointer}
  b{font-size:28px;display:block}
  #last{margin:18px 30px;font:600 15px ui-monospace}
  .stage{position:relative;display:inline-flex}
  .veil{position:absolute;inset:0;background:rgba(255,255,255,.02);pointer-events:none}
  iframe{border:2px solid #334155;border-radius:10px;width:210px;height:88px}
</style></head><body>
<header>${theme.tag} target</header>
<main>
  <button id="b1">BET 1<b id="c1">0</b></button>
  <button id="b2">BET 2<b id="c2">0</b></button>
  <div class="stage"><button id="b3">BET 3<b id="c3">0</b></button><div class="veil" id="veil"></div></div>
  <iframe id="fr" title="slip" srcdoc="<body style='margin:0'><button id='fb' style='width:100%;height:100%;font:700 16px system-ui'>ACCEPT ODDS</button></body>"></iframe>
</main>
<div id="last">last: none</div>
<script>
  async function pull(){
    const j = await (await fetch('/clicks')).json();
    document.getElementById('c1').textContent = j['1'];
    document.getElementById('c2').textContent = j['2'];
    if (j.last){ document.getElementById('last').textContent = 'last: ' + j.last.button + ' @ ' + j.last.at; }
  }
  for (const side of ['1','2']){
    document.getElementById('b' + side).addEventListener('click', async () => {
      await fetch('/click', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ button: side }) });
      pull();
    });
  }
  setInterval(pull, 500); pull();
</script></body></html>`;
}

function start() {
  return Object.keys(THEMES).map((port) => {
    const theme = THEMES[port];
    const s = state(Number(process.env.SEED || 3));
    function tick() {
      s.home += Math.random() < 0.35 ? 1 : 0;
      s.away += Math.random() < 0.35 ? 1 : 0;
      s.counter += 1;
    }
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const send = (code, body, type = 'text/html') => {
        res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
        res.end(body);
      };
      if (url.pathname === '/') return send(200, page(theme, s));
      if (url.pathname === '/target') return send(200, targetPage(theme));
      if (url.pathname === '/nums') return send(200, JSON.stringify({ home: s.home, away: s.away, counter: s.counter }), 'application/json');
      if (url.pathname === '/clicks') return send(200, JSON.stringify({ ...s.hits, last: s.log.at(-1) || null }), 'application/json');
      if (url.pathname === '/click' && req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => {
          raw += c;
        });
        req.on('end', () => {
          let button = '?';
          try {
            button = String(JSON.parse(raw || '{}').button || '?');
          } catch {}
          s.hits[button] = (s.hits[button] || 0) + 1;
          s.log.push({ button, at: new Date().toISOString() });
          send(200, JSON.stringify({ ok: true }), 'application/json');
        });
        return undefined;
      }
      if (url.pathname === '/bump') {
        const side = url.searchParams.get('side') || 'home';
        const by = Number(url.searchParams.get('by') || 1);
        if (side === 'counter') s.counter += by;
        else s[side] += by;
        return send(200, JSON.stringify(s), 'application/json');
      }
      if (url.pathname === '/auto') {
        clearInterval(s.timer);
        if (url.searchParams.get('on') !== '0') s.timer = setInterval(tick, 2500);
        return send(200, JSON.stringify({ ok: true }), 'application/json');
      }
      return send(404, 'nope');
    });
    s.timer = setInterval(tick, 2500);
    server.listen(Number(port), '127.0.0.1');
    return server;
  });
}

module.exports = { start };

if (require.main === module) {
  start();
  console.log('fixtures on http://127.0.0.1:4101 and http://127.0.0.1:4102');
}
