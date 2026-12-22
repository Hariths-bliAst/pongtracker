import {
  type ChangeEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  Crosshair,
  Download,
  Film,
  Play,
  Save,
  Sliders,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  Video,
  XCircle,
} from 'lucide-react';
import { useAppStore } from '../app/store';
import { extractAndAnalyzeClip } from '../capture/frameExtractor';
import { projectTable3D, solveCameraPose3D } from '../cv/camera3d';
import { validateCorners } from '../cv/homography';
import { expandQuadToRoi } from '../cv/roiMask';
import { HeatmapCanvas } from '../scene/HeatmapCanvas';
import {
  CENTER_Y_CM,
  NET_HEIGHT_CM,
  NET_X_CM,
  TABLE_LENGTH_CM,
  TABLE_WIDTH_CM,
} from '../scene/tableGeometry';
import { VarViewer } from '../scene/VarViewer';
import { exportVarEventsCSV, exportVarEventsJSON } from '../storage/exporter';
import { exportPresetJSON, parsePresetJSON } from '../storage/presets';
import {
  type DemoRalliesFixture,
  formatVerdictLabel,
  type Point2D,
} from '../types/telemetry';

const CORNER_LABELS = ['TL', 'TR', 'BR', 'BL'];
const CORNER_PROMPTS = [
  'Step 1/4: Tap FAR-LEFT corner (TL)',
  'Step 2/4: Tap FAR-RIGHT corner (TR)',
  'Step 3/4: Tap NEAR-RIGHT corner (BR)',
  'Step 4/4: Tap NEAR-LEFT corner (BL)',
];

