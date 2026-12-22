import { computeDynamicVarWindow } from '../replay/varClipper';
import { NET_X_CM, TABLE_LENGTH_CM, TABLE_WIDTH_CM } from '../scene/tableGeometry';
import type {
  BallSample,
  BatSample,
  BounceEvent,
  ContactEvent,
  PointVerdict,
  RallyState,
  VarEvent,
} from '../types/telemetry';
import { evaluateRallyContacts } from './contactEngine';

function signedDistanceOutsideTableCm(x: number, y: number): {
  distanceOutCm: number;
  longOutCm: number;
  wideOutCm: number;
  edgeDistanceCm: number;
} {
  const longOutCm = x < 0 ? -x : x > TABLE_LENGTH_CM ? x - TABLE_LENGTH_CM : 0;
  const wideOutCm = y < 0 ? -y : y > TABLE_WIDTH_CM ? y - TABLE_WIDTH_CM : 0;
  const distanceOutCm = Math.max(longOutCm, wideOutCm);

  // When inside bounds, compute shortest distance to any of the 4 table boundary lines
  const edgeDistanceCm =
    distanceOutCm > 0
      ? distanceOutCm
      : Math.min(x, TABLE_LENGTH_CM - x, y, TABLE_WIDTH_CM - y);

  return {
    distanceOutCm: Number(distanceOutCm.toFixed(1)),
    longOutCm: Number(longOutCm.toFixed(1)),
    wideOutCm: Number(wideOutCm.toFixed(1)),
    edgeDistanceCm: Number(edgeDistanceCm.toFixed(1)),
  };
}

function oppositeSide(side: 'near' | 'far'): 'near' | 'far' {
  return side === 'near' ? 'far' : 'near';
}

function sideOf(x: number): 'near' | 'far' {
  return x < NET_X_CM ? 'far' : 'near';
}

function summarizeSpeeds(samples: readonly BallSample[]): { peak: number; avg: number } {
  let peak = 0;
  let sum = 0;
  let count = 0;
  for (const s of samples) {
    if (s.speedKmh > peak) peak = s.speedKmh;
    if (s.speedKmh > 1) {
      sum += s.speedKmh;
      count++;
    }
  }
  return {
    peak: Number(peak.toFixed(1)),
    avg: count > 0 ? Number((sum / count).toFixed(1)) : 0,
  };
}

interface PendingEnd {
  verdict: PointVerdict;
  winnerSide: 'near' | 'far';
  decisiveSec: number;
  distanceOutCm: number;
  reviewSuggested: boolean;
  originContactSec: number | null;
  netCrossSec: number | null;
  forceNoContact?: boolean;
}

/**
 * Deterministic Table Tennis VAR Rally State Machine.
 * Transitions: IDLE -> SERVE_READY -> IN_RALLY -> POINT_PENDING -> POINT_ENDED.
 * Automatically detects OUT_LONG, OUT_WIDE, NET_FAULT, DOUBLE_BOUNCE, MISSED_RETURN,
 * and NO_CONTACT_FAULT, slicing each replay dynamically around causal shot origin.
 */
