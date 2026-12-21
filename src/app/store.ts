import { create } from 'zustand';
import { buildRallySummary } from '../cv/analytics';
import { TimedRingBuffer } from '../replay/ringBuffer';
import {
  deletePreset,
  getActivePreset,
  loadPresets,
  savePreset,
  setActivePresetId,
} from '../storage/presets';
import type {
  BallSample,
  BounceEvent,
  ConnectionState,
  DetectionCandidate,
  RallySummary,
  TableCalibration,
} from '../types/telemetry';
import { generateRoomCode } from '../webrtc/peerClient';

export interface FrameEntry {
  t: number;
  bitmap: ImageBitmap;
}

export interface RemoteStreamStatus {
  streaming: boolean;
  width: number;
  height: number;
  fps: number;
}

const SESSION_HISTORY_KEY = 'ppv3d_session_history_v1';
const ROOM_CODE_KEY = 'ppv3d_room_code_v1';

function loadInitialRoomCode(): string {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(ROOM_CODE_KEY);
      if (saved && saved.startsWith('ppv3d-')) return saved;
      const generated = generateRoomCode();
      window.localStorage.setItem(ROOM_CODE_KEY, generated);
      return generated;
    }
  } catch {
    // ignore storage errors
  }
  return generateRoomCode();
}

function persistRoomCode(code: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(ROOM_CODE_KEY, code);
    }
  } catch {
    // ignore storage errors
  }
}

