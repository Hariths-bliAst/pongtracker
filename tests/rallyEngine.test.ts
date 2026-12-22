import { describe, expect, it } from 'vitest';
import { analyzeRallyEvents } from '../src/cv/rallyEngine';
import { computeDynamicVarWindow, MAX_VAR_CLIP_SEC, MIN_VAR_CLIP_SEC } from '../src/replay/varClipper';
import {
  clearVarEventsStore,
  deleteVarEventAndVideo,
  loadVarEvents,
  loadVarVideoBlob,
  saveVarEventWithVideo,
} from '../src/replay/varStore';
import type { BallSample, BounceEvent, ContactEvent } from '../src/types/telemetry';

function makeSample(
  tMs: number,
  tableX: number,
  tableY: number,
  vx = 800,
  vy = 0,
  confidence = 0.95,
): BallSample {
  return {
    t: tMs,
    frameIndex: Math.round(tMs / 33.3),
    px: 0.14 + (tableX / 274) * 0.72,
    py: 0.25 + (tableY / 152.5) * 0.5,
    tableX,
    tableY,
    estZ: 18,
    vx,
    vy,
    speedKmh: Math.hypot(vx, vy) * 0.036,
    confidence,
    isPredicted: false,
    trackState: 'TRACKING',
  };
}

describe('varClipper (dynamic causal windowing)', () => {
  it('slices causally from origin contact with pre-roll and post-roll clamped to [1.5s, 6.0s]', () => {
    const win = computeDynamicVarWindow(5.0, 3.8, 4.3, 4.7, 12.0);
    expect(win.clipStartSec).toBeCloseTo(3.35, 2);
    expect(win.clipEndSec).toBeCloseTo(5.6, 2);
    expect(win.bookmarks.originMarkerSec).toBeCloseTo(3.8, 2);
    expect(win.bookmarks.netCrossMarkerSec).toBeCloseTo(4.3, 2);
    expect(win.bookmarks.decisiveEventMarkerSec).toBeCloseTo(4.7, 2);

    // Very short shot still respects MIN_VAR_CLIP_SEC
    const shortWin = computeDynamicVarWindow(2.0, 1.8, null, 1.9, 10.0);
    expect(shortWin.clipEndSec - shortWin.clipStartSec).toBeGreaterThanOrEqual(MIN_VAR_CLIP_SEC - 0.01);

    // Very long shot clamps cleanly to MAX_VAR_CLIP_SEC
    const longWin = computeDynamicVarWindow(10.0, 1.0, 5.0, 9.8, 15.0);
    expect(longWin.clipEndSec - longWin.clipStartSec).toBeLessThanOrEqual(MAX_VAR_CLIP_SEC + 0.01);
  });
});

