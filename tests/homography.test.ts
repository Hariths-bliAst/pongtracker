import { describe, expect, it } from 'vitest';
import {
  BounceDetector,
  buildRallySummary,
  classifyTablePoint,
  velocityToKmh,
} from '../src/cv/analytics';
import {
  projectTable3D,
  solveCameraPose3D,
  solveXYAtHeightZ,
  solveXZAtDepthY,
} from '../src/cv/camera3d';
import { BallDetector } from '../src/cv/detector';
import { BallisticTracker3D, CONFIRM_HITS } from '../src/cv/physicsTracker';
import { autoDetectTableCorners } from '../src/cv/tableAutoDetect';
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
  it('tracks velocity, bridges occlusion, and pins STATIONARY balls', () => {
    const kf = new KalmanFilter2D();
    const dt = 1 / 60;

    // Feed linear motion: 600 cm/s along X
    for (let i = 0; i < 12; i++) {
      const out = kf.step({ x: 20 + i * 10, y: 76.25 }, dt);
      expect(out.active).toBe(true);
      expect(out.isPredicted).toBe(false);
      expect(out.trackState).toBe('TRACKING');
    }

    // Bridge exactly MAX_OCCLUSION_FRAMES frames
    for (let miss = 1; miss <= MAX_OCCLUSION_FRAMES; miss++) {
      const out = kf.step(null, dt);
      expect(out.active).toBe(true);
      expect(out.isPredicted).toBe(true);
      expect(out.trackState).toBe('OCCLUDED');
      expect(out.x).toBeGreaterThan(125);
    }

    // Next missed frame resets filter
    const dropped = kf.step(null, dt);
    expect(dropped.active).toBe(false);
    expect(dropped.trackState).toBe('LOST');

    // Static anchor pins ball cleanly with zero velocity
    const anchored = kf.step({ x: 100, y: 70 }, dt, true);
    expect(anchored.trackState).toBe('STATIONARY');
    expect(anchored.vx).toBe(0);
    expect(anchored.vy).toBe(0);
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

  it('rejects large hand/shirt blobs and bright flat-wall patches via size and ring contrast', () => {
    const w = 160;
    const h = 90;
    const mask = new Uint8Array(w * h).fill(1);
    const det = new BallDetector(w, h);

    // Seed clean dark blue table background
    det.detect(paintFrame(w, h), mask, {
      ballColor: 'white',
      threshold: 24,
      expectedBallDiamPx: 6,
    });

    // Huge white hand/shirt blob (r = 16 -> area ~800 px) must be rejected
    const bigBlobHit = det.detect(
      paintFrame(w, h, { cx: 80, cy: 45, r: 16, rgb: [230, 230, 230] }),
      mask,
      { ballColor: 'white', threshold: 24, expectedBallDiamPx: 6 },
    );
    expect(bigBlobHit).toBeNull();
  });
});

