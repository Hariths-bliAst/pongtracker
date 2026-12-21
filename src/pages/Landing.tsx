import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import QRCode from 'qrcode';
import {
  Activity,
  Camera,
  Check,
  Copy,
  Crosshair,
  Gauge,
  LayoutDashboard,
  Pause,
  Play,
  QrCode,
  RefreshCw,
  Video,
  Zap,
} from 'lucide-react';
import { useAppStore } from '../app/store';
import { TableScene } from '../scene/TableScene';
import type { CameraPreset, DemoRallyFixture } from '../types/telemetry';
import { generateRoomCode, normalizeRoomCode } from '../webrtc/peerClient';

export function Landing() {
  const roomCode = useAppStore((s) => s.roomCode);
  const setRoomCode = useAppStore((s) => s.setRoomCode);

  const [fixture, setFixture] = useState<DemoRallyFixture | null>(null);
  const [cursorIndex, setCursorIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState<0.25 | 0.5 | 1>(1);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('iso');
  const [qrUrl, setQrUrl] = useState<string>('');
  const [copied, setCopied] = useState(false);

  // Load deterministic demo rally fixture using dynamic Vite BASE_URL
  useEffect(() => {
    let active = true;
    const url = `${import.meta.env.BASE_URL}demo-rally.json`;
    fetch(url)
      .then((res) => (res.ok ? (res.json() as Promise<DemoRallyFixture>) : null))
      .then((data) => {
        if (active && data && Array.isArray(data.samples)) {
          setFixture(data);
        }
      })
      .catch(() => {
        // Fixture unavailable — 3D table still renders cleanly
      });
    return () => {
      active = false;
    };
  }, []);

  // Animate demo playback
  useEffect(() => {
    if (!fixture || !playing || fixture.samples.length === 0) return;
    let raf = 0;
    let lastTs = performance.now();
    let floatIdx = cursorIndex;

    const tick = (now: number) => {
      const dtSec = Math.min(0.05, (now - lastTs) / 1000);
      lastTs = now;
      floatIdx = (floatIdx + dtSec * fixture.fps * speed) % fixture.samples.length;
      setCursorIndex(Math.floor(floatIdx));
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [fixture, playing, speed]);

  const cameraPairUrl = useMemo(() => {
    const base = window.location.href.split('#')[0];
    return `${base}#/camera?room=${encodeURIComponent(roomCode)}`;
  }, [roomCode]);

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(cameraPairUrl, {
      width: 220,
      margin: 1,
      color: { dark: '#020617', light: '#f8fafc' },
    })
      .then((dataUrl) => {
        if (active) setQrUrl(dataUrl);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [cameraPairUrl]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(cameraPairUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const activeSample = fixture?.samples[cursorIndex] ?? null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* Top Navbar */}
      <header className="sticky top-0 z-20 border-b border-slate-800/80 bg-slate-950/85 backdrop-blur">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-cyan-400 to-blue-600 flex items-center justify-center shadow-lg shadow-cyan-500/20">
              <Activity className="w-4 h-4 text-slate-950 stroke-[2.5]" />
            </div>
            <div>
              <div className="text-sm font-bold tracking-tight leading-none">
                PingPong Vision <span className="text-cyan-400">3D</span>
              </div>
              <div className="text-[10px] text-slate-400 uppercase tracking-widest">
                ITTF Optical Telemetry
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Link
              to={`/camera?room=${encodeURIComponent(roomCode)}`}
              className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-slate-200 bg-slate-900 border border-slate-700/80 hover:border-cyan-500/60 transition"
            >
              <Camera className="w-3.5 h-3.5 text-cyan-400" />
              Phone Camera
            </Link>
            <Link
              to={`/dashboard?room=${encodeURIComponent(roomCode)}`}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold text-slate-950 bg-cyan-400 hover:bg-cyan-300 transition shadow-md shadow-cyan-500/20"
            >
              <LayoutDashboard className="w-3.5 h-3.5" />
              Launch Dashboard
            </Link>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 flex flex-col gap-8">
        {/* Hero Split: Live 3D Demo + Dual-Device Pairing */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
          {/* Interactive 3D Viewport */}
          <div className="lg:col-span-8 flex flex-col rounded-2xl border border-slate-800 bg-slate-900/50 overflow-hidden shadow-2xl">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-800/80 bg-slate-900/80">
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                  <span className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse" />
                  {fixture?.title ?? 'Interactive 3D Table'}
                </span>
              </div>

              <div className="flex items-center gap-1">
                {(['iso', 'top', 'side', 'pov'] as CameraPreset[]).map((p) => (
                  <button
                    key={p}
                    onClick={() => setCameraPreset(p)}
                    className={`px-2 py-1 rounded text-[10px] font-semibold uppercase tracking-wider transition ${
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

            <div className="relative h-[340px] sm:h-[430px] w-full">
              <TableScene
                mode="external"
                samples={fixture?.samples ?? []}
                bounces={fixture?.bounces ?? []}
                cursorIndex={cursorIndex}
                cameraPreset={cameraPreset}
              />

              {/* Floating Live Telemetry Badges */}
              {activeSample && (
                <div className="absolute top-3 left-3 flex flex-wrap gap-2 pointer-events-none">
                  <div className="px-2.5 py-1.5 rounded-lg bg-slate-950/80 backdrop-blur border border-slate-700/70">
                    <div className="text-[9px] uppercase tracking-wider text-slate-400">Speed</div>
                    <div className="text-base font-bold font-mono-tabular text-cyan-300 leading-tight">
                      {activeSample.speedKmh.toFixed(1)}{' '}
                      <span className="text-[10px] font-normal text-slate-400">km/h</span>
                    </div>
                  </div>
                  <div className="px-2.5 py-1.5 rounded-lg bg-slate-950/80 backdrop-blur border border-slate-700/70">
                    <div className="text-[9px] uppercase tracking-wider text-slate-400">Height</div>
                    <div className="text-base font-bold font-mono-tabular text-slate-100 leading-tight">
                      {activeSample.estZ.toFixed(0)}{' '}
                      <span className="text-[10px] font-normal text-slate-400">cm</span>
                    </div>
                  </div>
                  <div className="px-2.5 py-1.5 rounded-lg bg-slate-950/80 backdrop-blur border border-slate-700/70">
                    <div className="text-[9px] uppercase tracking-wider text-slate-400">Peak</div>
                    <div className="text-base font-bold font-mono-tabular text-amber-300 leading-tight">
                      {fixture?.summary.peakSpeedKmh.toFixed(1)}{' '}
                      <span className="text-[10px] font-normal text-slate-400">km/h</span>
                    </div>
                  </div>
                </div>
              )}

              {/* Playback Bar */}
              {fixture && (
                <div className="absolute bottom-3 left-3 right-3 flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-950/85 backdrop-blur border border-slate-700/70">
                  <button
                    onClick={() => setPlaying((p) => !p)}
                    className="p-1.5 rounded-lg bg-cyan-400 text-slate-950 hover:bg-cyan-300 transition"
                    aria-label={playing ? 'Pause demo' : 'Play demo'}
                  >
                    {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(0, fixture.samples.length - 1)}
                    value={cursorIndex}
                    onChange={(e) => {
                      setPlaying(false);
                      setCursorIndex(Number(e.target.value));
                    }}
                    className="flex-1 accent-cyan-400 h-1.5 cursor-pointer"
                  />
                  <div className="flex items-center gap-1">
                    {([0.25, 0.5, 1] as const).map((s) => (
                      <button
                        key={s}
                        onClick={() => setSpeed(s)}
                        className={`px-1.5 py-0.5 rounded text-[10px] font-mono-tabular font-semibold transition ${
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
              )}
            </div>
          </div>

          {/* Dual-Device Pairing Panel */}
          <div className="lg:col-span-4 rounded-2xl border border-slate-800 bg-slate-900/60 p-5 flex flex-col justify-between gap-5">
            <div className="space-y-4">
              <div>
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-400 mb-1.5">
                  <QrCode className="w-3.5 h-3.5" />
                  Zero-Backend Pairing
                </div>
                <h1 className="text-xl font-bold tracking-tight text-white">
                  Dual-Device 3D Tracking
                </h1>
                <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                  Mount your phone overhead on <code className="text-cyan-300">/camera</code> and
                  open <code className="text-cyan-300">/dashboard</code> on your tablet. Video
                  streams peer-to-peer via WebRTC.
                </p>
              </div>

              {/* Room Code Box */}
              <div className="space-y-1.5">
                <label className="text-[10px] uppercase tracking-wider font-semibold text-slate-400">
                  Room Code
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={roomCode}
                    onChange={(e) => setRoomCode(normalizeRoomCode(e.target.value))}
                    className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm font-mono-tabular font-bold text-cyan-300 focus:outline-none focus:border-cyan-400"
                  />
                  <button
                    onClick={() => setRoomCode(generateRoomCode())}
                    className="p-2 rounded-lg bg-slate-800 border border-slate-700 text-slate-300 hover:text-white hover:border-slate-500 transition"
                    title="Generate new room code"
                  >
                    <RefreshCw className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* QR Code Preview */}
              <div className="flex items-center gap-4 p-3 rounded-xl bg-slate-950/90 border border-slate-800">
                <div className="w-24 h-24 rounded-lg bg-white p-1.5 shrink-0 flex items-center justify-center">
                  {qrUrl ? (
                    <img src={qrUrl} alt="Pair Phone QR Code" className="w-full h-full" />
                  ) : (
                    <QrCode className="w-8 h-8 text-slate-400" />
                  )}
                </div>
                <div className="space-y-2 min-w-0">
                  <div className="text-xs font-semibold text-slate-200">Scan with Phone Camera</div>
                  <p className="text-[11px] text-slate-400 leading-snug">
                    Opens the overhead sender pre-linked to{' '}
                    <span className="font-mono-tabular text-cyan-300">{roomCode}</span>.
                  </p>
                  <button
                    onClick={handleCopy}
                    className="inline-flex items-center gap-1.5 text-[11px] font-medium text-cyan-300 hover:text-cyan-200 transition"
                  >
                    {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    {copied ? 'Link copied' : 'Copy pairing link'}
                  </button>
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <Link
                to={`/dashboard?room=${encodeURIComponent(roomCode)}`}
                className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-semibold text-sm transition shadow-lg shadow-cyan-500/15"
              >
                <LayoutDashboard className="w-4 h-4" />
                Open Tablet Command Center
              </Link>
              <Link
                to={`/camera?room=${encodeURIComponent(roomCode)}`}
                className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 font-medium text-sm transition"
              >
                <Video className="w-4 h-4 text-cyan-400" />
                Open Phone Overhead Camera
              </Link>
            </div>
          </div>
        </section>

        {/* 3-Step Workflow Strip */}
        <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 p-4 flex gap-3">
            <div className="w-9 h-9 rounded-lg bg-cyan-500/10 border border-cyan-500/30 flex items-center justify-center shrink-0">
              <Camera className="w-4 h-4 text-cyan-400" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-100">1. Mount Overhead Phone</h3>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                Stream 720p/1080p up to 60fps directly over local Wi-Fi with wake-lock and remote
                pause/exposure controls.
              </p>
            </div>
          </div>

          <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 p-4 flex gap-3">
            <div className="w-9 h-9 rounded-lg bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center shrink-0">
              <Crosshair className="w-4 h-4 text-emerald-400" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-100">2. Tap 4 Table Corners</h3>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                4-point DLT homography projects pixels into exact 274×152.5 cm ITTF coordinates while
                the ROI polygon filters players out.
              </p>
            </div>
          </div>

          <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 p-4 flex gap-3">
            <div className="w-9 h-9 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center justify-center shrink-0">
              <Gauge className="w-4 h-4 text-amber-400" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-100">3. Track, Freeze & Export</h3>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                Off-thread Web Worker + Kalman filter drives 60fps 3D arcs, bounce heatmaps, last-1s
                SCORE/OUT replays, and JSON/CSV export.
              </p>
            </div>
          </div>
        </section>

        <div className="flex items-center justify-between text-[11px] text-slate-500 border-t border-slate-800/60 pt-4">
          <div className="flex items-center gap-1.5">
            <Zap className="w-3.5 h-3.5 text-cyan-400" />
            <span>Static SPA build • Runs 100% client-side with Web Workers & Three.js</span>
          </div>
          <span className="font-mono-tabular">ITTF 2.74 × 1.525 × 0.76 m</span>
        </div>
      </main>
    </div>
  );
}
