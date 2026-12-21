import { BALL_RADIUS_CM, NET_X_CM } from '../scene/tableGeometry';
import type { BallSample, BounceEvent, DetectionCandidate, Point2D } from '../types/telemetry';
import { classifyTablePoint, velocityToKmh } from './analytics';

// Real ITTF 40mm / 2.7g table-tennis ball physics constants (cm, s)
export const GRAVITY_CM_S2 = -981;
export const AIR_DRAG_PER_CM = 0.0014;
export const BOUNCE_RESTITUTION = 0.82;
export const TABLE_FRICTION = 0.86;
export const MIN_TRACK_SPEED_KMH = 5;
export const MAX_TRACK_SPEED_KMH = 155;
export const CONFIRM_HITS = 3;
export const MAX_OCCLUSION_FRAMES = 6;

export interface Measurement3D {
  x: number;
  y: number;
  z: number;
  px: number;
  py: number;
  groundPt?: Point2D | null;
  vyImg?: number;
}

export interface TrackerStepResult {
  sample: BallSample | null;
  bounce: BounceEvent | null;
  confirmed: boolean;
  active: boolean;
}

interface InternalTrack {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  px: number;
  py: number;
  lastT: number;
  hits: number;
  missed: number;
  confirmed: boolean;
  prevVyImg: number | null;
  prevSpeedKmh: number;
  lastBounceT: number;
  lastBounceSide: 'near' | 'far' | null;
}

let physicsBounceSeq = 1;

function speed3Kmh(vx: number, vy: number, vz: number): number {
  return Math.hypot(vx, vy, vz) * 0.036;
}

/**
 * 6-state 3D ballistic physics tracker [x, y, z, vx, vy, vz] modeling gravity,
 * aerodynamic drag, elastic table bounces, dynamic pixel association gating,
 * and 3-frame track confirmation to eliminate false non-ball distractors.
 */
export class BallisticTracker3D {
  private track: InternalTrack | null = null;
  private readonly bounceCooldownMs: number;

  constructor(bounceCooldownMs = 180) {
    this.bounceCooldownMs = bounceCooldownMs;
  }

  reset(): void {
    this.track = null;
  }

  isActive(): boolean {
    return this.track !== null;
  }

  isConfirmed(): boolean {
    return Boolean(this.track?.confirmed);
  }

  getState(): Readonly<{ x: number; y: number; z: number; vx: number; vy: number; vz: number }> | null {
    if (!this.track) return null;
    return {
      x: this.track.x,
      y: this.track.y,
      z: this.track.z,
      vx: this.track.vx,
      vy: this.track.vy,
      vz: this.track.vz,
    };
  }

  /**
   * Advances state forward using gravity, aerodynamic drag, and elastic floor bounce.
   */
  private predictKinematics(s: InternalTrack, dtSec: number): void {
    const dt = Math.max(0.004, Math.min(0.08, dtSec));
    const speed = Math.hypot(s.vx, s.vy, s.vz);
    const dragDenom = 1 + AIR_DRAG_PER_CM * speed * dt;

    s.vx /= dragDenom;
    s.vy /= dragDenom;
    s.vz = (s.vz + GRAVITY_CM_S2 * dt) / dragDenom;

    s.x += s.vx * dt;
    s.y += s.vy * dt;
    s.z += s.vz * dt;

    // Elastic table-plane reflection when falling into surface
    if (s.z <= BALL_RADIUS_CM && s.vz < -35) {
      s.z = BALL_RADIUS_CM + (BALL_RADIUS_CM - s.z) * BOUNCE_RESTITUTION;
      s.vz = -s.vz * BOUNCE_RESTITUTION;
      s.vx *= TABLE_FRICTION;
      s.vy *= TABLE_FRICTION;
    } else if (s.z < BALL_RADIUS_CM) {
      s.z = BALL_RADIUS_CM;
    }
  }

  /**
   * Returns the predicted normalized image point for gating/biasing the next detection.
   */
  getPredictedPixel(
    projectFn: (pt: { x: number; y: number; z: number }) => Point2D,
    dtSec: number,
  ): Point2D | null {
    if (!this.track) return null;
    const clone = { ...this.track };
    this.predictKinematics(clone, dtSec);
    const px = projectFn({ x: clone.x, y: clone.y, z: clone.z });
    return Number.isFinite(px.x) && Number.isFinite(px.y) ? px : null;
  }

