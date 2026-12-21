import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import QRCode from 'qrcode';
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  Crosshair,
  Download,
  Flag,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  QrCode,
  RefreshCw,
  RotateCcw,
  Save,
  Sliders,
  Sparkles,
  Trash2,
  Undo2,
  Video,
  Wifi,
  X,
  XCircle,
} from 'lucide-react';
import { frameBuffer, useAppStore } from '../app/store';
import { projectTable3D, solveCameraPose3D } from '../cv/camera3d';
import { validateCorners } from '../cv/homography';
import { expandQuadToRoi } from '../cv/roiMask';
import { CENTER_Y_CM, NET_HEIGHT_CM, NET_X_CM, TABLE_LENGTH_CM, TABLE_WIDTH_CM } from '../scene/tableGeometry';
import { HeatmapCanvas } from '../scene/HeatmapCanvas';
import { TableScene } from '../scene/TableScene';
import { exportSessionCSV, exportSessionJSON } from '../storage/exporter';
import type {
  CameraPreset,
  Point2D,
  RallySummary,
  WorkerOutMessage,
} from '../types/telemetry';
import { DashboardPeerHost, normalizeRoomCode } from '../webrtc/peerClient';

const CORNER_LABELS = ['TL', 'TR', 'BR', 'BL'];
const CORNER_PROMPTS = [
  'Step 1/4: Tap FAR-LEFT corner (TL)',
  'Step 2/4: Tap FAR-RIGHT corner (TR)',
  'Step 3/4: Tap NEAR-RIGHT corner (BR)',
  'Step 4/4: Tap NEAR-LEFT corner (BL)',
];

interface SimState {
  x: number;
  y: number;
  vx: number;
  vy: number;
  ballColor: 'white' | 'orange';
}

