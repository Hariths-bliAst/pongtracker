import type { Point2D } from '../types/telemetry';
import { validateCorners } from './homography';

export interface AutoTableResult {
  corners: [Point2D, Point2D, Point2D, Point2D];
  coverage: number; // fraction of frame covered by detected tabletop
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;

  let h = 0;
  if (d > 1e-6) {
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
    else if (max === gn) h = ((bn - rn) / d + 2) * 60;
    else h = ((rn - gn) / d + 4) * 60;
  }
  const s = max > 1e-6 ? d / max : 0;
  return [h, s, max];
}

function cross(o: Point2D, a: Point2D, b: Point2D): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function convexHull(points: Point2D[]): Point2D[] {
  if (points.length <= 3) return points;
  const sorted = [...points].sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  const lower: Point2D[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Point2D[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function quadArea(a: Point2D, b: Point2D, c: Point2D, d: Point2D): number {
  return Math.abs(
    (a.x * b.y - b.x * a.y) +
      (b.x * c.y - c.x * b.y) +
      (c.x * d.y - d.x * c.y) +
      (d.x * a.y - a.x * d.y),
  ) * 0.5;
}

function orderCornersClockwise(pts: Point2D[]): [Point2D, Point2D, Point2D, Point2D] {
  let cx = 0;
  let cy = 0;
  for (const p of pts) {
    cx += p.x;
    cy += p.y;
  }
  cx /= pts.length;
  cy /= pts.length;

  // Sort clockwise in Y-down image coordinates
  const byAngle = [...pts].sort(
    (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx),
  );

  // Rotate so Top-Left (minimum x + y) is index 0
  let tlIdx = 0;
  let minSum = Infinity;
  for (let i = 0; i < byAngle.length; i++) {
    const s = byAngle[i].x + byAngle[i].y;
    if (s < minSum) {
      minSum = s;
      tlIdx = i;
    }
  }

  return [
    byAngle[tlIdx],
    byAngle[(tlIdx + 1) % 4],
    byAngle[(tlIdx + 2) % 4],
    byAngle[(tlIdx + 3) % 4],
  ];
}

function dilate3x3(src: Uint8Array, w: number, h: number): Uint8Array {
  const dst = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      let hit = 0;
      for (let dy = -1; dy <= 1 && !hit; dy++) {
        const rr = row + dy * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (src[rr + x + dx] === 1) {
            hit = 1;
            break;
          }
        }
      }
      dst[row + x] = hit;
    }
  }
  return dst;
}

function erode3x3(src: Uint8Array, w: number, h: number): Uint8Array {
  const dst = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      let all = 1;
      for (let dy = -1; dy <= 1 && all; dy++) {
        const rr = row + dy * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (src[rr + x + dx] === 0) {
            all = 0;
            break;
          }
        }
      }
      dst[row + x] = all;
    }
  }
  return dst;
}

/**
 * Automatically detects the 4 corners [TL, TR, BR, BL] of an ITTF blue or dark teal-green
 * table tennis tabletop from a single RGBA video frame.
 */
export function autoDetectTableCorners(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): AutoTableResult | null {
  const total = width * height;
  const rawMask = new Uint8Array(total);

  // 1. Segment dark navy blue / slate blue / dark tournament teal-green table surface
  for (let i = 0; i < total; i++) {
    const idx = i * 4;
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const [h, s, v] = rgbToHsv(r, g, b);

    const isTableHue = h >= 145 && h <= 255;
    const isTableSatVal = s >= 0.14 && v >= 0.10 && v <= 0.72;
    const notWarmBrown = b >= r * 1.05 || g >= r * 1.08;

    if (isTableHue && isTableSatVal && notWarmBrown) {
      rawMask[i] = 1;
    }
  }

  // 2. Morphological 3x3 close bridges white center line, net shadow, and glare
  const closed = erode3x3(dilate3x3(rawMask, width, height), width, height);

  // 3. Largest 4-connected component BFS
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let bestArea = 0;
  let bestBoundary: Point2D[] = [];
  const minTableArea = Math.floor(total * 0.04);

  for (let i = 0; i < total; i++) {
    if (closed[i] === 0 || visited[i] !== 0) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    const boundary: Point2D[] = [];

    while (head < tail) {
      const curr = queue[head++];
      const x = curr % width;
      const y = (curr - x) / width;
      let isEdge = false;

      if (x > 0) {
        const n = curr - 1;
        if (closed[n] === 1) {
          if (visited[n] === 0) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        } else isEdge = true;
      } else isEdge = true;

      if (x < width - 1) {
        const n = curr + 1;
        if (closed[n] === 1) {
          if (visited[n] === 0) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        } else isEdge = true;
      } else isEdge = true;

      if (y > 0) {
        const n = curr - width;
        if (closed[n] === 1) {
          if (visited[n] === 0) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        } else isEdge = true;
      } else isEdge = true;

      if (y < height - 1) {
        const n = curr + width;
        if (closed[n] === 1) {
          if (visited[n] === 0) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        } else isEdge = true;
      } else isEdge = true;

      if (isEdge) {
        boundary.push({ x: (x + 0.5) / width, y: (y + 0.5) / height });
      }
    }

    if (tail > bestArea) {
      bestArea = tail;
      bestBoundary = boundary;
    }
  }

  if (bestArea < minTableArea || bestBoundary.length < 4) {
    return null;
  }

  // 4. Convex hull -> max-area inscribed quadrilateral
  let hull = convexHull(bestBoundary);
  if (hull.length < 4) return null;

  if (hull.length > 28) {
    const sampled: Point2D[] = [];
    for (let i = 0; i < 28; i++) {
      sampled.push(hull[Math.floor((i * hull.length) / 28)]);
    }
    hull = sampled;
  }

  const m = hull.length;
  let bestQuad: Point2D[] = [hull[0], hull[1], hull[2], hull[3]];
  let maxA = -1;

  for (let i = 0; i < m - 3; i++) {
    for (let j = i + 1; j < m - 2; j++) {
      for (let k = j + 1; k < m - 1; k++) {
        for (let l = k + 1; l < m; l++) {
          const area = quadArea(hull[i], hull[j], hull[k], hull[l]);
          if (area > maxA) {
            maxA = area;
            bestQuad = [hull[i], hull[j], hull[k], hull[l]];
          }
        }
      }
    }
  }

  const ordered = orderCornersClockwise(bestQuad);
  const check = validateCorners(ordered);
  if (!check.valid) return null;

  return {
    corners: [
      { x: Number(ordered[0].x.toFixed(4)), y: Number(ordered[0].y.toFixed(4)) },
      { x: Number(ordered[1].x.toFixed(4)), y: Number(ordered[1].y.toFixed(4)) },
      { x: Number(ordered[2].x.toFixed(4)), y: Number(ordered[2].y.toFixed(4)) },
      { x: Number(ordered[3].x.toFixed(4)), y: Number(ordered[3].y.toFixed(4)) },
    ],
    coverage: Number((bestArea / total).toFixed(3)),
  };
}
