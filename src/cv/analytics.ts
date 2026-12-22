import { BALL_RADIUS_CM, NET_HEIGHT_CM, NET_X_CM } from '../scene/tableGeometry';
import type { BallSample, BounceEvent } from '../types/telemetry';
import { isPointInTableBounds } from './homography';

export interface RallySummary {
  id: string;
  endedAt: string;
  outcome: 'SCORE' | 'OUT';
  durationSec: number;
  shotCount: number;
  peakSpeedKmh: number;
  avgSpeedKmh: number;
  lastShotSamples: BallSample[];
  bounces: BounceEvent[];
}

/**
 * Converts table-plane velocity (cm/s) to km/h.
 */
export function velocityToKmh(vxCmPerSec: number, vyCmPerSec: number): number {
  return Math.hypot(vxCmPerSec, vyCmPerSec) * 0.036;
}

/**
 * Classifies a table coordinate as IN/OUT and near/far side relative to the net (x = 137 cm).
 */
export function classifyTablePoint(
  tableX: number,
  tableY: number,
): { inBounds: boolean; side: 'near' | 'far' } {
  return {
    inBounds: isPointInTableBounds(tableX, tableY, 0),
    side: tableX < NET_X_CM ? 'far' : 'near',
  };
}

interface MotionSample {
  t: number;
  tableX: number;
  tableY: number;
  vx: number;
  vy: number;
  speedKmh: number;
  /** Optional image-space vertical velocity (normalized Y/s, +downward) for side-view gravity bounce */
  vyImg?: number;
  /** Optional optically solved height Z (cm) above tabletop */
  measuredZCm?: number;
  /** True when tracking from a side-elevated 3D camera angle */
  isSideView?: boolean;
}

let bounceSeq = 1;

/**
 * Detects bounces from velocity sign flips, deceleration/acceleration peaks,
 * or side-view image-space gravity reversals near the table plane.
 */
export class BounceDetector {
  private prev: MotionSample | null = null;
  private prevSpeed = 0;
  private prevVyImg: number | null = null;
  private smoothedZ = BALL_RADIUS_CM;
  private lastBounceT = -Infinity;
  private lastBounceSide: 'near' | 'far' | null = null;
  private readonly cooldownMs: number;

  constructor(cooldownMs = 180) {
    this.cooldownMs = cooldownMs;
  }

  reset(): void {
    this.prev = null;
    this.prevSpeed = 0;
    this.prevVyImg = null;
    this.smoothedZ = BALL_RADIUS_CM;
    this.lastBounceT = -Infinity;
    this.lastBounceSide = null;
  }

  update(sample: MotionSample): { bounce: BounceEvent | null; estZ: number } {
    let bounce: BounceEvent | null = null;

    if (this.prev) {
      const dtMs = sample.t - this.prev.t;
      const dtSec = dtMs / 1000;
      if (dtSec > 0.004 && dtSec < 0.2) {
        const ax = (sample.vx - this.prev.vx) / dtSec;
        const ay = (sample.vy - this.prev.vy) / dtSec;
        const accelMag = Math.hypot(ax, ay);

        const vxSignFlip =
          this.prev.vx * sample.vx < 0 &&
          Math.abs(this.prev.vx) > 65 &&
          Math.abs(sample.vx) > 35;

        const vySignFlip =
          this.prev.vy * sample.vy < 0 &&
          Math.abs(this.prev.vy) > 45 &&
          Math.abs(sample.vy) > 30;

        const speedDropRatio =
          this.prevSpeed > 14 ? (this.prevSpeed - sample.speedKmh) / this.prevSpeed : 0;
        const sharpDecelPeak =
          speedDropRatio > 0.22 && accelMag > 2600 && sample.speedKmh > 6;

        // Side-view gravity reversal: ball moving down (+vyImg) rebounds upward (-vyImg) near tabletop
        const heightCheck =
          sample.measuredZCm === undefined || sample.measuredZCm < 16;
        const sideViewGravityFlip = Boolean(
          sample.isSideView &&
            this.prevVyImg !== null &&
            sample.vyImg !== undefined &&
            this.prevVyImg > 0.16 &&
            sample.vyImg < -0.04 &&
            heightCheck,
        );

        const inCooldown = sample.t - this.lastBounceT < this.cooldownMs;

        if (!inCooldown && (sideViewGravityFlip || vySignFlip || vxSignFlip || sharpDecelPeak)) {
          const { inBounds, side } = classifyTablePoint(sample.tableX, sample.tableY);
          // Avoid emitting duplicate triggers on identical stationary side flip
          const isValidSideBounce =
            side !== this.lastBounceSide || sample.t - this.lastBounceT > 320;
          if (isValidSideBounce) {
            this.lastBounceT = sample.t;
            this.lastBounceSide = side;
            bounce = {
              id: `b-${bounceSeq++}-${Math.round(sample.t)}`,
              t: sample.t,
              tableX: sample.tableX,
              tableY: sample.tableY,
              inBounds,
              speedKmh: Math.max(sample.speedKmh, this.prevSpeed),
              side,
            };
          }
        }
      }
    }

    let estZ: number;
    if (sample.isSideView && sample.measuredZCm !== undefined && Number.isFinite(sample.measuredZCm)) {
      const clampedZ = Math.max(BALL_RADIUS_CM, Math.min(75, sample.measuredZCm));
      this.smoothedZ = bounce ? BALL_RADIUS_CM : this.smoothedZ * 0.35 + clampedZ * 0.65;
      estZ = this.smoothedZ;
    } else {
      estZ = this.estimateZ(sample, bounce !== null);
    }

    this.prevSpeed = sample.speedKmh;
    this.prevVyImg = sample.vyImg ?? null;
    this.prev = sample;
    return { bounce, estZ };
  }

