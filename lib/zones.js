'use strict';

/**
 * Zone rectangles are stored in viewport CSS pixels *plus* the viewport they
 * were drawn on (`vw`/`vh`). When the window was resized since the pick, the
 * page re-laid-out and those pixels point somewhere else - scale the rectangle
 * by the viewport ratio before using it. A zone without a stored viewport, or
 * one drawn in the current window size, is returned unchanged.
 */
function fitZone(zone, vw, vh) {
  if (!zone) return null;
  const width = Number(vw) || 0;
  const height = Number(vh) || 0;
  const plain = {
    x: zone.x,
    y: zone.y,
    width: zone.width,
    height: zone.height,
    centerX: zone.centerX,
    centerY: zone.centerY,
    scaled: false
  };
  const baseW = Number(zone.vw) || 0;
  const baseH = Number(zone.vh) || 0;
  if (!baseW || !baseH || !width || !height) return plain;
  if (baseW === width && baseH === height) return plain;

  const nx = Math.max(0, Math.round(zone.x * (width / baseW)));
  const ny = Math.max(0, Math.round(zone.y * (height / baseH)));
  const nw = Math.max(2, Math.round(zone.width * (width / baseW)));
  const nh = Math.max(2, Math.round(zone.height * (height / baseH)));
  return {
    x: nx,
    y: ny,
    width: nw,
    height: nh,
    centerX: Math.round(nx + nw / 2),
    centerY: Math.round(ny + nh / 2),
    scaled: true
  };
}

module.exports = { fitZone };
