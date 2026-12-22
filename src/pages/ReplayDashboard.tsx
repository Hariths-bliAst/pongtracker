import {
  type ChangeEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import QRCode from 'qrcode';
import {
  Activity,
  ArrowLeft,
  Camera,
  CheckCircle2,
  Crosshair,
  Download,
  Film,
  Flag,
  Play,
  QrCode,
  RefreshCw,
  RotateCcw,
  Save,
  Scan,
  Sliders,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  Video,
  Wifi,
  X,
  XCircle,
} from 'lucide-react';
import { useAppStore } from '../app/store';
import { extractAndAnalyzeClip } from '../capture/frameExtractor';
import { PROC_HEIGHT, PROC_WIDTH } from '../cv/ballDetector';
import { projectTable3D, solveCameraPose3D } from '../cv/camera3d';
import { analyzeContacts, evaluateRallyContacts } from '../cv/contactEngine';
import { validateCorners } from '../cv/homography';
import { analyzeRallyEvents } from '../cv/rallyEngine';
import { expandQuadToRoi } from '../cv/roiMask';
import { autoDetectTableCorners } from '../cv/tableAutoDetect';
import { computeDynamicVarWindow } from '../replay/varClipper';
import { loadVarVideoBlob } from '../replay/varStore';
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
  type BallSample,
  type BatSample,
  type BounceEvent,
  type DemoRalliesFixture,
  formatVerdictLabel,
  type LiveWorkerOutMessage,
  type Point2D,
  type VarEvent,
} from '../types/telemetry';
import { DashboardPeerHost, normalizeRoomCode } from '../webrtc/peerClient';

const CORNER_LABELS = ['TL', 'TR', 'BR', 'BL'];
const CORNER_PROMPTS = [
  'Step 1/4: Tap FAR-LEFT corner (TL)',
  'Step 2/4: Tap FAR-RIGHT corner (TR)',
  'Step 3/4: Tap NEAR-RIGHT corner (BR)',
  'Step 4/4: Tap NEAR-LEFT corner (BL)',
];

function pickSupportedRecorderMime(): string {
  const list = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4',
  ];
  for (const m of list) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

