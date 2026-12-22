import { describe, expect, it } from 'vitest';
import {
  analyzeContacts,
  evaluateRallyContacts,
  pointToBboxDistancePx,
} from '../src/cv/contactEngine';
import type { BallSample, BatSample } from '../src/types/telemetry';

describe('contactEngine (bat-contact HIT / NO-HIT classifier)', () => {
  it('computes exact pixel distance from point to bat bounding box', () => {
    const bbox = { minX: 100, minY: 80, maxX: 140, maxY: 120 };
    expect(pointToBboxDistancePx(120 / 480, 100 / 270, bbox)).toBeCloseTo(0, 5);
    expect(pointToBboxDistancePx(150 / 480, 100 / 270, bbox)).toBeCloseTo(10, 4);
  });

  it('confirms HIT when ball reverses velocity near a detected bat bbox', () => {
    const samples: BallSample[] = [
      {
        t: 0, frameIndex: 0, px: 0.14, py: 0.5, tableX: 10, tableY: 76, estZ: 18,
        vx: -550, vy: 0, speedKmh: 19.8, confidence: 0.9, isPredicted: false, trackState: 'TRACKING',
      },
      {
        t: 33, frameIndex: 1, px: 0.12, py: 0.5, tableX: 4, tableY: 76, estZ: 18,
        vx: -500, vy: 0, speedKmh: 18.0, confidence: 0.92, isPredicted: false, trackState: 'TRACKING',
      },
      {
        t: 66, frameIndex: 2, px: 0.18, py: 0.5, tableX: 28, tableY: 76, estZ: 20,
        vx: 1100, vy: 40, speedKmh: 39.6, confidence: 0.93, isPredicted: false, trackState: 'TRACKING',
      },
    ];

    const bats: BatSample[] = [
      {
        t: 33, frameIndex: 1,
        bbox: { minX: 48, minY: 120, maxX: 74, maxY: 150 },
        center: { x: 61 / 480, y: 135 / 270 },
        angleRad: -0.2,
        color: 'red',
        confidence: 0.9,
      },
    ];

    const contacts = analyzeContacts(samples, bats);
    expect(contacts.length).toBeGreaterThanOrEqual(1);
    const evalRes = evaluateRallyContacts(contacts);
    expect(evalRes.hitConfirmed).toBe(true);
    expect(evalRes.minBatDistPx).toBeLessThanOrEqual(30);
  });

  it('supports audio-assisted HIT confirmation', () => {
    const samples: BallSample[] = [
      {
        t: 1000, frameIndex: 30, px: 0.2, py: 0.5, tableX: 20, tableY: 76, estZ: 18,
        vx: 400, vy: 0, speedKmh: 14.4, confidence: 0.9, isPredicted: false, trackState: 'TRACKING',
      },
      {
        t: 1033, frameIndex: 31, px: 0.22, py: 0.5, tableX: 30, tableY: 78, estZ: 19,
        vx: 420, vy: 80, speedKmh: 15.4, confidence: 0.9, isPredicted: false, trackState: 'TRACKING',
      },
      {
        t: 1066, frameIndex: 32, px: 0.26, py: 0.52, tableX: 52, tableY: 85, estZ: 22,
        vx: 850, vy: 210, speedKmh: 31.5, confidence: 0.92, isPredicted: false, trackState: 'TRACKING',
      },
    ];

    const bats: BatSample[] = [
      {
        t: 1033, frameIndex: 31,
        bbox: { minX: 62, minY: 120, maxX: 84, maxY: 150 },
        center: { x: 73 / 480, y: 135 / 270 },
        angleRad: 0.1,
        color: 'black',
        confidence: 0.85,
      },
    ];

    const contacts = analyzeContacts(samples, bats, [1.04]);
    expect(contacts.length).toBeGreaterThanOrEqual(1);
    expect(contacts[0].audioAssisted).toBe(true);
    expect(contacts[0].hitConfirmed).toBe(true);
  });

  it('flags NO HIT when bat misses outside proximity threshold', () => {
    const samples: BallSample[] = [
      {
        t: 0, frameIndex: 0, px: 0.2, py: 0.5, tableX: 30, tableY: 76, estZ: 18,
        vx: -500, vy: 0, speedKmh: 18, confidence: 0.9, isPredicted: false, trackState: 'TRACKING',
      },
      {
        t: 33, frameIndex: 1, px: 0.17, py: 0.5, tableX: 16, tableY: 76, estZ: 18,
        vx: -480, vy: 0, speedKmh: 17.3, confidence: 0.9, isPredicted: false, trackState: 'TRACKING',
      },
      {
        t: 66, frameIndex: 2, px: 0.22, py: 0.5, tableX: 40, tableY: 76, estZ: 20,
        vx: 720, vy: 0, speedKmh: 25.9, confidence: 0.9, isPredicted: false, trackState: 'TRACKING',
      },
    ];

    // Bat is far away on the top-right corner
    const farBats: BatSample[] = [
      {
        t: 33, frameIndex: 1,
        bbox: { minX: 400, minY: 20, maxX: 430, maxY: 50 },
        center: { x: 415 / 480, y: 35 / 270 },
        angleRad: 0.4,
        color: 'red',
        confidence: 0.9,
      },
    ];

    const contacts = analyzeContacts(samples, farBats);
    const evalRes = evaluateRallyContacts(contacts);
    expect(evalRes.hitConfirmed).toBe(false);
    expect(evalRes.minBatDistPx).toBeGreaterThan(100);
  });
});
