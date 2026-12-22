import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Flag,
  Pause,
  Play,
  XCircle,
} from 'lucide-react';
import { PROC_HEIGHT, PROC_WIDTH } from '../cv/ballDetector';
import {
  type CameraPreset,
  formatVerdictLabel,
  type PointVerdict,
  type VarEvent,
} from '../types/telemetry';
import { TableScene } from './TableScene';

export interface VarViewerProps {
  event: VarEvent;
  /** Optional raw video URL to display synchronized alongside 3D replay. */
  videoUrl?: string | null;
  /** Optional manual override handler. */
  onOverrideVerdict?: (verdict: PointVerdict) => void;
  className?: string;
}

const SPEEDS = [0.1, 0.25, 0.5, 1] as const;

export function VarViewer({
  event,
  videoUrl,
  onOverrideVerdict,
  className = '',
}: VarViewerProps) {
  const [cursorIndex, setCursorIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(0.5);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('iso');
  const videoRef = useRef<HTMLVideoElement | null>(null);

  // Reset cursor whenever a new VAR event is selected
  useEffect(() => {
    setCursorIndex(0);
    setPlaying(true);
  }, [event.id]);

  const samples = event.samples;
  const durationSec = Math.max(0.2, event.clipEndSec - event.clipStartSec);
  const activeSample = samples[cursorIndex] ?? null;
  const activeTimeSec = activeSample ? activeSample.t / 1000 : event.clipStartSec;

  // Find bat boxes near current timestamp (±70ms)
  const activeBats = useMemo(() => {
    if (!activeSample) return [];
    return event.batSamples.filter((b) => Math.abs(b.t - activeSample.t) <= 75);
  }, [event.batSamples, activeSample]);

  // Playback loop synchronized to cursorIndex
  useEffect(() => {
    if (!playing || samples.length < 2) return;
    let raf = 0;
    let lastTs = performance.now();
    let floatIdx = cursorIndex;

    const avgDtMs =
      (samples[samples.length - 1].t - samples[0].t) / Math.max(1, samples.length - 1);
    const fps = Math.max(10, Math.min(90, 1000 / Math.max(10, avgDtMs)));

    const tick = (now: number) => {
      const dtSec = Math.min(0.05, (now - lastTs) / 1000);
      lastTs = now;
      floatIdx = (floatIdx + dtSec * fps * speed) % samples.length;
      setCursorIndex(Math.floor(floatIdx));
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, samples]);

  // Keep optional <video> seeked to active VAR timestamp
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !videoUrl) return;
    if (Math.abs(vid.currentTime - activeTimeSec) > 0.04) {
      vid.currentTime = Math.max(0, Math.min(event.clipEndSec, activeTimeSec));
    }
  }, [activeTimeSec, videoUrl, event.clipEndSec]);

  const jumpToSec = (targetSec: number) => {
    setPlaying(false);
    if (samples.length === 0) return;
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < samples.length; i++) {
      const diff = Math.abs(samples[i].t / 1000 - targetSec);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    setCursorIndex(bestIdx);
  };

  const handleSaveFramePng = () => {
    const vid = videoRef.current;
    if (!vid || vid.readyState < 2) return;
    const canvas = document.createElement('canvas');
    canvas.width = vid.videoWidth || 1280;
    canvas.height = vid.videoHeight || 720;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `pong-ml-pt${event.pointNumber}-${activeTimeSec.toFixed(2)}s.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const effectiveVerdict = event.manualOverride ?? event.verdict;
  const isWinner = effectiveVerdict === 'MISSED_RETURN';
  const verdictTone = isWinner
    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/50'
    : 'bg-rose-500/20 text-rose-300 border-rose-400/50';

  const progressPct = (sec: number) =>
    Math.max(0, Math.min(100, ((sec - event.clipStartSec) / durationSec) * 100));

  return (
    <div className={`rounded-2xl border border-slate-800 bg-slate-900/50 overflow-hidden flex flex-col ${className}`}>
      {/* Verdict & Bat-Contact Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-800 bg-slate-900/90">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-mono-tabular font-bold text-slate-400">
            PT {event.pointNumber}
          </span>
          <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-xs font-black uppercase tracking-wide ${verdictTone}`}>
            {formatVerdictLabel(effectiveVerdict)}
            {event.distanceOutCm > 0 && ` (+${event.distanceOutCm} cm)`}
          </span>

          {/* HIT / NO-HIT Bat Contact Badge */}
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-bold uppercase tracking-wider ${
              event.hitConfirmed
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                : 'bg-amber-500/15 text-amber-300 border-amber-500/40'
            }`}
          >
            {event.hitConfirmed ? (
              <CheckCircle2 className="w-3 h-3" />
            ) : (
              <XCircle className="w-3 h-3" />
            )}
            {event.hitConfirmed ? 'HIT' : 'NO HIT'}
            {event.minBatDistPx < 900 && (
              <span className="font-mono-tabular opacity-80">• {event.minBatDistPx}px</span>
            )}
          </span>

          {event.reviewSuggested && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/50 text-[10px] font-bold text-amber-200">
              <AlertTriangle className="w-3 h-3" />
              Review
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {onOverrideVerdict && (
            <label className="inline-flex items-center gap-1 text-[10px] text-slate-400">
              <Flag className="w-3 h-3" />
              <select
                value={effectiveVerdict}
                onChange={(e) => onOverrideVerdict(e.target.value as PointVerdict)}
                className="bg-slate-950 border border-slate-700 rounded px-1.5 py-0.5 text-[10px] text-slate-200"
              >
                <option value="MISSED_RETURN">Clean Winner</option>
                <option value="OUT_LONG">Out Long</option>
                <option value="OUT_WIDE">Out Wide</option>
                <option value="NET_FAULT">Net Fault</option>
                <option value="DOUBLE_BOUNCE">Double Bounce</option>
                <option value="NO_CONTACT_FAULT">No Bat Contact</option>
              </select>
            </label>
          )}
          <div className="flex items-center gap-0.5">
            {(['iso', 'top', 'side', 'pov'] as CameraPreset[]).map((p) => (
              <button
                key={p}
                onClick={() => setCameraPreset(p)}
                className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase ${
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
      </div>

      {/* Side-by-Side Synchronized Video + 3D VAR Viewport */}
      <div className={`grid grid-cols-1 ${videoUrl ? 'lg:grid-cols-2' : ''} gap-0 bg-slate-950`}>
        {videoUrl && (
          <div className="relative aspect-video bg-black border-b lg:border-b-0 lg:border-r border-slate-800 overflow-hidden">
            <video
              ref={videoRef}
              src={videoUrl}
              muted
              playsInline
              className="w-full h-full object-contain"
            />
            {/* Ball & Bat Bounding Box SVG Overlay */}
            <svg
              viewBox={`0 0 ${PROC_WIDTH} ${PROC_HEIGHT}`}
              preserveAspectRatio="none"
              className="absolute inset-0 w-full h-full pointer-events-none"
            >
              {activeBats.map((bat, i) => (
                <g key={i}>
                  <rect
                    x={bat.bbox.minX}
                    y={bat.bbox.minY}
                    width={Math.max(8, bat.bbox.maxX - bat.bbox.minX)}
                    height={Math.max(8, bat.bbox.maxY - bat.bbox.minY)}
                    fill={bat.color === 'red' ? 'rgba(244,63,94,0.16)' : 'rgba(251,191,36,0.16)'}
                    stroke={bat.color === 'red' ? '#f43f5e' : '#fbbf24'}
                    strokeWidth="2"
                  />
                  <text
                    x={bat.bbox.minX}
                    y={Math.max(10, bat.bbox.minY - 3)}
                    fill="#fde68a"
                    fontSize="10"
                    fontWeight="bold"
                  >
                    BAT ({bat.color})
                  </text>
                </g>
              ))}
              {activeSample && (
                <circle
                  cx={activeSample.px * PROC_WIDTH}
                  cy={activeSample.py * PROC_HEIGHT}
                  r="6"
                  fill="none"
                  stroke="#10b981"
                  strokeWidth="2"
                />
              )}
            </svg>

            <button
              onClick={handleSaveFramePng}
              className="absolute bottom-2 right-2 px-2 py-1 rounded-lg bg-slate-950/80 border border-slate-700 text-[10px] font-semibold text-slate-200 hover:border-cyan-400 inline-flex items-center gap-1"
              title="Export current frame as PNG for ML training dataset"
            >
              <Camera className="w-3 h-3 text-cyan-400" />
              Save Frame
            </button>
          </div>
        )}

        <div className="relative h-[300px] sm:h-[360px] lg:h-auto lg:min-h-[340px]">
          <TableScene
            samples={samples}
            bounces={event.bounces}
            contacts={event.contacts}
            verdict={effectiveVerdict}
            cursorIndex={cursorIndex}
            cameraPreset={cameraPreset}
          />

          {/* Floating Speed / Height / TrackState Readout */}
          {activeSample && (
            <div className="absolute top-3 left-3 flex flex-wrap gap-2 pointer-events-none">
              <div className="px-2.5 py-1 rounded-lg bg-slate-950/80 border border-slate-700/70 backdrop-blur">
                <div className="text-[9px] uppercase text-slate-400">Speed</div>
                <div className="text-sm font-bold font-mono-tabular text-cyan-300">
                  {activeSample.speedKmh.toFixed(1)} <span className="text-[10px] text-slate-400">km/h</span>
                </div>
              </div>
              <div className="px-2.5 py-1 rounded-lg bg-slate-950/80 border border-slate-700/70 backdrop-blur">
                <div className="text-[9px] uppercase text-slate-400">Height</div>
                <div className="text-sm font-bold font-mono-tabular text-slate-100">
                  {activeSample.estZ.toFixed(0)} <span className="text-[10px] text-slate-400">cm</span>
                </div>
              </div>
              <div className="px-2.5 py-1 rounded-lg bg-slate-950/80 border border-slate-700/70 backdrop-blur">
                <div className="text-[9px] uppercase text-slate-400">Clip</div>
                <div className="text-sm font-bold font-mono-tabular text-amber-300">
                  {durationSec.toFixed(2)}s
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Causal VAR Timeline Bookmarks & Transport Controls */}
      <div className="p-3 border-t border-slate-800 bg-slate-950/90 space-y-2.5">
        {/* Bookmark Pills */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              onClick={() => jumpToSec(event.bookmarks.originMarkerSec)}
              className="px-2 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-500/40 text-cyan-300 font-semibold hover:bg-cyan-500/25"
            >
              ● Origin ({event.bookmarks.originMarkerSec.toFixed(2)}s)
            </button>
            {event.bookmarks.netCrossMarkerSec !== null && (
              <button
                onClick={() => jumpToSec(event.bookmarks.netCrossMarkerSec!)}
                className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-300 font-semibold hover:bg-amber-500/25"
              >
                ● Net ({event.bookmarks.netCrossMarkerSec.toFixed(2)}s)
              </button>
            )}
            <button
              onClick={() => jumpToSec(event.bookmarks.decisiveEventMarkerSec)}
              className="px-2 py-0.5 rounded-full bg-rose-500/15 border border-rose-500/40 text-rose-300 font-semibold hover:bg-rose-500/25"
            >
              ● Impact ({event.bookmarks.decisiveEventMarkerSec.toFixed(2)}s)
            </button>
          </div>
          <span className="font-mono-tabular text-slate-400">
            {activeTimeSec.toFixed(2)}s / {event.clipEndSec.toFixed(2)}s
          </span>
        </div>

        {/* Scrubber with visual bookmark ticks */}
        <div className="relative flex items-center">
          <input
            type="range"
            min={0}
            max={Math.max(0, samples.length - 1)}
            value={cursorIndex}
            onChange={(e) => {
              setPlaying(false);
              setCursorIndex(Number(e.target.value));
            }}
            className="w-full accent-cyan-400 h-1.5 cursor-pointer relative z-10"
          />
          <span
            style={{ left: `${progressPct(event.bookmarks.originMarkerSec)}%` }}
            className="absolute w-1.5 h-3 bg-cyan-400/80 rounded-sm pointer-events-none"
          />
          {event.bookmarks.netCrossMarkerSec !== null && (
            <span
              style={{ left: `${progressPct(event.bookmarks.netCrossMarkerSec)}%` }}
              className="absolute w-1.5 h-3 bg-amber-400/80 rounded-sm pointer-events-none"
            />
          )}
          <span
            style={{ left: `${progressPct(event.bookmarks.decisiveEventMarkerSec)}%` }}
            className="absolute w-1.5 h-3 bg-rose-400/80 rounded-sm pointer-events-none"
          />
        </div>

        {/* Playback & Frame-Step Controls */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => {
                setPlaying(false);
                setCursorIndex((i) => Math.max(0, i - 1));
              }}
              className="p-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 hover:border-cyan-400"
              title="Previous frame"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              onClick={() => setPlaying((p) => !p)}
              className="px-3 py-1.5 rounded-lg bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-bold text-xs inline-flex items-center gap-1"
            >
              {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              {playing ? 'Pause' : 'Play'}
            </button>
            <button
              onClick={() => {
                setPlaying(false);
                setCursorIndex((i) => Math.min(Math.max(0, samples.length - 1), i + 1));
              }}
              className="p-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 hover:border-cyan-400"
              title="Next frame"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          <div className="flex items-center gap-1">
            {SPEEDS.map((s) => (
              <button
                key={s}
                onClick={() => setSpeed(s)}
                className={`px-2 py-1 rounded text-[11px] font-mono-tabular font-semibold ${
                  speed === s
                    ? 'bg-slate-700 text-cyan-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {s}x
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
