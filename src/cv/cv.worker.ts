/// <reference lib="webworker" />
import { BALL_RADIUS_CM, CENTER_Y_CM, TABLE_LENGTH_CM, TABLE_WIDTH_CM } from '../scene/tableGeometry';
import { BounceDetector, classifyTablePoint, velocityToKmh } from './analytics';
import {
  type CameraPose3D,
  projectTable3D,
  solveCameraPose3D,
  solveXYAtHeightZ,
  solveXZAtDepthY,
} from './camera3d';
import { BallDetector, PROC_HEIGHT, PROC_WIDTH } from './detector';
import { pixelToTable, tableToPixel } from './homography';
import { KalmanFilter2D } from './kalman';
import { rasterizeRoiMask } from './roiMask';
import type {
  BallSample,
  TableCalibration,
  WorkerInMessage,
  WorkerOutMessage,
} from '../types/telemetry';

const detector = new BallDetector(PROC_WIDTH, PROC_HEIGHT);
const kalman = new KalmanFilter2D();
const bounceDetector = new BounceDetector();

let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;

if (typeof OffscreenCanvas !== 'undefined') {
  canvas = new OffscreenCanvas(PROC_WIDTH, PROC_HEIGHT);
  ctx = canvas.getContext('2d', { willReadFrequently: true });
}

let pose: CameraPose3D | null = null;
let activeCameraMode: 'side3d' | 'overhead' = 'overhead';
let roiMask: Uint8Array = new Uint8Array(PROC_WIDTH * PROC_HEIGHT).fill(1);
let calibration: TableCalibration | null = null;

let lastFrameT = -1;
let prevPy: number | null = null;
let lastEstZ = BALL_RADIUS_CM;
let trackedDepthY = CENTER_Y_CM;

let fpsWindowStart = performance.now();
let fpsFrameCount = 0;
let measuredFps = 0;

function post(msg: WorkerOutMessage): void {
  self.postMessage(msg);
}

function applyCalibration(cal: TableCalibration): void {
  calibration = cal;
  try {
    pose = solveCameraPose3D(cal.corners, cal.netTop);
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

  const dtSec = lastFrameT >= 0 ? Math.max(0.004, Math.min(0.1, (t - lastFrameT) / 1000)) : 1 / 60;
  lastFrameT = t;

  const isSide3D = activeCameraMode === 'side3d';

  // Provide predicted pixel hint to bias detector near Kalman track
  const predTable = kalman.getPredictedPosition(dtSec);
  const predNormPt = predTable
    ? isSide3D
      ? projectTable3D(pose, { x: predTable.x, y: predTable.y, z: lastEstZ })
      : tableToPixel(pose.HInv, predTable)
    : null;

  const candidate = detector.detect(
    rgba,
    roiMask,
    {
      ballColor: calibration.ballColor,
      threshold: calibration.threshold,
    },
    predNormPt,
  );

  let measTablePt = null;
  let measuredZCm: number | undefined;
  let vyImg: number | undefined;
  let groundAtBounce: { x: number; y: number } | null = null;

  if (candidate) {
    const normPt = { x: candidate.x, y: candidate.y };
    if (prevPy !== null) {
      vyImg = (candidate.y - prevPy) / dtSec;
    }
    prevPy = candidate.y;

    if (isSide3D) {
      // Exact ground-plane point assuming ball rests on table (Z = BALL_RADIUS_CM)
      const groundPt = solveXYAtHeightZ(pose, normPt, BALL_RADIUS_CM);
      if (
        Number.isFinite(groundPt.x) &&
        Number.isFinite(groundPt.y) &&
        groundPt.x >= -25 &&
        groundPt.x <= TABLE_LENGTH_CM + 25 &&
        groundPt.y >= -15 &&
        groundPt.y <= TABLE_WIDTH_CM + 15
      ) {
        groundAtBounce = groundPt;
        // Blend depth gently when ball passes near table height
        const estAtCurrentY = solveXZAtDepthY(pose, normPt, trackedDepthY);
        if (Number.isFinite(estAtCurrentY.z) && estAtCurrentY.z < 18) {
          trackedDepthY = trackedDepthY * 0.72 + groundPt.y * 0.28;
          trackedDepthY = Math.max(-15, Math.min(168, trackedDepthY));
        }
      }

      const xz = solveXZAtDepthY(pose, normPt, trackedDepthY);
      if (Number.isFinite(xz.x) && Number.isFinite(xz.z)) {
        measTablePt = { x: xz.x, y: trackedDepthY };
        measuredZCm = Math.max(BALL_RADIUS_CM, Math.min(75, xz.z));
      } else {
        measTablePt = pixelToTable(pose.H, normPt);
      }
    } else {
      measTablePt = pixelToTable(pose.H, normPt);
    }
  } else {
    prevPy = null;
  }

  const kOut = kalman.step(measTablePt, dtSec);

  let sample: BallSample | null = null;
  let bounce = null;

  if (kOut.active) {
    const speedKmh = velocityToKmh(kOut.vx, kOut.vy);
    const bounceResult = bounceDetector.update({
      t,
      tableX: kOut.x,
      tableY: kOut.y,
      vx: kOut.vx,
      vy: kOut.vy,
      speedKmh,
      vyImg,
      measuredZCm,
      isSideView: isSide3D,
    });

    bounce = bounceResult.bounce;
    lastEstZ = bounceResult.estZ;

    // On side-view bounce, snap exact landing coordinates to the Z = BALL_RADIUS_CM ground plane
    if (bounce && isSide3D && groundAtBounce) {
      const cls = classifyTablePoint(groundAtBounce.x, groundAtBounce.y);
      trackedDepthY = Math.max(-15, Math.min(168, groundAtBounce.y));
      bounce = {
        ...bounce,
        tableX: groundAtBounce.x,
        tableY: groundAtBounce.y,
        inBounds: cls.inBounds,
        side: cls.side,
      };
    }

    const projPx = isSide3D
      ? projectTable3D(pose, { x: kOut.x, y: kOut.y, z: lastEstZ })
      : tableToPixel(pose.HInv, { x: kOut.x, y: kOut.y });

    const px = candidate ? candidate.x : Number.isFinite(projPx.x) ? projPx.x : 0.5;
    const py = candidate ? candidate.y : Number.isFinite(projPx.y) ? projPx.y : 0.5;

    sample = {
      t,
      px,
      py,
      tableX: kOut.x,
      tableY: kOut.y,
      estZ: lastEstZ,
      vx: kOut.vx,
      vy: kOut.vy,
      speedKmh,
      confidence: kOut.confidence,
      isPredicted: kOut.isPredicted,
    };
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
    sample,
    bounce,
    candidate,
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
      kalman.reset();
      bounceDetector.reset();
      lastFrameT = -1;
      prevPy = null;
      lastEstZ = BALL_RADIUS_CM;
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
