'use strict';

/**
 * Browser bridge.
 *
 * Primary mode is CDP attachment to an already-running Chrome that was started
 * with --remote-debugging-port=9222. Everything lives in the *single default
 * browser context* (browser.contexts()[0]); no newContext(), no incognito, so
 * SportyBet / MSport style single-session logins stay valid.
 *
 * A persistent-profile launch is available as a fallback (still one context,
 * still logged in across restarts) if nothing is listening on 9222.
 */

const { EventEmitter } = require('events');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { chromium } = require('playwright');

const CDP_URL = process.env.CDP_URL || 'http://127.0.0.1:9222';
const PROFILE_DIR = process.env.MPM_PROFILE || path.join(os.homedir(), '.mpm-chrome-profile');

class BrowserBridge extends EventEmitter {
  constructor() {
    super();
    this.mode = 'idle'; // idle | cdp | persistent
    this.state = 'disconnected';
    this.browser = null;
    this.ctx = null;
    this.tabs = new Map(); // tabId -> Page
    this.reverse = new WeakMap(); // Page -> tabId
    this.lastError = null;
    this.pending = null;
  }

  isReady() {
    return Boolean(this.ctx) && this.state === 'connected';
  }

  async connect() {
    if (this.isReady()) return this.ctx;
    // Boot, the dashboard and any route can call this at the same time; without
    // the guard a second persistent launch would hit the same locked profile.
    if (this.pending) return this.pending;
    this.pending = this.#doConnect().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  async #doConnect() {
    this.state = 'connecting';
    this.emit('state', this.state);

    try {
      this.browser = await chromium.connectOverCDP(CDP_URL, { timeout: 12000 });
      this.mode = 'cdp';
    } catch (err) {
      this.lastError = `CDP ${CDP_URL} unreachable (${err.message.split('\n')[0]}) - launching persistent profile`;
      console.warn('[browser]', this.lastError);
      fs.mkdirSync(PROFILE_DIR, { recursive: true });
      const port = new URL(CDP_URL).port || '9222';
      this.ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
        headless: false,
        channel: 'chrome',
        viewport: null,
        // Chrome started by Playwright would otherwise carry
        // --enable-automation: navigator.webdriver becomes true and the info bar
        // appears, which Cloudflare-fronted books (bet365) notice. Dropping the
        // flag and hiding the automation feature makes the fallback look like a
        // hand-started browser. The CDP attach path needs none of this because
        // that Chrome is started without the flag at all.
        ignoreDefaultArgs: ['--enable-automation'],
        // keep the debug port open so a second start can re-attach instead of
        // fighting over the locked profile
        args: [
          '--start-maximized',
          '--disable-blink-features=AutomationControlled',
          // keep scores updating while the window is minimised or in the back
          '--disable-background-timer-throttling',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding',
          // Never unload an idle tab. Memory Saver (chrome://settings/performance)
          // discards background tabs to reclaim RAM: the watched page would lose
          // the injected observer and go RECONNECTING, and a discarded target page
          // has to reload before it can take the bet at all. Occlusion is turned
          // off for the same reason - a window behind another must never count as
          // invisible. Both live in one switch, a second --disable-features would
          // overwrite the first.
          '--disable-features=AutomaticTabDiscarding,CalculateNativeWinOcclusion',
          `--remote-debugging-port=${port}`
        ]
      });
      this.browser = this.ctx.browser();
      this.mode = 'persistent';
      this.adopt(this.ctx);
      this.state = 'connected';
      this.emit('state', this.state);
      return this.ctx;
    }

    // Exactly one context: the default one.
    const contexts = this.browser.contexts();
    if (!contexts.length) throw new Error('CDP attached but no default browser context exists');
    this.ctx = contexts[0];

    this.adopt(this.ctx);
    this.browser.on('disconnected', () => this.#handleDrop());

    this.state = 'connected';
    this.lastError = null;
    this.emit('state', this.state);
    return this.ctx;
  }

  adopt(ctx) {
    for (const page of ctx.pages()) this.registerPage(page);
    ctx.on('page', (page) => {
      this.registerPage(page);
      this.emit('page-attached', this.tabIdOf(page));
    });
    ctx.on('close', () => this.#handleDrop());
  }

  #handleDrop() {
    if (this.state === 'disconnected') return;
    this.state = 'disconnected';
    this.ctx = null;
    this.browser = null;
    this.tabs.clear();
    this.emit('state', this.state);
  }

  registerPage(page) {
    const existing = this.reverse.get(page);
    if (existing) return existing;
    const tabId = crypto.randomBytes(8).toString('hex');
    this.tabs.set(tabId, page);
    this.reverse.set(page, tabId);

    page.on('close', () => {
      this.tabs.delete(tabId);
      this.emit('page-closed', tabId);
    });
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) this.emit('nav', tabId, frame.url());
    });
    page.on('crash', () => this.emit('crash', tabId));
    return tabId;
  }

  /** Re-adopt pages that were opened before this bridge connected. */
  syncExisting() {
    if (!this.ctx) return;
    for (const page of this.ctx.pages()) this.registerPage(page);
  }

  tabIdOf(page) {
    if (!page) return null;
    this.registerPage(page);
    return this.reverse.get(page) || null;
  }

  getPage(tabId) {
    if (!tabId) return null;
    const page = this.tabs.get(tabId);
    if (!page || page.isClosed()) return null;
    return page;
  }

  async listTabs() {
    if (!this.ctx) return [];
    const out = [];
    for (const page of this.ctx.pages()) {
      const tabId = this.tabIdOf(page);
      if (!tabId) continue;
      let title = '(untitled)';
      try {
        title = (await page.title()).slice(0, 120);
      } catch {
        title = '(untitled)';
      }
      out.push({ tabId, url: page.url(), title });
    }
    return out;
  }

  static normalizeUrl(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    const withProto = /^[a-z]+:\/\//i.test(value) ? value : `https://${value}`;
    try {
      const u = new URL(withProto);
      u.hash = '';
      return u.toString().replace(/\/$/, '');
    } catch {
      return value;
    }
  }

  static sameUrl(a, b) {
    if (!a || !b) return false;
    return BrowserBridge.normalizeUrl(a) === BrowserBridge.normalizeUrl(b);
  }

  /**
   * Open a tab.
   *
   * context.newPage() waits for Playwright's own page initialisation and that
   * wait can stall for many seconds against a CDP-attached browser (seen with
   * Chrome 159 while the window is minimised or busy). Target.createTarget
   * answers in milliseconds and Playwright auto-attaches the resulting page, so
   * a stalled newPage() falls through to the raw command instead of hanging the
   * whole pick.
   */
  async openTab() {
    const before = new Set(this.ctx.pages());
    try {
      return await this.#withTimeout(this.ctx.newPage(), 4000);
    } catch (err) {
      console.warn('[browser] newPage stalled, creating target directly:', err.message);
    }
    return this.#createTarget(before);
  }

  async #createTarget(before) {
    const late = this.ctx.pages().filter((page) => !before.has(page) && !page.isClosed());
    if (late.length === 1) return late[0];
    const session = await this.browser.newBrowserCDPSession();
    let targetId = null;
    try {
      ({ targetId } = await session.send('Target.createTarget', { url: 'about:blank' }));
    } finally {
      await session.detach().catch(() => {});
    }
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const fresh = this.ctx.pages().filter((page) => !before.has(page) && !page.isClosed());
      const match = await this.#matchTarget(fresh, targetId);
      if (match) return match;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('new tab never appeared after Target.createTarget');
  }

  async #matchTarget(pages, targetId) {
    for (const page of pages) {
      try {
        const session = await this.ctx.newCDPSession(page);
        const { targetInfo } = await session.send('Target.getTargetInfo');
        await session.detach().catch(() => {});
        if (targetInfo.targetId === targetId) return page;
      } catch {
        // page not initialised yet - keep it as a candidate next round
      }
    }
    // Never seen a matching id: accept the only new page rather than leak it.
    return pages.length === 1 ? pages[0] : null;
  }

  #withTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms))
    ]);
  }

  /**
   * A page that outlived the CDP session which created it can still answer
   * argument-less evaluates while any evaluate that passes an argument hangs
   * forever (its isolated utility world belongs to the dead session). Prove the
   * page answers in the same shape the picker/reader uses, and reload it once if
   * it does not, rather than letting a pick sit on a wedged tab.
   */
  /**
   * Best-effort: let a background tab keep rendering at full speed.
   *
   * Chrome freezes and drops the frame rate of tabs nobody is looking at, which
   * is exactly what a live score cell needs to keep painting. Focus emulation
   * marks the page focused and an "active" lifecycle state stops it being
   * frozen; both are session-scoped, so the session is cached on the page and
   * kept open. Failures (older Chrome, mid-navigation) are not fatal.
   */
  async pin(page) {
    if (!page || page.isClosed() || process.env.MPM_NO_PIN) return page;
    try {
      if (!page.__mpmPin) page.__mpmPin = await this.ctx.newCDPSession(page);
      await page.__mpmPin.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      await page.__mpmPin.send('Page.setWebLifecycleState', { state: 'active' });
    } catch {
      /* cosmetic only */
    }
    return page;
  }

  async revive(page) {
    if (await this.#answers(page, 3)) return page;
    // A navigation may simply be mid-flight; wait for it to settle before
    // concluding the tab is wedged.
    try {
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 });
    } catch {
      /* already past it or never left */
    }
    if (await this.#answers(page, 3)) return page;
    console.warn('[browser] page not answering, reloading:', page.url());
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 25000 });
    } catch (err) {
      console.warn('[browser] reload failed:', err.message.split('\n')[0]);
    }
    if (await this.#answers(page, 3)) return page;
    throw new Error('tab stopped answering - close it and pick again');
  }

  async #answers(page, tries = 1) {
    for (let i = 0; i < tries; i += 1) {
      const ok = await Promise.race([
        page
          .evaluate((v) => v, 1)
          .then(() => true)
          .catch(() => false),
        new Promise((resolve) => setTimeout(() => resolve(false), 3000))
      ]);
      if (ok) return true;
      if (i + 1 < tries) await new Promise((r) => setTimeout(r, 400));
    }
    return false;
  }

  /**
   * Resolve a page for a role, reusing the pair's pinned tab when it is alive.
   * Only the pair's own pinned tab (or a brand new tab) is ever touched.
   * With `stay` the live tab is used exactly as it is - no navigation - so a
   * page the user clicked through to survives the picker.
   */
  async ensurePage({ preferredTabId, url, stay = false }) {
    await this.connect();
    const wanted = BrowserBridge.normalizeUrl(url);
    if (!wanted) throw new Error('No URL configured for this role');

    let page = this.getPage(preferredTabId);
    if (page) {
      const current = BrowserBridge.normalizeUrl(page.url());
      const blank = !current || current.startsWith('about:');
      if (!blank && stay) return { page, tabId: this.tabIdOf(page), reused: true, stayed: true };
      if (blank || current !== wanted) {
        try {
          await page.goto(wanted, { waitUntil: 'domcontentloaded', timeout: 45000 });
        } catch (err) {
          console.warn('[browser] navigation problem:', err.message.split('\n')[0]);
        }
        // A navigation tears the injected script down; drop the install cache.
        page.__mpmInstalled = false;
      }
      return { page, tabId: this.tabIdOf(page), reused: true };
    }

    page = await this.openTab();
    const tabId = this.tabIdOf(page);
    try {
      await page.goto(wanted, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch (err) {
      console.warn('[browser] navigation problem:', err.message.split('\n')[0]);
    }
    return { page, tabId, reused: false };
  }

  async closeTab(tabId) {
    const page = this.getPage(tabId);
    if (!page) return false;
    try {
      await page.close();
      return true;
    } catch {
      return false;
    }
  }

  async bringToFront(tabId) {
    const page = this.getPage(tabId);
    if (!page) return false;
    try {
      await page.bringToFront();
      return true;
    } catch {
      return false;
    }
  }

  async disconnect() {
    try {
      // In CDP mode never close the browser: it is the user's own Chrome.
      if (this.mode === 'persistent' && this.ctx) await this.ctx.close();
      else if (this.browser) await this.browser.close();
    } catch {
      /* ignore */
    }
    this.#handleDrop();
  }
}

module.exports = { BrowserBridge, CDP_URL, PROFILE_DIR };

