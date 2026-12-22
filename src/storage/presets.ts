import { expandQuadToRoi } from '../cv/roiMask';
import type { Point2D, TableCalibration } from '../types/telemetry';

const PRESETS_KEY = 'ppv3d_calibration_presets_v1';
const ACTIVE_ID_KEY = 'ppv3d_active_preset_id_v1';

const DEFAULT_CORNERS: [Point2D, Point2D, Point2D, Point2D] = [
  { x: 0.16, y: 0.22 },
  { x: 0.84, y: 0.22 },
  { x: 0.90, y: 0.80 },
  { x: 0.10, y: 0.80 },
];

export const DEFAULT_CALIBRATION: TableCalibration = {
  id: 'default-overhead',
  name: 'Default Overhead',
  corners: DEFAULT_CORNERS,
  roiPolygon: expandQuadToRoi(DEFAULT_CORNERS, 0.08),
  ballColor: 'white',
  threshold: 35,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function hasStorage(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
  } catch {
    return false;
  }
}

export function loadPresets(): TableCalibration[] {
  if (!hasStorage()) return [DEFAULT_CALIBRATION];
  try {
    const raw = window.localStorage.getItem(PRESETS_KEY);
    if (!raw) return [DEFAULT_CALIBRATION];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return [DEFAULT_CALIBRATION];
    const valid = parsed.filter(
      (item): item is TableCalibration =>
        item &&
        typeof item.id === 'string' &&
        typeof item.name === 'string' &&
        Array.isArray(item.corners) &&
        item.corners.length === 4,
    );
    return valid.length > 0 ? valid : [DEFAULT_CALIBRATION];
  } catch {
    return [DEFAULT_CALIBRATION];
  }
}

export function savePresetsList(presets: TableCalibration[]): void {
  if (!hasStorage()) return;
  try {
    window.localStorage.setItem(PRESETS_KEY, JSON.stringify(presets));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

export function savePreset(preset: TableCalibration): TableCalibration[] {
  const existing = loadPresets();
  const stamped: TableCalibration = {
    ...preset,
    updatedAt: new Date().toISOString(),
  };
  const idx = existing.findIndex((p) => p.id === stamped.id);
  const next =
    idx >= 0
      ? existing.map((p, i) => (i === idx ? stamped : p))
      : [...existing, stamped];
  savePresetsList(next);
  setActivePresetId(stamped.id);
  return next;
}

export function deletePreset(id: string): TableCalibration[] {
  const existing = loadPresets();
  const next = existing.filter((p) => p.id !== id);
  const finalList = next.length > 0 ? next : [DEFAULT_CALIBRATION];
  savePresetsList(finalList);
  if (getActivePresetId() === id) {
    setActivePresetId(finalList[0].id);
  }
  return finalList;
}

export function getActivePresetId(): string | null {
  if (!hasStorage()) return null;
  try {
    return window.localStorage.getItem(ACTIVE_ID_KEY);
  } catch {
    return null;
  }
}

export function setActivePresetId(id: string): void {
  if (!hasStorage()) return;
  try {
    window.localStorage.setItem(ACTIVE_ID_KEY, id);
  } catch {
    // Ignore
  }
}

export function getActivePreset(): TableCalibration {
  const presets = loadPresets();
  const activeId = getActivePresetId();
  return presets.find((p) => p.id === activeId) ?? presets[0] ?? DEFAULT_CALIBRATION;
}

export function exportPresetJSON(preset: TableCalibration): void {
  const blob = new Blob([JSON.stringify(preset, null, 2)], {
    type: 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ppv3d-calibration-${preset.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function parsePresetJSON(raw: string): TableCalibration | null {
  try {
    const parsed = JSON.parse(raw) as Partial<TableCalibration>;
    if (
      !parsed ||
      typeof parsed.name !== 'string' ||
      !Array.isArray(parsed.corners) ||
      parsed.corners.length !== 4
    ) {
      return null;
    }
    return {
      id: parsed.id || `imported-${Date.now()}`,
      name: parsed.name,
      corners: parsed.corners as TableCalibration['corners'],
      roiPolygon: Array.isArray(parsed.roiPolygon) && parsed.roiPolygon.length >= 3
        ? parsed.roiPolygon
        : expandQuadToRoi(parsed.corners as TableCalibration['corners'], 0.08),
      ballColor: parsed.ballColor === 'orange' ? 'orange' : 'white',
      threshold: typeof parsed.threshold === 'number' ? parsed.threshold : 30,
      netTop: parsed.netTop,
      cameraMode: parsed.cameraMode,
      useOnnxDetector: Boolean(parsed.useOnnxDetector),
      updatedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}
