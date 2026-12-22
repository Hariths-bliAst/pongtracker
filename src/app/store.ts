import { create } from 'zustand';
import {
  clearVarEventsStore,
  loadVarEvents,
  saveVarEvents,
} from '../replay/varStore';
import {
  deletePreset,
  getActivePreset,
  loadPresets,
  savePreset,
  setActivePresetId,
} from '../storage/presets';
import type {
  PointVerdict,
  TableCalibration,
  VarEvent,
} from '../types/telemetry';

export interface AppState {
  // Calibration & presets
  calibration: TableCalibration;
  presets: TableCalibration[];
  calibrationValid: boolean;
  calibrationError: string | null;

  // Active video clip (recorded or imported)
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

  // VAR Events (persisted in IndexedDB)
  varEvents: VarEvent[];
  selectedEventId: string | null;
  hydrationDone: boolean;

  // Actions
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
  selectVarEvent: (id: string | null) => void;
  overrideEventVerdict: (id: string, verdict: PointVerdict) => void;
  deleteVarEvent: (id: string) => void;
  clearVarEvents: () => void;
}

const initialPresets = typeof window !== 'undefined' ? loadPresets() : [];
const initialCal = getActivePreset();

export const useAppStore = create<AppState>((set, get) => ({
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
    const merged = [...newEvents, ...get().varEvents].slice(0, 20);
    void saveVarEvents(merged);
    set({
      varEvents: merged,
      selectedEventId: newEvents[0]?.id ?? get().selectedEventId,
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

  deleteVarEvent: (id) => {
    const next = get().varEvents.filter((ev) => ev.id !== id);
    void saveVarEvents(next);
    const curSel = get().selectedEventId;
    set({
      varEvents: next,
      selectedEventId: curSel === id ? next[0]?.id ?? null : curSel,
    });
  },

  clearVarEvents: () => {
    void clearVarEventsStore();
    set({ varEvents: [], selectedEventId: null });
  },
}));
