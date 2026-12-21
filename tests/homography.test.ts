import { describe, expect, it } from 'vitest';
import {
  BounceDetector,
  buildRallySummary,
  classifyTablePoint,
  velocityToKmh,
} from '../src/cv/analytics';
import { BallDetector } from '../src/cv/detector';
import {
  computeTableHomography,
  isPointInTableBounds,
  pixelToTable,
  tableToPixel,
  validateCorners,
} from '../src/cv/homography';
import { KalmanFilter2D, MAX_OCCLUSION_FRAMES } from '../src/cv/kalman';
import { expandQuadToRoi, pointInPolygon, rasterizeRoiMask } from '../src/cv/roiMask';
import { TimedRingBuffer } from '../src/replay/ringBuffer';
import { ITTF_CORNERS_CM, TABLE_LENGTH_CM, TABLE_WIDTH_CM } from '../src/scene/tableGeometry';
import type { BallSample, Point2D } from '../src/types/telemetry';

describe('homography (4-point DLT solver)', () => {
  it('round-trips axis-aligned corners accurately', () => {
    const corners: [Point2D, Point2D, Point2D, Point2D] = [
      { x: 0.1, y: 0.2 },
      { x: 0.9, y: 0.2 },
      { x: 0.9, y: 0.8 },
      { x: 0.1, y: 0.8 },
    ];
    const { H, HInv } = computeTableHomography(corners);

    for (let i = 0; i < 4; i++) {
      const mapped = pixelToTable(H, corners[i]);
      expect(mapped.x).toBeCloseTo(ITTF_CORNERS_CM[i].x, 4);
      expect(mapped.y).toBeCloseTo(ITTF_CORNERS_CM[i].y, 4);

      const back = tableToPixel(HInv, ITTF_CORNERS_CM[i]);
      expect(back.x).toBeCloseTo(corners[i].x, 6);
      expect(back.y).toBeCloseTo(corners[i].y, 6);
    }

    const center = pixelToTable(H, { x: 0.5, y: 0.5 });
    expect(center.x).toBeCloseTo(TABLE_LENGTH_CM / 2, 4);
    expect(center.y).toBeCloseTo(TABLE_WIDTH_CM / 2, 4);
  });

  it('round-trips perspective trapezoid corners accurately', () => {
    const corners: [Point2D, Point2D, Point2D, Point2D] = [
      { x: 0.24, y: 0.18 },
      { x: 0.78, y: 0.21 },
      { x: 0.92, y: 0.84 },
      { x: 0.08, y: 0.81 },
    ];
    const { H, HInv } = computeTableHomography(corners);

    for (let i = 0; i < 4; i++) {
      const mapped = pixelToTable(H, corners[i]);
      expect(mapped.x).toBeCloseTo(ITTF_CORNERS_CM[i].x, 3);
      expect(mapped.y).toBeCloseTo(ITTF_CORNERS_CM[i].y, 3);

      const back = tableToPixel(HInv, mapped);
      expect(back.x).toBeCloseTo(corners[i].x, 5);
      expect(back.y).toBeCloseTo(corners[i].y, 5);
    }

    // Round-trip arbitrary interior table coordinates
    const testPoints: Point2D[] = [
      { x: 68.5, y: 38.1 },
      { x: 137, y: 76.25 },
      { x: 245, y: 140 },
    ];
    for (const pt of testPoints) {
      const px = tableToPixel(HInv, pt);
      const back = pixelToTable(H, px);
      expect(back.x).toBeCloseTo(pt.x, 4);
      expect(back.y).toBeCloseTo(pt.y, 4);
    }
  });

  it('rejects collinear, zero-area, concave, and inverted corners', () => {
    const collinear: [Point2D, Point2D, Point2D, Point2D] = [
      { x: 0.1, y: 0.1 },
      { x: 0.3, y: 0.3 },
      { x: 0.6, y: 0.6 },
      { x: 0.9, y: 0.9 },
    ];
    expect(validateCorners(collinear).valid).toBe(false);
    expect(() => computeTableHomography(collinear)).toThrow();

    const concave: [Point2D, Point2D, Point2D, Point2D] = [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.4, y: 0.4 },
      { x: 0.1, y: 0.9 },
    ];
    expect(validateCorners(concave).valid).toBe(false);

    const counterClockwise: [Point2D, Point2D, Point2D, Point2D] = [
      { x: 0.1, y: 0.2 },
      { x: 0.1, y: 0.8 },
      { x: 0.9, y: 0.8 },
      { x: 0.9, y: 0.2 },
    ];
    expect(validateCorners(counterClockwise).valid).toBe(false);

    const duplicate: [Point2D, Point2D, Point2D, Point2D] = [
      { x: 0.2, y: 0.2 },
      { x: 0.2, y: 0.2 },
      { x: 0.8, y: 0.8 },
      { x: 0.2, y: 0.8 },
    ];
    expect(validateCorners(duplicate).valid).toBe(false);
  });

  it('classifies IN/OUT table bounds accurately', () => {
    expect(isPointInTableBounds(0, 0)).toBe(true);
    expect(isPointInTableBounds(TABLE_LENGTH_CM, TABLE_WIDTH_CM)).toBe(true);
    expect(isPointInTableBounds(137, 76.25)).toBe(true);

    expect(isPointInTableBounds(-0.1, 76.25)).toBe(false);
    expect(isPointInTableBounds(274.1, 76.25)).toBe(false);
    expect(isPointInTableBounds(137, -1)).toBe(false);
    expect(isPointInTableBounds(137, 153)).toBe(false);

    expect(classifyTablePoint(60, 50)).toEqual({ inBounds: true, side: 'far' });
    expect(classifyTablePoint(220, 90)).toEqual({ inBounds: true, side: 'near' });
    expect(classifyTablePoint(290, 80)).toEqual({ inBounds: false, side: 'near' });
  });
});

