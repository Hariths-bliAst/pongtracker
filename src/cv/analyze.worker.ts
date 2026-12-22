/// <reference lib="webworker" />
import {
  BALL_RADIUS_CM,
  CENTER_Y_CM,
  TABLE_LENGTH_CM,
  TABLE_WIDTH_CM,
} from '../scene/tableGeometry';
import {
  type AnalyzeWorkerInMessage,
  type AnalyzeWorkerOutMessage,
  type BallSample,
  type BatSample,
  type BounceEvent,
  type Point2D,
  type TableCalibration,
} from '../types/telemetry';
import { HybridBallDetector, PROC_HEIGHT, PROC_WIDTH } from './ballDetector';
import { BatDetector } from './batDetector';
import {
  type CameraPose3D,
  projectTable3D,
  solveCameraPose3D,
  solveXYAtHeightZ,
  solveXZAtDepthY,
} from './camera3d';
import { analyzeContacts } from './contactEngine';
import { pixelToTable, tableToPixel } from './homography';
import { BallisticTracker3D, type Measurement3D } from './physicsTracker';
import { analyzeRallyEvents } from './rallyEngine';
import { rasterizeRoiMask } from './roiMask';

const ballDetector = new HybridBallDetector(PROC_WIDTH, PROC_HEIGHT);
const batDetector = new BatDetector(PROC_WIDTH, PROC_HEIGHT);
const tracker = new BallisticTracker3D();

let pose: CameraPose3D | null = null;
let activeCameraMode: 'side3d' | 'overhead' = 'overhead';
let expectedBallDiamPx = 7;
let roiMask: Uint8Array = new Uint8Array(PROC_WIDTH * PROC_HEIGHT).fill(1);
let tableMask: Uint8Array = new Uint8Array(PROC_WIDTH * PROC_HEIGHT).fill(1);
let calibration: TableCalibration | null = null;

let durationSec = 0;
let audioSpikesSec: number[] = [];
let lastFrameT = -1;
let prevMatchedPy: number | null = null;
let trackedDepthY = CENTER_Y_CM;
let processedFrames = 0;

let allSamples: BallSample[] = [];
let allBatSamples: BatSample[] = [];
let allBounces: BounceEvent[] = [];

function post(msg: AnalyzeWorkerOutMessage): void {
  self.postMessage(msg);
}

function estimateBallDiameterPx(corners: [Point2D, Point2D, Point2D, Point2D]): number {
  const topWidthPx = Math.hypot(
    (corners[1].x - corners[0].x) * PROC_WIDTH,
    (corners[1].y - corners[0].y) * PROC_HEIGHT,
  );
  const botWidthPx = Math.hypot(
    (corners[2].x - corners[3].x) * PROC_WIDTH,
    (corners[2].y - corners[3].y) * PROC_HEIGHT,
  );
  const avgWidthPx = (topWidthPx + botWidthPx) * 0.5;
  const rawDiam = (4.0 / TABLE_LENGTH_CM) * avgWidthPx;
  return Math.max(4, Math.min(16, rawDiam * 1.35));
}

function resetBuffers(): void {
  ballDetector.reset();
  batDetector.reset();
  tracker.reset();
  allSamples = [];
  allBatSamples = [];
  allBounces = [];
  lastFrameT = -1;
  prevMatchedPy = null;
  trackedDepthY = CENTER_Y_CM;
  processedFrames = 0;
}

