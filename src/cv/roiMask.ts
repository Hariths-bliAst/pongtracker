import type { Point2D } from '../types/telemetry';

/**
 * Ray-casting point-in-polygon check.
 */
export function pointInPolygon(x: number, y: number, polygon: readonly Point2D[]): boolean {
  const n = polygon.length;
  if (n < 3) return true;

  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;

    const intersect =
      yi > y !== yj > y &&
      x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Pre-rasterizes a normalized [0..1] polygon into a Uint8Array mask at processing resolution
 * so pixels outside the ROI can be skipped in O(1).
 */
export function rasterizeRoiMask(
  polygon: readonly Point2D[],
  width: number,
  height: number,
): Uint8Array {
  const mask = new Uint8Array(width * height);
  if (polygon.length < 3) {
    mask.fill(1);
    return mask;
  }

  for (let py = 0; py < height; py++) {
    const ny = (py + 0.5) / height;
    const rowOffset = py * width;
    for (let px = 0; px < width; px++) {
      const nx = (px + 0.5) / width;
      mask[rowOffset + px] = pointInPolygon(nx, ny, polygon) ? 1 : 0;
    }
  }
  return mask;
}

/**
 * Expands a 4-corner table quad into an ROI polygon.
 * For side-elevated camera angles (vertical table span < 0.45), lifts the top ROI edge
 * high into the flight airspace above the table & net while keeping the bottom margin tight
 * to exclude table legs, shoes, and floor glare.
 */
export function expandQuadToRoi(
  corners: [Point2D, Point2D, Point2D, Point2D],
  margin = 0.08,
): Point2D[] {
  let minY = Infinity;
  let maxY = -Infinity;
  let cx = 0;
  let cy = 0;
  for (const p of corners) {
    cx += p.x;
    cy += p.y;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  cx /= 4;
  cy /= 4;

  const spanY = maxY - minY;
  const isSideElevated = spanY < 0.45;

  if (isSideElevated) {
    const airspaceLift = Math.max(0.28, spanY * 1.4);
    const sidePad = Math.max(0.05, margin * 0.75);
    const bottomPad = 0.04;
    const [tl, tr, br, bl] = corners;

    return [
      {
        x: Math.max(0.01, tl.x - sidePad),
        y: Math.max(0.02, tl.y - airspaceLift),
      },
      {
        x: Math.min(0.99, tr.x + sidePad),
        y: Math.max(0.02, tr.y - airspaceLift),
      },
      {
        x: Math.min(0.99, br.x + sidePad * 0.6),
        y: Math.min(0.98, br.y + bottomPad),
      },
      {
        x: Math.max(0.01, bl.x - sidePad * 0.6),
        y: Math.min(0.98, bl.y + bottomPad),
      },
    ];
  }

  return corners.map((p) => {
    const dx = p.x - cx;
    const dy = p.y - cy;
    const len = Math.hypot(dx, dy) || 1;
    return {
      x: Math.max(0, Math.min(1, p.x + (dx / len) * margin)),
      y: Math.max(0, Math.min(1, p.y + (dy / len) * margin)),
    };
  });
}