  /**
   * Selects the best candidate within a dynamic pixel association gate around
   * the predicted 3D ballistic trajectory. Rejects far-away distractors (hands, shirts).
   */
  pickBestCandidate(
    candidates: readonly DetectionCandidate[],
    projectFn: (pt: { x: number; y: number; z: number }) => Point2D,
    dtSec: number,
    isValidAirspace?: (pt: Point2D) => boolean,
  ): DetectionCandidate | null {
    if (candidates.length === 0) return null;

    if (!this.track) {
      for (const c of candidates) {
        if (!isValidAirspace || isValidAirspace({ x: c.x, y: c.y })) {
          return c;
        }
      }
      return null;
    }

    const predPx = this.getPredictedPixel(projectFn, dtSec);
    if (!predPx) return candidates[0];

    const dt = Math.max(0.004, Math.min(0.08, dtSec));
    const speedKmh = speed3Kmh(this.track.vx, this.track.vy, this.track.vz);
    // Estimate expected normalized image step (~0.003 per km/h/s) with generous gate for fast rallies
    const predictedImgSpeed = Math.max(0.4, speedKmh * 0.025);
    const gateNorm = Math.min(0.22, 0.065 + predictedImgSpeed * dt * 2.2);

    let best: DetectionCandidate | null = null;
    let bestMetric = -Infinity;

    for (const c of candidates) {
      const dist = Math.hypot(c.x - predPx.x, c.y - predPx.y);
      if (dist > gateNorm) continue;
      if (isValidAirspace && !isValidAirspace({ x: c.x, y: c.y })) continue;

      const metric = c.score * 0.45 + Math.exp(-dist / (gateNorm * 0.45)) * 0.55;
      if (metric > bestMetric) {
        bestMetric = metric;
        best = c;
      }
    }

    return best;
  }

