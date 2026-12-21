import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Camera,
  Flashlight,
  FlashlightOff,
  PauseCircle,
  RefreshCcw,
  Sun,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { ConnectionState } from '../types/telemetry';
import { CameraPeerSender, normalizeRoomCode } from '../webrtc/peerClient';
import type { ControlMessage } from '../webrtc/protocol';
import { useCameraStream } from '../webrtc/useCameraStream';

export function CameraSender() {
  const [searchParams] = useSearchParams();
  const initialRoom = normalizeRoomCode(searchParams.get('room') ?? 'ppv3d-DEMO');

  const [roomCode, setRoomCode] = useState(initialRoom);
  const [connState, setConnState] = useState<ConnectionState>('idle');
  const [statusMsg, setStatusMsg] = useState('Ready to stream overhead video');
  const [remotePaused, setRemotePaused] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [wakeRequested, setWakeRequested] = useState(true);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const senderRef = useRef<CameraPeerSender | null>(null);

  const {
    config,
    stream,
    error,
    stats,
    torchSupported,
    torchOn,
    wakeLockActive,
    startStream,
    stopStream,
    toggleTorch,
    setWakeLock,
  } = useCameraStream({
    resolution: '720p',
    fps: 60,
    facingMode: 'environment',
  });

  // Bind MediaStream to <video> element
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

  // Cleanup on unmount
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
      setStatusMsg('Streaming to Dashboard');
      return;
    }
    if (msg.type === 'camera-settings') {
      const next = await startStream({
        fps: msg.fps,
        resolution: msg.resolution,
        facingMode: msg.facingMode ?? config.facingMode,
      });
      if (next && senderRef.current) {
        senderRef.current.replaceStream(next);
      }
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
    setConnState('idle');
    setStatusMsg('Stopped');
  };

  const applyLocalSetting = async (patch: Partial<typeof config>) => {
    if (!streaming) {
      // Update config by starting preview only when already streaming
      await startStream(patch);
      return;
    }
    const nextStream = await startStream(patch);
    if (nextStream && senderRef.current) {
      senderRef.current.replaceStream(nextStream);
    }
  };

  const badgeColor =
    connState === 'connected'
      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
      : connState === 'reconnecting' || connState === 'connecting'
        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
        : connState === 'error'
          ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
          : 'bg-slate-800/80 text-slate-300 border-slate-700';

  return (
    <div className="relative h-dvh w-full bg-slate-950 text-slate-100 overflow-hidden flex flex-col">
      {/* Fullscreen Camera Preview */}
      <video
        ref={videoRef}
        muted
        playsInline
        autoPlay
        className={`absolute inset-0 w-full h-full object-cover ${
          remotePaused ? 'opacity-40 grayscale' : ''
        }`}
      />

      {/* Overhead Table Framing Guide */}
      <div className="absolute inset-0 pointer-events-none flex items-center justify-center p-8">
        <div className="w-full max-w-2xl aspect-[274/152.5] border-2 border-dashed border-cyan-400/50 rounded-xl relative">
          <span className="absolute -top-6 left-1/2 -translate-x-1/2 text-[10px] font-mono-tabular uppercase tracking-widest text-cyan-300 bg-slate-950/70 px-2 py-0.5 rounded">
            Align Table Inside Frame
          </span>
          <div className="absolute inset-y-0 left-1/2 w-px bg-cyan-400/40" />
        </div>
      </div>

      {/* Top HUD */}
      <div className="relative z-10 p-3 flex items-center justify-between gap-2 bg-gradient-to-b from-slate-950/90 via-slate-950/60 to-transparent">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-900/80 border border-slate-700/80 text-xs font-medium text-slate-200"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Home
        </Link>

        <div className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-semibold ${badgeColor}`}>
          {connState === 'connected' ? (
            <Wifi className="w-3.5 h-3.5" />
          ) : (
            <WifiOff className="w-3.5 h-3.5" />
          )}
          <span className="uppercase">{connState}</span>
        </div>
      </div>

      {/* Remote Pause Banner */}
      {remotePaused && (
        <div className="relative z-10 mx-auto mt-6 px-4 py-2 rounded-xl bg-amber-500/20 border border-amber-400/50 text-amber-200 text-xs font-semibold flex items-center gap-2 backdrop-blur">
          <PauseCircle className="w-4 h-4" />
          Paused remotely by Tablet Dashboard
        </div>
      )}

      {/* Bottom Controls Drawer */}
      <div className="relative z-10 mt-auto p-4 bg-gradient-to-t from-slate-950 via-slate-950/90 to-transparent space-y-3">
        {error && (
          <div className="px-3 py-2 rounded-lg bg-rose-500/20 border border-rose-500/40 text-xs text-rose-200">
            {error}
          </div>
        )}

        <div className="flex items-center justify-between text-[11px] text-slate-300 font-mono-tabular">
          <span className="truncate">{statusMsg}</span>
          <span>
            {stats.width > 0 ? `${stats.width}×${stats.height} @ ${stats.fps}fps` : 'No Signal'}
          </span>
        </div>

        {/* Room Code Input (editable while idle) */}
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={roomCode}
            disabled={streaming}
            onChange={(e) => setRoomCode(e.target.value)}
            placeholder="ppv3d-XXXX"
            className="flex-1 px-3 py-2.5 rounded-xl bg-slate-900/90 border border-slate-700 text-sm font-mono-tabular font-bold text-cyan-300 disabled:opacity-60 focus:outline-none focus:border-cyan-400"
          />
          {!streaming ? (
            <button
              onClick={() => void handleStart()}
              className="px-5 py-2.5 rounded-xl bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-bold text-sm flex items-center gap-2 shadow-lg shadow-cyan-500/20"
            >
              <Camera className="w-4 h-4" />
              Start
            </button>
          ) : (
            <button
              onClick={handleStop}
              className="px-5 py-2.5 rounded-xl bg-rose-500 hover:bg-rose-400 text-white font-bold text-sm"
            >
              Stop
            </button>
          )}
        </div>

        {/* Quick Camera Settings Strip */}
        <div className="grid grid-cols-5 gap-1.5">
          <button
            onClick={() =>
              void applyLocalSetting({
                resolution: config.resolution === '720p' ? '1080p' : '720p',
              })
            }
            className="py-2 rounded-lg bg-slate-900/90 border border-slate-700 text-[11px] font-semibold font-mono-tabular text-slate-200"
          >
            {config.resolution}
          </button>

          <button
            onClick={() =>
              void applyLocalSetting({
                fps: config.fps === 60 ? 30 : 60,
              })
            }
            className="py-2 rounded-lg bg-slate-900/90 border border-slate-700 text-[11px] font-semibold font-mono-tabular text-slate-200"
          >
            {config.fps}fps
          </button>

          <button
            onClick={() =>
              void applyLocalSetting({
                facingMode: config.facingMode === 'environment' ? 'user' : 'environment',
              })
            }
            className="py-2 rounded-lg bg-slate-900/90 border border-slate-700 text-slate-200 flex items-center justify-center"
            title="Flip camera"
          >
            <RefreshCcw className="w-4 h-4" />
          </button>

          <button
            onClick={() => {
              const next = !wakeRequested;
              setWakeRequested(next);
              if (streaming) void setWakeLock(next);
            }}
            className={`py-2 rounded-lg border text-[11px] font-semibold flex items-center justify-center gap-1 ${
              wakeLockActive || wakeRequested
                ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                : 'bg-slate-900/90 border-slate-700 text-slate-400'
            }`}
            title="Keep screen awake"
          >
            <Sun className="w-4 h-4" />
          </button>

          <button
            disabled={!torchSupported}
            onClick={() => void toggleTorch()}
            className={`py-2 rounded-lg border flex items-center justify-center disabled:opacity-35 ${
              torchOn
                ? 'bg-cyan-500/20 border-cyan-400 text-cyan-300'
                : 'bg-slate-900/90 border-slate-700 text-slate-200'
            }`}
            title="Toggle flash"
          >
            {torchOn ? <Flashlight className="w-4 h-4" /> : <FlashlightOff className="w-4 h-4" />}
          </button>
        </div>
      </div>
    </div>
  );
}
