import { type ChangeEvent, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  Camera,
  Download,
  Film,
  Flashlight,
  FlashlightOff,
  Mic,
  MicOff,
  RefreshCcw,
  RotateCw,
  Square,
  Sun,
  Upload,
} from 'lucide-react';
import { useAppStore } from '../app/store';
import { useCameraRecorder } from '../capture/useCameraRecorder';

function formatElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const d = Math.floor((sec % 1) * 10);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${d}`;
}

export function RecordPage() {
  const navigate = useNavigate();
  const setActiveClip = useAppStore((s) => s.setActiveClip);

  const [previewOn, setPreviewOn] = useState(false);
  const [wakeRequested, setWakeRequested] = useState(true);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const {
    config,
    rotation,
    stream,
    error,
    stats,
    isRecording,
    elapsedSec,
    lastClip,
    audioLevel,
    torchSupported,
    torchOn,
    wakeLockActive,
    startStream,
    stopStream,
    startRecording,
    stopRecording,
    downloadLastClip,
    cycleRotation,
    setRotation,
    toggleTorch,
    setWakeLock,
  } = useCameraRecorder({
    resolution: '720p',
    fps: 60,
    facingMode: 'environment',
    audioAssist: false,
  });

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

  const handleEnablePreview = async () => {
    const next = await startStream();
    if (next) {
      setPreviewOn(true);
      if (wakeRequested) await setWakeLock(true);
    }
  };

  const handleDisablePreview = () => {
    if (isRecording) stopRecording();
    stopStream();
    void setWakeLock(false);
    setPreviewOn(false);
  };

  const handleSendToVar = () => {
    if (!lastClip) return;
    setActiveClip(lastClip.url, lastClip.name, lastClip.durationSec, lastClip.audioSpikesSec);
    navigate('/replay');
  };

  const handleImportFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    setActiveClip(url, file.name, 0, []);
    navigate('/replay');
  };

  const portraitNeedsRotate = stats.isPortraitRaw && rotation === 0 && Boolean(stream);

  return (
    <div className="relative h-dvh w-full bg-slate-950 text-slate-100 overflow-hidden flex flex-col landscape:flex-row">
      {/* Uncropped Camera Viewport */}
      <div className="relative flex-1 min-h-0 min-w-0 bg-black flex items-center justify-center overflow-hidden">
        <video
          ref={videoRef}
          muted
          playsInline
          autoPlay
          className="w-full h-full object-contain"
        />

        {/* Framing Corner Brackets */}
        <svg
          viewBox="0 0 1 1"
          preserveAspectRatio="none"
          className="absolute inset-0 w-full h-full pointer-events-none"
        >
          <path
            d="M0.05,0.13 L0.05,0.05 L0.13,0.05 M0.87,0.05 L0.95,0.05 L0.95,0.13 M0.95,0.87 L0.95,0.95 L0.87,0.95 M0.13,0.95 L0.05,0.95 L0.05,0.87"
            fill="none"
            stroke={isRecording ? 'rgba(244,63,94,0.8)' : 'rgba(34,211,238,0.55)'}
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
        </svg>

        {/* Top HUD */}
        <div className="absolute top-0 left-0 right-0 z-10 p-2.5 flex items-center justify-between gap-2 bg-gradient-to-b from-slate-950/90 to-transparent">
          <Link
            to="/"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-900/85 border border-slate-700 text-[11px] font-medium text-slate-200"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Home
          </Link>

          <div className="flex items-center gap-2">
            {isRecording && (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-rose-500/25 border border-rose-400 text-[11px] font-mono-tabular font-bold text-rose-200">
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
                REC {formatElapsed(elapsedSec)}
              </div>
            )}
            <Link
              to="/replay"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-900/85 border border-slate-700 text-[11px] font-semibold text-cyan-300"
            >
              <Film className="w-3.5 h-3.5" />
              VAR Lab
            </Link>
          </div>
        </div>

        {!previewOn && (
          <div className="relative z-10 flex flex-col items-center gap-3 p-6 text-center">
            <Camera className="w-10 h-10 text-slate-500" />
            <div className="text-sm font-bold text-slate-200">Offline Overhead Recorder</div>
            <p className="text-xs text-slate-400 max-w-xs">
              Record locally in landscape (720p/1080p, 60fps preferred) or import an existing video
              for offline ball + bat VAR analysis.
            </p>
            <div className="flex flex-wrap justify-center gap-2">
              <button
                onClick={() => void handleEnablePreview()}
                className="px-4 py-2 rounded-xl bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-bold text-xs inline-flex items-center gap-1.5"
              >
                <Camera className="w-4 h-4" />
                Open Camera
              </button>
              <button
                onClick={() => fileInputRef.current?.click()}
                className="px-4 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-200 font-semibold text-xs inline-flex items-center gap-1.5"
              >
                <Upload className="w-4 h-4 text-cyan-400" />
                Import Video
              </button>
            </div>
          </div>
        )}

        {portraitNeedsRotate && (
          <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10">
            <button
              onClick={() => setRotation(90)}
              className="px-4 py-2 rounded-xl bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-bold text-xs flex items-center gap-2 shadow-xl animate-pulse"
            >
              <RotateCw className="w-4 h-4" />
              Rotate to Horizontal (16:9)
            </button>
          </div>
        )}
      </div>

      {/* Controls Sidebar / Drawer */}
      <div className="relative z-20 shrink-0 landscape:w-64 bg-slate-950/95 border-t landscape:border-t-0 landscape:border-l border-slate-800 p-3 flex flex-col justify-between gap-2.5">
        <input
          ref={fileInputRef}
          type="file"
          accept="video/*"
          className="hidden"
          onChange={handleImportFile}
        />

        <div className="space-y-2">
          {error && (
            <div className="px-2.5 py-1.5 rounded-lg bg-rose-500/20 border border-rose-500/40 text-[11px] text-rose-200">
              {error}
            </div>
          )}

          <div className="text-[10px] font-mono-tabular text-slate-400 flex items-center justify-between">
            <span>
              {stats.width > 0
                ? `${stats.width}×${stats.height} @ ${stats.fps}fps`
                : 'Camera Off'}
            </span>
            {config.audioAssist && isRecording && (
              <span className="text-emerald-300">
                Mic {Math.round(audioLevel * 100)}%
              </span>
            )}
          </div>

          {/* Primary Record / Stop */}
          <div className="flex gap-2">
            {!previewOn ? (
              <button
                onClick={() => void handleEnablePreview()}
                className="flex-1 py-2.5 rounded-xl bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-bold text-xs inline-flex items-center justify-center gap-1.5"
              >
                <Camera className="w-4 h-4" />
                Open Camera
              </button>
            ) : !isRecording ? (
              <button
                onClick={startRecording}
                className="flex-1 py-2.5 rounded-xl bg-rose-500 hover:bg-rose-400 text-white font-black text-xs inline-flex items-center justify-center gap-2 shadow-lg shadow-rose-500/25"
              >
                <span className="w-2.5 h-2.5 rounded-full bg-white" />
                RECORD
              </button>
            ) : (
              <button
                onClick={stopRecording}
                className="flex-1 py-2.5 rounded-xl bg-slate-100 hover:bg-white text-slate-950 font-black text-xs inline-flex items-center justify-center gap-1.5"
              >
                <Square className="w-3.5 h-3.5 fill-slate-950" />
                STOP ({formatElapsed(elapsedSec)})
              </button>
            )}

            {previewOn && !isRecording && (
              <button
                onClick={handleDisablePreview}
                className="px-3 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-[11px] font-semibold text-slate-300"
              >
                Off
              </button>
            )}
          </div>

          {/* Recorded Clip Handoff Card */}
          {lastClip && !isRecording && (
            <div className="p-2.5 rounded-xl bg-slate-900 border border-emerald-500/40 space-y-2">
              <div className="text-[11px] font-semibold text-emerald-300 truncate">
                Saved: {lastClip.name} ({lastClip.durationSec}s)
              </div>
              {lastClip.audioSpikesSec.length > 0 && (
                <div className="text-[10px] text-slate-400 font-mono-tabular">
                  {lastClip.audioSpikesSec.length} audio hit peak(s) captured
                </div>
              )}
              <div className="flex gap-1.5">
                <button
                  onClick={handleSendToVar}
                  className="flex-1 py-1.5 rounded-lg bg-cyan-400 text-slate-950 font-bold text-[11px]"
                >
                  Analyze Clip →
                </button>
                <button
                  onClick={downloadLastClip}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200"
                  title="Download video file"
                >
                  <Download className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Camera Controls Grid */}
        <div className="space-y-1.5">
          <div className="grid grid-cols-4 gap-1.5">
            <button
              onClick={cycleRotation}
              disabled={isRecording}
              className={`py-2 rounded-lg border text-[10px] font-mono-tabular font-bold flex items-center justify-center gap-0.5 disabled:opacity-40 ${
                rotation !== 0
                  ? 'bg-cyan-500/20 border-cyan-400 text-cyan-300'
                  : 'bg-slate-900 border-slate-700 text-slate-200'
              }`}
              title="Rotate 90° for horizontal capture"
            >
              <RotateCw className="w-3 h-3" />
              {rotation}°
            </button>
            <button
              disabled={isRecording}
              onClick={() =>
                void startStream({ resolution: config.resolution === '720p' ? '1080p' : '720p' })
              }
              className="py-2 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-mono-tabular font-semibold text-slate-200 disabled:opacity-40"
            >
              {config.resolution}
            </button>
            <button
              disabled={isRecording}
              onClick={() => void startStream({ fps: config.fps === 60 ? 30 : 60 })}
              className="py-2 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-mono-tabular font-semibold text-slate-200 disabled:opacity-40"
            >
              {config.fps}fps
            </button>
            <button
              disabled={isRecording}
              onClick={() =>
                void startStream({
                  facingMode: config.facingMode === 'environment' ? 'user' : 'environment',
                })
              }
              className="py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 flex items-center justify-center disabled:opacity-40"
              title="Flip camera"
            >
              <RefreshCcw className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <button
              disabled={isRecording}
              onClick={() => void startStream({ audioAssist: !config.audioAssist })}
              className={`py-1.5 rounded-lg border text-[10px] font-semibold flex items-center justify-center gap-1 disabled:opacity-40 ${
                config.audioAssist
                  ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                  : 'bg-slate-900 border-slate-700 text-slate-400'
              }`}
              title="Capture audio transient peaks to assist hit detection"
            >
              {config.audioAssist ? <Mic className="w-3.5 h-3.5" /> : <MicOff className="w-3.5 h-3.5" />}
              Audio
            </button>

            <button
              onClick={() => {
                const next = !wakeRequested;
                setWakeRequested(next);
                if (previewOn) void setWakeLock(next);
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
    </div>
  );
}
