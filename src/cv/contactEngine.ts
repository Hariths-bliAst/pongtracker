import { NET_X_CM } from '../scene/tableGeometry';
import type {
  BallSample,
  BatSample,
  BoundingBoxPx,
  ContactEvent,
} from '../types/telemetry';
import { PROC_HEIGHT, PROC_WIDTH } from './ballDetector';

export interface ContactOptions {
  /** Max ball-to-bat distance (px at 480x270) to confirm contact proximity */
  proximityThreshPx?: number;
  /** Number of frames before/after each sample to search for nearest bat */
  frameWindow?: number;
  /** Minimum velocity direction change (deg) to count as a stroke reversal */
  minAngleChangeDeg?: number;
  /** Minimum speed jump (km/h) to count as an impulse hit */
  minSpeedJumpKmh?: number;
  /** Minimum time gap (ms) between distinct contact events */
  cooldownMs?: number;
  procWidth?: number;
  procHeight?: number;
}

/**
 * Shortest Euclidean distance in processing pixels from a normalized point [0..1]
 * to a bounding box in processing coordinates. Returns 0 when inside the bbox.
 */
export function pointToBboxDistancePx(
  normX: number,
  normY: number,
  bbox: BoundingBoxPx,
  procWidth = PROC_WIDTH,
  procHeight = PROC_HEIGHT,
): number {
  const px = normX * procWidth;
  const py = normY * procHeight;
  const dx = px < bbox.minX ? bbox.minX - px : px > bbox.maxX ? px - bbox.maxX : 0;
  const dy = py < bbox.minY ? bbox.minY - py : py > bbox.maxY ? py - bbox.maxY : 0;
  return Math.hypot(dx, dy);
}

function vectorAngleDeg(ax: number, ay: number, bx: number, by: number): number {
  const magA = Math.hypot(ax, ay);
  const magB = Math.hypot(bx, by);
  if (magA < 1e-4 || magB < 1e-4) return 0;
  const cosTheta = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (magA * magB)));
  return (Math.acos(cosTheta) * 180) / Math.PI;
}

let contactSeq = 1;

/**
 * Dual-object Hit / No-Hit classifier.
 * Because humans are out of frame, confirms a HIT when ball velocity reverses or jumps
 * within a ±3 frame proximity window of a detected bat bbox (optionally assisted by audio peaks).
 */
