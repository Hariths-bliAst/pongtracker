import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  Eye,
  Flashlight,
  FlashlightOff,
  Maximize2,
  PauseCircle,
  Radio,
  RefreshCcw,
  RotateCw,
  Sun,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { BallDetector } from '../cv/detector';
import type { ConnectionState, DetectionCandidate } from '../types/telemetry';
import { CameraPeerSender, normalizeRoomCode } from '../webrtc/peerClient';
import type { ControlMessage } from '../webrtc/protocol';
import { useCameraStream } from '../webrtc/useCameraStream';

const LOCAL_PROC_W = 320;
const LOCAL_PROC_H = 180;

interface RemoteDetectionState {
  detected: boolean;
  x?: number;
  y?: number;
  speedKmh?: number;
  confidence?: number;
  updatedAt: number;
}

export function CameraSender() {
  const [searchParams] = useSearchParams();
  const initialRoom = normalizeRoomCode(searchParams.get('room') ?? 'ppv3d-DEMO');

  const [roomCode, setRoomCode] = useState(initialRoom);
  const [connState, setConnState] = useState<ConnectionState>('idle');
  const [statusMsg, setStatusMsg] = useState('Ready — frame table horizontally, then tap Start');
  const [remotePaused, setRemotePaused] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [wakeRequested, setWakeRequested] = useState(true);

  // Live ball detection self-test state
  const [detectTestOn, setDetectTestOn] = useState(true);
  const [ballColor, setBallColor] = useState<'white' | 'orange'>('white');
  const [localCandidate, setLocalCandidate] = useState<DetectionCandidate | null>(null);
  const [localLastDetectedAt, setLocalLastDetectedAt] = useState(0);
  const [remoteDetection, setRemoteDetection] = useState<RemoteDetectionState | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const senderRef = useRef<CameraPeerSender | null>(null);
  const detectCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const detectorRef = useRef<BallDetector | null>(null);
  const localLastDetectedAtRef = useRef(0);
  const ballColorRef = useRef(ballColor);
  ballColorRef.current = ballColor;
  const fullMask = useMemo(() => new Uint8Array(LOCAL_PROC_W * LOCAL_PROC_H).fill(1), []);

  const {
    config,
    rotation,
    stream,
    error,
    stats,
    torchSupported,
    torchOn,
    wakeLockActive,
    startStream,
    stopStream,
    cycleRotation,
    setRotation,
    lockLandscapeFullscreen,
    toggleTorch,
    setWakeLock,
  } = useCameraStream({
    resolution: '720p',
    fps: 60,
    facingMode: 'environment',
  });

  // Bind active outputStream (rotated or raw) to <video> preview
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (stream) {
      el.srcObject = stream;
      void el.play().catch(() => undefined);
    } else {
      el.srcObject = null;
    }
  }, [stream]);

  // Seamlessly swap rotated/updated stream into active WebRTC MediaConnection
  useEffect(() => {
    if (streaming && stream && senderRef.current) {
      senderRef.current.replaceStream(stream);
    }
  }, [streaming, stream]);

  // Periodically send stream stats over DataChannel
  useEffect(() => {
    if (!streaming || !senderRef.current) return;
    const id = window.setInterval(() => {
      senderRef.current?.sendStatus({
        type: 'status',
        streaming: !remotePaused,
        width: stats.width,
        height: stats.height,
        fps: stats.fps,
      });
    }, 2000);
    return () => window.clearInterval(id);
  }, [streaming, remotePaused, stats]);

  // Lightweight local BallDetector self-test (~12fps) so phone shows "CAN DETECT" live
  useEffect(() => {
    if (!detectTestOn || !stream) {
      setLocalCandidate(null);
      return;
    }

    const canvas = detectCanvasRef.current ?? document.createElement('canvas');
    detectCanvasRef.current = canvas;
    canvas.width = LOCAL_PROC_W;
    canvas.height = LOCAL_PROC_H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    const detector = new BallDetector(LOCAL_PROC_W, LOCAL_PROC_H);
    detectorRef.current = detector;

    const id = window.setInterval(() => {
      const video = videoRef.current;
      if (!video || video.readyState < 2) return;
      ctx.drawImage(video, 0, 0, LOCAL_PROC_W, LOCAL_PROC_H);
      const img = ctx.getImageData(0, 0, LOCAL_PROC_W, LOCAL_PROC_H);
      const hit = detector.detect(img.data, fullMask, {
        ballColor,
        threshold: 24,
      });
      if (hit) {
        localLastDetectedAtRef.current = performance.now();
        setLocalCandidate(hit);
        setLocalLastDetectedAt(localLastDetectedAtRef.current);
      } else if (performance.now() - localLastDetectedAtRef.current > 450) {
        setLocalCandidate(null);
      }
    }, 85);

    return () => {
      window.clearInterval(id);
      detector.reset();
    };
  }, [detectTestOn, stream, ballColor, fullMask]);

  // Cleanup WebRTC sender on unmount
  useEffect(() => {
    return () => {
      senderRef.current?.destroy();
      senderRef.current = null;
    };
  }, []);

  const handleRemoteCommand = async (msg: ControlMessage) => {
    if (msg.type === 'pause') {
      setRemotePaused(true);
      setStatusMsg('Paused by Tablet Dashboard');
      return;
    }
    if (msg.type === 'resume') {
      setRemotePaused(false);
      setStatusMsg('Streaming live');
      return;
    }
    if (msg.type === 'detection') {
      setRemoteDetection({
        detected: msg.detected,
        x: msg.x,
        y: msg.y,
        speedKmh: msg.speedKmh,
        confidence: msg.confidence,
        updatedAt: performance.now(),
      });
      if (msg.ballColor !== ballColorRef.current) {
        setBallColor(msg.ballColor);
      }
      return;
    }
    if (msg.type === 'camera-settings') {
      await startStream({
        fps: msg.fps,
        resolution: msg.resolution,
        facingMode: msg.facingMode ?? config.facingMode,
      });
    }
  };

  const handleStart = async () => {
    const normalized = normalizeRoomCode(roomCode);
    setRoomCode(normalized);
    const nextStream = await startStream();
    if (!nextStream) return;

    if (wakeRequested) {
      await setWakeLock(true);
    }

    senderRef.current?.destroy();
    senderRef.current = new CameraPeerSender(normalized, nextStream, {
      onStateChange: (state, message) => {
        setConnState(state);
        if (message) setStatusMsg(message);
      },
      onControlMessage: (msg) => {
        void handleRemoteCommand(msg);
      },
    });
    setStreaming(true);
  };

  const handleStop = () => {
    senderRef.current?.destroy();
    senderRef.current = null;
    stopStream();
    void setWakeLock(false);
    setStreaming(false);
    setRemotePaused(false);
    setRemoteDetection(null);
    setLocalCandidate(null);
    setConnState('idle');
    setStatusMsg('Stopped');
  };

  const applyLocalSetting = async (patch: Partial<typeof config>) => {
    await startStream(patch);
  };

  // Determine combined detection state (prefer tablet CV feedback if fresh)
  const now = performance.now();
  const hasFreshRemote =
    connState === 'connected' &&
    remoteDetection !== null &&
    now - remoteDetection.updatedAt < 1800;

  const isDetected = hasFreshRemote
    ? Boolean(remoteDetection?.detected)
    : now - localLastDetectedAt < 500;

  const reticlePoint = hasFreshRemote && remoteDetection?.detected && remoteDetection.x !== undefined && remoteDetection.y !== undefined
    ? { x: remoteDetection.x, y: remoteDetection.y }
    : localCandidate
      ? { x: localCandidate.x, y: localCandidate.y }
      : null;

  const badgeColor =
    connState === 'connected'
      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
      : connState === 'reconnecting' || connState === 'connecting'
        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
        : connState === 'error'
          ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
          : 'bg-slate-800/80 text-slate-300 border-slate-700';

  const portraitNeedsRotate = stats.isPortraitRaw && rotation === 0 && Boolean(stream);

  return (
    <div className="relative h-dvh w-full bg-slate-950 text-slate-100 overflow-hidden flex flex-col landscape:flex-row">
      {/* Main Uncropped Camera Viewport */}
      <div className="relative flex-1 min-h-0 min-w-0 bg-black flex items-center justify-center overflow-hidden">
        <video
          ref={videoRef}
          muted
          playsInline
          autoPlay
          className={`w-full h-full object-contain ${
            remotePaused ? 'opacity-40 grayscale' : ''
          }`}
        />

        {/* Subtle Edge Corner Brackets + Live Ball Target Reticle */}
        <svg
          viewBox="0 0 1 1"
          preserveAspectRatio="none"
          className="absolute inset-0 w-full h-full pointer-events-none"
        >
          {/* Corner framing guides */}
          <path
            d="M0.05,0.13 L0.05,0.05 L0.13,0.05 M0.87,0.05 L0.95,0.05 L0.95,0.13 M0.95,0.87 L0.95,0.95 L0.87,0.95 M0.13,0.95 L0.05,0.95 L0.05,0.87"
            fill="none"
            stroke="rgba(34,211,238,0.55)"
            strokeWidth="0.004"
          />
          <line
            x1="0.5"
            y1="0.06"
            x2="0.5"
            y2="0.94"
            stroke="rgba(34,211,238,0.22)"
            strokeWidth="0.002"
            strokeDasharray="0.015 0.015"
          />
          {/* Live detection reticle */}
          {reticlePoint && (
            <g>
              <circle
                cx={reticlePoint.x}
                cy={reticlePoint.y}
                r="0.032"
                fill="rgba(16,185,129,0.18)"
                stroke="#10b981"
                strokeWidth="0.005"
              />
              <circle
                cx={reticlePoint.x}
                cy={reticlePoint.y}
                r="0.008"
                fill="#10b981"
              />
            </g>
          )}
        </svg>

        {/* Top HUD Bar */}
        <div className="absolute top-0 left-0 right-0 z-10 p-2.5 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-b from-slate-950/90 via-slate-950/50 to-transparent">
          <Link
            to="/"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-900/85 border border-slate-700/80 text-[11px] font-medium text-slate-200"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Home
          </Link>

          <div className="flex items-center gap-1.5">
            {/* Live Ball Detection Pill */}
            <div
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[10px] font-bold uppercase tracking-wider backdrop-blur ${
                isDetected
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/60'
                  : 'bg-slate-900/85 text-amber-300 border-amber-500/40'
              }`}
            >
              {isDetected ? (
                <CheckCircle2 className="w-3 h-3 text-emerald-400" />
              ) : (
                <Radio className="w-3 h-3 text-amber-400" />
              )}
              <span>
                {isDetected
                  ? hasFreshRemote && remoteDetection?.speedKmh
                    ? `Detected ${remoteDetection.speedKmh.toFixed(0)} km/h`
                    : 'Ball Detected'
                  : stream
                    ? 'Not Detecting'
                    : 'Cam Off'}
              </span>
            </div>

            {/* WebRTC Connection Pill */}
            <div
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[10px] font-semibold backdrop-blur ${badgeColor}`}
            >
              {connState === 'connected' ? (
                <Wifi className="w-3 h-3" />
              ) : (
                <WifiOff className="w-3 h-3" />
              )}
              <span className="uppercase">{connState}</span>
            </div>
          </div>
        </div>

        {/* One-tap Prompt if Phone OS sends Portrait Video */}
        {portraitNeedsRotate && (
          <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10">
            <button
              onClick={() => setRotation(90)}
              className="px-4 py-2 rounded-xl bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-bold text-xs flex items-center gap-2 shadow-xl shadow-cyan-500/30 animate-pulse"
            >
              <RotateCw className="w-4 h-4" />
              Rotate to Horizontal (16:9)
            </button>
          </div>
        )}

        {/* Subtle Framing Hint */}
        {stream && !portraitNeedsRotate && !remotePaused && (
          <div className="absolute bottom-2 left-1/2 -translate-x-1/2 pointer-events-none">
            <span className="text-[10px] font-mono-tabular uppercase tracking-wider text-slate-200/80 bg-slate-950/65 px-2.5 py-0.5 rounded-full border border-slate-700/60">
              Keep all 4 table corners visible • {rotation}°
            </span>
          </div>
        )}

        {/* Remote Pause Banner */}
        {remotePaused && (
          <div className="relative z-10 px-4 py-2 rounded-xl bg-amber-500/20 border border-amber-400/50 text-amber-200 text-xs font-semibold flex items-center gap-2 backdrop-blur">
            <PauseCircle className="w-4 h-4" />
            Paused remotely by Tablet Dashboard
          </div>
        )}
      </div>

      {/* Controls Panel (Bottom drawer in portrait, compact right rail in landscape) */}
      <div className="relative z-20 shrink-0 landscape:w-64 bg-slate-950/95 border-t landscape:border-t-0 landscape:border-l border-slate-800 p-3 flex flex-col justify-between gap-2.5">
        <div className="space-y-2">
          {error && (
            <div className="px-2.5 py-1.5 rounded-lg bg-rose-500/20 border border-rose-500/40 text-[11px] text-rose-200 leading-snug">
              {error}
            </div>
          )}

          <div className="flex flex-col gap-0.5 text-[10px] text-slate-300 font-mono-tabular">
            <span className="truncate text-slate-200">{statusMsg}</span>
            <span className="text-slate-400">
              {stats.width > 0
                ? `Out ${stats.width}×${stats.height} @ ${stats.fps}fps${
                    rotation !== 0 ? ` (rot ${rotation}°)` : ''
                  }`
                : 'No Camera Signal'}
            </span>
          </div>

          {/* Room Code + Start/Stop */}
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={roomCode}
              disabled={streaming}
              onChange={(e) => setRoomCode(e.target.value)}
              placeholder="ppv3d-XXXX"
              className="flex-1 min-w-0 px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono-tabular font-bold text-cyan-300 disabled:opacity-60 focus:outline-none focus:border-cyan-400"
            />
            {!streaming ? (
              <button
                onClick={() => void handleStart()}
                className="px-4 py-2 rounded-lg bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-bold text-xs flex items-center gap-1.5 shrink-0"
              >
                <Camera className="w-3.5 h-3.5" />
                Start
              </button>
            ) : (
              <button
                onClick={handleStop}
                className="px-4 py-2 rounded-lg bg-rose-500 hover:bg-rose-400 text-white font-bold text-xs shrink-0"
              >
                Stop
              </button>
            )}
          </div>
        </div>

        {/* Ball Detection Test & Color Row */}
        <div className="grid grid-cols-3 gap-1.5">
          <button
            onClick={() => setBallColor('white')}
            className={`py-1.5 rounded-lg text-[10px] font-bold border transition ${
              ballColor === 'white'
                ? 'bg-white text-slate-950 border-white'
                : 'bg-slate-900 text-slate-400 border-slate-700'
            }`}
          >
            White Ball
          </button>
          <button
            onClick={() => setBallColor('orange')}
            className={`py-1.5 rounded-lg text-[10px] font-bold border transition ${
              ballColor === 'orange'
                ? 'bg-orange-400 text-slate-950 border-orange-300'
                : 'bg-slate-900 text-slate-400 border-slate-700'
            }`}
          >
            Orange Ball
          </button>
          <button
            onClick={() => setDetectTestOn((v) => !v)}
            className={`py-1.5 rounded-lg text-[10px] font-semibold border flex items-center justify-center gap-1 ${
              detectTestOn
                ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                : 'bg-slate-900 border-slate-700 text-slate-400'
            }`}
            title="Toggle on-phone detection test"
          >
            <Eye className="w-3 h-3" />
            Test
          </button>
        </div>

        {/* Horizontal Orientation + Camera Settings */}
        <div className="grid grid-cols-4 gap-1.5">
          <button
            onClick={cycleRotation}
            className={`py-2 rounded-lg border text-[10px] font-mono-tabular font-bold flex items-center justify-center gap-1 ${
              rotation !== 0
                ? 'bg-cyan-500/20 border-cyan-400 text-cyan-300'
                : 'bg-slate-900 border-slate-700 text-slate-200'
            }`}
            title="Rotate video feed 90° for horizontal capture"
          >
            <RotateCw className="w-3.5 h-3.5" />
            {rotation}°
          </button>

          <button
            onClick={() => void lockLandscapeFullscreen()}
            className="py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 flex items-center justify-center"
            title="Fullscreen landscape mode"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={() =>
              void applyLocalSetting({
                resolution: config.resolution === '720p' ? '1080p' : '720p',
              })
            }
            className="py-2 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-semibold font-mono-tabular text-slate-200"
          >
            {config.resolution}
          </button>

          <button
            onClick={() =>
              void applyLocalSetting({
                fps: config.fps === 60 ? 30 : 60,
              })
            }
            className="py-2 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-semibold font-mono-tabular text-slate-200"
          >
            {config.fps}fps
          </button>
        </div>

        <div className="grid grid-cols-3 gap-1.5">
          <button
            onClick={() =>
              void applyLocalSetting({
                facingMode: config.facingMode === 'environment' ? 'user' : 'environment',
              })
            }
            className="py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 flex items-center justify-center gap-1 text-[10px]"
            title="Flip camera"
          >
            <RefreshCcw className="w-3.5 h-3.5" />
            Flip
          </button>

          <button
            onClick={() => {
              const next = !wakeRequested;
              setWakeRequested(next);
              if (streaming) void setWakeLock(next);
            }}
            className={`py-1.5 rounded-lg border text-[10px] font-semibold flex items-center justify-center gap-1 ${
              wakeLockActive || wakeRequested
                ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                : 'bg-slate-900 border-slate-700 text-slate-400'
            }`}
            title="Keep screen awake"
          >
            <Sun className="w-3.5 h-3.5" />
            Awake
          </button>

          <button
            disabled={!torchSupported}
            onClick={() => void toggleTorch()}
            className={`py-1.5 rounded-lg border flex items-center justify-center gap-1 text-[10px] disabled:opacity-35 ${
              torchOn
                ? 'bg-cyan-500/20 border-cyan-400 text-cyan-300'
                : 'bg-slate-900 border-slate-700 text-slate-200'
            }`}
            title="Toggle flash"
          >
            {torchOn ? <Flashlight className="w-3.5 h-3.5" /> : <FlashlightOff className="w-3.5 h-3.5" />}
            Light
          </button>
        </div>
      </div>
    </div>
  );
}