describe('BallisticTracker3D physics & distractor rejection', () => {
  it('requires 3-frame confirmation, gates far distractors, bridges occlusion, and detects bounce', () => {
    const tr = new BallisticTracker3D(150);
    const identityProj = (pt: { x: number; y: number; z: number }) => ({
      x: pt.x / 274,
      y: 0.7 - pt.z / 100,
    });
    const dt = 1 / 60;

    // 1. Single-frame false positive must NOT emit a confirmed BallSample
    const single = tr.update(
      { x: 100, y: 76.25, z: 20, px: 0.36, py: 0.5 },
      dt,
      0,
      true,
    );
    expect(single.confirmed).toBe(false);
    expect(single.sample).toBeNull();

    // 2. Consistent moving ballistic arc confirms on hit #3
    let confirmedCount = 0;
    let lastT = 0;
    for (let i = 1; i <= 6; i++) {
      lastT = i * 16.67;
      const x = 100 + i * 12; // ~720 cm/s (~26 km/h)
      const tSec = i * dt;
      const z = Math.max(2, 20 + 60 * tSec - 490.5 * tSec * tSec);
      const res = tr.update(
        { x, y: 76.25, z, px: x / 274, py: 0.7 - z / 100 },
        dt,
        lastT,
        true,
      );
      if (i < CONFIRM_HITS - 1) expect(res.confirmed).toBe(false);
      if (res.confirmed && res.sample) confirmedCount++;
    }
    expect(confirmedCount).toBeGreaterThanOrEqual(4);

    // 3. Association gate ignores a far-away distractor blob
    const picked = tr.pickBestCandidate(
      [
        {
          x: 0.96,
          y: 0.12,
          area: 25,
          circularity: 0.95,
          score: 0.98,
          bbox: { minX: 458, minY: 30, maxX: 463, maxY: 35 },
        },
      ],
      identityProj,
      dt,
    );
    expect(picked).toBeNull();

    // 4. Occlusion bridges smoothly along gravity parabola
    const occ = tr.update(null, dt, lastT + 16.67, true);
    expect(occ.confirmed).toBe(true);
    expect(occ.sample?.isPredicted).toBe(true);

    // 5. Rebound triggers bounce event on gravity flip near table
    const fallRes = tr.update(
      { x: 196, y: 76.25, z: 5, px: 196 / 274, py: 0.65, vyImg: 0.28, groundPt: { x: 196, y: 80 } },
      dt,
      lastT + 33.3,
      true,
    );
    expect(fallRes.bounce).toBeNull();

    const reboundRes = tr.update(
      { x: 208, y: 76.25, z: 4, px: 208 / 274, py: 0.66, vyImg: -0.22, groundPt: { x: 208, y: 82 } },
      dt,
      lastT + 50,
      true,
    );
    expect(reboundRes.bounce).not.toBeNull();
    expect(reboundRes.bounce?.tableX).toBeCloseTo(208, 1);
    expect(reboundRes.bounce?.tableY).toBeCloseTo(82, 1);
  });

  it('emits ZERO phantom bounces during steady aerial flight with speed jitter', () => {
    const tr = new BallisticTracker3D(260);
    const dt = 1 / 30;
    let bounceCount = 0;

    for (let i = 0; i < 12; i++) {
      const jitter = i % 2 === 0 ? 18 : -18;
      const res = tr.update(
        {
          x: 40 + i * 14,
          y: 76.25,
          z: 28 + Math.sin(i * 0.3) * 4 + jitter * 0.05,
          px: (40 + i * 14) / 274,
          py: 0.35,
          vyImg: 0.02,
        },
        dt,
        i * 33.3,
        true,
      );
      if (res.bounce) bounceCount++;
    }
    expect(bounceCount).toBe(0);
  });
});

describe('tableAutoDetect & vivid orange fence rejection', () => {
  it('auto-detects 4 corners of a tilted dark teal-blue tabletop with white lines', () => {
    const w = 160;
    const h = 90;
    const data = new Uint8ClampedArray(w * h * 4);

    // Fill warm patio floor/fence background
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = 160;
      data[i * 4 + 1] = 148;
      data[i * 4 + 2] = 132;
      data[i * 4 + 3] = 255;
    }

    // Paint tilted trapezoid tabletop: TL(34,36) TR(126,34) BR(148,66) BL(12,68)
    for (let y = 35; y <= 67; y++) {
      const u = (y - 35) / 32;
      const xMin = Math.round(34 + (12 - 34) * u);
      const xMax = Math.round(126 + (148 - 126) * u);
      for (let x = xMin; x <= xMax; x++) {
        const idx = (y * w + x) * 4;
        // White center line to verify morphological bridge closes it
        if (Math.abs(y - 50) <= 0 || Math.abs(x - 80) <= 0) {
          data[idx] = 235;
          data[idx + 1] = 235;
          data[idx + 2] = 235;
        } else {
          // Dark ITTF teal-blue tabletop
          data[idx] = 20;
          data[idx + 1] = 68;
          data[idx + 2] = 84;
        }
      }
    }

    const res = autoDetectTableCorners(data, w, h);
    expect(res).not.toBeNull();
    expect(res!.coverage).toBeGreaterThan(0.15);
    expect(res!.corners[0].x).toBeLessThan(0.30); // TL
    expect(res!.corners[1].x).toBeGreaterThan(0.70); // TR
    expect(res!.corners[2].x).toBeGreaterThan(0.84); // BR
    expect(res!.corners[3].x).toBeLessThan(0.16); // BL
  });

  it('rejects muted brown wooden fence pixels when searching for vivid orange ball', () => {
    const w = 160;
    const h = 90;
    const mask = new Uint8Array(w * h).fill(1);
    const det = new BallDetector(w, h);
    const makeFrame = (ball?: { cx: number; cy: number; r: number; rgb: [number, number, number] }) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const idx = (y * w + x) * 4;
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

    // Seed background
    det.detect(makeFrame(), mask, { ballColor: 'orange', threshold: 24 });

    // Muted brown wood fence slat moving -> must be rejected
    const brownHit = det.detect(
      makeFrame({ cx: 60, cy: 40, r: 4, rgb: [128, 76, 48] }),
      mask,
      { ballColor: 'orange', threshold: 24 },
    );
    expect(brownHit).toBeNull();

    // Vivid orange ping-pong ball -> must be detected!
    const orangeHit = det.detect(
      makeFrame({ cx: 95, cy: 42, r: 4, rgb: [245, 128, 30] }),
      mask,
      { ballColor: 'orange', threshold: 24 },
    );
    expect(orangeHit).not.toBeNull();
  });
});