  /**
   * Updates the 3D ballistic track with a matched measurement (or null during occlusion).
   * Only emits a `BallSample` once `CONFIRM_HITS` consistent frames have locked onto the ball.
   */
  update(
    meas: Measurement3D | null,
    dtSec: number,
    tMs: number,
    isSideView: boolean,
  ): TrackerStepResult {
    const dt = Math.max(0.004, Math.min(0.08, dtSec));

    if (!this.track) {
      if (!meas) {
        return { sample: null, bounce: null, confirmed: false, active: false };
      }
      this.track = {
        x: meas.x,
        y: meas.y,
        z: Math.max(BALL_RADIUS_CM, meas.z),
        vx: 0,
        vy: 0,
        vz: 0,
        px: meas.px,
        py: meas.py,
        lastT: tMs,
        hits: 1,
        missed: 0,
        confirmed: false,
        prevVyImg: meas.vyImg ?? null,
        prevSpeedKmh: 0,
        lastBounceT: -Infinity,
        lastBounceSide: null,
      };
      return { sample: null, bounce: null, confirmed: false, active: true };
    }

    const tr = this.track;
    const prevVx = tr.vx;
    const prevVy = tr.vy;
    const prevVz = tr.vz;
    const prevX = tr.x;
    const prevY = tr.y;
    const prevZ = tr.z;

    // 1. Physics prediction step
    this.predictKinematics(tr, dt);

    // 2. Occlusion branch — coast smoothly along gravity parabola
    if (!meas) {
      tr.missed++;
      if (tr.missed > MAX_OCCLUSION_FRAMES) {
        this.track = null;
        return { sample: null, bounce: null, confirmed: false, active: false };
      }
      if (!tr.confirmed) {
        return { sample: null, bounce: null, confirmed: false, active: true };
      }
      const speedKmh = velocityToKmh(tr.vx, tr.vy);
      const confidence = Math.max(0.18, 0.85 - tr.missed * 0.11);
      return {
        sample: {
          t: tMs,
          px: tr.px,
          py: tr.py,
          tableX: tr.x,
          tableY: tr.y,
          estZ: tr.z,
          vx: tr.vx,
          vy: tr.vy,
          speedKmh,
          confidence,
          isPredicted: true,
        },
        bounce: null,
        confirmed: true,
        active: true,
      };
    }

    // 3. Measurement jump sanity check (reject teleporting outliers > MAX_TRACK_SPEED_KMH)
    const rawVx = (meas.x - prevX) / dt;
    const rawVy = (meas.y - prevY) / dt;
    const rawVz = (Math.max(BALL_RADIUS_CM, meas.z) - prevZ) / dt;
    const jumpSpeedKmh = speed3Kmh(rawVx, rawVy, isSideView ? rawVz : 0);

    if (jumpSpeedKmh > MAX_TRACK_SPEED_KMH) {
      if (!tr.confirmed) {
        // Restart tentative track on newer blob
        tr.x = meas.x;
        tr.y = meas.y;
        tr.z = Math.max(BALL_RADIUS_CM, meas.z);
        tr.vx = 0;
        tr.vy = 0;
        tr.vz = 0;
        tr.px = meas.px;
        tr.py = meas.py;
        tr.lastT = tMs;
        tr.hits = 1;
        tr.missed = 0;
        return { sample: null, bounce: null, confirmed: false, active: true };
      }
      // Confirmed track treats impossible jump as missed frame and coasts on physics
      return this.update(null, dt, tMs, isSideView);
    }

    // 4. Alpha-beta blend between gravity-predicted state and observed measurement
    tr.missed = 0;
    tr.hits++;
    tr.px = meas.px;
    tr.py = meas.py;
    tr.lastT = tMs;

    if (tr.hits <= 2) {
      tr.x = meas.x;
      tr.y = meas.y;
      tr.z = Math.max(BALL_RADIUS_CM, meas.z);
      tr.vx = rawVx;
      tr.vy = rawVy;
      tr.vz = isSideView ? rawVz : 0;
    } else {
      const alpha = tr.confirmed ? 0.62 : 0.78;
      const beta = tr.confirmed ? 0.48 : 0.72;
      tr.x = tr.x + alpha * (meas.x - tr.x);
      tr.y = tr.y + alpha * (meas.y - tr.y);
      tr.z = Math.max(BALL_RADIUS_CM, tr.z + alpha * (Math.max(BALL_RADIUS_CM, meas.z) - tr.z));
      tr.vx = tr.vx + beta * (rawVx - tr.vx);
      tr.vy = tr.vy + beta * (rawVy - tr.vy);
      if (isSideView) {
        tr.vz = tr.vz + beta * (rawVz - tr.vz);
      }
    }

    const totalSpeedKmh = speed3Kmh(tr.vx, tr.vy, isSideView ? tr.vz : 0);
    const planeSpeedKmh = velocityToKmh(tr.vx, tr.vy);

    // Promote to confirmed once we have CONFIRM_HITS consistent moving frames
    if (!tr.confirmed && tr.hits >= CONFIRM_HITS && totalSpeedKmh >= MIN_TRACK_SPEED_KMH) {
      tr.confirmed = true;
    }

    // 5. Physics Bounce Detection (with refractory cooldown)
    let bounce: BounceEvent | null = null;
    if (tr.confirmed) {
      const inCooldown = tMs - tr.lastBounceT < this.bounceCooldownMs;
      const vzBounce =
        isSideView && prevVz < -55 && tr.vz > 25 && tr.z < 18;
      const vyImgFlip =
        isSideView &&
        tr.prevVyImg !== null &&
        meas.vyImg !== undefined &&
        tr.prevVyImg > 0.16 &&
        meas.vyImg < -0.04 &&
        tr.z < 18;
      const vxSignFlip =
        !isSideView && prevVx * tr.vx < 0 && Math.abs(prevVx) > 65 && Math.abs(tr.vx) > 35;
      const vySignFlip =
        !isSideView && prevVy * tr.vy < 0 && Math.abs(prevVy) > 45 && Math.abs(tr.vy) > 30;
      const sharpDecel =
        tr.prevSpeedKmh > 18 &&
        (tr.prevSpeedKmh - planeSpeedKmh) / tr.prevSpeedKmh > 0.28 &&
        planeSpeedKmh > 8;

      if (!inCooldown && (vzBounce || vyImgFlip || vxSignFlip || vySignFlip || sharpDecel)) {
        const bx = isSideView && meas.groundPt ? meas.groundPt.x : tr.x;
        const by = isSideView && meas.groundPt ? meas.groundPt.y : tr.y;
        const cls = classifyTablePoint(bx, by);
        const side: 'near' | 'far' = bx < NET_X_CM ? 'far' : 'near';
        if (side !== tr.lastBounceSide || tMs - tr.lastBounceT > 320) {
          tr.lastBounceT = tMs;
          tr.lastBounceSide = side;
          tr.z = BALL_RADIUS_CM;
          if (isSideView && meas.groundPt) {
            tr.y = meas.groundPt.y;
          }
          bounce = {
            id: `b-${physicsBounceSeq++}-${Math.round(tMs)}`,
            t: tMs,
            tableX: bx,
            tableY: by,
            inBounds: cls.inBounds,
            speedKmh: Math.max(planeSpeedKmh, tr.prevSpeedKmh),
            side: cls.side,
          };
        }
      }
    }

    tr.prevVyImg = meas.vyImg ?? null;
    tr.prevSpeedKmh = planeSpeedKmh;

    if (!tr.confirmed) {
      return { sample: null, bounce: null, confirmed: false, active: true };
    }

    const resid = Math.hypot(meas.x - tr.x, meas.y - tr.y);
    const confidence = Math.max(0.45, Math.min(0.99, 0.96 * Math.exp(-resid / 40)));

    return {
      sample: {
        t: tMs,
        px: meas.px,
        py: meas.py,
        tableX: tr.x,
        tableY: tr.y,
        estZ: tr.z,
        vx: tr.vx,
        vy: tr.vy,
        speedKmh: Math.max(planeSpeedKmh, isSideView ? totalSpeedKmh * 0.85 : planeSpeedKmh),
        confidence,
        isPredicted: false,
      },
      bounce,
      confirmed: true,
      active: true,
    };
  }
}
