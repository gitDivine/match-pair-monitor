// Site reachability / bot-wall probe over CDP. Usage: node scripts/probe-site.js <url> [url...]
// Attaches to 9222 when it is open, otherwise starts the dedicated profile itself,
// so the probe always runs inside a real, non-automated Chrome.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const CDP = process.env.CDP_URL || 'http://127.0.0.1:9222';
const PROFILE = process.env.MPM_PROFILE || path.join(os.homedir(), '.mpm-chrome-profile');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const WALLS = [/just a moment/i, /access denied/i, /checking your browser/i, /cloudflare/i, /cf-challenge/i, /are you a robot/i, /captcha/i, /geo/i];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function reachable() {
  try {
    const res = await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

(async () => {
  const urls = process.argv.slice(2);
  if (!urls.length) {
    console.log('usage: node scripts/probe-site.js <url> [url...]');
    process.exit(2);
  }
  let child = null;
  if (!(await reachable())) {
    fs.mkdirSync(PROFILE, { recursive: true });
    child = spawn(CHROME, [`--remote-debugging-port=${new URL(CDP).port || 9222}`, `--user-data-dir=${PROFILE}`], {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
    for (let i = 0; i < 40 && !(await reachable()); i += 1) await sleep(250);
  }

  const browser = await chromium.connectOverCDP(CDP, { timeout: 15000 });
  const ctx = browser.contexts()[0];
  const page = ctx.pages()[0] || (await ctx.newPage());

  for (const url of urls) {
    const t0 = Date.now();
    let status = 0;
    const onResp = (r) => {
      if (r.url() === url || r.url().startsWith(url.replace(/\/$/, ''))) status = status || r.status();
    };
    page.on('response', onResp);
    try {
      const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      status = res ? res.status() : status;
    } catch (err) {
      console.log(`${url}\n  goto failed: ${err.message.split('\n')[0]}`);
    }
    await sleep(6000);
    const info = await page.evaluate(() => ({
      title: document.title,
      ready: document.readyState,
      webdriver: navigator.webdriver,
      ua: navigator.userAgent,
      frames: [...document.querySelectorAll('iframe')].length,
      text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 400)
    })).catch((e) => ({ err: e.message }));
    page.off('response', onResp);
    const walls = WALLS.filter((re) => re.test(`${info.title} ${info.text}`)).map(String);
    console.log(`${url}`);
    console.log(`  http=${status} ms=${Date.now() - t0} title=${JSON.stringify(info.title)} ready=${info.ready}`);
    console.log(`  webdriver=${info.webdriver} iframes=${info.frames} ua=${info.ua}`);
    console.log(`  markers=${walls.length ? walls.join(',') : 'none'}`);
    console.log(`  text=${JSON.stringify((info.text || '').slice(0, 220))}`);
  }

  await browser.close();
})().catch((err) => {
  console.error('probe failed:', err.message);
  process.exit(1);
});
