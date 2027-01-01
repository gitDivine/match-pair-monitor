// Starts the monitor's Chrome on a copy of your real, everyday Chrome profile,
// so the book sees the jar it already trusts instead of an empty scratch one.
// A fresh profile is what the edge reacts to: no history, no earned clearance,
// and a session token that fights the one your normal window holds. Measured
// earlier on the scratch jar: betano answered 403 while the UA was genuine and
// navigator.webdriver was already false, so this is about the cookies, not about
// hiding automation.
//
// Usage: node scripts/launch.js [--replace] [--no-fork] [--force]
//   --replace   close a Chrome that is already listening on 9222 first
//   --no-fork   launch on whatever is in the scratch profile, no copy
//   --force     do not wait for Chrome to be closed; the jar may come out empty
//
// The cookie database stays locked while your normal Chrome runs, so the script
// waits for it to be closed before copying (a terminal gets a prompt, a pipe gets
// a poll). Locked files are retried, and anything that never copied is reported.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const readline = require('readline');
const { chromium } = require('playwright');

const CHROME = process.env.MPM_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const CDP = process.env.CDP_URL || 'http://127.0.0.1:9222';
const PORT = new URL(CDP).port || '9222';
const PROFILE = process.env.MPM_PROFILE || path.join(os.homedir(), '.mpm-chrome-profile');
const REAL = process.env.MPM_REAL_PROFILE || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'Google/Chrome/User Data');

const FLAGS = [
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=AutomaticTabDiscarding,CalculateNativeWinOcclusion',
  '--disable-blink-features=AutomationControlled',
  '--no-first-run',
  '--no-default-browser-check'
];

// Trust lives in these; caches do not. "Network" only ever contributes the
// cookie database, the rest of it is rebuilt on demand.
const COPY_FILES = [
  'Cookies',
  'Cookies-wal',
  'Cookies-shm',
  'Login Data',
  'Preferences',
  'Secure Preferences',
  'Web Data',
  'Network/Cookies',
  'Network/Cookies-wal',
  'Network/Cookies-shm',
  'Network/Network Persistent State'
];
const COPY_DIRS = ['Local Storage', 'Session Storage'];
const SKIP = /^(Cache|Code Cache|GPUCache|DawnCache|GraphiteDawnCache|GrShaderCache|ShaderCache|Service Worker|IndexedDB|File System|Extensions|Platform Notifications|optimization_guide)/;

const args = process.argv.slice(2);
const replace = args.includes('--replace');
const noFork = args.includes('--no-fork');
const force = args.includes('--force');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpUp() {
  try {
    return (await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(1200) })).ok;
  } catch {
    return false;
  }
}

async function closeExisting() {
  const browser = await chromium.connectOverCDP(CDP, { timeout: 8000 }).catch(() => null);
  if (browser) await browser.close().catch(() => {});
  for (let i = 0; i < 6; i += 1) {
    if (!(await cdpUp())) return true;
    await sleep(500);
  }
  // Chrome in background mode keeps the port after its last window is gone.
  const pid = pidOnPort(PORT);
  if (pid) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' });
    } catch {}
  }
  for (let i = 0; i < 20; i += 1) {
    if (!(await cdpUp())) return true;
    await sleep(500);
  }
  return false;
}

function pidsUsingProfile() {
  try {
    const q =
      `(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*--user-data-dir=*' -and $_.CommandLine -like '*${PROFILE}*' -and $_.CommandLine -notmatch '--type=' } | Select-Object -ExpandProperty ProcessId) -join ','`;
    const out = execFileSync('powershell', ['-NoProfile', '-Command', q], { encoding: 'utf8' }).trim();
    return out ? out.split(',').map(Number).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function pidOnPort(port) {
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8' });
    for (const line of out.split(/\r?\n/)) {
      if (new RegExp(`:${port}\\s`).test(line) && /LISTENING/i.test(line)) return Number(line.trim().split(/\s+/).pop());
    }
  } catch {}
  return 0;
}

async function copyRetry(from, to) {
  for (let i = 0; i < 6; i += 1) {
    try {
      fs.copyFileSync(from, to);
      return true;
    } catch (err) {
      if (err.code === 'EBUSY' || err.code === 'EPERM') {
        await sleep(600);
        continue;
      }
      return false;
    }
  }
  return false;
}


async function waitForChromeClosed() {
  const count = () => {
    try {
      return Number(execFileSync('powershell', ['-NoProfile', '-Command', '(Get-Process chrome -ErrorAction SilentlyContinue | Measure-Object).Count'], { encoding: 'utf8' }).trim()) || 0;
    } catch {
      return 0;
    }
  };
  let n = count();
  if (!n) return 0;
  if (force) {
    console.log(`WARN  ${n} chrome processes still running - the cookie database may not copy (drop --force for a clean fork)`);
    return n;
  }
  for (let round = 0; round < 3; round += 1) {
    if (process.stdin.isTTY) {
      console.log(`${n} chrome processes hold the cookie database. Close Chrome completely, then press Enter.`);
      await new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(round ? '  still open - close it and press Enter again: ' : '  Enter when closed (Ctrl+C to give up): ', () => {
          rl.close();
          resolve();
        });
      });
    } else {
      // No terminal (or piped): poll instead of asking, long enough for a human
      // to close the browser after reading the line.
      console.log(`${n} chrome processes hold the cookie database - waiting up to 90s for it to close`);
      for (let i = 0; i < 18; i += 1) {
        await sleep(5000);
        if (!count()) {
          await sleep(1200);
          return 0;
        }
      }
    }
    n = count();
    if (!n) {
      await sleep(1200); // let the departing Chrome flush its WAL
      return 0;
    }
  }
  console.log(`FAIL  Chrome is still open (${n}) - the cookie database cannot be copied`);
  process.exit(1);
}