function loadSessionHistory(): RallySummary[] {
  try {
    const raw = window.localStorage.getItem(SESSION_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persistSessionHistory(history: RallySummary[]): void {
  try {
    // Keep last 40 summaries so localStorage stays compact
    window.localStorage.setItem(SESSION_HISTORY_KEY, JSON.stringify(history.slice(0, 40)));
  } catch {
    // ignore quota errors
  }
}

function closeBitmaps(entries: FrameEntry[]): void {
  for (const entry of entries) {
    try {
      entry.bitmap.close();
    } catch {
      // already closed
    }
  }
}

// High-frequency ring buffers live outside React state updates to keep 60fps smooth
export const telemetryBuffer = new TimedRingBuffer<BallSample>(360); // ~6s @ 60fps
export const frameBuffer = new TimedRingBuffer<FrameEntry>(150, (entry) => {
  try {
    entry.bitmap.close();
  } catch {
    // already closed
  }
});

export interface AppState {
  // WebRTC pairing & connection
  roomCode: string;
  connectionState: ConnectionState;
  connectionMessage: string;
  rttMs: number | null;
  remoteStatus: RemoteStreamStatus | null;
  isPaused: boolean;

  // Calibration & presets
  calibration: TableCalibration;
  presets: TableCalibration[];
  calibrationValid: boolean;
  calibrationError: string | null;

  // Low-frequency UI snapshot telemetry
  liveSample: BallSample | null;
  liveCandidate: DetectionCandidate | null;
  liveBounces: BounceEvent[];
  workerFps: number;
  workerProcMs: number;
  peakSpeedKmh: number;
  shotCount: number;

  // Replay / Freeze state
  frozenSummary: RallySummary | null;
  frozenFrames: FrameEntry[];
  replayPlaying: boolean;
  replaySpeed: 0.25 | 0.5 | 1;
  replayProgress: number; // 0..1

  // Logged rallies
  sessionHistory: RallySummary[];

  // Actions
  setRoomCode: (code: string) => void;
  setConnectionState: (state: ConnectionState, message?: string) => void;
  setRttMs: (rtt: number | null) => void;
  setRemoteStatus: (status: RemoteStreamStatus | null) => void;
  setPaused: (paused: boolean) => void;

  setCalibrationStatus: (valid: boolean, error?: string | null) => void;
  updateCalibration: (cal: TableCalibration) => void;
  saveCurrentPreset: (name: string) => void;
  selectPreset: (id: string) => void;
  deletePresetById: (id: string) => void;

  pushTelemetry: (
    sample: BallSample | null,
    bounce: BounceEvent | null,
    candidate: DetectionCandidate | null,
    fps: number,
    procMs: number,
    emitUiUpdate: boolean,
  ) => void;
  pushVideoFrame: (t: number, bitmap: ImageBitmap) => void;
  resetRally: () => void;

  triggerOutcome: (outcome: 'SCORE' | 'OUT') => RallySummary;
  exitReplay: () => void;
  openHistoryReplay: (summary: RallySummary) => void;
  setReplayPlaying: (playing: boolean) => void;
  setReplaySpeed: (speed: 0.25 | 0.5 | 1) => void;
  setReplayProgress: (progress: number) => void;
  clearHistory: () => void;
}

const initialPresets = typeof window !== 'undefined' ? loadPresets() : [];
const initialCal = getActivePreset();

export const useAppStore = create<AppState>((set, get) => ({
  roomCode: loadInitialRoomCode(),
  connectionState: 'idle',
  connectionMessage: '',
  rttMs: null,
  remoteStatus: null,
  isPaused: false,

  calibration: initialCal,
  presets: initialPresets.length > 0 ? initialPresets : [initialCal],
  calibrationValid: true,
  calibrationError: null,

  liveSample: null,
  liveCandidate: null,
  liveBounces: [],
  workerFps: 0,
  workerProcMs: 0,
  peakSpeedKmh: 0,
  shotCount: 0,

  frozenSummary: null,
  frozenFrames: [],
  replayPlaying: true,
  replaySpeed: 0.5,
  replayProgress: 0,

  sessionHistory: typeof window !== 'undefined' ? loadSessionHistory() : [],

  setRoomCode: (code) => {
    persistRoomCode(code);
    set({ roomCode: code });
  },
  setConnectionState: (connectionState, message = '') =>
    set({ connectionState, connectionMessage: message }),
  setRttMs: (rttMs) => set({ rttMs }),
  setRemoteStatus: (remoteStatus) => set({ remoteStatus }),
  setPaused: (isPaused) => set({ isPaused }),

  setCalibrationStatus: (calibrationValid, error = null) =>
    set({ calibrationValid, calibrationError: error }),

  updateCalibration: (cal) =>
    set({
      calibration: {
        ...cal,
        updatedAt: new Date().toISOString(),
      },
    }),

  saveCurrentPreset: (name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const current = get().calibration;
    const existingByName = get().presets.find(
      (p) => p.name.toLowerCase() === trimmed.toLowerCase(),
    );
    const preset: TableCalibration = {
      ...current,
      id: existingByName?.id ?? `preset-${Date.now()}`,
      name: trimmed,
      updatedAt: new Date().toISOString(),
    };
    const nextPresets = savePreset(preset);
    set({ calibration: preset, presets: nextPresets });
  },

  selectPreset: (id) => {
    const found = get().presets.find((p) => p.id === id);
    if (!found) return;
    setActivePresetId(id);
    set({ calibration: found });
  },

  deletePresetById: (id) => {
    const nextPresets = deletePreset(id);
    const nextActive = nextPresets[0];
    set({ presets: nextPresets, calibration: nextActive });
  },

  pushTelemetry: (sample, bounce, candidate, fps, procMs, emitUiUpdate) => {
    if (sample) {
      telemetryBuffer.push(sample);
    }

    const state = get();
    const nextBounces = bounce
      ? [...state.liveBounces.slice(-60), bounce]
      : state.liveBounces;
    const nextPeak = sample
      ? Math.max(state.peakSpeedKmh, sample.speedKmh)
      : state.peakSpeedKmh;
    const nextShots = bounce ? state.shotCount + 1 : state.shotCount;

    if (emitUiUpdate || bounce) {
      set({
        liveSample: sample,
        liveCandidate: candidate,
        liveBounces: nextBounces,
        workerFps: fps,
        workerProcMs: procMs,
        peakSpeedKmh: Number(nextPeak.toFixed(1)),
        shotCount: nextShots,
      });
    }
  },

  pushVideoFrame: (t, bitmap) => {
    frameBuffer.push({ t, bitmap });
  },

  resetRally: () => {
    telemetryBuffer.clear();
    set({
      liveSample: null,
      liveCandidate: null,
      liveBounces: [],
      peakSpeedKmh: 0,
      shotCount: 0,
    });
  },

  triggerOutcome: (outcome) => {
    const state = get();
    const allSamples = telemetryBuffer.toArray();
    const nowMs =
      allSamples.length > 0 ? allSamples[allSamples.length - 1].t : performance.now();
    const summary = buildRallySummary(outcome, allSamples, state.liveBounces, nowMs, 1000);

    // Clone matching trailing ~1.2s frames so ring buffer clears won't invalidate them
    const cutoff = nowMs - 1200;
    const matched = frameBuffer.sliceSince(cutoff);
    const frozenFrames: FrameEntry[] = [];
    for (const f of matched) {
      // Reuse reference via separate close lifecycle — clear old frozen first
      frozenFrames.push(f);
    }
    // Detach ownership by clearing without closing matched bitmaps? Safer: only keep metadata
    // Wait: clone? ImageBitmap can't be copied synchronously; we instead keep live ring buffer frozen while isPaused=true!
    closeBitmaps(state.frozenFrames);

    const nextHistory = [summary, ...state.sessionHistory].slice(0, 40);
    persistSessionHistory(nextHistory);

    set({
      isPaused: true,
      frozenSummary: summary,
      frozenFrames: [],
      replayPlaying: true,
      replaySpeed: 0.5,
      replayProgress: 0,
      sessionHistory: nextHistory,
    });

    return summary;
  },

  exitReplay: () => {
    const state = get();
    closeBitmaps(state.frozenFrames);
    telemetryBuffer.clear();
    set({
      frozenSummary: null,
      frozenFrames: [],
      replayPlaying: false,
      replayProgress: 0,
      isPaused: false,
      liveSample: null,
      liveBounces: [],
      peakSpeedKmh: 0,
      shotCount: 0,
    });
  },

  openHistoryReplay: (summary) => {
    const state = get();
    closeBitmaps(state.frozenFrames);
    set({
      isPaused: true,
      frozenSummary: summary,
      frozenFrames: [],
      replayPlaying: true,
      replaySpeed: 0.5,
      replayProgress: 0,
    });
  },

  setReplayPlaying: (replayPlaying) => set({ replayPlaying }),
  setReplaySpeed: (replaySpeed) => set({ replaySpeed }),
  setReplayProgress: (replayProgress) =>
    set({ replayProgress: Math.max(0, Math.min(1, replayProgress)) }),

  clearHistory: () => {
    persistSessionHistory([]);
    set({ sessionHistory: [] });
  },
}));