self.onmessage = (event: MessageEvent<AnalyzeWorkerInMessage>) => {
  const msg = event.data;

  if (msg.type === 'CANCEL') {
    resetBuffers();
    return;
  }

  if (msg.type === 'START_ANALYSIS') {
    resetBuffers();
    calibration = msg.calibration;
    durationSec = msg.durationSec;
    audioSpikesSec = msg.audioSpikesSec ?? [];
    try {
      pose = solveCameraPose3D(calibration.corners, calibration.netTop);
      expectedBallDiamPx = estimateBallDiameterPx(calibration.corners);
      const modePref = calibration.cameraMode ?? 'auto';
      activeCameraMode =
        modePref === 'side3d'
          ? 'side3d'
          : modePref === 'overhead'
            ? 'overhead'
            : pose.isSideView
              ? 'side3d'
              : 'overhead';
      roiMask = rasterizeRoiMask(calibration.roiPolygon, PROC_WIDTH, PROC_HEIGHT);
      tableMask = rasterizeRoiMask(calibration.corners, PROC_WIDTH, PROC_HEIGHT);
      post({
        type: 'READY',
        validCalibration: true,
        elevationDeg: pose.elevationDeg,
        activeCameraMode,
      });
    } catch (err) {
      pose = null;
      post({
        type: 'READY',
        validCalibration: false,
        reason: err instanceof Error ? err.message : 'Invalid calibration corners',
      });
    }
    return;
  }

  if (msg.type === 'FRAME') {
    if (!calibration || !pose) return;
    if (msg.width !== PROC_WIDTH || msg.height !== PROC_HEIGHT) return;

    const rgba = new Uint8ClampedArray(msg.rgba);
    const t = msg.t;
    const dtSec =
      lastFrameT >= 0 ? Math.max(0.004, Math.min(0.1, (t - lastFrameT) / 1000)) : 1 / 30;
    lastFrameT = t;
    processedFrames++;

    const isSide3D = activeCameraMode === 'side3d';
    const currentPose = pose;
    const projectFn = (pt: { x: number; y: number; z: number }): Point2D =>
      isSide3D
        ? projectTable3D(currentPose, pt)
        : tableToPixel(currentPose.HInv, { x: pt.x, y: pt.y });

    const predNormPt = tracker.getPredictedPixel(projectFn, dtSec);

    // 1. Dual-object detection: Bat (every frame) + Ball (fast path every frame)
    const bats = batDetector.detect(rgba, t, msg.frameIndex);
    if (bats.length > 0) {
      allBatSamples.push(...bats);
    }

    const candidates = ballDetector.detectCandidates(
      rgba,
      roiMask,
      {
        ballColor: calibration.ballColor,
        threshold: calibration.threshold,
        expectedBallDiamPx,
      },
      predNormPt,
      6,
    );

    const isValidAirspace = (pt: Point2D): boolean => {
      if (isSide3D) {
        const xz = solveXZAtDepthY(currentPose, pt, trackedDepthY);
        return (
          Number.isFinite(xz.x) &&
          Number.isFinite(xz.z) &&
          xz.x >= -85 &&
          xz.x <= TABLE_LENGTH_CM + 85 &&
          xz.z >= -4 &&
          xz.z <= 125
        );
      }
      const xy = pixelToTable(currentPose.H, pt);
      return (
        Number.isFinite(xy.x) &&
        Number.isFinite(xy.y) &&
        xy.x >= -85 &&
        xy.x <= TABLE_LENGTH_CM + 85 &&
        xy.y >= -55 &&
        xy.y <= TABLE_WIDTH_CM + 55
      );
    };

    let matched = tracker.pickBestCandidate(candidates, projectFn, dtSec, isValidAirspace);
    let usedStaticAnchor = false;

    // 2. Hybrid Static Anchor Path strictly on tabletop mask (never background pots/fences!)
    if (!matched && (msg.frameIndex % 6 === 0 || !tracker.isActive())) {
      const anchor = ballDetector.detectStaticAnchor(
        rgba,
        tableMask,
        {
          ballColor: calibration.ballColor,
          threshold: calibration.threshold,
          expectedBallDiamPx,
        },
        predNormPt,
      );
      if (anchor && isValidAirspace({ x: anchor.x, y: anchor.y })) {
        matched = anchor;
        usedStaticAnchor = true;
      }
    }

    // 3. Solve 3D measurement
    let meas: Measurement3D | null = null;
    if (matched) {
      const normPt = { x: matched.x, y: matched.y };
      const vyImg = prevMatchedPy !== null ? (matched.y - prevMatchedPy) / dtSec : undefined;
      prevMatchedPy = matched.y;

      if (isSide3D) {
        let groundPt: Point2D | null = null;
        const solvedGround = solveXYAtHeightZ(currentPose, normPt, BALL_RADIUS_CM);
        if (
          Number.isFinite(solvedGround.x) &&
          Number.isFinite(solvedGround.y) &&
          solvedGround.x >= -25 &&
          solvedGround.x <= TABLE_LENGTH_CM + 25 &&
          solvedGround.y >= -15 &&
          solvedGround.y <= TABLE_WIDTH_CM + 15
        ) {
          groundPt = solvedGround;
          const estAtCurrentY = solveXZAtDepthY(currentPose, normPt, trackedDepthY);
          if (Number.isFinite(estAtCurrentY.z) && estAtCurrentY.z < 18) {
            trackedDepthY = Math.max(-15, Math.min(168, trackedDepthY * 0.72 + solvedGround.y * 0.28));
          }
        }
        const xz = solveXZAtDepthY(currentPose, normPt, trackedDepthY);
        if (Number.isFinite(xz.x) && Number.isFinite(xz.z)) {
          meas = {
            x: xz.x,
            y: trackedDepthY,
            z: Math.max(BALL_RADIUS_CM, Math.min(75, xz.z)),
            px: matched.x,
            py: matched.y,
            groundPt,
            vyImg,
          };
        } else {
          const xy = pixelToTable(currentPose.H, normPt);
          meas = { x: xy.x, y: xy.y, z: BALL_RADIUS_CM + 10, px: matched.x, py: matched.y, groundPt, vyImg };
        }
      } else {
        const xy = pixelToTable(currentPose.H, normPt);
        meas = { x: xy.x, y: xy.y, z: BALL_RADIUS_CM + 12, px: matched.x, py: matched.y, vyImg };
      }
    } else {
      prevMatchedPy = null;
    }

    // 4. Advance 3D ballistic physics tracker
    const stepRes = tracker.update(meas, dtSec, t, isSide3D);

    if (stepRes.bounce) {
      if (isSide3D) {
        trackedDepthY = Math.max(-15, Math.min(168, stepRes.bounce.tableY));
      }
      const bDist = Math.max(
        stepRes.bounce.tableX < 0 ? -stepRes.bounce.tableX : stepRes.bounce.tableX > TABLE_LENGTH_CM ? stepRes.bounce.tableX - TABLE_LENGTH_CM : 0,
        stepRes.bounce.tableY < 0 ? -stepRes.bounce.tableY : stepRes.bounce.tableY > TABLE_WIDTH_CM ? stepRes.bounce.tableY - TABLE_WIDTH_CM : 0,
      );
      allBounces.push({
        ...stepRes.bounce,
        confidence: stepRes.sample?.confidence ?? 0.75,
        distanceFromLineCm: bDist > 0 ? Number(bDist.toFixed(1)) : -Number(Math.min(stepRes.bounce.tableX, TABLE_LENGTH_CM - stepRes.bounce.tableX, stepRes.bounce.tableY, TABLE_WIDTH_CM - stepRes.bounce.tableY).toFixed(1)),
      });
    }

    if (stepRes.sample) {
      const sample: BallSample = {
        ...stepRes.sample,
        frameIndex: msg.frameIndex,
        trackState: stepRes.sample.isPredicted
          ? 'OCCLUDED'
          : usedStaticAnchor || stepRes.sample.speedKmh < 2.5
            ? 'STATIONARY'
            : 'TRACKING',
      };
      if (!matched) {
        const proj = projectFn({ x: sample.tableX, y: sample.tableY, z: sample.estZ });
        if (Number.isFinite(proj.x) && Number.isFinite(proj.y)) {
          sample.px = proj.x;
          sample.py = proj.y;
        }
      }
      allSamples.push(sample);
    } else if (usedStaticAnchor && meas) {
      // Pin a resting static ball immediately in SERVE_READY state
      allSamples.push({
        t,
        frameIndex: msg.frameIndex,
        px: meas.px,
        py: meas.py,
        tableX: meas.x,
        tableY: meas.y,
        estZ: BALL_RADIUS_CM,
        vx: 0,
        vy: 0,
        speedKmh: 0,
        confidence: 0.88,
        isPredicted: false,
        trackState: 'STATIONARY',
      });
    }

    if (msg.frameIndex % 8 === 0) {
      post({
        type: 'PROGRESS',
        frameIndex: msg.frameIndex,
        ballsFound: allSamples.length,
        batsFound: allBatSamples.length,
      });
    }
    return;
  }

  if (msg.type === 'FINISH_ANALYSIS') {
    try {
      const contacts = analyzeContacts(allSamples, allBatSamples, audioSpikesSec);
      const events = analyzeRallyEvents(
        allSamples,
        allBatSamples,
        allBounces,
        contacts,
        durationSec || (lastFrameT > 0 ? lastFrameT / 1000 : 1),
      );
      post({
        type: 'COMPLETE',
        result: {
          events,
          allSamples,
          allBatSamples,
          allBounces,
          allContacts: contacts,
          durationSec: durationSec || (lastFrameT > 0 ? lastFrameT / 1000 : 0),
          elevationDeg: pose?.elevationDeg ?? 0,
          activeCameraMode,
          processedFrames,
        },
      });
    } catch (err) {
      post({
        type: 'ERROR',
        message: err instanceof Error ? err.message : 'Failed to segment VAR events',
      });
    }
  }
};
