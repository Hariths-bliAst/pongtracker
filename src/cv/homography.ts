import {
  ITTF_CORNERS_CM,
  TABLE_LENGTH_CM,
  TABLE_WIDTH_CM,
} from '../scene/tableGeometry';
import type { Point2D } from '../types/telemetry';

export type Matrix3x3 = [
  number, number, number,
  number, number, number,
  number, number, number,
];

export interface CornerValidationResult {
  valid: boolean;
  reason?: string;
  area: number;
}

function cross2D(ax: number, ay: number, bx: number, by: number): number {
  return ax * by - ay * bx;
}

/**
 * Computes the signed shoelace area of a 2D polygon.
 * In Y-down normalized video coordinates, a clockwise TL->TR->BR->BL quad has area > 0.
 */
export function polygonSignedArea(points: readonly Point2D[]): number {
  let sum = 0;
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

/**
 * Validates that the 4 clicked table corners form a non-degenerate, strictly convex,
 * clockwise quad (Top-Left -> Top-Right -> Bottom-Right -> Bottom-Left) in Y-down image space.
 */
export function validateCorners(
  corners: [Point2D, Point2D, Point2D, Point2D],
): CornerValidationResult {
  for (let i = 0; i < 4; i++) {
    const p = corners[i];
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      return { valid: false, reason: 'Corner coordinates must be finite numbers.', area: 0 };
    }
  }

  // Distinct vertices check
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      const dist = Math.hypot(corners[i].x - corners[j].x, corners[i].y - corners[j].y);
      if (dist < 1e-3) {
        return { valid: false, reason: 'Two or more corners are too close together.', area: 0 };
      }
    }
  }

  const area = polygonSignedArea(corners);
  if (Math.abs(area) < 1e-4) {
    return { valid: false, reason: 'Corners are nearly collinear or enclose zero area.', area };
  }

  if (area < 0) {
    return {
      valid: false,
      reason: 'Order corners clockwise: Top-Left, Top-Right, Bottom-Right, Bottom-Left.',
      area,
    };
  }

  // Check strict convexity: all 4 consecutive edge cross-products must be strictly positive
  for (let i = 0; i < 4; i++) {
    const p0 = corners[i];
    const p1 = corners[(i + 1) % 4];
    const p2 = corners[(i + 2) % 4];
    const c = cross2D(p1.x - p0.x, p1.y - p0.y, p2.x - p1.x, p2.y - p1.y);
    if (c <= 1e-7) {
      return {
        valid: false,
        reason: 'Table quad must be strictly convex (no concave or crossing edges).',
        area,
      };
    }
  }

  return { valid: true, area };
}

/**
 * Solves an 8x8 linear system A * x = b via Gaussian elimination with partial pivoting.
 */
function solveLinearSystem8x8(A: Float64Array, b: Float64Array): Float64Array {
  const n = 8;
  const mat = new Float64Array(n * n);
  const rhs = new Float64Array(n);
  mat.set(A);
  rhs.set(b);

  for (let col = 0; col < n; col++) {
    // Partial pivot selection
    let pivotRow = col;
    let pivotAbs = Math.abs(mat[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(mat[row * n + col]);
      if (val > pivotAbs) {
        pivotAbs = val;
        pivotRow = row;
      }
    }

    if (pivotAbs < 1e-12) {
      throw new Error('Singular matrix: cannot solve homography for degenerate points.');
    }

    // Swap rows
    if (pivotRow !== col) {
      for (let k = col; k < n; k++) {
        const tmp = mat[col * n + k];
        mat[col * n + k] = mat[pivotRow * n + k];
        mat[pivotRow * n + k] = tmp;
      }
      const tmpRhs = rhs[col];
      rhs[col] = rhs[pivotRow];
      rhs[pivotRow] = tmpRhs;
    }

    // Eliminate below
    const pivot = mat[col * n + col];
    for (let row = col + 1; row < n; row++) {
      const factor = mat[row * n + col] / pivot;
      if (factor === 0) continue;
      mat[row * n + col] = 0;
      for (let k = col + 1; k < n; k++) {
        mat[row * n + k] -= factor * mat[col * n + k];
      }
      rhs[row] -= factor * rhs[col];
    }
  }

  // Back-substitution
  const x = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = rhs[row];
    for (let k = row + 1; k < n; k++) {
      sum -= mat[row * n + k] * x[k];
    }
    x[row] = sum / mat[row * n + row];
  }
  return x;
}