async function fork() {
  const src = path.join(REAL, 'Default');
  const dst = path.join(PROFILE, 'Default');
  if (!fs.existsSync(src)) {
    console.log(`FAIL  no real profile at ${src} (set MPM_REAL_PROFILE)`);
    process.exit(1);
  }
  fs.mkdirSync(dst, { recursive: true });
  let copied = 0;
  const missed = [];
  for (const rel of COPY_FILES) {
    const a = path.join(src, rel);
    if (!fs.existsSync(a)) continue;
    fs.mkdirSync(path.dirname(path.join(dst, rel)), { recursive: true });
    if (await copyRetry(a, path.join(dst, rel))) copied += 1;
    else missed.push(rel);
  }
  for (const rel of COPY_DIRS) {
    const a = path.join(src, rel);
    if (!fs.existsSync(a)) continue;
    try {
      fs.cpSync(a, path.join(dst, rel), {
        recursive: true,
        force: true,
        filter: (s) => !SKIP.test(path.basename(s)) && !/(Lock|lockfile)$/i.test(s)
      });
      copied += 1;
    } catch {
      missed.push(rel);
    }
  }
  // Chrome encrypts the cookie values with a key that lives in Local State, so a
  // stub "Local State" would leave the copied database unreadable (0 cookies).
  // Carry the real one over and only point it at the profile directory.
  const stateSrc = path.join(REAL, 'Local State');
  const stateDst = path.join(PROFILE, 'Local State');
  let state = {};
  if (fs.existsSync(stateSrc)) {
    try {
      state = JSON.parse(fs.readFileSync(stateSrc, 'utf8'));
    } catch {
      state = {};
    }
  }
  state.profile = { ...(state.profile || {}), last_used: 'Default' };
  fs.mkdirSync(PROFILE, { recursive: true });
  fs.writeFileSync(stateDst, JSON.stringify(state));
  if (!state.os_crypt) console.log('WARN  Local State carried no os_crypt key - cookies may not decrypt');
  console.log(`${missed.length ? 'WARN' : 'PASS'}  profile forked: ${copied} items copied${missed.length ? `, still locked ${missed.join(', ')}` : ''}`);
  const kept = missed.filter((m) => fs.existsSync(path.join(dst, m)));
  const lost = missed.filter((m) => !kept.includes(m));
  if (kept.length) console.log(`      kept the previous copy of ${kept.join(', ')} - it is older than your live session, not gone`);
  if (lost.some((m) => m.includes('Cookies'))) {
    console.log('      cookie database did not copy and none was there before - close Chrome completely and run this again');
  }
}

async function fingerprint(browser) {
  const ctx = browser.contexts()[0];
  const page = ctx.pages()[0] || (await ctx.newPage());
  const facts = await page.evaluate(() => ({ webdriver: navigator.webdriver, ua: navigator.userAgent })).catch(() => ({}));
  const jars = {};
  for (const host of ['https://www.betano.ng/', 'https://www.bet365.com/']) {
    jars[host] = (await ctx.cookies(host).catch(() => [])).map((x) => x.name);
  }
  const clearance = ['cf_clearance', '__cf_bm', '_abck', 'bm_sz'].filter((n) => Object.values(jars).some((names) => names.includes(n)));
  console.log(`  webdriver=${facts.webdriver} ua=${facts.ua}`);
  console.log(`  cookies: betano ${jars['https://www.betano.ng/'].length}, bet365 ${jars['https://www.bet365.com/'].length}, clearance [${clearance.join(', ') || 'none'}]`);
  const ok = facts.webdriver === false && clearance.length > 0;
  console.log(`${ok ? 'PASS' : 'WARN'}  ${ok ? 'looks like a normal Chrome that has been here before' : 'no clearance cookies - the site may still challenge'}`);
  return ok;
}

const _moved = 0;
(async () => {
  // A killed or handed-off Chrome can still hold the profile while the port is
  // shut, and the next launch would then only say "Opening in existing browser
  // session" and exit. Clear those first.
  const stale = pidsUsingProfile();
  if (stale.length) {
    for (const pid of stale) {
      try {
        execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' });
      } catch {}
    }
    await sleep(1500);
    console.log(`PASS  cleared ${stale.length} chrome process(es) still holding the profile`);
  }
  if (await cdpUp()) {
    if (!replace) {
      console.log(`FAIL  something is already listening on ${PORT} - close it or pass --replace`);
      process.exit(1);
    }
    const closed = await closeExisting();
    console.log(`${closed ? 'PASS' : 'FAIL'}  closed the Chrome that was on ${PORT}`);
    if (!closed) process.exit(1);
  }
  if (!noFork) {
    await waitForChromeClosed();
    await fork();
  }

  fs.mkdirSync(PROFILE, { recursive: true });
  const proc = spawn(
    CHROME,
    [`--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--profile-directory=Default', ...FLAGS, 'about:blank'],
    { detached: true, stdio: 'ignore' }
  );
  proc.unref();

  for (let i = 0; i < 40; i += 1) {
    if (await cdpUp()) break;
    await sleep(500);
  }
  if (!(await cdpUp())) {
    console.log('FAIL  Chrome never opened the debugging port');
    process.exit(1);
  }
  const browser = await chromium.connectOverCDP(CDP, { timeout: 20000 });
  await fingerprint(browser);
  await browser.close().catch(() => {});
  console.log('  leave this Chrome running; the server attaches to it, it does not launch its own');
})();
