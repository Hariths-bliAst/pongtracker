import { create } from 'zustand';
import {
  clearVarEventsStore,
  deleteVarEventAndVideo,
  loadVarEvents,
  saveVarEvents,
  saveVarEventWithVideo,
} from '../replay/varStore';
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
  PointVerdict,
  TableCalibration,
  VarEvent,
} from '../types/telemetry';
import { generateRoomCode } from '../webrtc/peerClient';

export interface RemoteStreamStatus {
  streaming: boolean;
  width: number;
  height: number;
  fps: number;
}

const ROOM_CODE_KEY = 'ppv3d_room_code_v1';
const HEATMAP_KEY = 'ppv3d_heatmap_bounces_v1';
const MAX_HEATMAP_BOUNCES = 300;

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
    // ignore
  }
  return generateRoomCode();
}

function persistRoomCode(code: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(ROOM_CODE_KEY, code);
    }
  } catch {
    // ignore
  }
}

function loadHeatmapBounces(): BounceEvent[] {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(HEATMAP_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.slice(-MAX_HEATMAP_BOUNCES) : [];
    }
  } catch {
    // ignore
  }
  return [];
}

function persistHeatmapBounces(bounces: BounceEvent[]): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(
        HEATMAP_KEY,
        JSON.stringify(bounces.slice(-MAX_HEATMAP_BOUNCES)),
      );
    }
  } catch {
    // ignore
  }
}

export interface AppState {
  // WebRTC pairing (phone <-> tablet)
  roomCode: string;
  connectionState: ConnectionState;
  connectionMessage: string;
  rttMs: number | null;
  remoteStatus: RemoteStreamStatus | null;
  autoVarEnabled: boolean;

  // Live CV snapshot
  liveSample: BallSample | null;
  liveCandidate: DetectionCandidate | null;
  workerFps: number;
  workerProcMs: number;
  livePeakSpeedKmh: number;
  liveShotCount: number;

  // Persisted Bounce Heatmap
  heatmapBounces: BounceEvent[];

  // Calibration & presets
  calibration: TableCalibration;
  presets: TableCalibration[];
  calibrationValid: boolean;
  calibrationError: string | null;

  // Active video clip (recorded/imported/loaded from IndexedDB)
  clipUrl: string | null;
  clipName: string;
  clipDurationSec: number;
  audioSpikesSec: number[];

  // Offline analysis status
  isAnalyzing: boolean;
  analyzeProgress: number;
  analyzeStage: string;
  analyzeError: string | null;
  solvedElevationDeg: number | null;
  activeCameraMode: 'side3d' | 'overhead';

  // VAR Events (persisted in IndexedDB with video blobs)
  varEvents: VarEvent[];
  selectedEventId: string | null;
  hydrationDone: boolean;

  // Actions
  setRoomCode: (code: string) => void;
  setConnectionState: (state: ConnectionState, message?: string) => void;
  setRttMs: (rtt: number | null) => void;
  setRemoteStatus: (status: RemoteStreamStatus | null) => void;
  setAutoVarEnabled: (enabled: boolean) => void;
  setLiveSnapshot: (patch: {
    liveSample?: BallSample | null;
    liveCandidate?: DetectionCandidate | null;
    workerFps?: number;
    workerProcMs?: number;
    livePeakSpeedKmh?: number;
    liveShotCount?: number;
  }) => void;

  addHeatmapBounce: (bounce: BounceEvent) => void;
  addHeatmapBounces: (bounces: readonly BounceEvent[]) => void;
  resetHeatmap: () => void;

  hydrateVarStore: () => Promise<void>;
  setCalibrationStatus: (valid: boolean, error?: string | null) => void;
  updateCalibration: (cal: TableCalibration) => void;
  saveCurrentPreset: (name: string) => void;
  importCalibrationPreset: (cal: TableCalibration) => void;
  selectPreset: (id: string) => void;
  deletePresetById: (id: string) => void;

  setActiveClip: (
    url: string | null,
    name?: string,
    durationSec?: number,
    audioSpikesSec?: number[],
  ) => void;
  setAnalysisState: (patch: {
    isAnalyzing?: boolean;
    analyzeProgress?: number;
    analyzeStage?: string;
    analyzeError?: string | null;
    solvedElevationDeg?: number | null;
    activeCameraMode?: 'side3d' | 'overhead';
  }) => void;

  setVarEvents: (events: VarEvent[], selectFirst?: boolean) => void;
  appendVarEvents: (events: VarEvent[]) => void;
  saveRecordedVarEvent: (event: VarEvent, videoBlob?: Blob | null) => Promise<void>;
  selectVarEvent: (id: string | null) => void;
  overrideEventVerdict: (id: string, verdict: PointVerdict) => void;
  deleteVarEvent: (id: string) => Promise<void>;
  clearVarEvents: () => Promise<void>;
}

const initialPresets = typeof window !== 'undefined' ? loadPresets() : [];
const initialCal = getActivePreset();