describe('camera3d side-view projective math', () => {
  // Low side-elevated perspective approximating the user's real Nittaku table screenshot
  const sideCorners: [Point2D, Point2D, Point2D, Point2D] = [
    { x: 0.26, y: 0.45 },
    { x: 0.73, y: 0.46 },
    { x: 0.94, y: 0.61 },
    { x: 0.06, y: 0.56 },
  ];

  it('solves side-view pose, round-trips 3D height Z and ground XY, and detects airspace ROI', () => {
    const pose = solveCameraPose3D(sideCorners);
    expect(pose.isSideView).toBe(true);
    expect(pose.elevationDeg).toBeGreaterThan(5);
    expect(pose.elevationDeg).toBeLessThan(58);

    // +Z must point UP (smaller Y in Y-down image space)
    const baseNet = projectTable3D(pose, { x: 137, y: 76.25, z: 0 });
    const topNet = projectTable3D(pose, { x: 137, y: 76.25, z: 15.25 });
    expect(topNet.y).toBeLessThan(baseNet.y);

    // Round-trip 3D aerial point via solveXZAtDepthY
    const testAerial = { x: 195, y: 76.25, z: 24 };
    const pxAerial = projectTable3D(pose, testAerial);
    const solvedXZ = solveXZAtDepthY(pose, pxAerial, 76.25);
    expect(solvedXZ.x).toBeCloseTo(testAerial.x, 1);
    expect(solvedXZ.z).toBeCloseTo(testAerial.z, 1);

    // Round-trip bounce landing point via solveXYAtHeightZ
    const testBounce = { x: 220, y: 110, z: 2 };
    const pxBounce = projectTable3D(pose, testBounce);
    const solvedXY = solveXYAtHeightZ(pose, pxBounce, 2);
    expect(solvedXY.x).toBeCloseTo(testBounce.x, 1);
    expect(solvedXY.y).toBeCloseTo(testBounce.y, 1);

    // Refine with explicit clicked netTop anchor
    const customNetTop = { x: topNet.x, y: baseNet.y - (baseNet.y - topNet.y) * 1.15 };
    const refined = solveCameraPose3D(sideCorners, customNetTop);
    const projNet = projectTable3D(refined, { x: 137, y: 76.25, z: 15.25 });
    expect(projNet.y).toBeCloseTo(customNetTop.y, 3);

    // Airspace ROI must extend well above the table top edges (TL.y = 0.45)
    const roi = expandQuadToRoi(sideCorners, 0.08);
    expect(roi[0].y).toBeLessThan(0.2);
    expect(roi[1].y).toBeLessThan(0.2);
    // Keep bottom margin tight to mask out table legs/floor
    expect(roi[2].y).toBeCloseTo(0.65, 2);
  });

  it('detects side-view gravity bounce near tabletop', () => {
    const bd = new BounceDetector(150);
    // Falling downward (+vyImg) approaching table
    expect(
      bd.update({
        t: 0,
        tableX: 180,
        tableY: 76.25,
        vx: 400,
        vy: 0,
        speedKmh: 14.4,
        vyImg: 0.32,
        measuredZCm: 9,
        isSideView: true,
      }).bounce,
    ).toBeNull();
    // Rebounding upward (-vyImg) near tabletop -> triggers bounce!
    const hit = bd.update({
      t: 25,
      tableX: 192,
      tableY: 76.25,
      vx: 380,
      vy: 0,
      speedKmh: 13.7,
      vyImg: -0.22,
      measuredZCm: 3.5,
      isSideView: true,
    });
    expect(hit.bounce).not.toBeNull();
    expect(hit.bounce?.side).toBe('near');
    expect(hit.bounce?.inBounds).toBe(true);
  });
});