  private estimateZ(sample: MotionSample, justBounced: boolean): number {
    if (justBounced) return BALL_RADIUS_CM;

    // Parabolic arch peaking slightly above the net height as ball crosses x = 137 cm
    const distToNet = Math.abs(sample.tableX - NET_X_CM);
    const netClearanceFactor = Math.max(0, 1 - Math.pow(distToNet / 115, 2));
    const spatialArc = BALL_RADIUS_CM + (NET_HEIGHT_CM + 12) * netClearanceFactor;

    if (!Number.isFinite(this.lastBounceT)) {
      return Math.max(BALL_RADIUS_CM, Math.min(48, spatialArc));
    }

    const elapsedSec = Math.max(0, (sample.t - this.lastBounceT) / 1000);
    const bounceCycleSec = 0.55;
    const u = Math.min(1, elapsedSec / bounceCycleSec);
    const temporalArc = BALL_RADIUS_CM + 4 * 26 * u * (1 - u);

    const blended = 0.55 * spatialArc + 0.45 * temporalArc;
    return Math.max(BALL_RADIUS_CM, Math.min(48, blended));
  }
}

/**
 * Builds a RallySummary snapshot taking the trailing ~1000ms of BallSamples before trigger.
 */
export function buildRallySummary(
  outcome: 'SCORE' | 'OUT',
  allSamples: readonly BallSample[],
  allBounces: readonly BounceEvent[],
  nowMs: number,
  trailingMs = 1000,
): RallySummary {
  const cutoff = nowMs - trailingMs;
  const lastShotSamples = allSamples.filter((s) => s.t >= cutoff && s.t <= nowMs);
  const startT = allSamples.length > 0 ? allSamples[0].t : nowMs;
  const durationSec = Math.max(0.1, Number(((nowMs - startT) / 1000).toFixed(2)));

  let peakSpeedKmh = 0;
  let speedSum = 0;
  let speedCount = 0;
  for (const s of allSamples) {
    if (s.speedKmh > peakSpeedKmh) peakSpeedKmh = s.speedKmh;
    if (s.speedKmh > 1) {
      speedSum += s.speedKmh;
      speedCount++;
    }
  }

  const avgSpeedKmh = speedCount > 0 ? speedSum / speedCount : 0;
  const shotCount = Math.max(1, allBounces.length);

  return {
    id: `rally-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`,
    endedAt: new Date().toISOString(),
    outcome,
    durationSec,
    shotCount,
    peakSpeedKmh: Number(peakSpeedKmh.toFixed(1)),
    avgSpeedKmh: Number(avgSpeedKmh.toFixed(1)),
    lastShotSamples:
      lastShotSamples.length > 0 ? lastShotSamples : allSamples.slice(-60),
    bounces: [...allBounces],
  };
}