describe('rallyEngine (automatic VAR verdicts)', () => {
  it('auto-detects OUT_LONG when ball crosses net and lands beyond x > 274 cm', () => {
    const samples: BallSample[] = [];
    for (let i = 0; i <= 40; i++) {
      samples.push(makeSample(i * 40, 30 + i * 7.2, 76, 900, 0));
    }
    const contacts: ContactEvent[] = [
      { id: 'c1', t: 40, frameIndex: 1, tableX: 37, tableY: 76, hitConfirmed: true, minBatDistPx: 5, speedJumpKmh: 20, audioAssisted: false, side: 'far' },
    ];
    const bounces: BounceEvent[] = [
      { id: 'b1', t: 1400, tableX: 288, tableY: 76, inBounds: false, speedKmh: 32, side: 'near', confidence: 0.92 },
    ];

    const events = analyzeRallyEvents(samples, [], bounces, contacts, 4.0);
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].verdict).toBe('OUT_LONG');
    expect(events[0].distanceOutCm).toBeGreaterThan(10);
    expect(events[0].bookmarks.netCrossMarkerSec).not.toBeNull();
  });

  it('auto-detects OUT_WIDE when ball bounces beyond sideline y > 152.5 cm', () => {
    const samples: BallSample[] = [];
    for (let i = 0; i <= 35; i++) {
      samples.push(makeSample(i * 40, 50 + i * 4.2, 70 + i * 2.8, 600, 400));
    }
    const bounces: BounceEvent[] = [
      { id: 'b1', t: 1200, tableX: 185, tableY: 164, inBounds: false, speedKmh: 26, side: 'near', confidence: 0.92 },
    ];
    const events = analyzeRallyEvents(samples, [], bounces, [], 4.0);
    expect(events[0].verdict).toBe('OUT_WIDE');
    expect(events[0].distanceOutCm).toBeGreaterThan(8);
  });

  it('auto-detects DOUBLE_BOUNCE on same side and flags reviewSuggested on ±2cm edge ball', () => {
    const samples: BallSample[] = [];
    for (let i = 0; i <= 35; i++) {
      samples.push(makeSample(i * 40, 40 + i * 5.2, 76, 550, 0));
    }
    const bounces: BounceEvent[] = [
      { id: 'b1', t: 800, tableX: 170, tableY: 76, inBounds: true, speedKmh: 22, side: 'near', confidence: 0.95 },
      { id: 'b2', t: 1120, tableX: 205, tableY: 1.5, inBounds: true, speedKmh: 16, side: 'near', confidence: 0.95 },
    ];
    const events = analyzeRallyEvents(samples, [], bounces, [], 4.0);
    expect(events[0].verdict).toBe('DOUBLE_BOUNCE');
    expect(events[0].reviewSuggested).toBe(true); // y = 1.5 cm <= 2 cm edge!
  });

  it('auto-detects NET_FAULT on abrupt velocity reversal at net plane', () => {
    const samples: BallSample[] = [
      ...Array.from({ length: 10 }, (_, i) => makeSample(i * 40, 40 + i * 10, 76, 650, 0)),
      ...Array.from({ length: 14 }, (_, i) => makeSample(400 + i * 40, 134 - i * 4, 76, -240, 0)),
    ];
    const events = analyzeRallyEvents(samples, [], [], [], 3.0);
    expect(events[0].verdict).toBe('NET_FAULT');
  });

  it('auto-detects MISSED_RETURN after in-bounds bounce timeout', () => {
    const samples: BallSample[] = [];
    for (let i = 0; i <= 45; i++) {
      samples.push(makeSample(i * 40, 50 + i * 4.5, 76, 650, 0));
    }
    const bounces: BounceEvent[] = [
      { id: 'b1', t: 600, tableX: 210, tableY: 76, inBounds: true, speedKmh: 28, side: 'near', confidence: 0.94 },
    ];
    const events = analyzeRallyEvents(samples, [], bounces, [], 4.0);
    expect(events[0].verdict).toBe('MISSED_RETURN');
    expect(events[0].winnerSide).toBe('far');
  });

  it('auto-detects NO_CONTACT_FAULT when ball crosses net with hitConfirmed = false', () => {
    const samples: BallSample[] = [];
    for (let i = 0; i <= 30; i++) {
      samples.push(makeSample(i * 40, 40 + i * 6.5, 76, 700, 0));
    }
    const contacts: ContactEvent[] = [
      { id: 'c1', t: 40, frameIndex: 1, tableX: 46, tableY: 76, hitConfirmed: false, minBatDistPx: 58, speedJumpKmh: 2, audioAssisted: false, side: 'far' },
    ];
    const events = analyzeRallyEvents(samples, [], [], contacts, 3.0);
    expect(events[0].verdict).toBe('NO_CONTACT_FAULT');
    expect(events[0].hitConfirmed).toBe(false);
  });
});

describe('varStore (local DB save, load video blob, delete, clear)', () => {
  it('saves VAR event + video blob, loads them, deletes single item, and clears all', async () => {
    await clearVarEventsStore();
    const dummyBlob = new Blob(['test-video'], { type: 'video/webm' });
    const ev1 = {
      id: 'ev-1',
      pointNumber: 1,
      createdAt: '2026-12-22T05:00:00.000Z',
      verdict: 'OUT_LONG' as const,
      winnerSide: 'near' as const,
      hitConfirmed: true,
      minBatDistPx: 5,
      reviewSuggested: false,
      distanceOutCm: 10,
      peakSpeedKmh: 50,
      avgSpeedKmh: 40,
      shotCount: 1,
      clipStartSec: 0,
      clipEndSec: 2,
      bookmarks: { originMarkerSec: 0.4, netCrossMarkerSec: 0.9, decisiveEventMarkerSec: 1.4 },
      samples: [],
      batSamples: [],
      bounces: [],
      contacts: [],
    };
    const ev2 = { ...ev1, id: 'ev-2', pointNumber: 2, createdAt: '2026-12-22T05:01:00.000Z' };

    await saveVarEventWithVideo(ev1, dummyBlob);
    await saveVarEventWithVideo(ev2, null);

    let list = await loadVarEvents();
    expect(list.length).toBe(2);
    expect((await loadVarVideoBlob('ev-1'))?.size).toBe(dummyBlob.size);

    await deleteVarEventAndVideo('ev-1');
    list = await loadVarEvents();
    expect(list.length).toBe(1);
    expect(list[0].id).toBe('ev-2');
    expect(await loadVarVideoBlob('ev-1')).toBeNull();

    await clearVarEventsStore();
    expect((await loadVarEvents()).length).toBe(0);
  });
});
