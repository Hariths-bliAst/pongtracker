import {
  BALL_RADIUS_CM,
  CENTER_Y_CM,
  NET_HEIGHT_CM,
  NET_X_CM,
} from '../scene/tableGeometry';
import type { Point2D } from '../types/telemetry';
import { computeTableHomography, type Matrix3x3 } from './homography';

export interface CameraPose3D {
  /** Forward homography: normalized video [0..1] -> table (X, Y) cm at Z = 0 */
  H: Matrix3x3;
  /** Inverse homography: table (X, Y) cm at Z = 0 -> normalized video [0..1] */
  HInv: Matrix3x3;
  /** 3x4 projection matrix mapping table (X, Y, Z, 1) cm -> homogeneous image (u, v, w) */
  P: Float64Array;
  /** Estimated camera elevation angle above table plane (0° = flat side, 90° = overhead) */
  elevationDeg: number;
  /** True when camera is mounted at an oblique side/elevated angle (< 58°) */
  isSideView: boolean;
  /** Estimated normalized horizontal focal length */
  focalNorm: number;
}

type Vec3 = [number, number, number];

function norm3(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function normalize3(v: Vec3): Vec3 {
  const n = norm3(v) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function projectWithMatrix(
  P: Float64Array,
  x: number,
  y: number,
  z: number,
): Point2D {
  const u = P[0] * x + P[1] * y + P[2] * z + P[3];
  const v = P[4] * x + P[5] * y + P[6] * z + P[7];
  const w = P[8] * x + P[9] * y + P[10] * z + P[11];
  if (Math.abs(w) < 1e-12) {
    return { x: NaN, y: NaN };
  }
  return { x: u / w, y: v / w };
}

function buildPoseForFocal(
  HInv: Matrix3x3,
  f: number,
  aspect: number,
): { P: Float64Array; r1: Vec3; r2: Vec3; r3: Vec3; t: Vec3; fx: number; fy: number } {
  const fx = f;
  const fy = f * aspect;
  const cx = 0.5;
  const cy = 0.5;

  // Columns of HInv (table cm -> normalized image)
  const h1: Vec3 = [HInv[0], HInv[3], HInv[6]];
  const h2: Vec3 = [HInv[1], HInv[4], HInv[7]];
  const h3: Vec3 = [HInv[2], HInv[5], HInv[8]];

  // v_i = K^-1 * h_i
  const v1: Vec3 = [(h1[0] - cx * h1[2]) / fx, (h1[1] - cy * h1[2]) / fy, h1[2]];
  const v2: Vec3 = [(h2[0] - cx * h2[2]) / fx, (h2[1] - cy * h2[2]) / fy, h2[2]];
  const v3: Vec3 = [(h3[0] - cx * h3[2]) / fx, (h3[1] - cy * h3[2]) / fy, h3[2]];

  const s = 2 / (norm3(v1) + norm3(v2) || 1);
  let r1: Vec3 = [v1[0] * s, v1[1] * s, v1[2] * s];
  let r2: Vec3 = [v2[0] * s, v2[1] * s, v2[2] * s];
  let t: Vec3 = [v3[0] * s, v3[1] * s, v3[2] * s];

  // Ensure table center lies in front of camera (positive depth)
  const centerDepth = r1[2] * NET_X_CM + r2[2] * CENTER_Y_CM + t[2];
  if (centerDepth < 0) {
    r1 = [-r1[0], -r1[1], -r1[2]];
    r2 = [-r2[0], -r2[1], -r2[2]];
    t = [-t[0], -t[1], -t[2]];
  }

  // Orthonormalize r1, r2 via Gram-Schmidt and compute surface normal r3 = r1 x r2
  r1 = normalize3(r1);
  const proj12 = dot3(r1, r2);
  r2 = normalize3([r2[0] - proj12 * r1[0], r2[1] - proj12 * r1[1], r2[2] - proj12 * r1[2]]);
  let r3 = normalize3(cross3(r1, r2));

  const assembleP = (r3Vec: Vec3): Float64Array => {
    const P = new Float64Array(12);
    // Row 0: fx * r1/2/3/t_x + cx * r1/2/3/t_z
    P[0] = fx * r1[0] + cx * r1[2];
    P[1] = fx * r2[0] + cx * r2[2];
    P[2] = fx * r3Vec[0] + cx * r3Vec[2];
    P[3] = fx * t[0] + cx * t[2];
    // Row 1: fy * r1/2/3/t_y + cy * r1/2/3/t_z
    P[4] = fy * r1[1] + cy * r1[2];
    P[5] = fy * r2[1] + cy * r2[2];
    P[6] = fy * r3Vec[1] + cy * r3Vec[2];
    P[7] = fy * t[1] + cy * t[2];
    // Row 2: r_z
    P[8] = r1[2];
    P[9] = r2[2];
    P[10] = r3Vec[2];
    P[11] = t[2];
    return P;
  };

  let P = assembleP(r3);

  // Enforce +Z points upward in Y-down image space above the table center
  const basePx = projectWithMatrix(P, NET_X_CM, CENTER_Y_CM, 0);
  const topPx = projectWithMatrix(P, NET_X_CM, CENTER_Y_CM, NET_HEIGHT_CM);
  if (Number.isFinite(topPx.y) && Number.isFinite(basePx.y) && topPx.y > basePx.y) {
    r3 = [-r3[0], -r3[1], -r3[2]];
    P = assembleP(r3);
  }

  return { P, r1, r2, r3, t, fx, fy };
}

/**
 * Solves full 3D camera pose from the 4 clicked table corners (+ optional netTop height anchor).
 */
export function solveCameraPose3D(
  corners: [Point2D, Point2D, Point2D, Point2D],
  netTop?: Point2D,
  aspect = 16 / 9,
): CameraPose3D {
  const { H, HInv } = computeTableHomography(corners);

  let bestF = 0.95;

  if (netTop && Number.isFinite(netTop.x) && Number.isFinite(netTop.y)) {
    const errForF = (f: number): number => {
      const built = buildPoseForFocal(HInv, f, aspect);
      const proj = projectWithMatrix(built.P, NET_X_CM, CENTER_Y_CM, NET_HEIGHT_CM);
      if (!Number.isFinite(proj.x) || !Number.isFinite(proj.y)) return 1e6;
      return Math.hypot((proj.x - netTop.x) * aspect, proj.y - netTop.y);
    };

    // Coarse 1D search over realistic phone/tablet focal lengths
    let minF = 0.45;
    let maxF = 2.2;
    let bestErr = Infinity;
    const steps = 28;
    for (let i = 0; i <= steps; i++) {
      const f = minF + ((maxF - minF) * i) / steps;
      const e = errForF(f);
      if (e < bestErr) {
        bestErr = e;
        bestF = f;
      }
    }

    // Golden-section refinement around best coarse f
    const step = (maxF - minF) / steps;
    let a = Math.max(minF, bestF - step * 1.5);
    let b = Math.min(maxF, bestF + step * 1.5);
    const phi = (Math.sqrt(5) - 1) / 2;
    let c = b - phi * (b - a);
    let d = a + phi * (b - a);
    let fc = errForF(c);
    let fd = errForF(d);
    for (let iter = 0; iter < 16; iter++) {
      if (fc < fd) {
        b = d;
        d = c;
        fd = fc;
        c = b - phi * (b - a);
        fc = errForF(c);
      } else {
        a = c;
        c = d;
        fc = fd;
        d = a + phi * (b - a);
        fd = errForF(d);
      }
    }
    bestF = (a + b) / 2;
  }

  const built = buildPoseForFocal(HInv, bestF, aspect);
  const P = built.P;

  // Fine vertical r3 scale calibration so projected net top matches clicked netTop closely
  if (netTop && Number.isFinite(netTop.x) && Number.isFinite(netTop.y)) {
    const basePx = projectWithMatrix(P, NET_X_CM, CENTER_Y_CM, 0);
    const curTopPx = projectWithMatrix(P, NET_X_CM, CENTER_Y_CM, NET_HEIGHT_CM);
    const curDy = basePx.y - curTopPx.y;
    const targetDy = basePx.y - netTop.y;
    if (curDy > 0.008 && targetDy > 0.008) {
      const zScale = Math.max(0.5, Math.min(2.0, targetDy / curDy));
      P[2] *= zScale;
      P[6] *= zScale;
      P[10] *= zScale;
    }
  }

  // Camera optical center in table coordinates: C = -R^T * t
  const r1 = built.r1;
  const r2 = built.r2;
  const r3 = built.r3;
  const t = built.t;
  const camX = -(r1[0] * t[0] + r1[1] * t[1] + r1[2] * t[2]);
  const camY = -(r2[0] * t[0] + r2[1] * t[1] + r2[2] * t[2]);
  const camZ = -(r3[0] * t[0] + r3[1] * t[1] + r3[2] * t[2]);

  // Elevation angle from table plane to camera-center ray
  const vx = NET_X_CM - camX;
  const vy = CENTER_Y_CM - camY;
  const vz = -camZ;
  const horizDist = Math.hypot(vx, vy) || 1;
  const elevationDeg = Number(
    ((Math.atan2(Math.abs(vz), horizDist) * 180) / Math.PI).toFixed(1),
  );

  return {
    H,
    HInv,
    P,
    elevationDeg,
    isSideView: elevationDeg < 58,
    focalNorm: bestF,
  };
}

/**
 * Projects a 3D table coordinate (cm) to normalized [0..1] video coordinates.
 */
export function projectTable3D(
  pose: CameraPose3D,
  pt: { x: number; y: number; z: number },
): Point2D {
  return projectWithMatrix(pose.P, pt.x, pt.y, pt.z);
}

/**
 * Solves the exact 2x2 linear system for table (X, Y) cm at a fixed height Z = zCm
 * (e.g., BALL_RADIUS_CM = 2 cm for exact bounce landing coordinates with zero parallax).
 */
export function solveXYAtHeightZ(
  pose: CameraPose3D,
  normPt: Point2D,
  zCm = BALL_RADIUS_CM,
): Point2D {
  const P = pose.P;
  const u = normPt.x;
  const v = normPt.y;

  // (P0 - u*P8)*X + (P1 - u*P9)*Y = u*(P10*Z + P11) - (P2*Z + P3)
  // (P4 - v*P8)*X + (P5 - v*P9)*Y = v*(P10*Z + P11) - (P6*Z + P7)
  const a00 = P[0] - u * P[8];
  const a01 = P[1] - u * P[9];
  const b0 = u * (P[10] * zCm + P[11]) - (P[2] * zCm + P[3]);

  const a10 = P[4] - v * P[8];
  const a11 = P[5] - v * P[9];
  const b1 = v * (P[10] * zCm + P[11]) - (P[6] * zCm + P[7]);

  const det = a00 * a11 - a01 * a10;
  if (Math.abs(det) < 1e-12) {
    return { x: NaN, y: NaN };
  }

  return {
    x: (b0 * a11 - a01 * b1) / det,
    y: (a00 * b1 - b0 * a10) / det,
  };
}

/**
 * Solves the exact 2x2 linear system for table (X, Z) cm at a known/estimated depth Y = yCm.
 * Recovers real optical height Z above the table and parallax-corrected horizontal X
 * from a fixed side-elevated camera angle.
 */
export function solveXZAtDepthY(
  pose: CameraPose3D,
  normPt: Point2D,
  yCm: number,
): { x: number; z: number } {
  const P = pose.P;
  const u = normPt.x;
  const v = normPt.y;

  // (P0 - u*P8)*X + (P2 - u*P10)*Z = u*(P9*Y + P11) - (P1*Y + P3)
  // (P4 - v*P8)*X + (P6 - v*P10)*Z = v*(P9*Y + P11) - (P5*Y + P7)
  const a00 = P[0] - u * P[8];
  const a01 = P[2] - u * P[10];
  const b0 = u * (P[9] * yCm + P[11]) - (P[1] * yCm + P[3]);

  const a10 = P[4] - v * P[8];
  const a11 = P[6] - v * P[10];
  const b1 = v * (P[9] * yCm + P[11]) - (P[5] * yCm + P[7]);

  const det = a00 * a11 - a01 * a10;
  if (Math.abs(det) < 1e-12) {
    return { x: NaN, z: NaN };
  }

  return {
    x: (b0 * a11 - a01 * b1) / det,
    z: (a00 * b1 - b0 * a10) / det,
  };
}
