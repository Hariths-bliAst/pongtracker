import type { Point2D, TrackState } from '../types/telemetry';

export const MAX_OCCLUSION_FRAMES = 5;
const STATIONARY_SPEED_CM_S = 12;
const STATIONARY_CONFIRM_FRAMES = 4;

export interface KalmanStepOutput {
  x: number;
  y: number;
  vx: number;
  vy: number;
  isPredicted: boolean;
  confidence: number;
  active: boolean;
  trackState: TrackState;
}

/**
 * State-aware 2D Constant-Velocity Kalman Filter [x, y, vx, vy]^T
 * operating in ITTF table coordinates (cm, cm/s).
 * Explicit states: TRACKING | OCCLUDED | STATIONARY | LOST.
 * Pins resting balls to prevent drift instead of emitting random velocity jitter.
 */
export class KalmanFilter2D {
  private initialized = false;
  private missedFrames = 0;
  private lowSpeedFrames = 0;
  private trackState: TrackState = 'LOST';

  private s = new Float64Array(4);
  private P = new Float64Array(16);

  private readonly processAccelStd: number;
  private readonly measNoiseVar: number;

  constructor(processAccelStd = 380, measurementStdCm = 2.2) {
    this.processAccelStd = processAccelStd;
    this.measNoiseVar = measurementStdCm * measurementStdCm;
  }

  reset(): void {
    this.initialized = false;
    this.missedFrames = 0;
    this.lowSpeedFrames = 0;
    this.trackState = 'LOST';
    this.s.fill(0);
    this.P.fill(0);
  }

  isActive(): boolean {
    return this.initialized;
  }

  getTrackState(): TrackState {
    return this.trackState;
  }

  getPredictedPosition(dtSec = 1 / 60): Point2D | null {
    if (!this.initialized) return null;
    if (this.trackState === 'STATIONARY') {
      return { x: this.s[0], y: this.s[1] };
    }
    const dt = Math.max(0.004, Math.min(0.1, dtSec));
    return {
      x: this.s[0] + this.s[2] * dt,
      y: this.s[1] + this.s[3] * dt,
    };
  }