describe('roiMask', () => {
  it('rasterizes normalized polygons and skips outside pixels', () => {
    const poly: Point2D[] = [
      { x: 0.25, y: 0.25 },
      { x: 0.75, y: 0.25 },
      { x: 0.75, y: 0.75 },
      { x: 0.25, y: 0.75 },
    ];
    expect(pointInPolygon(0.5, 0.5, poly)).toBe(true);
    expect(pointInPolygon(0.1, 0.1, poly)).toBe(false);

    const mask = rasterizeRoiMask(poly, 20, 20);
    expect(mask[0]).toBe(0);
    expect(mask[10 * 20 + 10]).toBe(1);

    const expanded = expandQuadToRoi(
      [
        { x: 0.2, y: 0.2 },
        { x: 0.8, y: 0.2 },
        { x: 0.8, y: 0.8 },
        { x: 0.2, y: 0.8 },
      ],
      0.1,
    );
    expect(expanded[0].x).toBeLessThan(0.2);
    expect(expanded[1].x).toBeGreaterThan(0.8);
  });
});

describe('kalman & occlusion bridging', () => {
  it('tracks velocity and bridges up to MAX_OCCLUSION_FRAMES missed frames', () => {
    const kf = new KalmanFilter2D();
    const dt = 1 / 60;

    // Feed linear motion: 600 cm/s along X
    for (let i = 0; i < 12; i++) {
      const out = kf.step({ x: 20 + i * 10, y: 76.25 }, dt);
      expect(out.active).toBe(true);
      expect(out.isPredicted).toBe(false);
    }

    // Bridge exactly MAX_OCCLUSION_FRAMES frames
    for (let miss = 1; miss <= MAX_OCCLUSION_FRAMES; miss++) {
      const out = kf.step(null, dt);
      expect(out.active).toBe(true);
      expect(out.isPredicted).toBe(true);
      expect(out.x).toBeGreaterThan(125);
    }

    // Next missed frame resets filter
    const dropped = kf.step(null, dt);
    expect(dropped.active).toBe(false);
  });
});

