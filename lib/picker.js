'use strict';

/**
 * Zone picker overlay.
 *
 * Injected only into the tab that belongs to the pair being edited, so two pairs
 * can never confuse each other's boxes. The overlay captures mouse events at
 * the capture phase and sits above everything, so site handlers do not steal
 * the drag.
 */

function pickerScript(opts) {
  const { title, tint } = opts;
  const OLD = document.getElementById('mpm-picker');
  if (OLD) OLD.remove();

  return new Promise((resolve) => {
    const root = document.createElement('div');
    root.id = 'mpm-picker';
    root.style.cssText = [
      'position:fixed',
      'inset:0',
      'z-index:2147483647',
      'cursor:crosshair',
      'background:rgba(8,12,20,0.22)',
      'font:13px/1.4 system-ui,Segoe UI,sans-serif',
      'user-select:none'
    ].join(';');

    const hint = document.createElement('div');
    hint.id = 'mpm-hud';
    hint.textContent = `${title} - drag a box, Esc to cancel`;
    hint.style.cssText = [
      'position:fixed',
      'top:14px',
      'left:50%',
      'transform:translateX(-50%)',
      'padding:8px 14px',
      'border-radius:999px',
      'background:#0b1220',
      'color:#e8f0ff',
      'border:1px solid ' + tint,
      'box-shadow:0 8px 24px rgba(0,0,0,.45)',
      'pointer-events:none',
      'white-space:nowrap'
    ].join(';');

    const box = document.createElement('div');
    box.style.cssText = [
      'position:fixed',
      'display:none',
      'border:2px dashed ' + tint,
      'background:rgba(56,189,248,0.14)',
      'pointer-events:none',
      'border-radius:2px'
    ].join(';');

    const size = document.createElement('div');
    size.style.cssText = [
      'position:fixed',
      'display:none',
      'padding:2px 6px',
      'border-radius:4px',
      'background:#0b1220',
      'color:' + tint,
      'font:11px/1.4 monospace',
      'pointer-events:none'
    ].join(';');

    root.append(box, size, hint);
    document.documentElement.append(root);

    let sx = 0;
    let sy = 0;
    let dragging = false;

    const paint = (cx, cy) => {
      const x = Math.min(sx, cx);
      const y = Math.min(sy, cy);
      const w = Math.abs(cx - sx);
      const h = Math.abs(cy - sy);
      box.style.display = 'block';
      box.style.left = `${x}px`;
      box.style.top = `${y}px`;
      box.style.width = `${w}px`;
      box.style.height = `${h}px`;
      size.style.display = 'block';
      size.style.left = `${x}px`;
      size.style.top = `${Math.max(2, y - 20)}px`;
      size.textContent = `${Math.round(w)} x ${Math.round(h)}`;
    };

    const cleanup = () => {
      root.remove();
      window.removeEventListener('keydown', onKey, true);
    };

    const finish = (rect) => {
      cleanup();
      resolve(rect);
    };

    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(null);
      }
    };

    root.addEventListener(
      'mousedown',
      (ev) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        dragging = true;
        sx = ev.clientX;
        sy = ev.clientY;
        paint(sx, sy);
      },
      true
    );

    root.addEventListener(
      'mousemove',
      (ev) => {
        if (!dragging) return;
        ev.preventDefault();
        ev.stopPropagation();
        paint(ev.clientX, ev.clientY);
      },
      true
    );

    root.addEventListener(
      'mouseup',
      (ev) => {
        if (!dragging) return;
        ev.preventDefault();
        ev.stopPropagation();
        dragging = false;
        const x = Math.min(sx, ev.clientX);
        const y = Math.min(sy, ev.clientY);
        const width = Math.abs(ev.clientX - sx);
        const height = Math.abs(ev.clientY - sy);
        if (width < 4 || height < 4) {
          box.style.display = 'none';
          size.style.display = 'none';
          return;
        }
        finish({
          x,
          y,
          width,
          height,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight
        });
      },
      true
    );

    root.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      finish(null);
    }, true);

    window.addEventListener('keydown', onKey, true);
  });
}

const PICK_TIMEOUT_MS = 300000;

/**
 * Draw a zone in an already-resolved page. Returns a normalized zone object or
 * null when cancelled / timed out.
 */
async function pickZoneInPage(page, { title, tint = '#38bdf8' }) {
  let timer;
  try {
    const result = await Promise.race([
      page.evaluate(pickerScript, { title, tint }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), PICK_TIMEOUT_MS);
      })
    ]);
    if (!result || result === 'timeout') return null;
    const zone = {
      x: Math.round(result.x),
      y: Math.round(result.y),
      width: Math.round(result.width),
      height: Math.round(result.height),
      // remember the window the box was drawn in so it can be rescaled later
      vw: Math.round(result.viewportWidth),
      vh: Math.round(result.viewportHeight)
    };
    if (zone.width < 4 || zone.height < 4) return null;
    return zone;
  } finally {
    clearTimeout(timer);
    try {
      await page.evaluate(() => {
        const el = document.getElementById('mpm-picker');
        if (el) el.remove();
      });
    } catch {
      /* page moved on */
    }
  }
}

module.exports = { pickZoneInPage };