export function analyzeContacts(
  samples: readonly BallSample[],
  batSamples: readonly BatSample[],
  audioSpikesSec: readonly number[] = [],
  opts?: ContactOptions,
): ContactEvent[] {
  const proxThresh = opts?.proximityThreshPx ?? 30;
  const frameWindow = opts?.frameWindow ?? 3;
  const minAngleDeg = opts?.minAngleChangeDeg ?? 38;
  const minSpeedJump = opts?.minSpeedJumpKmh ?? 12;
  const cooldownMs = opts?.cooldownMs ?? 200;
  const procW = opts?.procWidth ?? PROC_WIDTH;
  const procH = opts?.procHeight ?? PROC_HEIGHT;

  if (samples.length < 3) return [];

  // Index bat samples by frameIndex for fast ±window lookup
  const batsByFrame = new Map<number, BatSample[]>();
  for (const bat of batSamples) {
    const arr = batsByFrame.get(bat.frameIndex);
    if (arr) arr.push(bat);
    else batsByFrame.set(bat.frameIndex, [bat]);
  }

  const events: ContactEvent[] = [];
  let lastContactT = -Infinity;

  for (let i = 1; i < samples.length - 1; i++) {
    const prev = samples[i - 1];
    const curr = samples[i];
    const next = samples[i + 1];

    const vxIn = curr.vx !== 0 || curr.vy !== 0 ? curr.vx : prev.vx;
    const vyIn = curr.vx !== 0 || curr.vy !== 0 ? curr.vy : prev.vy;
    const vxOut = next.vx;
    const vyOut = next.vy;

    const angleDeg = vectorAngleDeg(prev.vx, prev.vy, vxOut, vyOut);
    const vxFlip = prev.vx * vxOut < 0 && Math.abs(prev.vx) > 80 && Math.abs(vxOut) > 80;
    const speedJumpKmh = next.speedKmh - prev.speedKmh;

    const hasKinematicImpulse =
      vxFlip || angleDeg >= minAngleDeg || speedJumpKmh >= minSpeedJump;
    if (!hasKinematicImpulse) continue;

    // Check audio spike within ±60ms
    const currSec = curr.t / 1000;
    const audioAssisted = audioSpikesSec.some((s) => Math.abs(s - currSec) <= 0.06);

    // Find closest bat bbox across ±frameWindow frames (or ±110ms fallback if frameIndex omitted)
    let minBatDistPx = Infinity;
    let nearestBatAngle: number | undefined;
    const fIdx = curr.frameIndex;

    if (typeof fIdx === 'number') {
      for (let f = fIdx - frameWindow; f <= fIdx + frameWindow; f++) {
        const list = batsByFrame.get(f);
        if (!list) continue;
        for (const bat of list) {
          const d = pointToBboxDistancePx(curr.px, curr.py, bat.bbox, procW, procH);
          if (d < minBatDistPx) {
            minBatDistPx = d;
            nearestBatAngle = bat.angleRad;
          }
        }
      }
    } else {
      for (const bat of batSamples) {
        if (Math.abs(bat.t - curr.t) > 110) continue;
        const d = pointToBboxDistancePx(curr.px, curr.py, bat.bbox, procW, procH);
        if (d < minBatDistPx) {
          minBatDistPx = d;
          nearestBatAngle = bat.angleRad;
        }
      }
    }

    // Also allow relaxed proximity when audio spike confirms exact timing
    const effectiveProx = audioAssisted ? proxThresh * 1.35 : proxThresh;
    const hitConfirmed =
      minBatDistPx <= effectiveProx && (vxFlip || angleDeg >= minAngleDeg * 0.7 || speedJumpKmh >= minSpeedJump * 0.75 || audioAssisted);

    // Record candidate event when either bat was nearby OR a major direction reversal occurred
    const isStrokeCandidate =
      hitConfirmed ||
      (vxFlip && Math.abs(curr.tableX - NET_X_CM) > 25) ||
      (audioAssisted && (angleDeg >= 20 || speedJumpKmh >= 6));

    if (!isStrokeCandidate) continue;
    if (curr.t - lastContactT < cooldownMs) continue;
    lastContactT = curr.t;

    events.push({
      id: `c-${contactSeq++}-${Math.round(curr.t)}`,
      t: curr.t,
      frameIndex: curr.frameIndex ?? i,
      tableX: curr.tableX,
      tableY: curr.tableY,
      hitConfirmed,
      minBatDistPx: Number.isFinite(minBatDistPx) ? Number(minBatDistPx.toFixed(1)) : 999,
      speedJumpKmh: Number(Math.max(0, speedJumpKmh).toFixed(1)),
      audioAssisted,
      side: curr.tableX < NET_X_CM ? 'far' : 'near',
      batAngleRad: nearestBatAngle,
    });

    // Avoid unused local warning if needed
    void vxIn;
    void vyIn;
  }

  return events;
}

/**
 * Evaluates aggregate bat-contact confirmation for a specific VAR rally slice.
 */
export function evaluateRallyContacts(contacts: readonly ContactEvent[]): {
  hitConfirmed: boolean;
  minBatDistPx: number;
} {
  if (contacts.length === 0) {
    return { hitConfirmed: false, minBatDistPx: 999 };
  }
  let minDist = Infinity;
  let anyConfirmed = false;
  for (const c of contacts) {
    if (c.minBatDistPx < minDist) minDist = c.minBatDistPx;
    if (c.hitConfirmed) anyConfirmed = true;
  }
  return {
    hitConfirmed: anyConfirmed,
    minBatDistPx: Number.isFinite(minDist) ? Number(minDist.toFixed(1)) : 999,
  };
}