/**
 * Solves the 3x3 projective homography matrix H via Direct Linear Transform (DLT)
 * mapping src[i] -> dst[i] with h_8 = 1.
 */
export function computeHomography(
  src: [Point2D, Point2D, Point2D, Point2D],
  dst: [Point2D, Point2D, Point2D, Point2D],
): Matrix3x3 {
  const A = new Float64Array(64);
  const b = new Float64Array(8);

  for (let i = 0; i < 4; i++) {
    const sx = src[i].x;
    const sy = src[i].y;
    const dx = dst[i].x;
    const dy = dst[i].y;

    const r0 = i * 2;
    const r1 = r0 + 1;

    // Row for x': [sx, sy, 1, 0, 0, 0, -dx*sx, -dx*sy] * h = dx
    A[r0 * 8 + 0] = sx;
    A[r0 * 8 + 1] = sy;
    A[r0 * 8 + 2] = 1;
    A[r0 * 8 + 6] = -dx * sx;
    A[r0 * 8 + 7] = -dx * sy;
    b[r0] = dx;

    // Row for y': [0, 0, 0, sx, sy, 1, -dy*sx, -dy*sy] * h = dy
    A[r1 * 8 + 3] = sx;
    A[r1 * 8 + 4] = sy;
    A[r1 * 8 + 5] = 1;
    A[r1 * 8 + 6] = -dy * sx;
    A[r1 * 8 + 7] = -dy * sy;
    b[r1] = dy;
  }

  const h = solveLinearSystem8x8(A, b);
  return [
    h[0], h[1], h[2],
    h[3], h[4], h[5],
    h[6], h[7], 1,
  ];
}

/**
 * Computes the analytic inverse of a 3x3 matrix.
 */
export function invertMatrix3x3(m: Matrix3x3): Matrix3x3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const D = -(b * i - c * h);
  const E = a * i - c * g;
  const F = -(a * h - b * g);
  const G = b * f - c * e;
  const H = -(a * f - c * d);
  const I = a * e - b * d;

  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) {
    throw new Error('Matrix is singular and cannot be inverted.');
  }

  const invDet = 1 / det;
  return [
    A * invDet, D * invDet, G * invDet,
    B * invDet, E * invDet, H * invDet,
    C * invDet, F * invDet, I * invDet,
  ];
}

/**
 * Projects a 2D point through a 3x3 homography matrix.
 */
export function projectPoint(H: Matrix3x3, pt: Point2D): Point2D {
  const w = H[6] * pt.x + H[7] * pt.y + H[8];
  if (Math.abs(w) < 1e-12) {
    return { x: NaN, y: NaN };
  }
  return {
    x: (H[0] * pt.x + H[1] * pt.y + H[2]) / w,
    y: (H[3] * pt.x + H[4] * pt.y + H[5]) / w,
  };
}

export function pixelToTable(H: Matrix3x3, normPt: Point2D): Point2D {
  return projectPoint(H, normPt);
}

export function tableToPixel(HInv: Matrix3x3, tablePt: Point2D): Point2D {
  return projectPoint(HInv, tablePt);
}

/**
 * Validates the 4 table corners and returns forward (video->cm) and inverse (cm->video) matrices.
 */
export function computeTableHomography(
  corners: [Point2D, Point2D, Point2D, Point2D],
): { H: Matrix3x3; HInv: Matrix3x3 } {
  const check = validateCorners(corners);
  if (!check.valid) {
    throw new Error(check.reason ?? 'Invalid table calibration corners.');
  }
  const H = computeHomography(corners, ITTF_CORNERS_CM);
  const HInv = invertMatrix3x3(H);
  return { H, HInv };
}

/**
 * Returns true if the given table coordinate (cm) lies within the ITTF playing surface.
 */
export function isPointInTableBounds(
  tableX: number,
  tableY: number,
  marginCm = 0,
): boolean {
  return (
    Number.isFinite(tableX) &&
    Number.isFinite(tableY) &&
    tableX >= -marginCm &&
    tableX <= TABLE_LENGTH_CM + marginCm &&
    tableY >= -marginCm &&
    tableY <= TABLE_WIDTH_CM + marginCm
  );
}