export const useAppStore = create<AppState>((set, get) => ({
  roomCode: loadInitialRoomCode(),
  connectionState: 'idle',
  connectionMessage: '',
  rttMs: null,
  remoteStatus: null,
  autoVarEnabled: true,

  liveSample: null,
  liveCandidate: null,
  workerFps: 0,
  workerProcMs: 0,
  livePeakSpeedKmh: 0,
  liveShotCount: 0,

  heatmapBounces: typeof window !== 'undefined' ? loadHeatmapBounces() : [],

  calibration: initialCal,
  presets: initialPresets.length > 0 ? initialPresets : [initialCal],
  calibrationValid: true,
  calibrationError: null,

  clipUrl: null,
  clipName: '',
  clipDurationSec: 0,
  audioSpikesSec: [],

  isAnalyzing: false,
  analyzeProgress: 0,
  analyzeStage: '',
  analyzeError: null,
  solvedElevationDeg: null,
  activeCameraMode: 'overhead',

  varEvents: [],
  selectedEventId: null,
  hydrationDone: false,

  setRoomCode: (code) => {
    persistRoomCode(code);
    set({ roomCode: code });
  },
  setConnectionState: (connectionState, message = '') =>
    set({ connectionState, connectionMessage: message }),
  setRttMs: (rttMs) => set({ rttMs }),
  setRemoteStatus: (remoteStatus) => set({ remoteStatus }),
  setAutoVarEnabled: (autoVarEnabled) => set({ autoVarEnabled }),
  setLiveSnapshot: (patch) => set(patch),

  addHeatmapBounce: (bounce) => {
    const next = [...get().heatmapBounces, bounce].slice(-MAX_HEATMAP_BOUNCES);
    persistHeatmapBounces(next);
    set({ heatmapBounces: next });
  },
  addHeatmapBounces: (bounces) => {
    if (bounces.length === 0) return;
    const next = [...get().heatmapBounces, ...bounces].slice(-MAX_HEATMAP_BOUNCES);
    persistHeatmapBounces(next);
    set({ heatmapBounces: next });
  },
  resetHeatmap: () => {
    persistHeatmapBounces([]);
    set({ heatmapBounces: [] });
  },

  hydrateVarStore: async () => {
    const events = await loadVarEvents();
    if (events.length > 0) {
      set({
        varEvents: events,
        selectedEventId: get().selectedEventId ?? events[0].id,
        hydrationDone: true,
      });
    } else {
      set({ hydrationDone: true });
    }
  },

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

  importCalibrationPreset: (cal) => {
    const nextPresets = savePreset(cal);
    set({ calibration: cal, presets: nextPresets });
  },

  selectPreset: (id) => {
    const found = get().presets.find((p) => p.id === id);
    if (!found) return;
    setActivePresetId(id);
    set({ calibration: found });
  },

  deletePresetById: (id) => {
    const nextPresets = deletePreset(id);
    set({ presets: nextPresets, calibration: nextPresets[0] });
  },

  setActiveClip: (url, name = '', durationSec = 0, audioSpikesSec = []) => {
    set({
      clipUrl: url,
      clipName: name,
      clipDurationSec: durationSec,
      audioSpikesSec,
      analyzeError: null,
    });
  },

  setAnalysisState: (patch) => set(patch),

  setVarEvents: (events, selectFirst = true) => {
    void saveVarEvents(events);
    set({
      varEvents: events,
      selectedEventId: selectFirst ? events[0]?.id ?? null : get().selectedEventId,
    });
  },

  appendVarEvents: (newEvents) => {
    const merged = [...newEvents, ...get().varEvents].slice(0, 25);
    void saveVarEvents(merged);
    set({
      varEvents: merged,
      selectedEventId: newEvents[0]?.id ?? get().selectedEventId,
    });
  },

  saveRecordedVarEvent: async (event, videoBlob) => {
    const stamped: VarEvent = {
      ...event,
      hasVideoBlob: Boolean(videoBlob),
    };
    await saveVarEventWithVideo(stamped, videoBlob);
    const next = [stamped, ...get().varEvents.filter((e) => e.id !== stamped.id)].slice(0, 25);
    set({
      varEvents: next,
      selectedEventId: stamped.id,
    });
  },

  selectVarEvent: (id) => set({ selectedEventId: id }),

  overrideEventVerdict: (id, verdict) => {
    const next = get().varEvents.map((ev) =>
      ev.id === id ? { ...ev, manualOverride: verdict } : ev,
    );
    void saveVarEvents(next);
    set({ varEvents: next });
  },

  deleteVarEvent: async (id) => {
    await deleteVarEventAndVideo(id);
    const next = get().varEvents.filter((ev) => ev.id !== id);
    const curSel = get().selectedEventId;
    set({
      varEvents: next,
      selectedEventId: curSel === id ? next[0]?.id ?? null : curSel,
    });
  },

  clearVarEvents: async () => {
    await clearVarEventsStore();
    set({ varEvents: [], selectedEventId: null });
  },
}));