describe('analytics & ringBuffer', () => {
  it('converts velocity, detects bounce, and builds trailing 1.0s summary', () => {
    expect(velocityToKmh(1000, 0)).toBeCloseTo(36, 5);

    const detector = new BounceDetector(150);
    const r1 = detector.update({ t: 0, tableX: 100, tableY: 40, vx: 600, vy: 280, speedKmh: 23.8 });
    expect(r1.bounce).toBeNull();
    const r2 = detector.update({ t: 16, tableX: 112, tableY: 44, vx: 600, vy: 260, speedKmh: 23.5 });
    expect(r2.bounce).toBeNull();
    // Sharp vy sign flip simulating table/edge deflection
    const r3 = detector.update({ t: 32, tableX: 124, tableY: 42, vx: 580, vy: -240, speedKmh: 22.6 });
    expect(r3.bounce).not.toBeNull();
    expect(r3.bounce?.inBounds).toBe(true);
    expect(r3.estZ).toBe(2);

    const rb = new TimedRingBuffer<BallSample>(120);
    for (let i = 0; i < 90; i++) {
      rb.push({
        t: i * 20,
        px: 0.5,
        py: 0.5,
        tableX: 137,
        tableY: 76.25,
        estZ: 15,
        vx: 1000,
        vy: 0,
        speedKmh: 36,
        confidence: 0.9,
        isPredicted: false,
      });
    }
    const last = rb.latest()!;
    const slice = rb.sliceSince(last.t - 1000);
    expect(slice.length).toBe(51);

    const summary = buildRallySummary('SCORE', rb.toArray(), [r3.bounce!], last.t, 1000);
    expect(summary.outcome).toBe('SCORE');
    expect(summary.lastShotSamples.length).toBe(51);
    expect(summary.peakSpeedKmh).toBe(36);
  });
});

describe('BallDetector indoor lighting', () => {
  const paintFrame = (
    w: number,
    h: number,
    ball?: { cx: number; cy: number; r: number; rgb: [number, number, number] },
  ) => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        // Dark matte ITTF table background
        data[idx] = 20;
        data[idx + 1] = 48;
        data[idx + 2] = 92;
        data[idx + 3] = 255;
        if (ball && Math.hypot(x - ball.cx, y - ball.cy) <= ball.r) {
          data[idx] = ball.rgb[0];
          data[idx + 1] = ball.rgb[1];
          data[idx + 2] = ball.rgb[2];
        }
      }
    }
    return data;
  };

  it('detects moving white and orange balls and rejects static background', () => {
    const w = 160;
    const h = 90;
    const mask = new Uint8Array(w * h).fill(1);

    // White ball under slightly warm indoor lighting
    const whiteDet = new BallDetector(w, h);
    expect(
      whiteDet.detect(paintFrame(w, h, { cx: 40, cy: 45, r: 4, rgb: [215, 205, 185] }), mask, {
        ballColor: 'white',
        threshold: 24,
      }),
    ).toBeNull(); // first frame seeds background

    // Static ball produces no detection
    expect(
      whiteDet.detect(paintFrame(w, h, { cx: 40, cy: 45, r: 4, rgb: [215, 205, 185] }), mask, {
        ballColor: 'white',
        threshold: 24,
      }),
    ).toBeNull();

    // Moving ball is detected accurately
    const whiteHit = whiteDet.detect(
      paintFrame(w, h, { cx: 68, cy: 45, r: 4, rgb: [215, 205, 185] }),
      mask,
      { ballColor: 'white', threshold: 24 },
    );
    expect(whiteHit).not.toBeNull();
    expect(whiteHit!.x).toBeCloseTo(68 / w, 1);

    // Orange ball detection
    const orangeDet = new BallDetector(w, h);
    orangeDet.detect(paintFrame(w, h, { cx: 30, cy: 35, r: 4, rgb: [235, 130, 45] }), mask, {
      ballColor: 'orange',
      threshold: 24,
    });
    const orangeHit = orangeDet.detect(
      paintFrame(w, h, { cx: 60, cy: 40, r: 4, rgb: [235, 130, 45] }),
      mask,
      { ballColor: 'orange', threshold: 24 },
    );
    expect(orangeHit).not.toBeNull();
    expect(orangeHit!.x).toBeCloseTo(60 / w, 1);
  });
});
