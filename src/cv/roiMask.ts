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
 * Expands a 4-corner table quad radially outward from its centroid to form an ROI polygon
 * that retains a narrow outer margin around the table edges.
 */
export function expandQuadToRoi(
  corners: [Point2D, Point2D, Point2D, Point2D],
  margin = 0.08,
): Point2D[] {
  let cx = 0;
  let cy = 0;
  for (const p of corners) {
    cx += p.x;
    cy += p.y;
  }
  cx /= 4;
  cy /= 4;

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