  step(measurement: Point2D | null, dtSec: number, isStaticAnchor = false): KalmanStepOutput {
    const dt = Math.max(0.004, Math.min(0.1, dtSec));

    if (!this.initialized) {
      if (!measurement) {
        this.trackState = 'LOST';
        return {
          x: 0,
          y: 0,
          vx: 0,
          vy: 0,
          isPredicted: false,
          confidence: 0,
          active: false,
          trackState: 'LOST',
        };
      }
      this.s[0] = measurement.x;
      this.s[1] = measurement.y;
      this.s[2] = 0;
      this.s[3] = 0;

      this.P.fill(0);
      this.P[0] = 25;
      this.P[5] = 25;
      this.P[10] = 60000;
      this.P[15] = 60000;

      this.initialized = true;
      this.missedFrames = 0;
      this.lowSpeedFrames = isStaticAnchor ? STATIONARY_CONFIRM_FRAMES : 0;
      this.trackState = isStaticAnchor ? 'STATIONARY' : 'TRACKING';
      return {
        x: this.s[0],
        y: this.s[1],
        vx: 0,
        vy: 0,
        isPredicted: false,
        confidence: isStaticAnchor ? 0.85 : 0.72,
        active: true,
        trackState: this.trackState,
      };
    }

    // If explicitly re-anchored by static appearance detector, pin ball cleanly with zero velocity
    if (measurement && isStaticAnchor) {
      const shift = Math.hypot(measurement.x - this.s[0], measurement.y - this.s[1]);
      if (shift < 10) {
        this.s[0] = this.s[0] * 0.7 + measurement.x * 0.3;
        this.s[1] = this.s[1] * 0.7 + measurement.y * 0.3;
        this.s[2] = 0;
        this.s[3] = 0;
        this.missedFrames = 0;
        this.lowSpeedFrames = STATIONARY_CONFIRM_FRAMES;
        this.trackState = 'STATIONARY';
        return {
          x: this.s[0],
          y: this.s[1],
          vx: 0,
          vy: 0,
          isPredicted: false,
          confidence: 0.9,
          active: true,
          trackState: 'STATIONARY',
        };
      }
    }

    // 1. Predict: s = F * s
    if (this.trackState !== 'STATIONARY') {
      this.s[0] += this.s[2] * dt;
      this.s[1] += this.s[3] * dt;
    }

    const P = this.P;
    const dt2 = dt * dt;
    const dt3 = dt2 * dt;
    const dt4 = dt3 * dt;
    const q = this.processAccelStd * this.processAccelStd;

    const fp00 = P[0] + dt * P[8];
    const fp01 = P[1] + dt * P[9];
    const fp02 = P[2] + dt * P[10];
    const fp03 = P[3] + dt * P[11];

    const fp10 = P[4] + dt * P[12];
    const fp11 = P[5] + dt * P[13];
    const fp12 = P[6] + dt * P[14];
    const fp13 = P[7] + dt * P[15];

    const fp20 = P[8];
    const fp21 = P[9];
    const fp22 = P[10];
    const fp23 = P[11];

    const fp30 = P[12];
    const fp31 = P[13];
    const fp32 = P[14];
    const fp33 = P[15];

    P[0] = fp00 + dt * fp02 + 0.25 * dt4 * q;
    P[1] = fp01 + dt * fp03;
    P[2] = fp02 + 0.5 * dt3 * q;
    P[3] = fp03;

    P[4] = fp10 + dt * fp12;
    P[5] = fp11 + dt * fp13 + 0.25 * dt4 * q;
    P[6] = fp12;
    P[7] = fp13 + 0.5 * dt3 * q;

    P[8] = fp20 + dt * fp22 + 0.5 * dt3 * q;
    P[9] = fp21 + dt * fp23;
    P[10] = fp22 + dt2 * q;
    P[11] = fp23;

    P[12] = fp30 + dt * fp32;
    P[13] = fp31 + dt * fp33 + 0.5 * dt3 * q;
    P[14] = fp32;
    P[15] = fp33 + dt2 * q;

    // 2. Occlusion branch
    if (!measurement) {
      this.missedFrames++;
      if (this.missedFrames > MAX_OCCLUSION_FRAMES) {
        this.reset();
        return {
          x: 0,
          y: 0,
          vx: 0,
          vy: 0,
          isPredicted: false,
          confidence: 0,
          active: false,
          trackState: 'LOST',
        };
      }
      this.trackState = 'OCCLUDED';
      const confidence = Math.max(0.15, 0.85 - this.missedFrames * 0.14);
      return {
        x: this.s[0],
        y: this.s[1],
        vx: this.s[2],
        vy: this.s[3],
        isPredicted: true,
        confidence,
        active: true,
        trackState: 'OCCLUDED',
      };
    }

    // 3. Measurement Update
    this.missedFrames = 0;
    const innovX = measurement.x - this.s[0];
    const innovY = measurement.y - this.s[1];

    const s00 = P[0] + this.measNoiseVar;
    const s01 = P[1];
    const s10 = P[4];
    const s11 = P[5] + this.measNoiseVar;
    const detS = s00 * s11 - s01 * s10;
    if (Math.abs(detS) < 1e-12) {
      return {
        x: this.s[0],
        y: this.s[1],
        vx: this.s[2],
        vy: this.s[3],
        isPredicted: false,
        confidence: 0.7,
        active: true,
        trackState: 'TRACKING',
      };
    }

    const invS00 = s11 / detS;
    const invS01 = -s01 / detS;
    const invS10 = -s10 / detS;
    const invS11 = s00 / detS;

    const k00 = P[0] * invS00 + P[1] * invS10;
    const k01 = P[0] * invS01 + P[1] * invS11;
    const k10 = P[4] * invS00 + P[5] * invS10;
    const k11 = P[4] * invS01 + P[5] * invS11;
    const k20 = P[8] * invS00 + P[9] * invS10;
    const k21 = P[8] * invS01 + P[9] * invS11;
    const k30 = P[12] * invS00 + P[13] * invS10;
    const k31 = P[12] * invS01 + P[13] * invS11;

    this.s[0] += k00 * innovX + k01 * innovY;
    this.s[1] += k10 * innovX + k11 * innovY;
    this.s[2] += k20 * innovX + k21 * innovY;
    this.s[3] += k30 * innovX + k31 * innovY;

    const p00 = P[0], p01 = P[1], p02 = P[2], p03 = P[3];
    const p10 = P[4], p11 = P[5], p12 = P[6], p13 = P[7];

    P[0] = (1 - k00) * p00 - k01 * p10;
    P[1] = (1 - k00) * p01 - k01 * p11;
    P[2] = (1 - k00) * p02 - k01 * p12;
    P[3] = (1 - k00) * p03 - k01 * p13;

    P[4] = -k10 * p00 + (1 - k11) * p10;
    P[5] = -k10 * p01 + (1 - k11) * p11;
    P[6] = -k10 * p02 + (1 - k11) * p12;
    P[7] = -k10 * p03 + (1 - k11) * p13;

    P[8] = P[8] - k20 * p00 - k21 * p10;
    P[9] = P[9] - k20 * p01 - k21 * p11;
    P[10] = P[10] - k20 * p02 - k21 * p12;
    P[11] = P[11] - k20 * p03 - k21 * p13;

    P[12] = P[12] - k30 * p00 - k31 * p10;
    P[13] = P[13] - k30 * p01 - k31 * p11;
    P[14] = P[14] - k30 * p02 - k31 * p12;
    P[15] = P[15] - k30 * p03 - k31 * p13;

    const speed = Math.hypot(this.s[2], this.s[3]);
    if (speed < STATIONARY_SPEED_CM_S) {
      this.lowSpeedFrames++;
      if (this.lowSpeedFrames >= STATIONARY_CONFIRM_FRAMES) {
        this.trackState = 'STATIONARY';
        this.s[2] = 0;
        this.s[3] = 0;
      } else {
        this.trackState = 'TRACKING';
      }
    } else {
      this.lowSpeedFrames = 0;
      this.trackState = 'TRACKING';
    }

    const innovNorm = Math.hypot(innovX, innovY);
    const confidence = Math.max(0.45, Math.min(0.99, 0.98 * Math.exp(-innovNorm / 45)));

    return {
      x: this.s[0],
      y: this.s[1],
      vx: this.s[2],
      vy: this.s[3],
      isPredicted: false,
      confidence,
      active: true,
      trackState: this.trackState,
    };
  }
}