export function analyzeRallyEvents(
  samples: readonly BallSample[],
  batSamples: readonly BatSample[],
  bounces: readonly BounceEvent[],
  contacts: readonly ContactEvent[],
  videoDurationSec: number,
): VarEvent[] {
  if (samples.length < 4) return [];

  const events: VarEvent[] = [];
  let pointNumber = 1;
  let state: RallyState = 'IDLE';

  let lastValidSide: 'near' | 'far' | null = null;
  let currentSide: 'near' | 'far' | null = null;
  let bouncesOnCurrentSide = 0;
  let lastCrossingSec: number | null = null;
  let lastOpponentContactSec: number | null = null;
  let lastBounceSec: number | null = null;
  let rallyStartSec = samples[0].t / 1000;
  let pending: PendingEnd | null = null;
  let hadValidContactOnLastShot = true;

  // Helper indices for stepping chronological bounces/contacts alongside samples
  let bIdx = 0;
  let cIdx = 0;
  const sortedBounces = [...bounces].sort((a, b) => a.t - b.t);
  const sortedContacts = [...contacts].sort((a, b) => a.t - b.t);

  const finalizePoint = (end: PendingEnd, pointEndSec: number): void => {
    const win = computeDynamicVarWindow(
      pointEndSec,
      end.originContactSec,
      end.netCrossSec,
      end.decisiveSec,
      videoDurationSec,
    );

    const startMs = win.clipStartSec * 1000;
    const endMs = win.clipEndSec * 1000;

    const sliceSamples = samples.filter((s) => s.t >= startMs && s.t <= endMs);
    const sliceBats = batSamples.filter((b) => b.t >= startMs && b.t <= endMs);
    const sliceBounces = sortedBounces.filter((b) => b.t >= startMs && b.t <= endMs);
    const sliceContacts = sortedContacts.filter((c) => c.t >= startMs && c.t <= endMs);

    const contactEval = evaluateRallyContacts(sliceContacts);
    const { peak, avg } = summarizeSpeeds(sliceSamples);

    const finalVerdict: PointVerdict =
      end.forceNoContact ? 'NO_CONTACT_FAULT' : end.verdict;

    events.push({
      id: `var-pt-${pointNumber}-${Math.round(pointEndSec * 1000)}`,
      pointNumber,
      createdAt: new Date().toISOString(),
      verdict: finalVerdict,
      winnerSide: end.winnerSide,
      hitConfirmed: end.forceNoContact ? false : contactEval.hitConfirmed,
      minBatDistPx: contactEval.minBatDistPx,
      reviewSuggested: end.reviewSuggested,
      distanceOutCm: end.distanceOutCm,
      peakSpeedKmh: peak,
      avgSpeedKmh: avg,
      shotCount: Math.max(1, sliceBounces.length),
      clipStartSec: win.clipStartSec,
      clipEndSec: win.clipEndSec,
      bookmarks: win.bookmarks,
      samples: sliceSamples,
      batSamples: sliceBats,
      bounces: sliceBounces,
      contacts: sliceContacts,
    });

    pointNumber++;
    state = 'IDLE';
    lastValidSide = null;
    currentSide = null;
    bouncesOnCurrentSide = 0;
    lastCrossingSec = null;
    lastOpponentContactSec = null;
    lastBounceSec = null;
    pending = null;
    hadValidContactOnLastShot = true;
  };

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const tSec = s.t / 1000;
    const prev = i > 0 ? samples[i - 1] : null;
    const side = sideOf(s.tableX);

    // 1. Process contacts up to current sample timestamp
    while (cIdx < sortedContacts.length && sortedContacts[cIdx].t <= s.t) {
      const c = sortedContacts[cIdx++];
      const cSec = c.t / 1000;
      if (state === 'IDLE' || state === 'SERVE_READY') {
        state = 'IN_RALLY';
        rallyStartSec = cSec;
        lastOpponentContactSec = cSec;
        lastValidSide = c.side;
        currentSide = c.side;
        bouncesOnCurrentSide = 0;
        hadValidContactOnLastShot = c.hitConfirmed;
      } else if (state === 'IN_RALLY') {
        lastOpponentContactSec = cSec;
        hadValidContactOnLastShot = c.hitConfirmed;
        bouncesOnCurrentSide = 0;
      }
    }

    // 2. Process bounces up to current sample timestamp
    while (bIdx < sortedBounces.length && sortedBounces[bIdx].t <= s.t) {
      const b = sortedBounces[bIdx++];
      const bSec = b.t / 1000;
      const dist = signedDistanceOutsideTableCm(b.tableX, b.tableY);
      const isEdge = dist.edgeDistanceCm <= 2.0;
      const lowConf = (b.confidence ?? s.confidence) < 0.65;

      if (state === 'IDLE' || state === 'SERVE_READY') {
        state = 'IN_RALLY';
        rallyStartSec = lastOpponentContactSec ?? bSec;
        currentSide = b.side;
        lastValidSide = b.side;
        bouncesOnCurrentSide = b.inBounds ? 1 : 0;
        lastBounceSec = bSec;
        continue;
      }

      if (state === 'IN_RALLY') {
        if (!b.inBounds) {
          // Bounce landed outside table lines
          const verdict: PointVerdict = dist.longOutCm >= dist.wideOutCm ? 'OUT_LONG' : 'OUT_WIDE';
          pending = {
            verdict,
            winnerSide: b.side,
            decisiveSec: bSec,
            distanceOutCm: dist.distanceOutCm,
            reviewSuggested: isEdge || lowConf,
            originContactSec: lastOpponentContactSec ?? rallyStartSec,
            netCrossSec: lastCrossingSec,
          };
          state = 'POINT_PENDING';
        } else if (currentSide === b.side && bouncesOnCurrentSide >= 1) {
          // Two consecutive in-bounds bounces on the same side -> DOUBLE_BOUNCE
          pending = {
            verdict: 'DOUBLE_BOUNCE',
            winnerSide: oppositeSide(b.side),
            decisiveSec: bSec,
            distanceOutCm: 0,
            reviewSuggested: isEdge || lowConf,
            originContactSec: lastOpponentContactSec ?? rallyStartSec,
            netCrossSec: lastCrossingSec,
          };
          state = 'POINT_PENDING';
        } else {
          currentSide = b.side;
          lastValidSide = b.side;
          bouncesOnCurrentSide = 1;
          lastBounceSec = bSec;
        }
      }
    }

    // 3. Detect SERVE_READY when stationary ball sits inside ROI
    if (state === 'IDLE') {
      if (s.trackState === 'STATIONARY') {
        state = 'SERVE_READY';
        continue;
      }
      if (s.speedKmh > 12) {
        state = 'IN_RALLY';
        rallyStartSec = tSec;
        currentSide = side;
        lastValidSide = side;
        bouncesOnCurrentSide = 0;
      }
    }

    // 4. Detect net crossings (x = 137 cm)
    if (prev && (prev.tableX - NET_X_CM) * (s.tableX - NET_X_CM) < 0) {
      lastCrossingSec = tSec;
      if (state === 'IN_RALLY') {
        // Side switched over the net!
        if (lastValidSide && lastValidSide !== side && !hadValidContactOnLastShot && sortedContacts.length > 0) {
          // Crossed without confirmed bat contact while bats are present in video
          pending = {
            verdict: 'NO_CONTACT_FAULT',
            winnerSide: side,
            decisiveSec: tSec,
            distanceOutCm: 0,
            reviewSuggested: true,
            originContactSec: lastOpponentContactSec ?? rallyStartSec,
            netCrossSec: tSec,
            forceNoContact: true,
          };
          state = 'POINT_PENDING';
        }
        currentSide = side;
        lastValidSide = side;
        bouncesOnCurrentSide = 0;
      }
    }

    // 5. Evaluate IN_RALLY ending conditions
    if (state === 'IN_RALLY') {
      const dist = signedDistanceOutsideTableCm(s.tableX, s.tableY);
      const isEdge = dist.edgeDistanceCm <= 2.0;

      // (a) NET_FAULT: approaches net plane from side A and suffers abrupt vx reversal or stall
      if (
        prev &&
        Math.abs(s.tableX - NET_X_CM) < 22 &&
        Math.abs(prev.vx) > 95 &&
        prev.vx * s.vx < 0 &&
        bouncesOnCurrentSide === 0
      ) {
        pending = {
          verdict: 'NET_FAULT',
          winnerSide: oppositeSide(side),
          decisiveSec: tSec,
          distanceOutCm: 0,
          reviewSuggested: s.confidence < 0.65,
          originContactSec: lastOpponentContactSec ?? rallyStartSec,
          netCrossSec: tSec,
        };
        state = 'POINT_PENDING';
      }

      // (b) OUT_LONG / OUT_WIDE: exited table bounds without bouncing in-bounds on receiving side
      if (
        state === 'IN_RALLY' &&
        dist.distanceOutCm > 2.5 &&
        lastCrossingSec !== null &&
        tSec - lastCrossingSec > 0.06
      ) {
        if (bouncesOnCurrentSide === 0) {
          const verdict: PointVerdict = dist.longOutCm >= dist.wideOutCm ? 'OUT_LONG' : 'OUT_WIDE';
          pending = {
            verdict,
            winnerSide: side,
            decisiveSec: tSec,
            distanceOutCm: dist.distanceOutCm,
            reviewSuggested: isEdge || s.confidence < 0.65,
            originContactSec: lastOpponentContactSec ?? rallyStartSec,
            netCrossSec: lastCrossingSec,
          };
          state = 'POINT_PENDING';
        } else {
          // Bounced in-bounds, then exited beyond baseline -> Clean winner / missed return!
          pending = {
            verdict: 'MISSED_RETURN',
            winnerSide: oppositeSide(side),
            decisiveSec: lastBounceSec ?? tSec,
            distanceOutCm: 0,
            reviewSuggested: isEdge || s.confidence < 0.65,
            originContactSec: lastOpponentContactSec ?? rallyStartSec,
            netCrossSec: lastCrossingSec,
          };
          state = 'POINT_PENDING';
        }
      }

      // (c) MISSED_RETURN timeout after in-bounds bounce with no return crossing
      if (
        state === 'IN_RALLY' &&
        bouncesOnCurrentSide === 1 &&
        lastBounceSec !== null &&
        tSec - lastBounceSec >= 0.95
      ) {
        pending = {
          verdict: 'MISSED_RETURN',
          winnerSide: oppositeSide(currentSide ?? side),
          decisiveSec: lastBounceSec,
          distanceOutCm: 0,
          reviewSuggested: s.confidence < 0.65,
          originContactSec: lastOpponentContactSec ?? rallyStartSec,
          netCrossSec: lastCrossingSec,
        };
        state = 'POINT_PENDING';
      }
    }

    // 6. Confirm POINT_PENDING after short 400ms settle window
    if (state === 'POINT_PENDING' && pending) {
      if (tSec - pending.decisiveSec >= 0.40 || i === samples.length - 1) {
        finalizePoint(pending, tSec);
      }
    }
  }

  // Finalize any open pending point at end of clip
  if (state === 'POINT_PENDING' && pending) {
    finalizePoint(pending, samples[samples.length - 1].t / 1000);
  }

  // Fallback: if no explicit state ending fired on a valid short rally clip, still create 1 review clip
  if (events.length === 0 && samples.length >= 10) {
    const lastSample = samples[samples.length - 1];
    const lastSec = lastSample.t / 1000;
    const contactEval = evaluateRallyContacts(sortedContacts);
    const hasUnstruckFlag = sortedContacts.length > 0 && !contactEval.hitConfirmed;
    const fallbackVerdict: PointVerdict = hasUnstruckFlag ? 'NO_CONTACT_FAULT' : 'MISSED_RETURN';
    const decisiveBounce = sortedBounces[sortedBounces.length - 1];
    const dist = decisiveBounce
      ? signedDistanceOutsideTableCm(decisiveBounce.tableX, decisiveBounce.tableY)
      : { distanceOutCm: 0, edgeDistanceCm: 10 };

    const fallbackPending: PendingEnd = {
      verdict: fallbackVerdict,
      winnerSide: oppositeSide(sideOf(lastSample.tableX)),
      decisiveSec: decisiveBounce ? decisiveBounce.t / 1000 : lastSec,
      distanceOutCm: dist.distanceOutCm,
      reviewSuggested: true,
      originContactSec: sortedContacts[0] ? sortedContacts[0].t / 1000 : samples[0].t / 1000,
      netCrossSec: lastCrossingSec,
      forceNoContact: hasUnstruckFlag,
    };
    finalizePoint(fallbackPending, lastSec);
  }

  return events;
}
