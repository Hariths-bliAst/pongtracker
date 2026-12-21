/// <reference lib="webworker" />
import { BounceDetector, velocityToKmh } from './analytics';
import { BallDetector, PROC_HEIGHT, PROC_WIDTH } from './detector';
import {
  computeTableHomography,
  type Matrix3x3,
  pixelToTable,
  tableToPixel,
} from './homography';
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

let H: Matrix3x3 | null = null;
let HInv: Matrix3x3 | null = null;
let roiMask: Uint8Array = new Uint8Array(PROC_WIDTH * PROC_HEIGHT).fill(1);
let calibration: TableCalibration | null = null;

let lastFrameT = -1;
let fpsWindowStart = performance.now();
let fpsFrameCount = 0;
let measuredFps = 0;

function post(msg: WorkerOutMessage): void {
  self.postMessage(msg);
}

function applyCalibration(cal: TableCalibration): void {
  calibration = cal;
  try {
    const res = computeTableHomography(cal.corners);
    H = res.H;
    HInv = res.HInv;
    roiMask = rasterizeRoiMask(cal.roiPolygon, PROC_WIDTH, PROC_HEIGHT);
    post({ type: 'READY', validCalibration: true });
  } catch (err) {
    H = null;
    HInv = null;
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
  if (!calibration || !H || !HInv) {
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

  // Provide predicted pixel hint to bias detector near Kalman track
  const predTable = kalman.getPredictedPosition(dtSec);
  const predNormPt = predTable ? tableToPixel(HInv, predTable) : null;

  const candidate = detector.detect(
    rgba,
    roiMask,
    {
      ballColor: calibration.ballColor,
      threshold: calibration.threshold,
    },
    predNormPt,
  );

  const measTablePt = candidate ? pixelToTable(H, { x: candidate.x, y: candidate.y }) : null;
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
    });
    bounce = bounceResult.bounce;

    const projPx = tableToPixel(HInv, { x: kOut.x, y: kOut.y });
    const px = candidate ? candidate.x : Number.isFinite(projPx.x) ? projPx.x : 0.5;
    const py = candidate ? candidate.y : Number.isFinite(projPx.y) ? projPx.y : 0.5;

    sample = {
      t,
      px,
      py,
      tableX: kOut.x,
      tableY: kOut.y,
      estZ: bounceResult.estZ,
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