export function ReplayDashboard() {
  const {
    calibration,
    presets,
    calibrationValid,
    calibrationError,
    setCalibrationStatus,
    updateCalibration,
    saveCurrentPreset,
    importCalibrationPreset,
    selectPreset,
    deletePresetById,
    clipUrl,
    clipName,
    audioSpikesSec,
    setActiveClip,
    isAnalyzing,
    analyzeProgress,
    analyzeStage,
    analyzeError,
    solvedElevationDeg,
    activeCameraMode,
    setAnalysisState,
    varEvents,
    selectedEventId,
    hydrateVarStore,
    setVarEvents,
    appendVarEvents,
    selectVarEvent,
    overrideEventVerdict,
    clearVarEvents,
  } = useAppStore();

  const [editMode, setEditMode] = useState<'none' | 'corners' | 'roi'>('none');
  const [tapStep, setTapStep] = useState<number | null>(null);
  const [tapDraft, setTapDraft] = useState<Point2D[]>([]);
  const [showRoiMask, setShowRoiMask] = useState(true);
  const [presetNameInput, setPresetNameInput] = useState('');
  const [dragTarget, setDragTarget] = useState<{ kind: 'corner' | 'roi' | 'net'; idx: number } | null>(null);

  const calContainerRef = useRef<HTMLDivElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const presetInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Hydrate IndexedDB on mount
  useEffect(() => {
    void hydrateVarStore();
  }, [hydrateVarStore]);

  // Validate calibration corners live
  useEffect(() => {
    const check = validateCorners(calibration.corners);
    setCalibrationStatus(check.valid, check.reason ?? null);
  }, [calibration.corners, setCalibrationStatus]);

  const livePose3D = useMemo(() => {
    try {
      return solveCameraPose3D(calibration.corners, calibration.netTop);
    } catch {
      return null;
    }
  }, [calibration.corners, calibration.netTop]);

  const netWireframe = useMemo(() => {
    if (!livePose3D) return null;
    return {
      baseFar: projectTable3D(livePose3D, { x: NET_X_CM, y: 0, z: 0 }),
      topFar: projectTable3D(livePose3D, { x: NET_X_CM, y: 0, z: NET_HEIGHT_CM }),
      topNear: projectTable3D(livePose3D, { x: NET_X_CM, y: TABLE_WIDTH_CM, z: NET_HEIGHT_CM }),
      baseNear: projectTable3D(livePose3D, { x: NET_X_CM, y: TABLE_WIDTH_CM, z: 0 }),
      topCenter:
        calibration.netTop ??
        projectTable3D(livePose3D, { x: NET_X_CM, y: CENTER_Y_CM, z: NET_HEIGHT_CM }),
      centerLeft: projectTable3D(livePose3D, { x: 0, y: CENTER_Y_CM, z: 0 }),
      centerRight: projectTable3D(livePose3D, { x: TABLE_LENGTH_CM, y: CENTER_Y_CM, z: 0 }),
    };
  }, [livePose3D, calibration.netTop]);

  const getNormalizedPoint = useCallback((e: { clientX: number; clientY: number }): Point2D | null => {
    const rect = calContainerRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
  }, []);

  const handleContainerPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pt = getNormalizedPoint(e);
    if (!pt) return;
    if (tapStep !== null) {
      e.preventDefault();
      const nextDraft = [...tapDraft.slice(0, tapStep), pt];
      if (nextDraft.length >= 4) {
        const quad = nextDraft.slice(0, 4) as [Point2D, Point2D, Point2D, Point2D];
        updateCalibration({
          ...calibration,
          corners: quad,
          roiPolygon: expandQuadToRoi(quad, 0.08),
          netTop: undefined,
        });
        setTapStep(null);
        setTapDraft([]);
        setEditMode('corners');
      } else {
        setTapDraft(nextDraft);
        setTapStep(nextDraft.length);
      }
      return;
    }
    if (editMode === 'roi' && (e.target === e.currentTarget || (e.target as Element).tagName === 'svg')) {
      updateCalibration({
        ...calibration,
        roiPolygon: [...calibration.roiPolygon, pt],
      });
    }
  };

  const handleHandlePointerDown = (
    kind: 'corner' | 'roi' | 'net',
    idx: number,
    e: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragTarget({ kind, idx });
  };

  const handleHandlePointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!dragTarget) return;
    e.stopPropagation();
    const pt = getNormalizedPoint(e);
    if (!pt) return;
    if (dragTarget.kind === 'corner') {
      const next = [...calibration.corners] as [Point2D, Point2D, Point2D, Point2D];
      next[dragTarget.idx] = pt;
      updateCalibration({ ...calibration, corners: next });
    } else if (dragTarget.kind === 'net') {
      updateCalibration({ ...calibration, netTop: pt });
    } else {
      const nextRoi = [...calibration.roiPolygon];
      nextRoi[dragTarget.idx] = pt;
      updateCalibration({ ...calibration, roiPolygon: nextRoi });
    }
  };

  const handleHandlePointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragTarget(null);
  };

  const handleImportVideo = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    setActiveClip(url, file.name, 0, []);
    setEditMode('corners');
  };

  const handleImportPreset = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const parsed = parsePresetJSON(text);
    if (parsed) importCalibrationPreset(parsed);
  };

  const handleLoadDemoRallies = async () => {
    try {
      const res = await fetch(`${import.meta.env.BASE_URL}demo-rallies.json`);
      if (!res.ok) return;
      const data = (await res.json()) as DemoRalliesFixture;
      if (Array.isArray(data.rallies) && data.rallies.length > 0) {
        setVarEvents(data.rallies, true);
      }
    } catch {
      // ignore
    }
  };

  const handleAnalyze = async () => {
    if (!clipUrl || !calibrationValid) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    setAnalysisState({
      isAnalyzing: true,
      analyzeProgress: 2,
      analyzeStage: 'Preparing offline worker...',
      analyzeError: null,
    });

    try {
      const result = await extractAndAnalyzeClip(
        clipUrl,
        calibration,
        audioSpikesSec,
        25,
        (p) => {
          setAnalysisState({
            analyzeProgress: p.percent,
            analyzeStage: p.stage,
          });
        },
        ac.signal,
      );

      setAnalysisState({
        isAnalyzing: false,
        analyzeProgress: 100,
        analyzeStage: `Analyzed ${result.processedFrames} frames → ${result.events.length} VAR event(s)`,
        solvedElevationDeg: result.elevationDeg,
        activeCameraMode: result.activeCameraMode,
      });

      if (result.events.length > 0) {
        appendVarEvents(result.events);
      } else {
        setAnalysisState({
          analyzeError:
            'No rally trajectories confirmed. Try adjusting 4-Corners, Ball Color, or lowering Threshold.',
        });
      }
    } catch (err) {
      setAnalysisState({
        isAnalyzing: false,
        analyzeError: err instanceof Error ? err.message : 'Analysis failed.',
      });
    }
  };

  const selectedEvent = varEvents.find((e) => e.id === selectedEventId) ?? varEvents[0] ?? null;
  const allBounces = useMemo(
    () => varEvents.flatMap((ev) => ev.bounces),
    [varEvents],
  );

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      <input
        ref={videoInputRef}
        type="file"
        accept="video/*"
        className="hidden"
        onChange={handleImportVideo}
      />
      <input
        ref={presetInputRef}
        type="file"
        accept="application/json"
        className="hidden"
        onChange={(e) => void handleImportPreset(e)}
      />

      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/90 backdrop-blur px-3 sm:px-5 h-14 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <Link
            to="/"
            className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:border-slate-600 text-slate-300"
          >
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <Activity className="w-4 h-4 text-cyan-400 shrink-0" />
          <span className="text-sm font-bold tracking-tight truncate">
            Offline VAR & Replay Lab
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={() => videoInputRef.current?.click()}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 hover:border-cyan-400 text-xs font-semibold text-slate-200 inline-flex items-center gap-1.5"
          >
            <Upload className="w-3.5 h-3.5 text-cyan-400" />
            <span className="hidden sm:inline">Import Video</span>
          </button>
          <Link
            to="/record"
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 hover:border-cyan-400 text-xs font-semibold text-slate-200 inline-flex items-center gap-1.5"
          >
            <Video className="w-3.5 h-3.5 text-rose-400" />
            <span className="hidden sm:inline">Record</span>
          </Link>
          <button
            onClick={() => void handleLoadDemoRallies()}
            className="px-2.5 py-1.5 rounded-lg bg-violet-500/20 border border-violet-400/50 text-violet-200 text-xs font-semibold inline-flex items-center gap-1"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Load Demos</span>
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-[1600px] w-full mx-auto p-3 sm:p-5 flex flex-col gap-5">
        {/* Horizontal VAR Event History Strip */}
        <section className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5 text-cyan-400" />
              VAR Event Timeline ({varEvents.length})
            </h2>
            <div className="flex items-center gap-1.5">
              <button
                disabled={varEvents.length === 0}
                onClick={() => exportVarEventsJSON(varEvents, calibration)}
                className="px-2 py-1 rounded bg-slate-900 border border-slate-700 text-[10px] font-semibold text-cyan-300 inline-flex items-center gap-1 disabled:opacity-40"
              >
                <Download className="w-3 h-3" />
                JSON
              </button>
              <button
                disabled={varEvents.length === 0}
                onClick={() => exportVarEventsCSV(varEvents)}
                className="px-2 py-1 rounded bg-slate-900 border border-slate-700 text-[10px] font-semibold text-emerald-300 inline-flex items-center gap-1 disabled:opacity-40"
              >
                <Download className="w-3 h-3" />
                CSV
              </button>
              {varEvents.length > 0 && (
                <button
                  onClick={clearVarEvents}
                  className="p-1 rounded text-slate-500 hover:text-rose-400"
                  title="Clear all VAR events"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {varEvents.length === 0 ? (
            <div className="p-4 rounded-xl border border-dashed border-slate-800 bg-slate-900/30 text-xs text-slate-400 flex flex-wrap items-center justify-between gap-2">
              <span>No VAR events analyzed yet. Import a video, record a clip, or load the 4 demo rallies.</span>
              <button
                onClick={() => void handleLoadDemoRallies()}
                className="px-3 py-1 rounded-lg bg-cyan-400 text-slate-950 font-bold text-xs"
              >
                Load 4 Demo Rallies
              </button>
            </div>
          ) : (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {varEvents.map((ev) => {
                const eff = ev.manualOverride ?? ev.verdict;
                const isWinner = eff === 'MISSED_RETURN';
                const isSel = selectedEvent?.id === ev.id;
                const dur = Math.max(0.1, ev.clipEndSec - ev.clipStartSec).toFixed(1);
                return (
                  <button
                    key={ev.id}
                    onClick={() => selectVarEvent(ev.id)}
                    className={`shrink-0 text-left px-3 py-2 rounded-xl border transition min-w-[185px] ${
                      isSel
                        ? 'bg-slate-800 border-cyan-400 shadow-lg shadow-cyan-500/10'
                        : 'bg-slate-900/70 border-slate-800 hover:border-slate-600'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-mono-tabular text-slate-400">
                        PT {ev.pointNumber}
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-[9px] font-bold uppercase">
                        {ev.hitConfirmed ? (
                          <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                        ) : (
                          <XCircle className="w-3 h-3 text-amber-400" />
                        )}
                        {ev.hitConfirmed ? 'HIT' : 'NO HIT'}
                      </span>
                    </div>
                    <div className={`text-xs font-black mt-0.5 ${isWinner ? 'text-emerald-300' : 'text-rose-300'}`}>
                      {formatVerdictLabel(eff)}
                      {ev.distanceOutCm > 0 ? ` (+${ev.distanceOutCm}cm)` : ''}
                    </div>
                    <div className="text-[10px] font-mono-tabular text-slate-400 mt-0.5">
                      {ev.peakSpeedKmh} km/h • {dur}s clip
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Active VAR Viewer */}
        {selectedEvent && (
          <VarViewer
            event={selectedEvent}
            videoUrl={clipUrl}
            onOverrideVerdict={(v) => overrideEventVerdict(selectedEvent.id, v)}
          />
        )}

        {/* Offline Clip Calibration + Analysis + Heatmap Grid */}
        <section className="grid grid-cols-1 xl:grid-cols-12 gap-4">
          {/* Calibration & Analysis Runner */}
          <div className="xl:col-span-8 rounded-2xl border border-slate-800 bg-slate-900/50 overflow-hidden flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 border-b border-slate-800 bg-slate-900/80">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                <Video className="w-3.5 h-3.5 text-cyan-400" />
                <span>{clipName || 'Video Calibration & Analysis'}</span>
                {calibrationValid && solvedElevationDeg !== null && (
                  <span className="text-[10px] font-mono-tabular px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-300">
                    {activeCameraMode === 'side3d' ? 'Side-View 3D' : 'Overhead'} • {Math.round(solvedElevationDeg)}°
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  onClick={() => {
                    if (tapStep !== null) {
                      setTapStep(null);
                      setTapDraft([]);
                    } else {
                      setEditMode('none');
                      setTapDraft([]);
                      setTapStep(0);
                    }
                  }}
                  className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold flex items-center gap-1 ${
                    tapStep !== null
                      ? 'bg-amber-400 text-slate-950 border-amber-300'
                      : 'bg-cyan-400/20 border-cyan-400/60 text-cyan-200'
                  }`}
                >
                  <Crosshair className="w-3 h-3" />
                  {tapStep !== null ? `Cancel (${tapStep + 1}/4)` : 'Tap 4 Corners'}
                </button>
                <button
                  onClick={() => {
                    setTapStep(null);
                    setTapDraft([]);
                    setEditMode(editMode === 'corners' ? 'none' : 'corners');
                  }}
                  className={`px-2 py-1 rounded-lg border text-[11px] font-semibold ${
                    editMode === 'corners'
                      ? 'bg-cyan-500/20 border-cyan-400 text-cyan-300'
                      : 'bg-slate-950 border-slate-700 text-slate-300'
                  }`}
                >
                  Edit
                </button>
                <button
                  onClick={() => {
                    setTapStep(null);
                    setTapDraft([]);
                    setEditMode(editMode === 'roi' ? 'none' : 'roi');
                  }}
                  className={`px-2 py-1 rounded-lg border text-[11px] font-semibold ${
                    editMode === 'roi'
                      ? 'bg-emerald-500/20 border-emerald-400 text-emerald-300'
                      : 'bg-slate-950 border-slate-700 text-slate-300'
                  }`}
                >
                  ROI
                </button>
                <button
                  onClick={() =>
                    updateCalibration({
                      ...calibration,
                      roiPolygon: expandQuadToRoi(calibration.corners, 0.08),
                    })
                  }
                  className="px-2 py-1 rounded-lg border border-slate-700 bg-slate-950 text-[10px] text-slate-300"
                >
                  Auto-ROI
                </button>
                <button
                  onClick={() => setShowRoiMask((v) => !v)}
                  className="px-2 py-1 rounded-lg border border-slate-700 bg-slate-950 text-[10px] text-slate-300"
                >
                  {showRoiMask ? 'Hide Mask' : 'Show Mask'}
                </button>
              </div>
            </div>

            <div
              ref={calContainerRef}
              onPointerDown={handleContainerPointerDown}
              className={`relative aspect-video w-full bg-slate-950 overflow-hidden select-none ${
                tapStep !== null || editMode === 'roi' ? 'cursor-crosshair touch-none' : ''
              }`}
            >
              {clipUrl ? (
                <video
                  src={clipUrl}
                  muted
                  playsInline
                  controls={editMode === 'none' && tapStep === null}
                  className="w-full h-full object-contain"
                />
              ) : (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
                  <Upload className="w-8 h-8 text-slate-600" />
                  <div className="text-sm font-semibold text-slate-300">
                    Import or Record a Table Tennis Clip
                  </div>
                  <p className="text-xs text-slate-500 max-w-sm">
                    Calibrate the 4 table corners once, then run offline analysis for hybrid
                    static-ball anchoring, bat-contact HIT/NO-HIT detection, and causal VAR slicing.
                  </p>
                  <div className="flex gap-2">
                    <button
                      onClick={() => videoInputRef.current?.click()}
                      className="px-3.5 py-2 rounded-xl bg-cyan-400 text-slate-950 font-bold text-xs inline-flex items-center gap-1.5"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      Choose Video (.mp4/.webm)
                    </button>
                    <Link
                      to="/record"
                      className="px-3.5 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-200 font-semibold text-xs inline-flex items-center gap-1.5"
                    >
                      <Video className="w-3.5 h-3.5 text-rose-400" />
                      Record New
                    </Link>
                  </div>
                </div>
              )}

              {/* Tap Wizard Banner */}
              {tapStep !== null && (
                <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3.5 py-2 rounded-xl bg-amber-400 text-slate-950 shadow-xl font-bold text-xs whitespace-nowrap">
                  <Crosshair className="w-4 h-4" />
                  <span>{CORNER_PROMPTS[tapStep]}</span>
                  {tapStep > 0 && (
                    <button
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        const prev = tapDraft.slice(0, -1);
                        setTapDraft(prev);
                        setTapStep(prev.length);
                      }}
                      className="ml-1 px-1.5 py-0.5 rounded bg-slate-950/15 inline-flex items-center gap-0.5 text-[10px]"
                    >
                      <Undo2 className="w-3 h-3" />
                      Undo
                    </button>
                  )}
                </div>
              )}

              {/* Calibration Wireframe SVG */}
              <svg
                viewBox="0 0 1 1"
                preserveAspectRatio="none"
                className="absolute inset-0 w-full h-full pointer-events-none"
              >
                {showRoiMask && calibration.roiPolygon.length >= 3 && (
                  <polygon
                    points={calibration.roiPolygon.map((p) => `${p.x},${p.y}`).join(' ')}
                    fill="rgba(16, 185, 129, 0.08)"
                    stroke="rgba(16, 185, 129, 0.65)"
                    strokeWidth="0.0028"
                    strokeDasharray="0.012 0.008"
                  />
                )}
                <polygon
                  points={calibration.corners.map((p) => `${p.x},${p.y}`).join(' ')}
                  fill="rgba(34, 211, 238, 0.05)"
                  stroke={calibrationValid ? 'rgba(34, 211, 238, 0.9)' : 'rgba(244, 63, 94, 0.95)'}
                  strokeWidth="0.003"
                />
                {netWireframe && (
                  <g>
                    <line
                      x1={netWireframe.centerLeft.x}
                      y1={netWireframe.centerLeft.y}
                      x2={netWireframe.centerRight.x}
                      y2={netWireframe.centerRight.y}
                      stroke="rgba(248, 250, 252, 0.5)"
                      strokeWidth="0.002"
                      strokeDasharray="0.01 0.008"
                    />
                    <polygon
                      points={`${netWireframe.baseFar.x},${netWireframe.baseFar.y} ${netWireframe.topFar.x},${netWireframe.topFar.y} ${netWireframe.topNear.x},${netWireframe.topNear.y} ${netWireframe.baseNear.x},${netWireframe.baseNear.y}`}
                      fill="rgba(251, 191, 36, 0.12)"
                      stroke="rgba(251, 191, 36, 0.9)"
                      strokeWidth="0.0028"
                    />
                  </g>
                )}
              </svg>

              {/* Touch Handles */}
              {editMode === 'corners' && tapStep === null && (
                <>
                  {calibration.corners.map((pt, i) => (
                    <button
                      key={`c-${i}`}
                      type="button"
                      onPointerDown={(e) => handleHandlePointerDown('corner', i, e)}
                      onPointerMove={handleHandlePointerMove}
                      onPointerUp={handleHandlePointerUp}
                      onPointerCancel={handleHandlePointerUp}
                      style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 z-20 w-10 h-10 flex items-center justify-center touch-none cursor-grab active:cursor-grabbing"
                    >
                      <span className="w-5 h-5 rounded-full bg-cyan-400/30 border-2 border-cyan-300 flex items-center justify-center">
                        <span className="w-1.5 h-1.5 rounded-full bg-white" />
                      </span>
                      <span className="absolute -top-4 px-1 rounded bg-slate-950/90 border border-cyan-500/50 text-[9px] font-mono-tabular font-bold text-cyan-200 pointer-events-none">
                        {CORNER_LABELS[i]}
                      </span>
                    </button>
                  ))}
                  {netWireframe && (
                    <button
                      type="button"
                      onPointerDown={(e) => handleHandlePointerDown('net', 0, e)}
                      onPointerMove={handleHandlePointerMove}
                      onPointerUp={handleHandlePointerUp}
                      onPointerCancel={handleHandlePointerUp}
                      style={{
                        left: `${netWireframe.topCenter.x * 100}%`,
                        top: `${netWireframe.topCenter.y * 100}%`,
                      }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 z-20 w-10 h-10 flex items-center justify-center touch-none cursor-grab active:cursor-grabbing"
                    >
                      <span className="w-4 h-4 rotate-45 bg-amber-400/40 border-2 border-amber-300" />
                      <span className="absolute -top-4 px-1 rounded bg-slate-950/90 border border-amber-400/60 text-[9px] font-mono-tabular font-bold text-amber-300 pointer-events-none">
                        NET
                      </span>
                    </button>
                  )}
                </>
              )}

              {editMode === 'roi' &&
                tapStep === null &&
                calibration.roiPolygon.map((pt, i) => (
                  <button
                    key={`r-${i}`}
                    type="button"
                    onPointerDown={(e) => handleHandlePointerDown('roi', i, e)}
                    onPointerMove={handleHandlePointerMove}
                    onPointerUp={handleHandlePointerUp}
                    onPointerCancel={handleHandlePointerUp}
                    style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                    className="absolute -translate-x-1/2 -translate-y-1/2 z-20 w-9 h-9 flex items-center justify-center touch-none cursor-grab"
                  >
                    <span className="w-4 h-4 rounded-full bg-emerald-400 border-2 border-slate-950" />
                  </button>
                ))}
            </div>

            {/* Calibration Footer + Offline Analyze Trigger */}
            <div className="p-3 border-t border-slate-800 bg-slate-900/80 space-y-2.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex items-center gap-1.5">
                  <Sliders className="w-3.5 h-3.5 text-slate-400" />
                  <button
                    onClick={() => updateCalibration({ ...calibration, ballColor: 'white' })}
                    className={`px-2 py-1 rounded text-[11px] font-semibold border ${
                      calibration.ballColor === 'white'
                        ? 'bg-white text-slate-950 border-white'
                        : 'bg-slate-950 text-slate-400 border-slate-700'
                    }`}
                  >
                    White
                  </button>
                  <button
                    onClick={() => updateCalibration({ ...calibration, ballColor: 'orange' })}
                    className={`px-2 py-1 rounded text-[11px] font-semibold border ${
                      calibration.ballColor === 'orange'
                        ? 'bg-orange-400 text-slate-950 border-orange-300'
                        : 'bg-slate-950 text-slate-400 border-slate-700'
                    }`}
                  >
                    Orange
                  </button>
                </div>

                <label className="flex items-center gap-1.5 text-[11px] text-slate-300">
                  <span>Thresh</span>
                  <input
                    type="range"
                    min={12}
                    max={80}
                    value={calibration.threshold}
                    onChange={(e) =>
                      updateCalibration({ ...calibration, threshold: Number(e.target.value) })
                    }
                    className="w-20 accent-cyan-400"
                  />
                  <span className="font-mono-tabular w-5">{calibration.threshold}</span>
                </label>

                <div className="flex items-center gap-1 ml-auto flex-wrap">
                  <select
                    value={calibration.id}
                    onChange={(e) => selectPreset(e.target.value)}
                    className="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-[11px] text-slate-200"
                  >
                    {presets.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={presetNameInput}
                    onChange={(e) => setPresetNameInput(e.target.value)}
                    placeholder="Preset"
                    className="w-20 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-[11px] text-slate-200"
                  />
                  <button
                    onClick={() => {
                      saveCurrentPreset(presetNameInput.trim() || calibration.name);
                      setPresetNameInput('');
                    }}
                    className="p-1.5 rounded-lg bg-cyan-500/20 border border-cyan-500/40 text-cyan-300"
                    title="Save preset"
                  >
                    <Save className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => exportPresetJSON(calibration)}
                    className="p-1.5 rounded-lg bg-slate-950 border border-slate-700 text-slate-300"
                    title="Export calibration JSON"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => presetInputRef.current?.click()}
                    className="p-1.5 rounded-lg bg-slate-950 border border-slate-700 text-slate-300"
                    title="Import calibration JSON"
                  >
                    <Upload className="w-3.5 h-3.5" />
                  </button>
                  {presets.length > 1 && (
                    <button
                      onClick={() => deletePresetById(calibration.id)}
                      className="p-1.5 rounded-lg bg-slate-950 border border-slate-700 text-rose-400"
                      title="Delete preset"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Analyze Button + Progress Bar */}
              <div className="flex flex-wrap items-center gap-3">
                <button
                  disabled={!clipUrl || !calibrationValid || isAnalyzing}
                  onClick={() => void handleAnalyze()}
                  className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-slate-950 font-black text-xs inline-flex items-center gap-1.5 shadow-lg shadow-emerald-500/20"
                >
                  <Play className="w-3.5 h-3.5 fill-slate-950" />
                  {isAnalyzing ? 'Analyzing...' : 'Analyze Clip (Offline VAR)'}
                </button>
                {isAnalyzing && (
                  <button
                    onClick={() => abortRef.current?.abort()}
                    className="px-2.5 py-1.5 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-300 text-xs font-semibold"
                  >
                    Cancel
                  </button>
                )}
                {analyzeStage && (
                  <div className="flex-1 min-w-[180px] space-y-1">
                    <div className="text-[10px] font-mono-tabular text-slate-300">
                      {analyzeStage} ({analyzeProgress}%)
                    </div>
                    <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-cyan-400 transition-all"
                        style={{ width: `${analyzeProgress}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {(!calibrationValid || analyzeError) && (
                <div className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-2.5 py-1.5">
                  {analyzeError ?? calibrationError}
                </div>
              )}
            </div>
          </div>

          {/* Right Sidebar: Top-Down Bounce Heatmap & Quick Stats */}
          <aside className="xl:col-span-4 flex flex-col gap-4">
            <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                  Session Bounce Heatmap
                </h3>
                <span className="text-[10px] font-mono-tabular text-slate-500">274×152.5 cm</span>
              </div>
              <HeatmapCanvas bounces={allBounces} />
            </div>

            <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-2 text-xs">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                ML Dataset Helper
              </h3>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Pause any analyzed clip inside the VAR Viewer above and tap{' '}
                <strong className="text-cyan-300">Save Frame</strong> to export clean PNG frames
                for labeling <code className="text-slate-200">ball</code> &amp;{' '}
                <code className="text-slate-200">bat</code> in CVAT / Roboflow / Label Studio.
              </p>
              <div className="text-[10px] text-slate-500 font-mono-tabular">
                ONNX Hook: {calibration.useOnnxDetector ? 'Enabled' : 'Classical Fallback Active'}
              </div>
            </div>
          </aside>
        </section>
      </main>
    </div>
  );
}
