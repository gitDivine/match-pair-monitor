'use strict';

/**
 * Sanity probe for the Chrome side.
 * Confirms CDP is reachable, that there is exactly one browser context and
 * lists the already-open tabs. Read-only: it never opens a context or tab.
 *
 *   node scripts/attach-test.js [cdpUrl]
 */

const { chromium } = require('playwright');
const config = require('../config.json');

const cdpUrl = process.argv[2] || config.cdpUrl || 'http://127.0.0.1:9222';

(async () => {
  let browser;
  try {
    browser = await chromium.connectOverCDP(cdpUrl, { timeout: 8000 });
  } catch (err) {
    console.error(`[fail] could not reach CDP at ${cdpUrl}`);
    console.error(`       ${err.message.split('\n')[0]}`);
    console.error('       Close Chrome, then relaunch it with --remote-debugging-port=9222 and a dedicated --user-data-dir.');
    process.exit(1);
  }

  const contexts = browser.contexts();
  console.log(`[ok] attached to ${cdpUrl}`);
  console.log(`[info] browser contexts: ${contexts.length}`);
  if (contexts.length !== 1) {
    console.log('[warn] expected exactly one default context - cookies/sessions may be split');
  }

  for (const [index, context] of contexts.entries()) {
    const pages = context.pages();
    console.log(`[ctx ${index}] ${pages.length} open tab(s)`);
    for (const [pageIndex, page] of pages.entries()) {
      console.log(`  ${pageIndex + 1}. ${page.url()}`);
    }
  }

  await browser.close();
  console.log('[done] connection closed (Chrome itself keeps running)');
})();
