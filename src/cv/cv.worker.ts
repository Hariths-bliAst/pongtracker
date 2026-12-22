/// <reference lib="webworker" />
import {
  BALL_RADIUS_CM,
  CENTER_Y_CM,
  TABLE_LENGTH_CM,
  TABLE_WIDTH_CM,
} from '../scene/tableGeometry';
import type {
  BallSample,
  LiveWorkerInMessage,
  LiveWorkerOutMessage,
  Point2D,
  TableCalibration,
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
import { pixelToTable, tableToPixel } from './homography';
import { BallisticTracker3D, type Measurement3D } from './physicsTracker';
import { rasterizeRoiMask } from './roiMask';

const ballDetector = new HybridBallDetector(PROC_WIDTH, PROC_HEIGHT);
const batDetector = new BatDetector(PROC_WIDTH, PROC_HEIGHT);
const tracker = new BallisticTracker3D();

let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;

if (typeof OffscreenCanvas !== 'undefined') {
  canvas = new OffscreenCanvas(PROC_WIDTH, PROC_HEIGHT);
  ctx = canvas.getContext('2d', { willReadFrequently: true });
}

let pose: CameraPose3D | null = null;
let activeCameraMode: 'side3d' | 'overhead' = 'overhead';
let expectedBallDiamPx = 7;
let roiMask: Uint8Array = new Uint8Array(PROC_WIDTH * PROC_HEIGHT).fill(1);
let tableMask: Uint8Array = new Uint8Array(PROC_WIDTH * PROC_HEIGHT).fill(1);
let calibration: TableCalibration | null = null;

let lastFrameT = -1;
let frameCounter = 0;
let prevMatchedPy: number | null = null;
let trackedDepthY = CENTER_Y_CM;

let fpsWindowStart = performance.now();
let fpsFrameCount = 0;
let measuredFps = 0;

function post(msg: LiveWorkerOutMessage): void {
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

function applyCalibration(cal: TableCalibration): void {
  calibration = cal;
  try {
    pose = solveCameraPose3D(cal.corners, cal.netTop);
    expectedBallDiamPx = estimateBallDiameterPx(cal.corners);
    const modePref = cal.cameraMode ?? 'auto';
    activeCameraMode =
      modePref === 'side3d'
        ? 'side3d'
        : modePref === 'overhead'
          ? 'overhead'
          : pose.isSideView
            ? 'side3d'
            : 'overhead';
    roiMask = rasterizeRoiMask(cal.roiPolygon, PROC_WIDTH, PROC_HEIGHT);
    tableMask = rasterizeRoiMask(cal.corners, PROC_WIDTH, PROC_HEIGHT);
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
}

function processRgba(rgba: Uint8ClampedArray, t: number, procStart: number): void {
  if (!calibration || !pose) {
    post({
      type: 'TELEMETRY',
      t,
      sample: null,
      bats: [],
      bounce: null,
      candidate: null,
      procMs: Number((performance.now() - procStart).toFixed(2)),
      fps: measuredFps,
    });
    return;
  }

  frameCounter++;
  const dtSec = lastFrameT >= 0 ? Math.max(0.004, Math.min(0.08, (t - lastFrameT) / 1000)) : 1 / 60;
  lastFrameT = t;

  const isSide3D = activeCameraMode === 'side3d';
  const currentPose = pose;
  const projectFn = (pt: { x: number; y: number; z: number }): Point2D =>
    isSide3D
      ? projectTable3D(currentPose, pt)
      : tableToPixel(currentPose.HInv, { x: pt.x, y: pt.y });

  const predNormPt = tracker.getPredictedPixel(projectFn, dtSec);

  // Detect bat paddles (run every 2nd frame to keep live phone stream ultra-smooth)
  const bats = frameCounter % 2 === 0 ? batDetector.detect(rgba, t, frameCounter) : [];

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

  // Periodic static ball anchor check strictly on tabletop mask (never pots/fences behind table!)
  if (!matched && frameCounter % 8 === 0) {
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

  const res = tracker.update(meas, dtSec, t, isSide3D);

  let bounce = res.bounce;
  if (bounce) {
    if (isSide3D) {
      trackedDepthY = Math.max(-15, Math.min(168, bounce.tableY));
    }
    const bDist = Math.max(
      bounce.tableX < 0 ? -bounce.tableX : bounce.tableX > TABLE_LENGTH_CM ? bounce.tableX - TABLE_LENGTH_CM : 0,
      bounce.tableY < 0 ? -bounce.tableY : bounce.tableY > TABLE_WIDTH_CM ? bounce.tableY - TABLE_WIDTH_CM : 0,
    );
    bounce = {
      ...bounce,
      confidence: res.sample?.confidence ?? 0.75,
      distanceFromLineCm:
        bDist > 0
          ? Number(bDist.toFixed(1))
          : -Number(
              Math.min(
                bounce.tableX,
                TABLE_LENGTH_CM - bounce.tableX,
                bounce.tableY,
                TABLE_WIDTH_CM - bounce.tableY,
              ).toFixed(1),
            ),
    };
  }

  let sample: BallSample | null = null;
  if (res.sample) {
    sample = {
      ...res.sample,
      frameIndex: frameCounter,
      trackState: res.sample.isPredicted
        ? 'OCCLUDED'
        : usedStaticAnchor || res.sample.speedKmh < 2.5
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
  }

  fpsFrameCount++;
  const now = performance.now();
  const elapsed = now - fpsWindowStart;
  if (elapsed >= 500) {
    measuredFps = Math.round((fpsFrameCount * 1000) / elapsed);
    fpsFrameCount = 0;
    fpsWindowStart = now;
  }

  post({
    type: 'TELEMETRY',
    t,
    sample,
    bats,
    bounce,
    candidate: res.confirmed ? matched : null,
    procMs: Number((now - procStart).toFixed(2)),
    fps: measuredFps,
  });
}

self.onmessage = (event: MessageEvent<LiveWorkerInMessage>) => {
  const msg = event.data;

  switch (msg.type) {
    case 'INIT':
    case 'UPDATE_CALIBRATION':
      applyCalibration(msg.calibration);
      return;

    case 'RESET':
      ballDetector.reset();
      batDetector.reset();
      tracker.reset();
      lastFrameT = -1;
      frameCounter = 0;
      prevMatchedPy = null;
      trackedDepthY = CENTER_Y_CM;
      return;

    case 'PROCESS_FRAME': {
      const procStart = performance.now();
      try {
        if (msg.bitmap) {
          if (ctx) {
            ctx.drawImage(msg.bitmap, 0, 0, PROC_WIDTH, PROC_HEIGHT);
            const imgData = ctx.getImageData(0, 0, PROC_WIDTH, PROC_HEIGHT);
            msg.bitmap.close();
            processRgba(imgData.data, msg.t, procStart);
          } else {
            msg.bitmap.close();
          }
          return;
        }
        if (msg.rgba && msg.width === PROC_WIDTH && msg.height === PROC_HEIGHT) {
          processRgba(new Uint8ClampedArray(msg.rgba), msg.t, procStart);
        }
      } catch (err) {
        if (msg.bitmap) {
          try {
            msg.bitmap.close();
          } catch {
            // ignore
          }
        }
        post({
          type: 'ERROR',
          message: err instanceof Error ? err.message : 'Frame processing error',
        });
      }
      return;
    }
  }
};