export function Dashboard() {
  const [searchParams] = useSearchParams();
  const roomParam = searchParams.get('room');

  const {
    roomCode,
    setRoomCode,
    connectionState,
    connectionMessage,
    setConnectionState,
    rttMs,
    setRttMs,
    remoteStatus,
    setRemoteStatus,
    isPaused,
    setPaused,
    calibration,
    presets,
    calibrationValid,
    calibrationError,
    setCalibrationStatus,
    updateCalibration,
    saveCurrentPreset,
    selectPreset,
    deletePresetById,
    liveSample,
    liveCandidate,
    liveBounces,
    workerFps,
    workerProcMs,
    peakSpeedKmh,
    shotCount,
    pushTelemetry,
    pushVideoFrame,
    resetRally,
    frozenSummary,
    replayPlaying,
    replaySpeed,
    replayProgress,
    triggerOutcome,
    exitReplay,
    openHistoryReplay,
    setReplayPlaying,
    setReplaySpeed,
    setReplayProgress,
    sessionHistory,
    clearHistory,
  } = useAppStore();

  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('iso');
  const [editMode, setEditMode] = useState<'none' | 'corners' | 'roi'>('none');
  const [tapStep, setTapStep] = useState<number | null>(null);
  const [tapDraft, setTapDraft] = useState<Point2D[]>([]);
  const [calExpanded, setCalExpanded] = useState(false);
  const [solvedElevationDeg, setSolvedElevationDeg] = useState<number | null>(null);
  const [activeCameraMode, setActiveCameraMode] = useState<'side3d' | 'overhead'>('overhead');
  const [showRoiMask, setShowRoiMask] = useState(true);
  const [showQrModal, setShowQrModal] = useState(false);
  const [qrUrl, setQrUrl] = useState('');
  const [presetNameInput, setPresetNameInput] = useState('');
  const [simEnabled, setSimEnabled] = useState(false);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const hasRemoteStream = Boolean(remoteStream);
  const [dragTarget, setDragTarget] = useState<{ kind: 'corner' | 'roi' | 'net'; idx: number } | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const calContainerRef = useRef<HTMLDivElement | null>(null);
  const simCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlaySvgRef = useRef<SVGSVGElement | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const hostRef = useRef<DashboardPeerHost | null>(null);
  const workerBusyRef = useRef(false);
  const uiTickRef = useRef(0);
  const replayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const simStateRef = useRef<SimState>({
    x: 0.25,
    y: 0.45,
    vx: 1.45,
    vy: 0.68,
    ballColor: calibration.ballColor,
  });

  // Sync URL ?room= into store once
  useEffect(() => {
    if (roomParam) {
      setRoomCode(normalizeRoomCode(roomParam));
    }
  }, [roomParam, setRoomCode]);

  // Keep sim ball color matched to calibration
  useEffect(() => {
    simStateRef.current.ballColor = calibration.ballColor;
  }, [calibration.ballColor]);

  // Generate QR pairing code for modal
  const cameraPairUrl = useMemo(() => {
    const base = window.location.href.split('#')[0];
    return `${base}#/camera?room=${encodeURIComponent(roomCode)}`;
  }, [roomCode]);

  useEffect(() => {
    if (!showQrModal) return;
    QRCode.toDataURL(cameraPairUrl, {
      width: 240,
      margin: 1,
      color: { dark: '#020617', light: '#f8fafc' },
    })
      .then(setQrUrl)
      .catch(() => undefined);
  }, [showQrModal, cameraPairUrl]);

  // 1. Spawn CV Web Worker
  useEffect(() => {
    const worker = new Worker(new URL('../cv/cv.worker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;

    worker.onmessage = (event: MessageEvent<WorkerOutMessage>) => {
      const msg = event.data;
      if (msg.type === 'READY') {
        setCalibrationStatus(msg.validCalibration, msg.reason ?? null);
        if (typeof msg.elevationDeg === 'number') setSolvedElevationDeg(msg.elevationDeg);
        if (msg.activeCameraMode) setActiveCameraMode(msg.activeCameraMode);
        return;
      }
      if (msg.type === 'TELEMETRY') {
        workerBusyRef.current = false;
        uiTickRef.current++;
        // Throttle React UI snapshot updates to ~15Hz; ring buffer gets every frame at 60Hz
        const emitUi = uiTickRef.current % 4 === 0 || msg.bounce !== null;
        pushTelemetry(msg.sample, msg.bounce, msg.candidate, msg.fps, msg.procMs, emitUi);
      }
    };

    worker.postMessage({ type: 'INIT', calibration });

    return () => {
      worker.terminate();
      workerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Push calibration updates to CV Worker whenever changed
  useEffect(() => {
    const check = validateCorners(calibration.corners);
    setCalibrationStatus(check.valid, check.reason ?? null);
    workerRef.current?.postMessage({ type: 'UPDATE_CALIBRATION', calibration });
  }, [calibration, setCalibrationStatus]);

  // 2. Host WebRTC PeerJS Room
  useEffect(() => {
    const host = new DashboardPeerHost(roomCode, {
      onStateChange: (state, message) => setConnectionState(state, message),
      onRemoteStream: (stream) => {
        setRemoteStream(stream);
      },
      onControlMessage: (msg) => {
        if (msg.type === 'status') {
          setRemoteStatus({
            streaming: msg.streaming,
            width: msg.width,
            height: msg.height,
            fps: msg.fps,
          });
        }
      },
      onRttUpdate: (rtt) => setRttMs(rtt),
    });
    hostRef.current = host;

    return () => {
      host.destroy();
      hostRef.current = null;
    };
  }, [roomCode, setConnectionState, setRemoteStatus, setRttMs]);

  // Bind remote MediaStream cleanly whenever it arrives
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (remoteStream) {
      video.srcObject = remoteStream;
      void video.play().catch(() => undefined);
    } else {
      video.srcObject = null;
    }
  }, [remoteStream]);

  // Stream live CV detection feedback back to the phone (~8Hz)
  useEffect(() => {
    if (connectionState !== 'connected') return;
    const id = window.setInterval(() => {
      const state = useAppStore.getState();
      const hit = state.liveCandidate;
      const sample = state.liveSample;
      hostRef.current?.sendCommand({
        type: 'detection',
        detected: Boolean(hit || (sample && !sample.isPredicted)),
        x: hit?.x ?? sample?.px,
        y: hit?.y ?? sample?.py,
        speedKmh: sample?.speedKmh,
        confidence: sample?.confidence ?? hit?.circularity,
        ballColor: state.calibration.ballColor,
        threshold: state.calibration.threshold,
      });
    }, 125);
    return () => window.clearInterval(id);
  }, [connectionState]);

  // 3. Remote Video Frame Ingest -> CV Worker + Frame Ring Buffer
  useEffect(() => {
    if (!hasRemoteStream || simEnabled || isPaused) return;
    const video = videoRef.current;
    if (!video) return;

    let cancelled = false;
    let rvfcId = 0;
    let rafId = 0;
    let lastFrameSubmit = 0;

    const sendFrame = (t: number) => {
      if (cancelled || workerBusyRef.current || video.readyState < 2) return;
      workerBusyRef.current = true;

      createImageBitmap(video)
        .then((bitmap) => {
          if (cancelled || !workerRef.current) {
            bitmap.close();
            workerBusyRef.current = false;
            return;
          }
          // Store a lightweight rolling frame every ~33ms for video replay scrub
          if (t - lastFrameSubmit > 32) {
            lastFrameSubmit = t;
            createImageBitmap(bitmap, { resizeWidth: 320, resizeHeight: 180 })
              .then((thumb) => pushVideoFrame(t, thumb))
              .catch(() => undefined);
          }
          workerRef.current.postMessage(
            {
              type: 'PROCESS_FRAME',
              t,
              bitmap,
              width: video.videoWidth,
              height: video.videoHeight,
            },
            [bitmap],
          );
        })
        .catch(() => {
          workerBusyRef.current = false;
        });
    };

    const hasRvfc = 'requestVideoFrameCallback' in video;
    if (hasRvfc) {
      const onVideoFrame = (now: number) => {
        if (cancelled) return;
        sendFrame(now);
        rvfcId = (
          video as HTMLVideoElement & {
            requestVideoFrameCallback: (cb: (now: number) => void) => number;
          }
        ).requestVideoFrameCallback(onVideoFrame);
      };
      rvfcId = (
        video as HTMLVideoElement & {
          requestVideoFrameCallback: (cb: (now: number) => void) => number;
        }
      ).requestVideoFrameCallback(onVideoFrame);
    } else {
      const tick = (now: number) => {
        if (cancelled) return;
        sendFrame(now);
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    }

    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (hasRvfc && 'cancelVideoFrameCallback' in video) {
        (
          video as HTMLVideoElement & {
            cancelVideoFrameCallback: (id: number) => void;
          }
        ).cancelVideoFrameCallback(rvfcId);
      }
    };
  }, [hasRemoteStream, simEnabled, isPaused, pushVideoFrame]);

  // 4. Built-in Synthetic Overhead Camera Feed (runs through the REAL CV Worker!)
  useEffect(() => {
    if (!simEnabled || isPaused) return;
    const canvas = simCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = 480;
    const H = 270;
    canvas.width = W;
    canvas.height = H;

    let raf = 0;
    let lastTs = performance.now();
    let frameIdx = 0;

    const drawAndDispatch = (now: number) => {
      raf = requestAnimationFrame(drawAndDispatch);
      const dt = Math.min(0.04, (now - lastTs) / 1000);
      lastTs = now;
      frameIdx++;

      // Advance synthetic ball inside calibrated quad
      const s = simStateRef.current;
      s.x += s.vx * dt;
      s.y += s.vy * dt;

      if (s.x < 0.2 || s.x > 0.8) {
        s.vx = -s.vx;
        s.x = Math.max(0.2, Math.min(0.8, s.x));
        s.vy += (Math.random() - 0.5) * 0.08;
      }
      if (s.y < 0.28 || s.y > 0.74) {
        s.vy = -s.vy;
        s.y = Math.max(0.28, Math.min(0.74, s.y));
      }

      // Draw dark gym floor
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, W, H);

      // Draw ITTF table using current calibration corners so it aligns cleanly
      const cs = calibration.corners;
      ctx.beginPath();
      ctx.moveTo(cs[0].x * W, cs[0].y * H);
      ctx.lineTo(cs[1].x * W, cs[1].y * H);
      ctx.lineTo(cs[2].x * W, cs[2].y * H);
      ctx.lineTo(cs[3].x * W, cs[3].y * H);
      ctx.closePath();
      ctx.fillStyle = '#0c2f59';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#e2e8f0';
      ctx.stroke();

      // Net line & center line
      ctx.beginPath();
      ctx.moveTo(((cs[0].x + cs[1].x) / 2) * W, ((cs[0].y + cs[1].y) / 2) * H);
      ctx.lineTo(((cs[3].x + cs[2].x) / 2) * W, ((cs[3].y + cs[2].y) / 2) * H);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.stroke();

      // Moving ball matching selected color gate
      ctx.beginPath();
      ctx.arc(s.x * W, s.y * H, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = s.ballColor === 'orange' ? '#fb923c' : '#ffffff';
      ctx.fill();

      // Send real RGBA buffer into CV worker (every frame if not busy)
      if (!workerBusyRef.current && workerRef.current) {
        workerBusyRef.current = true;
        const img = ctx.getImageData(0, 0, W, H);
        const copy = img.data.buffer.slice(0);
        workerRef.current.postMessage(
          {
            type: 'PROCESS_FRAME',
            t: now,
            rgba: copy,
            width: W,
            height: H,
          },
          [copy],
        );

        // Save occasional thumbnail to frame ring buffer for scrub replay preview
        if (frameIdx % 2 === 0) {
          createImageBitmap(canvas, { resizeWidth: 320, resizeHeight: 180 })
            .then((thumb) => pushVideoFrame(now, thumb))
            .catch(() => undefined);
        }
      }
    };

    raf = requestAnimationFrame(drawAndDispatch);
    return () => cancelAnimationFrame(raf);
  }, [simEnabled, isPaused, calibration.corners, pushVideoFrame]);

  // 5. Frozen Replay Scrubber Playback Loop
  useEffect(() => {
    if (!frozenSummary || !replayPlaying || frozenSummary.lastShotSamples.length < 2) return;
    let raf = 0;
    let lastTs = performance.now();
    let prog = replayProgress;
    const durationMs = Math.max(
      400,
      frozenSummary.lastShotSamples[frozenSummary.lastShotSamples.length - 1].t -
        frozenSummary.lastShotSamples[0].t,
    );

    const tick = (now: number) => {
      const dtMs = Math.min(50, now - lastTs);
      lastTs = now;
      prog = (prog + (dtMs * replaySpeed) / durationMs) % 1;
      setReplayProgress(prog);
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [frozenSummary, replayPlaying, replaySpeed, setReplayProgress]);

  // Render nearest ring-buffer video frame during replay
  useEffect(() => {
    if (!frozenSummary || !replayCanvasRef.current) return;
    const samples = frozenSummary.lastShotSamples;
    if (samples.length === 0) return;
    const idx = Math.floor(replayProgress * (samples.length - 1));
    const targetT = samples[idx]?.t ?? 0;

    const frames = frameBuffer.toArray();
    if (frames.length === 0) return;

    let closest = frames[0];
    let minDiff = Math.abs(closest.t - targetT);
    for (let i = 1; i < frames.length; i++) {
      const diff = Math.abs(frames[i].t - targetT);
      if (diff < minDiff) {
        minDiff = diff;
        closest = frames[i];
      }
    }

    const ctx = replayCanvasRef.current.getContext('2d');
    if (ctx && closest?.bitmap) {
      try {
        ctx.drawImage(
          closest.bitmap,
          0,
          0,
          replayCanvasRef.current.width,
          replayCanvasRef.current.height,
        );
      } catch {
        // Bitmap evicted/closed
      }
    }
  }, [frozenSummary, replayProgress]);

  // Keyboard shortcuts: S = SCORE, O = OUT, Space = Play/Pause replay
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key.toLowerCase() === 's' && !frozenSummary) {
        hostRef.current?.sendCommand({ type: 'pause' });
        triggerOutcome('SCORE');
      } else if (e.key.toLowerCase() === 'o' && !frozenSummary) {
        hostRef.current?.sendCommand({ type: 'pause' });
        triggerOutcome('OUT');
      } else if (e.key === ' ' && frozenSummary) {
        e.preventDefault();
        setReplayPlaying(!replayPlaying);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [frozenSummary, replayPlaying, setReplayPlaying, triggerOutcome]);

  // Compute live 3D camera pose for wireframe net & perspective center line overlay
  const livePose3D = useMemo(() => {
    try {
      return solveCameraPose3D(calibration.corners, calibration.netTop);
    } catch {
      return null;
    }
  }, [calibration.corners, calibration.netTop]);

  const netWireframe = useMemo(() => {
    if (!livePose3D) return null;
    const baseFar = projectTable3D(livePose3D, { x: NET_X_CM, y: 0, z: 0 });
    const topFar = projectTable3D(livePose3D, { x: NET_X_CM, y: 0, z: NET_HEIGHT_CM });
    const topNear = projectTable3D(livePose3D, { x: NET_X_CM, y: TABLE_WIDTH_CM, z: NET_HEIGHT_CM });
    const baseNear = projectTable3D(livePose3D, { x: NET_X_CM, y: TABLE_WIDTH_CM, z: 0 });
    const topCenter =
      calibration.netTop ??
      projectTable3D(livePose3D, { x: NET_X_CM, y: CENTER_Y_CM, z: NET_HEIGHT_CM });
    const centerLeft = projectTable3D(livePose3D, { x: 0, y: CENTER_Y_CM, z: 0 });
    const centerRight = projectTable3D(livePose3D, { x: TABLE_LENGTH_CM, y: CENTER_Y_CM, z: 0 });
    return { baseFar, topFar, topNear, baseNear, topCenter, centerLeft, centerRight };
  }, [livePose3D, calibration.netTop]);

  // Interactive Pointer Handlers (normalized against undistorted calibration container)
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

    // Guided 4-corner tap placement wizard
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

    // ROI polygon vertex append when clicking empty space
    if (editMode === 'roi' && (e.target === e.currentTarget || (e.target as Element).tagName === 'svg' || (e.target as Element).tagName === 'polygon')) {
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
      const nextCorners = [...calibration.corners] as [Point2D, Point2D, Point2D, Point2D];
      nextCorners[dragTarget.idx] = pt;
      updateCalibration({ ...calibration, corners: nextCorners });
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

  const handleTrigger = (outcome: 'SCORE' | 'OUT') => {
    hostRef.current?.sendCommand({ type: 'pause' });
    triggerOutcome(outcome);
  };

  const handleResumeLive = () => {
    workerRef.current?.postMessage({ type: 'RESET' });
    hostRef.current?.sendCommand({ type: 'resume' });
    exitReplay();
  };

  const handleTogglePause = () => {
    const next = !isPaused;
    setPaused(next);
    hostRef.current?.sendCommand({ type: next ? 'pause' : 'resume' });
  };

  const replaySamples = frozenSummary?.lastShotSamples ?? [];
  const replayCursor =
    replaySamples.length > 0
      ? Math.floor(replayProgress * (replaySamples.length - 1))
      : 0;
  const activeReplaySample = replaySamples[replayCursor] ?? null;

  const activeBounces = frozenSummary ? frozenSummary.bounces : liveBounces;

  const connColor =
    connectionState === 'connected'
      ? 'text-emerald-400 border-emerald-500/40 bg-emerald-500/10'
      : connectionState === 'waiting'
        ? 'text-cyan-300 border-cyan-500/40 bg-cyan-500/10'
        : connectionState === 'error'
          ? 'text-rose-400 border-rose-500/40 bg-rose-500/10'
          : 'text-amber-300 border-amber-500/40 bg-amber-500/10';

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* Top Command Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/90 backdrop-blur px-3 sm:px-4 h-14 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <Link
            to="/"
            className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:border-slate-600 text-slate-300"
            title="Back to Home"
          >
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <div className="hidden sm:flex items-center gap-2">
            <Activity className="w-4 h-4 text-cyan-400" />
            <span className="text-sm font-bold tracking-tight">Command Center</span>
          </div>
          <button
            onClick={() => setShowQrModal(true)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 hover:border-cyan-400 text-xs font-mono-tabular font-bold text-cyan-300 transition"
          >
            <QrCode className="w-3.5 h-3.5" />
            {roomCode}
          </button>
          <div className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[10px] font-semibold uppercase tracking-wider shrink-0 ${connColor}`}>
            <Wifi className="w-3 h-3" />
            <span>{connectionState}</span>
            {rttMs !== null && <span className="hidden sm:inline font-mono-tabular">• {rttMs}ms</span>}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {/* Worker Telemetry Pill */}
          <div className="hidden lg:flex items-center gap-2 px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-800 text-[10px] font-mono-tabular text-slate-300">
            <span>CV {workerFps}fps</span>
            <span className="text-slate-600">|</span>
            <span>{workerProcMs.toFixed(1)}ms</span>
            {remoteStatus && (
              <>
                <span className="text-slate-600">|</span>
                <span className="text-cyan-300">
                  {remoteStatus.width}p@{remoteStatus.fps}
                </span>
              </>
            )}
          </div>

          {/* Built-in Camera Simulator toggle for single-device testing */}
          <button
            onClick={() => {
              setSimEnabled((v) => !v);
              workerRef.current?.postMessage({ type: 'RESET' });
              resetRally();
            }}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition ${
              simEnabled
                ? 'bg-violet-500/20 border-violet-400/60 text-violet-200'
                : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-slate-500'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{simEnabled ? 'Sim Active' : 'Sim Feed'}</span>
          </button>

          <button
            onClick={handleTogglePause}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 hover:border-slate-500 text-xs font-medium text-slate-200"
            title={isPaused ? 'Resume tracking' : 'Pause tracking'}
          >
            {isPaused ? <Play className="w-3.5 h-3.5 text-emerald-400" /> : <Pause className="w-3.5 h-3.5 text-amber-300" />}
          </button>

          <button
            onClick={() => {
              workerRef.current?.postMessage({ type: 'RESET' });
              resetRally();
            }}
            className="p-1.5 rounded-lg bg-slate-900 border border-slate-700 hover:border-slate-500 text-slate-300"
            title="Reset rally telemetry"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      {/* Main Split Workspace */}
      <main className="flex-1 p-3 sm:p-4 grid grid-cols-1 xl:grid-cols-12 gap-4 max-w-[1600px] w-full mx-auto">
        {/* Left/Center Column: 3D Trajectory + Live Video Calibration */}
        <section className={`${calExpanded ? 'xl:col-span-12' : 'xl:col-span-8'} flex flex-col gap-4 min-w-0`}>
          {/* 3D Trajectory Viewport */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/50 overflow-hidden flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-slate-800 bg-slate-900/80">
              <div className="flex items-center gap-2 text-xs font-semibold">
                <span
                  className={`w-2 h-2 rounded-full ${
                    frozenSummary ? 'bg-amber-400' : 'bg-emerald-400 animate-pulse'
                  }`}
                />
                <span>
                  {frozenSummary
                    ? `REPLAY FREEZE — ${frozenSummary.outcome} (Last 1.0s)`
                    : 'Live 3D ITTF Trajectory'}
                </span>
              </div>

              <div className="flex items-center gap-1">
                {(['iso', 'top', 'side', 'pov'] as CameraPreset[]).map((p) => (
                  <button
                    key={p}
                    onClick={() => setCameraPreset(p)}
                    className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wider transition ${
                      cameraPreset === p
                        ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/50'
                        : 'text-slate-400 hover:text-slate-200 border border-transparent'
                    }`}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>

            <div className="relative h-[300px] sm:h-[360px]">
              <TableScene
                mode={frozenSummary ? 'external' : 'live'}
                samples={frozenSummary ? replaySamples : undefined}
                bounces={frozenSummary ? frozenSummary.bounces : undefined}
                cursorIndex={frozenSummary ? replayCursor : undefined}
                cameraPreset={cameraPreset}
              />

              {/* Frozen Replay Summary Floating Pill */}
              {frozenSummary && (
                <div className="absolute top-3 left-3 flex items-center gap-2 px-3 py-1.5 rounded-xl bg-slate-950/85 backdrop-blur border border-slate-700">
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                      frozenSummary.outcome === 'SCORE'
                        ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-500/40'
                        : 'bg-rose-500/25 text-rose-300 border border-rose-500/40'
                    }`}
                  >
                    {frozenSummary.outcome}
                  </span>
                  <span className="text-xs font-mono-tabular text-slate-200">
                    Peak {frozenSummary.peakSpeedKmh} km/h
                  </span>
                  <span className="text-slate-600">•</span>
                  <span className="text-xs font-mono-tabular text-slate-300">
                    {frozenSummary.shotCount} shots
                  </span>
                  {activeReplaySample && (
                    <>
                      <span className="text-slate-600">•</span>
                      <span className="text-xs font-mono-tabular text-cyan-300">
                        {activeReplaySample.speedKmh.toFixed(1)} km/h
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Replay Scrubber Panel when frozen */}
            {frozenSummary && (
              <div className="p-3 border-t border-slate-800 bg-slate-950/90 flex flex-col sm:flex-row items-center gap-3">
                <div className="flex items-center gap-2 w-full sm:w-auto flex-1">
                  <button
                    onClick={() => setReplayPlaying(!replayPlaying)}
                    className="p-2 rounded-lg bg-cyan-400 hover:bg-cyan-300 text-slate-950 transition"
                  >
                    {replayPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.005}
                    value={replayProgress}
                    onChange={(e) => {
                      setReplayPlaying(false);
                      setReplayProgress(Number(e.target.value));
                    }}
                    className="flex-1 accent-cyan-400 cursor-pointer"
                  />
                  <div className="flex items-center gap-1">
                    {([0.25, 0.5, 1] as const).map((s) => (
                      <button
                        key={s}
                        onClick={() => setReplaySpeed(s)}
                        className={`px-2 py-1 rounded text-[11px] font-mono-tabular font-semibold ${
                          replaySpeed === s
                            ? 'bg-slate-700 text-cyan-300'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {s}x
                      </button>
                    ))}
                  </div>
                </div>
                <button
                  onClick={handleResumeLive}
                  className="w-full sm:w-auto px-4 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs transition"
                >
                  Resume Live
                </button>
              </div>
            )}
          </div>

          {/* Live Video & 4-Corner Calibration Overlay */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/50 overflow-hidden flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-slate-800 bg-slate-900/80">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                <Video className="w-3.5 h-3.5 text-cyan-400" />
                <span>Overhead Camera & Calibration</span>
                {calibrationValid && solvedElevationDeg !== null && (
                  <span
                    className={`text-[10px] font-mono-tabular font-semibold px-2 py-0.5 rounded-full border ${
                      activeCameraMode === 'side3d'
                        ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                        : 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40'
                    }`}
                  >
                    {activeCameraMode === 'side3d' ? 'Side-View 3D' : 'Overhead'} • {Math.round(solvedElevationDeg)}°
                  </span>
                )}
                {!calibrationValid && (
                  <span className="text-[10px] font-medium px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40">
                    {calibrationError ?? 'Invalid quad'}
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
                  className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold flex items-center gap-1 transition ${
                    tapStep !== null
                      ? 'bg-amber-400 text-slate-950 border-amber-300'
                      : 'bg-cyan-400/20 border-cyan-400/60 text-cyan-200 hover:bg-cyan-400/30'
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
                  className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold flex items-center gap-1 transition ${
                    editMode === 'corners'
                      ? 'bg-cyan-500/20 border-cyan-400 text-cyan-300'
                      : 'bg-slate-950 border-slate-700 text-slate-300'
                  }`}
                >
                  Edit Corners
                </button>
                <button
                  onClick={() => {
                    setTapStep(null);
                    setTapDraft([]);
                    setEditMode(editMode === 'roi' ? 'none' : 'roi');
                  }}
                  className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition ${
                    editMode === 'roi'
                      ? 'bg-emerald-500/20 border-emerald-400 text-emerald-300'
                      : 'bg-slate-950 border-slate-700 text-slate-300'
                  }`}
                >
                  ROI Poly
                </button>
                <button
                  onClick={() =>
                    updateCalibration({
                      ...calibration,
                      roiPolygon: expandQuadToRoi(calibration.corners, 0.08),
                    })
                  }
                  className="px-2 py-1 rounded-lg border border-slate-700 bg-slate-950 text-[10px] font-medium text-slate-300 hover:text-white"
                  title="Auto-fit airspace ROI polygon from 4 corners"
                >
                  Auto-ROI
                </button>
                {calibration.netTop && (
                  <button
                    onClick={() => updateCalibration({ ...calibration, netTop: undefined })}
                    className="px-2 py-1 rounded-lg border border-amber-500/40 bg-amber-500/10 text-[10px] font-medium text-amber-300"
                    title="Reset custom net-top height anchor"
                  >
                    Reset Net
                  </button>
                )}
                <button
                  onClick={() => setShowRoiMask((v) => !v)}
                  className={`px-2 py-1 rounded-lg border text-[10px] font-medium ${
                    showRoiMask
                      ? 'border-slate-600 bg-slate-800 text-slate-200'
                      : 'border-slate-800 bg-slate-950 text-slate-500'
                  }`}
                >
                  {showRoiMask ? 'Hide Mask' : 'Show Mask'}
                </button>
                <button
                  onClick={() => setCalExpanded((v) => !v)}
                  className="p-1 rounded-lg border border-slate-700 bg-slate-950 text-slate-300 hover:text-white"
                  title={calExpanded ? 'Shrink calibration view' : 'Expand calibration view'}
                >
                  {calExpanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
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
              {/* Remote WebRTC Video — kept mounted (opacity-0 when inactive) so mobile browsers never stall decoding */}
              <video
                ref={videoRef}
                muted
                playsInline
                autoPlay
                className={`absolute inset-0 w-full h-full object-fill transition-opacity ${
                  !simEnabled && !frozenSummary && hasRemoteStream
                    ? 'opacity-100'
                    : 'opacity-0 pointer-events-none'
                }`}
              />

              {/* Live Detection Status Pill on Tablet Feed */}
              {(hasRemoteStream || simEnabled) && !frozenSummary && (
                <div
                  className={`absolute top-2.5 left-2.5 z-10 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[10px] font-bold uppercase tracking-wider backdrop-blur pointer-events-none ${
                    liveCandidate || liveSample
                      ? 'bg-emerald-500/20 border-emerald-400/60 text-emerald-300'
                      : 'bg-slate-950/80 border-amber-500/40 text-amber-300'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      liveCandidate || liveSample ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'
                    }`}
                  />
                  {liveCandidate || liveSample
                    ? `Ball Detected${liveSample ? ` (${Math.round(liveSample.confidence * 100)}%)` : ''}`
                    : 'No Ball Detected'}
                </div>
              )}

              {/* Synthetic Camera Simulator Canvas */}
              <canvas
                ref={simCanvasRef}
                className={`absolute inset-0 w-full h-full object-fill ${
                  simEnabled && !frozenSummary ? 'block' : 'hidden'
                }`}
              />

              {/* Frozen Replay Video Frame Canvas */}
              <canvas
                ref={replayCanvasRef}
                width={320}
                height={180}
                className={`absolute inset-0 w-full h-full object-fill ${
                  frozenSummary ? 'block' : 'hidden'
                }`}
              />

              {/* Empty state prompt */}
              {!hasRemoteStream && !simEnabled && !frozenSummary && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
                  <Video className="w-8 h-8 text-slate-600" />
                  <div className="space-y-1">
                    <div className="text-sm font-semibold text-slate-300">
                      {connectionMessage || 'Waiting for Phone Camera Stream'}
                    </div>
                    <p className="text-xs text-slate-500 max-w-sm">
                      Scan the QR code for room <span className="font-mono-tabular text-cyan-400">{roomCode}</span>,
                      or click <strong className="text-violet-300">Sim Feed</strong> to test the live CV
                      worker immediately.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      onClick={() => setShowQrModal(true)}
                      className="px-3 py-1.5 rounded-lg bg-cyan-400 text-slate-950 font-semibold text-xs flex items-center gap-1.5"
                    >
                      <QrCode className="w-3.5 h-3.5" />
                      Show QR Code
                    </button>
                    <button
                      onClick={() => hostRef.current?.reconnect()}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 font-semibold text-xs flex items-center gap-1.5 hover:border-cyan-400"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Reconnect
                    </button>
                    <button
                      onClick={() => setSimEnabled(true)}
                      className="px-3 py-1.5 rounded-lg bg-violet-500/20 border border-violet-400/50 text-violet-200 font-semibold text-xs flex items-center gap-1.5"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      Start Sim Feed
                    </button>
                  </div>
                </div>
              )}

              {/* Guided 4-Corner Tap Wizard Floating Banner */}
              {tapStep !== null && (
                <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3.5 py-2 rounded-xl bg-amber-400 text-slate-950 shadow-xl font-bold text-xs whitespace-nowrap">
                  <Crosshair className="w-4 h-4 shrink-0" />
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
                      className="ml-1 px-1.5 py-0.5 rounded bg-slate-950/15 hover:bg-slate-950/25 inline-flex items-center gap-0.5 text-[10px]"
                    >
                      <Undo2 className="w-3 h-3" />
                      Undo
                    </button>
                  )}
                </div>
              )}

              {/* SVG Wireframe Overlay (non-interactive lines; touch handles are HTML buttons above!) */}
              <svg
                ref={overlaySvgRef}
                viewBox="0 0 1 1"
                preserveAspectRatio="none"
                className="absolute inset-0 w-full h-full pointer-events-none"
              >
                {/* ROI Polygon */}
                {showRoiMask && calibration.roiPolygon.length >= 3 && (
                  <polygon
                    points={calibration.roiPolygon.map((p) => `${p.x},${p.y}`).join(' ')}
                    fill="rgba(16, 185, 129, 0.08)"
                    stroke="rgba(16, 185, 129, 0.65)"
                    strokeWidth="0.0028"
                    strokeDasharray="0.012 0.008"
                  />
                )}

                {/* 4-Corner Homography Quad */}
                <polygon
                  points={calibration.corners.map((p) => `${p.x},${p.y}`).join(' ')}
                  fill="rgba(34, 211, 238, 0.06)"
                  stroke={calibrationValid ? 'rgba(34, 211, 238, 0.92)' : 'rgba(244, 63, 94, 0.95)'}
                  strokeWidth="0.0032"
                />

                {/* Tap-in-progress preview polyline */}
                {tapStep !== null && tapDraft.length > 0 && (
                  <polyline
                    points={tapDraft.map((p) => `${p.x},${p.y}`).join(' ')}
                    fill="none"
                    stroke="#fbbf24"
                    strokeWidth="0.004"
                    strokeDasharray="0.01 0.008"
                  />
                )}

                {/* Perspective Center Line & Live 3D Wireframe Net */}
                {netWireframe ? (
                  <g>
                    <line
                      x1={netWireframe.centerLeft.x}
                      y1={netWireframe.centerLeft.y}
                      x2={netWireframe.centerRight.x}
                      y2={netWireframe.centerRight.y}
                      stroke="rgba(248, 250, 252, 0.55)"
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
                ) : (
                  <line
                    x1={(calibration.corners[0].x + calibration.corners[1].x) / 2}
                    y1={(calibration.corners[0].y + calibration.corners[1].y) / 2}
                    x2={(calibration.corners[3].x + calibration.corners[2].x) / 2}
                    y2={(calibration.corners[3].y + calibration.corners[2].y) / 2}
                    stroke="rgba(56, 189, 248, 0.55)"
                    strokeWidth="0.0025"
                  />
                )}

                {/* Live detection reticle + bounding box */}
                {liveCandidate && !frozenSummary && (
                  <g>
                    <rect
                      x={liveCandidate.bbox.minX / 480}
                      y={liveCandidate.bbox.minY / 270}
                      width={Math.max(0.012, (liveCandidate.bbox.maxX - liveCandidate.bbox.minX + 1) / 480)}
                      height={Math.max(0.018, (liveCandidate.bbox.maxY - liveCandidate.bbox.minY + 1) / 270)}
                      fill="rgba(16, 185, 129, 0.14)"
                      stroke="#10b981"
                      strokeWidth="0.003"
                    />
                    <circle
                      cx={liveCandidate.x}
                      cy={liveCandidate.y}
                      r="0.018"
                      fill="none"
                      stroke="#10b981"
                      strokeWidth="0.0035"
                    />
                  </g>
                )}
              </svg>

              {/* Tap-in-progress circular pin markers */}
              {tapStep !== null &&
                tapDraft.map((pt, i) => (
                  <div
                    key={`tap-${i}`}
                    style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                    className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-none z-10 flex flex-col items-center"
                  >
                    <div className="w-5 h-5 rounded-full bg-amber-400 border-2 border-slate-950 shadow-lg flex items-center justify-center text-[9px] font-black text-slate-950">
                      {i + 1}
                    </div>
                  </div>
                ))}

              {/* Crisp Touch-Friendly HTML Drag Handles for 4 Corners + NET Height Anchor */}
              {editMode === 'corners' && tapStep === null && (
                <>
                  {calibration.corners.map((pt, i) => (
                    <button
                      key={`c-${i}`}
                      type="button"
                      aria-label={`Drag corner ${CORNER_LABELS[i]}`}
                      onPointerDown={(e) => handleHandlePointerDown('corner', i, e)}
                      onPointerMove={handleHandlePointerMove}
                      onPointerUp={handleHandlePointerUp}
                      onPointerCancel={handleHandlePointerUp}
                      style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 z-20 w-10 h-10 flex items-center justify-center touch-none cursor-grab active:cursor-grabbing group"
                    >
                      <span className="w-5 h-5 rounded-full bg-cyan-400/30 border-2 border-cyan-300 shadow-md flex items-center justify-center group-active:scale-125 transition-transform">
                        <span className="w-1.5 h-1.5 rounded-full bg-white" />
                      </span>
                      <span className="absolute -top-4 px-1 py-0 rounded bg-slate-950/90 border border-cyan-500/50 text-[9px] font-mono-tabular font-bold text-cyan-200 pointer-events-none">
                        {CORNER_LABELS[i]}
                      </span>
                    </button>
                  ))}

                  {netWireframe && (
                    <button
                      type="button"
                      aria-label="Drag net top height anchor"
                      onPointerDown={(e) => handleHandlePointerDown('net', 0, e)}
                      onPointerMove={handleHandlePointerMove}
                      onPointerUp={handleHandlePointerUp}
                      onPointerCancel={handleHandlePointerUp}
                      style={{
                        left: `${netWireframe.topCenter.x * 100}%`,
                        top: `${netWireframe.topCenter.y * 100}%`,
                      }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 z-20 w-10 h-10 flex items-center justify-center touch-none cursor-grab active:cursor-grabbing group"
                    >
                      <span className="w-4 h-4 rotate-45 bg-amber-400/40 border-2 border-amber-300 shadow-md group-active:scale-125 transition-transform" />
                      <span className="absolute -top-4 px-1 py-0 rounded bg-slate-950/90 border border-amber-400/60 text-[9px] font-mono-tabular font-bold text-amber-300 pointer-events-none">
                        NET
                      </span>
                    </button>
                  )}
                </>
              )}

              {/* Touch-Friendly HTML Drag Handles for ROI Polygon Vertices */}
              {editMode === 'roi' &&
                tapStep === null &&
                calibration.roiPolygon.map((pt, i) => (
                  <button
                    key={`r-${i}`}
                    type="button"
                    aria-label={`Drag ROI vertex ${i + 1}`}
                    onPointerDown={(e) => handleHandlePointerDown('roi', i, e)}
                    onPointerMove={handleHandlePointerMove}
                    onPointerUp={handleHandlePointerUp}
                    onPointerCancel={handleHandlePointerUp}
                    style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                    className="absolute -translate-x-1/2 -translate-y-1/2 z-20 w-9 h-9 flex items-center justify-center touch-none cursor-grab active:cursor-grabbing"
                  >
                    <span className="w-4 h-4 rounded-full bg-emerald-400 border-2 border-slate-950 shadow-md" />
                  </button>
                ))}
            </div>

            {/* Calibration Controls & Presets Footer */}
            <div className="p-3 border-t border-slate-800 bg-slate-900/70 flex flex-wrap items-center gap-3">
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

              <label className="flex items-center gap-2 text-[11px] text-slate-300">
                <span>Thresh</span>
                <input
                  type="range"
                  min={12}
                  max={85}
                  value={calibration.threshold}
                  onChange={(e) =>
                    updateCalibration({ ...calibration, threshold: Number(e.target.value) })
                  }
                  className="w-24 accent-cyan-400"
                />
                <span className="font-mono-tabular w-6">{calibration.threshold}</span>
              </label>

              <button
                onClick={() => {
                  workerRef.current?.postMessage({ type: 'RESET' });
                  resetRally();
                }}
                className="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 hover:border-cyan-400 text-[10px] font-semibold text-slate-300 hover:text-cyan-200 flex items-center gap-1"
                title="Refresh static background model & clear live track"
              >
                <RotateCcw className="w-3 h-3" />
                Reset BG
              </button>

              <div className="flex items-center gap-1.5 ml-auto flex-wrap">
                <select
                  value={calibration.id}
                  onChange={(e) => selectPreset(e.target.value)}
                  className="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-[11px] text-slate-200 focus:outline-none"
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
                  placeholder="Preset name"
                  className="w-24 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-[11px] text-slate-200 focus:outline-none"
                />
                <button
                  onClick={() => {
                    if (presetNameInput.trim()) {
                      saveCurrentPreset(presetNameInput);
                      setPresetNameInput('');
                    } else {
                      saveCurrentPreset(calibration.name);
                    }
                  }}
                  className="p-1.5 rounded-lg bg-cyan-500/20 border border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/30"
                  title="Save calibration preset"
                >
                  <Save className="w-3.5 h-3.5" />
                </button>
                {presets.length > 1 && (
                  <button
                    onClick={() => deletePresetById(calibration.id)}
                    className="p-1.5 rounded-lg bg-slate-950 border border-slate-700 text-rose-400 hover:border-rose-500/50"
                    title="Delete selected preset"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Right Telemetry & Actions Sidebar */}
        <aside className={`${calExpanded ? 'xl:col-span-12' : 'xl:col-span-4'} flex flex-col gap-4 min-w-0`}>
          {/* SCORE / OUT Trigger Card */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
                <Flag className="w-3.5 h-3.5 text-cyan-400" />
                Point Trigger (Last 1.0s)
              </div>
              <span className="text-[10px] font-mono-tabular text-slate-500">Keys: S / O</span>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <button
                onClick={() => handleTrigger('SCORE')}
                className="py-3.5 px-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-[0.98] text-slate-950 font-black text-sm tracking-wide flex items-center justify-center gap-2 transition shadow-lg shadow-emerald-500/20"
              >
                <CheckCircle2 className="w-4 h-4 stroke-[2.5]" />
                SCORE
              </button>
              <button
                onClick={() => handleTrigger('OUT')}
                className="py-3.5 px-3 rounded-xl bg-rose-500 hover:bg-rose-400 active:scale-[0.98] text-white font-black text-sm tracking-wide flex items-center justify-center gap-2 transition shadow-lg shadow-rose-500/20"
              >
                <XCircle className="w-4 h-4 stroke-[2.5]" />
                OUT
              </button>
            </div>
          </div>

          {/* Live KPI Grid */}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">Live Speed</div>
              <div className="text-2xl font-bold font-mono-tabular text-cyan-300 mt-0.5">
                {liveSample ? liveSample.speedKmh.toFixed(1) : '0.0'}
                <span className="text-[11px] font-normal text-slate-400 ml-1">km/h</span>
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">Peak Speed</div>
              <div className="text-2xl font-bold font-mono-tabular text-amber-300 mt-0.5">
                {peakSpeedKmh.toFixed(1)}
                <span className="text-[11px] font-normal text-slate-400 ml-1">km/h</span>
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">Shots</div>
              <div className="text-2xl font-bold font-mono-tabular text-slate-100 mt-0.5">
                {shotCount}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">Track State</div>
              <div className="text-xs font-bold uppercase tracking-wider mt-2">
                {!liveSample ? (
                  <span className="text-slate-500">Searching</span>
                ) : liveSample.isPredicted ? (
                  <span className="text-violet-400">Kalman Predict</span>
                ) : (
                  <span className="text-emerald-400">
                    Locked ({Math.round(liveSample.confidence * 100)}%)
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* 2D Top-Down Bounce Heatmap */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Top-Down Bounce Heatmap
              </h2>
              <span className="text-[10px] font-mono-tabular text-slate-500">274×152.5 cm</span>
            </div>
            <HeatmapCanvas bounces={activeBounces} />
          </div>

          {/* Session History & Export */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col gap-3 flex-1 min-h-[220px]">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Session Log ({sessionHistory.length})
              </h2>
              <div className="flex items-center gap-1.5">
                <button
                  disabled={sessionHistory.length === 0}
                  onClick={() => exportSessionJSON(sessionHistory, calibration)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] font-semibold text-cyan-300 disabled:opacity-40"
                >
                  <Download className="w-3 h-3" />
                  JSON
                </button>
                <button
                  disabled={sessionHistory.length === 0}
                  onClick={() => exportSessionCSV(sessionHistory)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] font-semibold text-emerald-300 disabled:opacity-40"
                >
                  <Download className="w-3 h-3" />
                  CSV
                </button>
                {sessionHistory.length > 0 && (
                  <button
                    onClick={clearHistory}
                    className="p-1 rounded text-slate-500 hover:text-rose-400"
                    title="Clear session log"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto space-y-1.5 max-h-[260px] pr-1">
              {sessionHistory.length === 0 ? (
                <div className="text-xs text-slate-500 text-center py-6 border border-dashed border-slate-800 rounded-xl">
                  Press <strong className="text-emerald-400">SCORE</strong> or{' '}
                  <strong className="text-rose-400">OUT</strong> to log a rally summary.
                </div>
              ) : (
                sessionHistory.map((item: RallySummary) => (
                  <button
                    key={item.id}
                    onClick={() => openHistoryReplay(item)}
                    className="w-full text-left p-2.5 rounded-xl bg-slate-950/80 border border-slate-800 hover:border-cyan-500/50 transition flex items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 ${
                          item.outcome === 'SCORE'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : 'bg-rose-500/20 text-rose-300'
                        }`}
                      >
                        {item.outcome}
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-mono-tabular text-slate-200 truncate">
                          Peak {item.peakSpeedKmh} km/h • {item.shotCount} shots
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {item.durationSec}s • avg {item.avgSpeedKmh} km/h
                        </div>
                      </div>
                    </div>
                    <Play className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                  </button>
                ))
              )}
            </div>
          </div>
        </aside>
      </main>

      {/* QR Pairing Modal */}
      {showQrModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowQrModal(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-slate-700 bg-slate-900 p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white">Pair Phone Overhead Camera</h3>
              <button
                onClick={() => setShowQrModal(false)}
                className="p-1 rounded text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="bg-white rounded-xl p-3 flex items-center justify-center mx-auto w-56 h-56">
              {qrUrl && <img src={qrUrl} alt="Pairing QR" className="w-full h-full" />}
            </div>
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={roomCode}
                  onChange={(e) => setRoomCode(normalizeRoomCode(e.target.value))}
                  className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-sm font-mono-tabular font-bold text-cyan-300 focus:outline-none focus:border-cyan-400"
                />
                <button
                  onClick={() => hostRef.current?.reconnect()}
                  className="px-3 py-1.5 rounded-lg bg-cyan-500/20 border border-cyan-500/40 text-xs font-semibold text-cyan-300 hover:bg-cyan-500/30 flex items-center gap-1"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Reconnect
                </button>
              </div>
              <p className="text-[11px] text-slate-400 text-center break-all">{cameraPairUrl}</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
