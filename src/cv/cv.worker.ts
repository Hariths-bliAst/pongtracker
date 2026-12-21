/// <reference lib="webworker" />
import {
  BALL_RADIUS_CM,
  CENTER_Y_CM,
  TABLE_LENGTH_CM,
  TABLE_WIDTH_CM,
} from '../scene/tableGeometry';
import {
  type CameraPose3D,
  projectTable3D,
  solveCameraPose3D,
  solveXYAtHeightZ,
  solveXZAtDepthY,
} from './camera3d';
import { BallDetector, PROC_HEIGHT, PROC_WIDTH } from './detector';
import { pixelToTable, tableToPixel } from './homography';
import { BallisticTracker3D, type Measurement3D } from './physicsTracker';
import { rasterizeRoiMask } from './roiMask';
import type {
  Point2D,
  TableCalibration,
  WorkerInMessage,
  WorkerOutMessage,
} from '../types/telemetry';

const detector = new BallDetector(PROC_WIDTH, PROC_HEIGHT);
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
let calibration: TableCalibration | null = null;

let lastFrameT = -1;
let prevMatchedPy: number | null = null;
let trackedDepthY = CENTER_Y_CM;

let fpsWindowStart = performance.now();
let fpsFrameCount = 0;
let measuredFps = 0;

function post(msg: WorkerOutMessage): void {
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

function processRgba(
  rgba: Uint8ClampedArray,
  t: number,
  procStart: number,
): void {
  if (!calibration || !pose) {
    post({
      type: 'TELEMETRY',
      t,
      sample: null,
      bounce: null,
      candidate: null,
      procMs: performance.now() - procStart,
      fps: measuredFps,
    });
    return;
  }

  const dtSec = lastFrameT >= 0 ? Math.max(0.004, Math.min(0.08, (t - lastFrameT) / 1000)) : 1 / 60;
  lastFrameT = t;

  const isSide3D = activeCameraMode === 'side3d';
  const currentPose = pose;

  const projectFn = (pt: { x: number; y: number; z: number }): Point2D =>
    isSide3D
      ? projectTable3D(currentPose, pt)
      : tableToPixel(currentPose.HInv, { x: pt.x, y: pt.y });

  const predNormPt = tracker.getPredictedPixel(projectFn, dtSec);

  // 1. Multi-candidate foreground+motion detection with ring contrast & ball size caps
  const candidates = detector.detectCandidates(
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

  // 2. Association-gated candidate selection (rejects far-away distractors)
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

  const matched = tracker.pickBestCandidate(candidates, projectFn, dtSec, isValidAirspace);

  // 3. Solve 3D measurement for the matched candidate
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
        meas = {
          x: xy.x,
          y: xy.y,
          z: BALL_RADIUS_CM + 10,
          px: matched.x,
          py: matched.y,
          groundPt,
          vyImg,
        };
      }
    } else {
      const xy = pixelToTable(currentPose.H, normPt);
      meas = {
        x: xy.x,
        y: xy.y,
        z: BALL_RADIUS_CM + 12,
        px: matched.x,
        py: matched.y,
        vyImg,
      };
    }
  } else {
    prevMatchedPy = null;
  }

  // 4. Update 3D ballistic physics tracker (only emits confirmed tracks!)
  const result = tracker.update(meas, dtSec, t, isSide3D);

  if (result.bounce && isSide3D) {
    trackedDepthY = Math.max(-15, Math.min(168, result.bounce.tableY));
  }

  if (result.sample && !matched) {
    const proj = projectFn({
      x: result.sample.tableX,
      y: result.sample.tableY,
      z: result.sample.estZ,
    });
    if (Number.isFinite(proj.x) && Number.isFinite(proj.y)) {
      result.sample.px = proj.x;
      result.sample.py = proj.y;
    }
  }

  // Rolling FPS computation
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
    sample: result.sample,
    bounce: result.bounce,
    // Only surface reticle when track is confirmed or actively matched
    candidate: result.confirmed ? matched : null,
    procMs: Number((now - procStart).toFixed(2)),
    fps: measuredFps,
  });
}

self.onmessage = (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data;

  switch (msg.type) {
    case 'INIT':
    case 'UPDATE_CALIBRATION':
      applyCalibration(msg.calibration);
      return;

    case 'RESET':
      detector.reset();
      tracker.reset();
      lastFrameT = -1;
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