export function ReplayDashboard() {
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
    setRemoteStatus,
    autoVarEnabled,
    setAutoVarEnabled,
    liveSample,
    liveCandidate,
    workerFps,
    workerProcMs,
    livePeakSpeedKmh,
    liveShotCount,
    setLiveSnapshot,
    heatmapBounces,
    addHeatmapBounce,
    addHeatmapBounces,
    resetHeatmap,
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
    saveRecordedVarEvent,
    selectVarEvent,
    overrideEventVerdict,
    deleteVarEvent,
    clearVarEvents,
  } = useAppStore();

  const [editMode, setEditMode] = useState<'none' | 'corners' | 'roi'>('none');
  const [tapStep, setTapStep] = useState<number | null>(null);
  const [tapDraft, setTapDraft] = useState<Point2D[]>([]);
  const [showRoiMask, setShowRoiMask] = useState(true);
  const [presetNameInput, setPresetNameInput] = useState('');
  const [dragTarget, setDragTarget] = useState<{ kind: 'corner' | 'roi' | 'net'; idx: number } | null>(null);

  const [showQrModal, setShowQrModal] = useState(false);
  const [qrUrl, setQrUrl] = useState('');
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [replayVideoUrl, setReplayVideoUrl] = useState<string | null>(null);
  const [savingPoint, setSavingPoint] = useState(false);
  const [activeTab, setActiveTab] = useState<'live' | 'replays'>('live');
  const [showPresetDrawer, setShowPresetDrawer] = useState(false);
  const [inPlayActive, setInPlayActive] = useState(false);
  const [autoNotice, setAutoNotice] = useState<string | null>(null);

  const calContainerRef = useRef<HTMLDivElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const offlineVideoRef = useRef<HTMLVideoElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const presetInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const hostRef = useRef<DashboardPeerHost | null>(null);
  const liveWorkerRef = useRef<Worker | null>(null);
  const workerBusyRef = useRef(false);
  const uiTickRef = useRef(0);

  // Active rally telemetry + MediaRecorder refs
  const rallyStartMsRef = useRef<number>(performance.now());
  const rallySamplesRef = useRef<BallSample[]>([]);
  const rallyBatsRef = useRef<BatSample[]>([]);
  const rallyBouncesRef = useRef<BounceEvent[]>([]);
  const lastMovingAtRef = useRef<number>(0);
  const inPlayRef = useRef(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recChunksRef = useRef<Blob[]>([]);
  const recStartMsRef = useRef<number>(0);
  const autoVarCooldownRef = useRef<number>(0);
  const savingLockRef = useRef(false);

  const showNotice = useCallback((msg: string) => {
    setAutoNotice(msg);
    window.setTimeout(() => {
      setAutoNotice((cur) => (cur === msg ? null : cur));
    }, 3600);
  }, []);

  // Sync URL ?room= into store
  useEffect(() => {
    if (roomParam) setRoomCode(normalizeRoomCode(roomParam));
  }, [roomParam, setRoomCode]);

  // Hydrate IndexedDB VAR events on mount
  useEffect(() => {
    void hydrateVarStore();
  }, [hydrateVarStore]);

  // Validate calibration corners live
  useEffect(() => {
    const check = validateCorners(calibration.corners);
    setCalibrationStatus(check.valid, check.reason ?? null);
    liveWorkerRef.current?.postMessage({ type: 'UPDATE_CALIBRATION', calibration });
  }, [calibration, setCalibrationStatus]);

  // Generate QR pairing code pointing directly to /camera?room=...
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

  // Start a clean MediaRecorder on the live phone MediaStream
  const startRallyRecorder = useCallback((stream: MediaStream) => {
    if (typeof MediaRecorder === 'undefined') return;
    try {
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        recorderRef.current.onstop = null;
        recorderRef.current.stop();
      }
    } catch {
      // ignore
    }

    recChunksRef.current = [];
    recStartMsRef.current = performance.now();
    rallyStartMsRef.current = performance.now();

    try {
      const mime = pickSupportedRecorderMime();
      const rec = mime
        ? new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 3_500_000 })
        : new MediaRecorder(stream);
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recChunksRef.current.push(ev.data);
      };
      rec.start(250);
      recorderRef.current = rec;
    } catch {
      recorderRef.current = null;
    }
  }, []);

  // Harvest current rally MediaRecorder Blob and restart cleanly for next point
  const harvestRallyVideoBlob = useCallback(
    (stream: MediaStream | null): Promise<Blob | null> =>
      new Promise((resolve) => {
        const rec = recorderRef.current;
        if (!rec || rec.state === 'inactive') {
          if (stream) startRallyRecorder(stream);
          resolve(null);
          return;
        }
        const capturedType = rec.mimeType || 'video/webm';
        const timeout = window.setTimeout(() => {
          if (stream) startRallyRecorder(stream);
          resolve(null);
        }, 1200);
        rec.onstop = () => {
          window.clearTimeout(timeout);
          const blob =
            recChunksRef.current.length > 0
              ? new Blob(recChunksRef.current, { type: capturedType })
              : null;
          if (stream) startRallyRecorder(stream);
          resolve(blob);
        };
        try {
          rec.stop();
        } catch {
          window.clearTimeout(timeout);
          if (stream) startRallyRecorder(stream);
          resolve(null);
        }
      }),
    [startRallyRecorder],
  );

  // Save current live rally (from SCORE / OUT trigger or Auto-VAR) into local IndexedDB
  const commitLivePoint = useCallback(
    async (outcome: 'SCORE' | 'OUT', autoDetectedEvent?: VarEvent) => {
      if (savingLockRef.current) return;
      savingLockRef.current = true;
      setSavingPoint(true);

      try {
        const rawSamples = [...rallySamplesRef.current];
        const rawBats = [...rallyBatsRef.current];
        const rawBounces = [...rallyBouncesRef.current];
        const recStart = recStartMsRef.current || rallyStartMsRef.current;

        // Clear live rally buffers immediately so next rally starts clean
        rallySamplesRef.current = [];
        rallyBatsRef.current = [];
        rallyBouncesRef.current = [];
        inPlayRef.current = false;
        setInPlayActive(false);
        lastMovingAtRef.current = 0;
        liveWorkerRef.current?.postMessage({ type: 'RESET' });
        setLiveSnapshot({ liveSample: null, liveCandidate: null, livePeakSpeedKmh: 0, liveShotCount: 0 });

        const videoBlob = await harvestRallyVideoBlob(remoteStream);

        let varEvent: VarEvent;
        if (autoDetectedEvent) {
          varEvent = {
            ...autoDetectedEvent,
            id: `var-live-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`,
            pointNumber: useAppStore.getState().varEvents.length + 1,
            createdAt: new Date().toISOString(),
            samples: autoDetectedEvent.samples.map((s) => ({ ...s, t: Math.max(0, s.t - recStart) })),
            batSamples: autoDetectedEvent.batSamples.map((b) => ({ ...b, t: Math.max(0, b.t - recStart) })),
            bounces: autoDetectedEvent.bounces.map((b) => ({ ...b, t: Math.max(0, b.t - recStart) })),
            contacts: autoDetectedEvent.contacts.map((c) => ({ ...c, t: Math.max(0, c.t - recStart) })),
          };
        } else {
          // Shift timestamps relative to recorded video start (0..durationSec)
          const relSamples = rawSamples.map((s) => ({ ...s, t: Math.max(0, s.t - recStart) }));
          const relBats = rawBats.map((b) => ({ ...b, t: Math.max(0, b.t - recStart) }));
          const relBounces = rawBounces.map((b) => ({ ...b, t: Math.max(0, b.t - recStart) }));
          const contacts = analyzeContacts(relSamples, relBats, []);
          const contactEval = evaluateRallyContacts(contacts);
          const endSec =
            relSamples.length > 0
              ? relSamples[relSamples.length - 1].t / 1000
              : Math.max(1.5, (performance.now() - recStart) / 1000);
          const originSec =
            contacts.length > 0
              ? contacts[Math.max(0, contacts.length - 1)].t / 1000
              : relBounces.length > 1
                ? relBounces[relBounces.length - 2].t / 1000
                : Math.max(0, endSec - 1.5);
          const win = computeDynamicVarWindow(endSec, originSec, null, endSec, endSec + 0.6);

          let peak = 0;
          let sum = 0;
          let count = 0;
          for (const s of relSamples) {
            if (s.speedKmh > peak) peak = s.speedKmh;
            if (s.speedKmh > 1) {
              sum += s.speedKmh;
              count++;
            }
          }

          const lastBounce = relBounces[relBounces.length - 1];
          const outCm = lastBounce?.distanceFromLineCm && lastBounce.distanceFromLineCm > 0
            ? lastBounce.distanceFromLineCm
            : 0;

          varEvent = {
            id: `var-live-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`,
            pointNumber: useAppStore.getState().varEvents.length + 1,
            createdAt: new Date().toISOString(),
            verdict: outcome === 'SCORE' ? 'MISSED_RETURN' : outCm > 0 ? 'OUT_LONG' : 'NET_FAULT',
            winnerSide: lastBounce ? (lastBounce.side === 'near' ? 'far' : 'near') : 'near',
            hitConfirmed: contactEval.hitConfirmed,
            minBatDistPx: contactEval.minBatDistPx,
            reviewSuggested: relSamples.length < 6,
            distanceOutCm: outCm,
            peakSpeedKmh: Number(peak.toFixed(1)),
            avgSpeedKmh: count > 0 ? Number((sum / count).toFixed(1)) : 0,
            shotCount: Math.max(1, relBounces.length),
            clipStartSec: win.clipStartSec,
            clipEndSec: win.clipEndSec,
            bookmarks: win.bookmarks,
            samples: relSamples,
            batSamples: relBats,
            bounces: relBounces,
            contacts,
          };
        }

        await saveRecordedVarEvent(varEvent, videoBlob);
        showNotice(`Saved Pt #${varEvent.pointNumber} (${formatVerdictLabel(varEvent.verdict)}) to Local DB`);
      } finally {
        savingLockRef.current = false;
        setSavingPoint(false);
      }
    },
    [harvestRallyVideoBlob, remoteStream, saveRecordedVarEvent, setLiveSnapshot, showNotice],
  );

  // Spawn live CV Web Worker for incoming phone camera stream
  useEffect(() => {
    const worker = new Worker(new URL('../cv/cv.worker.ts', import.meta.url), {
      type: 'module',
    });
    liveWorkerRef.current = worker;

    worker.onmessage = (e: MessageEvent<LiveWorkerOutMessage>) => {
      const msg = e.data;
      if (msg.type === 'READY') {
        setCalibrationStatus(msg.validCalibration, msg.reason ?? null);
        if (typeof msg.elevationDeg === 'number') {
          setAnalysisState({
            solvedElevationDeg: msg.elevationDeg,
            activeCameraMode: msg.activeCameraMode ?? 'overhead',
          });
        }
        return;
      }
      if (msg.type === 'TELEMETRY') {
        workerBusyRef.current = false;
        uiTickRef.current++;

        if (msg.bats && msg.bats.length > 0) {
          rallyBatsRef.current.push(...msg.bats);
          if (rallyBatsRef.current.length > 360) rallyBatsRef.current.splice(0, 120);
        }
        if (msg.sample) {
          rallySamplesRef.current.push(msg.sample);
          if (rallySamplesRef.current.length > 420) rallySamplesRef.current.splice(0, 120);
          if (msg.sample.speedKmh >= 10 && !msg.sample.isPredicted) {
            lastMovingAtRef.current = performance.now();
          }
          // Detect start of active rally (IN_PLAY)
          if (!inPlayRef.current && rallySamplesRef.current.length >= 4) {
            const recent = rallySamplesRef.current.slice(-5);
            const pathLen = Math.hypot(
              recent[recent.length - 1].tableX - recent[0].tableX,
              recent[recent.length - 1].tableY - recent[0].tableY,
            );
            const avgSpd = recent.reduce((a, b) => a + b.speedKmh, 0) / recent.length;
            if (avgSpd >= 10 && pathLen >= 20) {
              inPlayRef.current = true;
              setInPlayActive(true);
            }
          }
        }
        if (msg.bounce) {
          rallyBouncesRef.current.push(msg.bounce);
          addHeatmapBounce(msg.bounce);
        }

        if (uiTickRef.current % 4 === 0 || msg.bounce) {
          const curState = useAppStore.getState();
          setLiveSnapshot({
            liveSample: msg.sample,
            liveCandidate: msg.candidate,
            workerFps: msg.fps,
            workerProcMs: msg.procMs,
            livePeakSpeedKmh: msg.sample
              ? Math.max(curState.livePeakSpeedKmh, Number(msg.sample.speedKmh.toFixed(1)))
              : curState.livePeakSpeedKmh,
            liveShotCount: msg.bounce ? curState.liveShotCount + 1 : curState.liveShotCount,
          });
        }

        // Hands-free Auto-VAR point detection & auto-record while IN_PLAY
        if (
          useAppStore.getState().autoVarEnabled &&
          inPlayRef.current &&
          !savingLockRef.current &&
          performance.now() - autoVarCooldownRef.current > 2200
        ) {
          const nowTs = performance.now();
          const idleMs = lastMovingAtRef.current > 0 ? nowTs - lastMovingAtRef.current : 0;

          if (uiTickRef.current % 20 === 0 && rallySamplesRef.current.length >= 12) {
            const samples = rallySamplesRef.current;
            const contacts = analyzeContacts(samples, rallyBatsRef.current, []);
            const durSec = Math.max(2, (samples[samples.length - 1].t - recStartMsRef.current) / 1000);
            const detected = analyzeRallyEvents(
              samples,
              rallyBatsRef.current,
              rallyBouncesRef.current,
              contacts,
              durSec,
            );
            if (detected.length > 0 && detected[0].verdict !== 'MISSED_RETURN') {
              autoVarCooldownRef.current = nowTs;
              void commitLivePoint('OUT', detected[0]);
              return;
            }
          }

          // Clean point end: rally had >= 1 bounce and no moving ball for 1.4s
          if (rallyBouncesRef.current.length >= 1 && idleMs >= 1400) {
            autoVarCooldownRef.current = nowTs;
            void commitLivePoint('SCORE');
          }
        }
      }
    };

    worker.postMessage({ type: 'INIT', calibration });
    return () => {
      worker.terminate();
      liveWorkerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Host WebRTC PeerJS room for Phone Camera (/camera)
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

  // Attach remoteStream to <video> and start rolling rally MediaRecorder
  useEffect(() => {
    const video = remoteVideoRef.current;
    if (!video) return;
    if (remoteStream) {
      video.srcObject = remoteStream;
      void video.play().catch(() => undefined);
      startRallyRecorder(remoteStream);
    } else {
      video.srcObject = null;
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop();
        } catch {
          // ignore
        }
      }
    }
  }, [remoteStream, startRallyRecorder]);

  // Send live detection status back to phone (~8Hz)
  useEffect(() => {
    if (connectionState !== 'connected') return;
    const id = window.setInterval(() => {
      const s = useAppStore.getState();
      hostRef.current?.sendCommand({
        type: 'detection',
        detected: Boolean(s.liveCandidate || (s.liveSample && !s.liveSample.isPredicted)),
        x: s.liveCandidate?.x ?? s.liveSample?.px,
        y: s.liveCandidate?.y ?? s.liveSample?.py,
        speedKmh: s.liveSample?.speedKmh,
        confidence: s.liveSample?.confidence ?? s.liveCandidate?.circularity,
        ballColor: s.calibration.ballColor,
        threshold: s.calibration.threshold,
      });
    }, 125);
    return () => window.clearInterval(id);
  }, [connectionState]);

  // Feed remote video frames into live CV worker via requestVideoFrameCallback
  useEffect(() => {
    if (!remoteStream) return;
    const video = remoteVideoRef.current;
    if (!video) return;

    let cancelled = false;
    let rvfcId = 0;
    let rafId = 0;

    const dispatch = (t: number) => {
      if (cancelled || workerBusyRef.current || video.readyState < 2) return;
      workerBusyRef.current = true;
      createImageBitmap(video)
        .then((bitmap) => {
          if (cancelled || !liveWorkerRef.current) {
            bitmap.close();
            workerBusyRef.current = false;
            return;
          }
          liveWorkerRef.current.postMessage(
            { type: 'PROCESS_FRAME', t, bitmap, width: video.videoWidth, height: video.videoHeight },
            [bitmap],
          );
        })
        .catch(() => {
          workerBusyRef.current = false;
        });
    };

    const hasRvfc = 'requestVideoFrameCallback' in video;
    if (hasRvfc) {
      const onFrame = (now: number) => {
        if (cancelled) return;
        dispatch(now);
        rvfcId = (
          video as HTMLVideoElement & {
            requestVideoFrameCallback: (cb: (now: number) => void) => number;
          }
        ).requestVideoFrameCallback(onFrame);
      };
      rvfcId = (
        video as HTMLVideoElement & {
          requestVideoFrameCallback: (cb: (now: number) => void) => number;
        }
      ).requestVideoFrameCallback(onFrame);
    } else {
      const loop = (now: number) => {
        if (cancelled) return;
        dispatch(now);
        rafId = requestAnimationFrame(loop);
      };
      rafId = requestAnimationFrame(loop);
    }

    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (hasRvfc && 'cancelVideoFrameCallback' in video) {
        (
          video as HTMLVideoElement & { cancelVideoFrameCallback: (id: number) => void }
        ).cancelVideoFrameCallback(rvfcId);
      }
    };
  }, [remoteStream]);

  // Periodically recycle idle MediaRecorder every 12s so clips start right before play
  useEffect(() => {
    if (!remoteStream) return;
    const id = window.setInterval(() => {
      const ageMs = performance.now() - recStartMsRef.current;
      if (!inPlayRef.current && ageMs > 12_000 && !savingLockRef.current) {
        rallySamplesRef.current = [];
        rallyBatsRef.current = [];
        rallyBouncesRef.current = [];
        startRallyRecorder(remoteStream);
      }
    }, 3000);
    return () => window.clearInterval(id);
  }, [remoteStream, startRallyRecorder]);

  // Load saved video Blob from IndexedDB when selecting a VAR event
  const selectedEvent = varEvents.find((e) => e.id === selectedEventId) ?? varEvents[0] ?? null;

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;

    if (!selectedEvent) {
      setReplayVideoUrl(null);
      return;
    }

    if (selectedEvent.hasVideoBlob) {
      void loadVarVideoBlob(selectedEvent.id).then((blob) => {
        if (!active) return;
        if (blob) {
          createdUrl = URL.createObjectURL(blob);
          setReplayVideoUrl(createdUrl);
        } else {
          setReplayVideoUrl(clipUrl);
        }
      });
    } else {
      setReplayVideoUrl(clipUrl);
    }

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [selectedEvent?.id, selectedEvent?.hasVideoBlob, clipUrl]);

  // Keyboard shortcuts: S = SCORE, O = OUT
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (!remoteStream) return;
      if (e.key.toLowerCase() === 's') void commitLivePoint('SCORE');
      if (e.key.toLowerCase() === 'o') void commitLivePoint('OUT');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [remoteStream, commitLivePoint]);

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

  const handleAutoDetectTable = useCallback(() => {
    const vid = remoteStream ? remoteVideoRef.current : offlineVideoRef.current;
    if (!vid || vid.readyState < 2) {
      showNotice('Start phone camera or import a video first to auto-detect table.');
      return;
    }
    const c = document.createElement('canvas');
    c.width = PROC_WIDTH;
    c.height = PROC_HEIGHT;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.drawImage(vid, 0, 0, PROC_WIDTH, PROC_HEIGHT);
    const img = ctx.getImageData(0, 0, PROC_WIDTH, PROC_HEIGHT);
    const detected = autoDetectTableCorners(img.data, PROC_WIDTH, PROC_HEIGHT);
    if (!detected) {
      showNotice('Could not auto-detect tabletop — use Tap 4 Corners instead.');
      return;
    }
    updateCalibration({
      ...calibration,
      corners: detected.corners,
      roiPolygon: expandQuadToRoi(detected.corners, 0.08),
      netTop: undefined,
    });
    setEditMode('corners');
    showNotice(
      `Table auto-detected (${Math.round(detected.coverage * 100)}% frame) — fine-tune corners or NET if needed.`,
    );
  }, [remoteStream, calibration, updateCalibration, showNotice]);

  const handleLoadDemoRallies = async () => {
    try {
      const res = await fetch(`${import.meta.env.BASE_URL}demo-rallies.json`);
      if (!res.ok) return;
      const data = (await res.json()) as DemoRalliesFixture;
      if (Array.isArray(data.rallies) && data.rallies.length > 0) {
        setVarEvents(data.rallies, true);
        addHeatmapBounces(data.rallies.flatMap((r) => r.bounces));
      }
    } catch {
      // ignore
    }
  };

  const handleAnalyzeOffline = async () => {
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
        (p) => setAnalysisState({ analyzeProgress: p.percent, analyzeStage: p.stage }),
        ac.signal,
      );

      setAnalysisState({
        isAnalyzing: false,
        analyzeProgress: 100,
        analyzeStage: `Analyzed ${result.processedFrames} frames → ${result.events.length} VAR event(s)`,
        solvedElevationDeg: result.elevationDeg,
        activeCameraMode: result.activeCameraMode,
      });

      if (result.allBounces.length > 0) {
        addHeatmapBounces(result.allBounces);
      }

      if (result.events.length > 0) {
        appendVarEvents(result.events);
      } else {
        setAnalysisState({
          analyzeError:
            'No rally trajectories confirmed. Adjust 4-Corners, Ball Color, or lower Threshold.',
        });
      }
    } catch (err) {
      setAnalysisState({
        isAnalyzing: false,
        analyzeError: err instanceof Error ? err.message : 'Analysis failed.',
      });
    }
  };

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

      {/* Top Command Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/90 backdrop-blur px-3 sm:px-5 h-14 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Link
            to="/"
            className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:border-slate-600 text-slate-300"
          >
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <Activity className="hidden sm:block w-4 h-4 text-cyan-400 shrink-0" />
          <span className="hidden md:inline text-sm font-bold tracking-tight truncate">
            VAR Command Center
          </span>
          <button
            onClick={() => setShowQrModal(true)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 hover:border-cyan-400 text-xs font-mono-tabular font-bold text-cyan-300 shrink-0"
          >
            <QrCode className="w-3.5 h-3.5" />
            {roomCode}
          </button>
          <div className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-full border text-[10px] font-semibold uppercase tracking-wider shrink-0 ${connColor}`}>
            <Wifi className="w-3 h-3" />
            <span>{connectionState}</span>
            {rttMs !== null && <span className="hidden sm:inline font-mono-tabular">• {rttMs}ms</span>}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {/* Compact Tablet View Switcher */}
          <div className="inline-flex rounded-lg bg-slate-900 border border-slate-800 p-0.5">
            <button
              onClick={() => setActiveTab('live')}
              className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition ${
                activeTab === 'live'
                  ? 'bg-cyan-400 text-slate-950'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Live
            </button>
            <button
              onClick={() => setActiveTab('replays')}
              className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition ${
                activeTab === 'replays'
                  ? 'bg-cyan-400 text-slate-950'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Replays ({varEvents.length})
            </button>
          </div>

          {remoteStream && (
            <div className="hidden xl:flex items-center gap-1.5 px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-[10px] font-mono-tabular text-slate-300">
              <span>CV {workerFps}fps</span>
              <span className="text-slate-600">|</span>
              <span>{workerProcMs.toFixed(1)}ms</span>
            </div>
          )}

          <button
            onClick={() => setAutoVarEnabled(!autoVarEnabled)}
            className={`px-2 py-1.5 rounded-lg border text-[10px] font-bold uppercase ${
              autoVarEnabled
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                : 'bg-slate-900 border-slate-700 text-slate-400'
            }`}
            title="Auto-save replay clip when rally ends"
          >
            Auto-VAR
          </button>

          <button
            onClick={() => videoInputRef.current?.click()}
            className="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 hover:border-cyan-400 text-xs font-semibold text-slate-200 inline-flex items-center gap-1"
            title="Import MP4/WebM clip for offline analysis"
          >
            <Upload className="w-3.5 h-3.5 text-cyan-400" />
          </button>

          <button
            onClick={() => void handleLoadDemoRallies()}
            className="px-2 py-1.5 rounded-lg bg-violet-500/20 border border-violet-400/50 text-violet-200 text-xs font-semibold inline-flex items-center gap-1"
            title="Load 4 demo rallies"
          >
            <Sparkles className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-[1600px] w-full mx-auto p-2.5 sm:p-4 flex flex-col gap-3">
        {autoNotice && (
          <div className="px-3.5 py-2 rounded-xl bg-cyan-500/15 border border-cyan-400/40 text-xs font-semibold text-cyan-200 flex items-center justify-between gap-2">
            <span>{autoNotice}</span>
            <button onClick={() => setAutoNotice(null)} className="text-cyan-300 hover:text-white">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Live Phone Camera + Calibration + Point Trigger + Persisted Heatmap */}
        <section className={`${activeTab === 'live' ? 'grid' : 'hidden'} grid-cols-1 lg:grid-cols-12 gap-3`}>
          {/* Phone Stream & Calibration Panel */}
          <div className="lg:col-span-8 rounded-2xl border border-slate-800 bg-slate-900/50 overflow-hidden flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-1.5 px-3 py-2 border-b border-slate-800 bg-slate-900/80">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                <Camera className="w-3.5 h-3.5 text-cyan-400" />
                <span>{remoteStream ? 'Live Camera' : clipName || 'Camera'}</span>
                {inPlayActive && remoteStream && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-500/20 border border-rose-400/60 text-[10px] font-bold text-rose-200">
                    <span className="w-1.5 h-1.5 rounded-full bg-rose-400 animate-pulse" />
                    IN PLAY • REC
                  </span>
                )}
                {calibrationValid && solvedElevationDeg !== null && (
                  <span className="text-[10px] font-mono-tabular px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-300">
                    {activeCameraMode === 'side3d' ? 'Side 3D' : 'Overhead'} • {Math.round(solvedElevationDeg)}°
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1">
                <button
                  onClick={handleAutoDetectTable}
                  className="px-2 py-1 rounded-lg border border-emerald-400/60 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 text-[11px] font-bold inline-flex items-center gap-1"
                  title="Auto-detect ITTF blue/green tabletop corners"
                >
                  <Scan className="w-3 h-3" />
                  Auto-Detect
                </button>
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
                  className={`px-2 py-1 rounded-lg border text-[11px] font-bold flex items-center gap-1 ${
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
                  onClick={() => setShowRoiMask((v) => !v)}
                  className="px-2 py-1 rounded-lg border border-slate-700 bg-slate-950 text-[10px] text-slate-300"
                >
                  {showRoiMask ? 'Hide ROI' : 'Show ROI'}
                </button>
              </div>
            </div>

            <div
              ref={calContainerRef}
              onPointerDown={handleContainerPointerDown}
              className={`relative aspect-video max-h-[54vh] w-full bg-slate-950 overflow-hidden select-none ${
                tapStep !== null || editMode === 'roi' ? 'cursor-crosshair touch-none' : ''
              }`}
            >
              {/* Live Remote Phone <video> (kept mounted with opacity-0 when inactive) */}
              <video
                ref={remoteVideoRef}
                muted
                playsInline
                autoPlay
                className={`absolute inset-0 w-full h-full object-contain transition-opacity ${
                  remoteStream ? 'opacity-100' : 'opacity-0 pointer-events-none'
                }`}
              />

              {/* Imported Offline Video (when no live phone stream) */}
              {!remoteStream && clipUrl && (
                <video
                  ref={offlineVideoRef}
                  src={clipUrl}
                  muted
                  playsInline
                  controls={editMode === 'none' && tapStep === null}
                  className="w-full h-full object-contain"
                />
              )}

              {/* Live Detection Status Pill */}
              {remoteStream && (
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
                    ? `Ball Detected (${liveSample ? `${liveSample.speedKmh.toFixed(0)} km/h` : 'LOCK'})`
                    : 'Searching Ball'}
                </div>
              )}

              {/* Empty state when neither phone stream nor local clip */}
              {!remoteStream && !clipUrl && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
                  <QrCode className="w-9 h-9 text-cyan-400/80" />
                  <div className="space-y-1">
                    <div className="text-sm font-semibold text-slate-200">
                      {connectionMessage || `Waiting for Phone Camera (${roomCode})`}
                    </div>
                    <p className="text-xs text-slate-400 max-w-sm">
                      Scan the QR code with your phone to stream horizontally, store bounces in the
                      heatmap, and save SCORE/OUT replays to local database.
                    </p>
                  </div>
                  <div className="flex flex-wrap justify-center gap-2">
                    <button
                      onClick={() => setShowQrModal(true)}
                      className="px-3.5 py-2 rounded-xl bg-cyan-400 text-slate-950 font-bold text-xs inline-flex items-center gap-1.5"
                    >
                      <QrCode className="w-3.5 h-3.5" />
                      Show QR Code
                    </button>
                    <button
                      onClick={() => hostRef.current?.reconnect()}
                      className="px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-200 font-semibold text-xs inline-flex items-center gap-1.5"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Reconnect
                    </button>
                    <button
                      onClick={() => videoInputRef.current?.click()}
                      className="px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-200 font-semibold text-xs inline-flex items-center gap-1.5"
                    >
                      <Upload className="w-3.5 h-3.5 text-cyan-400" />
                      Import Video
                    </button>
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

              {/* Calibration Wireframe + Live Tracking Reticle */}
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
                {liveCandidate && (
                  <circle
                    cx={liveCandidate.x}
                    cy={liveCandidate.y}
                    r="0.02"
                    fill="rgba(16,185,129,0.16)"
                    stroke="#10b981"
                    strokeWidth="0.004"
                  />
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

            {/* Calibration Footer + Offline Analyze */}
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

                <button
                  onClick={() => {
                    liveWorkerRef.current?.postMessage({ type: 'RESET' });
                    rallySamplesRef.current = [];
                    rallyBatsRef.current = [];
                    rallyBouncesRef.current = [];
                    setLiveSnapshot({ liveSample: null, liveCandidate: null });
                  }}
                  className="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-[10px] font-semibold text-slate-300 inline-flex items-center gap-1"
                  title="Refresh background model"
                >
                  <RotateCcw className="w-3 h-3" />
                  Reset BG
                </button>

                <button
                  onClick={() => setShowPresetDrawer((v) => !v)}
                  className="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-[10px] font-semibold text-slate-300 ml-auto"
                >
                  {showPresetDrawer ? 'Hide Presets' : 'Presets'}
                </button>
              </div>

              {showPresetDrawer && (
                <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-slate-800/70">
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
                    placeholder="Preset name"
                    className="w-28 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-[11px] text-slate-200"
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
              )}

              {/* Offline Analyze Row (when imported video is loaded) */}
              {!remoteStream && clipUrl && (
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    disabled={!calibrationValid || isAnalyzing}
                    onClick={() => void handleAnalyzeOffline()}
                    className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-slate-950 font-black text-xs inline-flex items-center gap-1.5"
                  >
                    <Play className="w-3.5 h-3.5 fill-slate-950" />
                    {isAnalyzing ? 'Analyzing...' : 'Analyze Imported Clip'}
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
                    <div className="flex-1 min-w-[160px] space-y-1">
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
              )}

              {(!calibrationValid || analyzeError) && (
                <div className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-2.5 py-1.5">
                  {analyzeError ?? calibrationError}
                </div>
              )}
            </div>
          </div>

          {/* Right Sidebar: Record SCORE/OUT Trigger + Persisted Bounce Heatmap */}
          <aside className="lg:col-span-4 flex flex-col gap-3">
            {/* Save Recorded Clip on SCORE / OUT */}
            <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-slate-300">
                  <Flag className="w-3.5 h-3.5 text-cyan-400" />
                  Save Replay to Local DB
                </div>
                <span className="text-[10px] font-mono-tabular text-slate-500">Keys: S / O</span>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <button
                  disabled={savingPoint}
                  onClick={() => void commitLivePoint('SCORE')}
                  className="py-3 px-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-black text-sm flex items-center justify-center gap-1.5 shadow-lg shadow-emerald-500/20"
                >
                  <CheckCircle2 className="w-4 h-4 stroke-[2.5]" />
                  {savingPoint ? 'Saving...' : 'SCORE'}
                </button>
                <button
                  disabled={savingPoint}
                  onClick={() => void commitLivePoint('OUT')}
                  className="py-3 px-3 rounded-xl bg-rose-500 hover:bg-rose-400 disabled:opacity-50 text-white font-black text-sm flex items-center justify-center gap-1.5 shadow-lg shadow-rose-500/20"
                >
                  <XCircle className="w-4 h-4 stroke-[2.5]" />
                  {savingPoint ? 'Saving...' : 'OUT'}
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2 text-center">
                <div className="rounded-lg bg-slate-950/80 border border-slate-800 py-1.5">
                  <div className="text-[9px] uppercase text-slate-500">Peak Speed</div>
                  <div className="text-sm font-bold font-mono-tabular text-amber-300">
                    {livePeakSpeedKmh.toFixed(1)} km/h
                  </div>
                </div>
                <div className="rounded-lg bg-slate-950/80 border border-slate-800 py-1.5">
                  <div className="text-[9px] uppercase text-slate-500">Live Shots</div>
                  <div className="text-sm font-bold font-mono-tabular text-cyan-300">
                    {liveShotCount}
                  </div>
                </div>
              </div>
            </div>

            {/* Persisted Session Bounce Heatmap + RESET button */}
            <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                    Bounce Heatmap ({heatmapBounces.length})
                  </h3>
                  <div className="text-[9px] text-slate-500">Saved locally across refreshes</div>
                </div>
                <button
                  disabled={heatmapBounces.length === 0}
                  onClick={resetHeatmap}
                  className="px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-[10px] font-bold text-rose-300 inline-flex items-center gap-1 disabled:opacity-40"
                >
                  <RotateCcw className="w-3 h-3" />
                  Reset Heatmap
                </button>
              </div>
              <HeatmapCanvas bounces={heatmapBounces} />
            </div>
          </aside>
        </section>

        {/* Saved Recordings VAR Timeline (with per-item Delete + Clear All) */}
        <section className={`${activeTab === 'replays' ? 'flex flex-col gap-3' : 'hidden'}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5 text-cyan-400" />
              Local Recorded Replays ({varEvents.length})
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
                  onClick={() => void clearVarEvents()}
                  className="px-2 py-1 rounded bg-rose-500/15 border border-rose-500/40 text-[10px] font-bold text-rose-300 inline-flex items-center gap-1"
                  title="Delete all saved recordings from local database"
                >
                  <Trash2 className="w-3 h-3" />
                  Clear All
                </button>
              )}
            </div>
          </div>

          {varEvents.length === 0 ? (
            <div className="p-4 rounded-xl border border-dashed border-slate-800 bg-slate-900/30 text-xs text-slate-400 flex flex-wrap items-center justify-between gap-2">
              <span>
                No saved replays yet. Stream from your phone and press <strong className="text-emerald-400">SCORE</strong> /{' '}
                <strong className="text-rose-400">OUT</strong> (or enable Auto-VAR), or load the demo rallies.
              </span>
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
                  <div
                    key={ev.id}
                    onClick={() => selectVarEvent(ev.id)}
                    className={`group relative shrink-0 text-left px-3 py-2 rounded-xl border transition min-w-[195px] cursor-pointer ${
                      isSel
                        ? 'bg-slate-800 border-cyan-400 shadow-lg shadow-cyan-500/10'
                        : 'bg-slate-900/70 border-slate-800 hover:border-slate-600'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-mono-tabular text-slate-400 inline-flex items-center gap-1">
                        PT {ev.pointNumber}
                        {ev.hasVideoBlob && (
                          <Video className="w-3 h-3 text-cyan-400" aria-label="Has local video clip" />
                        )}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span className="inline-flex items-center gap-0.5 text-[9px] font-bold uppercase">
                          {ev.hitConfirmed ? (
                            <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <XCircle className="w-3 h-3 text-amber-400" />
                          )}
                          {ev.hitConfirmed ? 'HIT' : 'NO HIT'}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void deleteVarEvent(ev.id);
                          }}
                          className="p-1 rounded bg-slate-950/70 hover:bg-rose-500/25 text-slate-400 hover:text-rose-300 border border-transparent hover:border-rose-500/40"
                          title="Delete this recording"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                    <div className={`text-xs font-black mt-0.5 ${isWinner ? 'text-emerald-300' : 'text-rose-300'}`}>
                      {formatVerdictLabel(eff)}
                      {ev.distanceOutCm > 0 ? ` (+${ev.distanceOutCm}cm)` : ''}
                    </div>
                    <div className="text-[10px] font-mono-tabular text-slate-400 mt-0.5">
                      {ev.peakSpeedKmh} km/h • {dur}s clip
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Synchronized VAR Video + 3D Table Viewer */}
        {activeTab === 'replays' && selectedEvent && (
          <VarViewer
            event={selectedEvent}
            videoUrl={replayVideoUrl}
            onOverrideVerdict={(v) => overrideEventVerdict(selectedEvent.id, v)}
          />
        )}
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
              <h3 className="text-sm font-bold text-white">Pair Phone Horizontal Camera</h3>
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
                  className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-sm font-mono-tabular font-bold text-cyan-300"
                />
                <button
                  onClick={() => hostRef.current?.reconnect()}
                  className="px-3 py-1.5 rounded-lg bg-cyan-500/20 border border-cyan-500/40 text-xs font-semibold text-cyan-300 flex items-center gap-1"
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
