import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import QRCode from 'qrcode';
import {
  Activity,
  Camera,
  CheckCircle2,
  Film,
  QrCode,
  Sparkles,
  Upload,
  Video,
  XCircle,
} from 'lucide-react';
import { useAppStore } from '../app/store';
import { VarViewer } from '../scene/VarViewer';
import {
  type DemoRalliesFixture,
  formatVerdictLabel,
  type VarEvent,
} from '../types/telemetry';

export function Landing() {
  const roomCode = useAppStore((s) => s.roomCode);
  const [fixture, setFixture] = useState<DemoRalliesFixture | null>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [qrUrl, setQrUrl] = useState('');

  const cameraPairUrl = useMemo(() => {
    const base = window.location.href.split('#')[0];
    return `${base}#/camera?room=${encodeURIComponent(roomCode)}`;
  }, [roomCode]);

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(cameraPairUrl, {
      width: 180,
      margin: 1,
      color: { dark: '#020617', light: '#f8fafc' },
    })
      .then((u) => {
        if (active) setQrUrl(u);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [cameraPairUrl]);

  useEffect(() => {
    let active = true;
    const url = `${import.meta.env.BASE_URL}demo-rallies.json`;
    fetch(url)
      .then((res) => (res.ok ? (res.json() as Promise<DemoRalliesFixture>) : null))
      .then((data) => {
        if (active && data && Array.isArray(data.rallies) && data.rallies.length > 0) {
          setFixture(data);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const activeEvent: VarEvent | null = fixture?.rallies[selectedIdx] ?? null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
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
                Offline VAR & Bat-Contact
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Link
              to={`/camera?room=${encodeURIComponent(roomCode)}`}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-slate-200 bg-slate-900 border border-slate-700/80 hover:border-cyan-500/60 transition"
            >
              <Camera className="w-3.5 h-3.5 text-cyan-400" />
              Phone Camera
            </Link>
            <Link
              to="/record"
              className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-slate-200 bg-slate-900 border border-slate-700/80 hover:border-cyan-500/60 transition"
            >
              <Video className="w-3.5 h-3.5 text-rose-400" />
              Record
            </Link>
            <Link
              to={`/replay?room=${encodeURIComponent(roomCode)}`}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold text-slate-950 bg-cyan-400 hover:bg-cyan-300 transition shadow-md shadow-cyan-500/20"
            >
              <Film className="w-3.5 h-3.5" />
              Open VAR Lab
            </Link>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 flex flex-col gap-6">
        {/* Hero Intro */}
        <section className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div className="space-y-1.5">
            <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-400">
              <Sparkles className="w-3.5 h-3.5" />
              Single-Camera Offline Analysis
            </div>
            <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-white">
              Record. Track Ball & Bat. Replay VAR.
            </h1>
            <p className="text-xs sm:text-sm text-slate-400 max-w-2xl leading-relaxed">
              No live streaming lag and no manual SCORE button. Record or import a clip, let the
              offline Web Worker run hybrid static-ball anchoring, bat-contact inference, and
              causal dynamic VAR slicing from the opponent&apos;s stroke through impact.
            </p>
          </div>

          <div className="flex flex-wrap gap-2 shrink-0">
            <Link
              to="/record"
              className="px-4 py-2.5 rounded-xl bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-bold text-xs sm:text-sm inline-flex items-center gap-2 transition"
            >
              <Video className="w-4 h-4" />
              Record Clip
            </Link>
            <Link
              to="/replay"
              className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-semibold text-xs sm:text-sm inline-flex items-center gap-2 transition"
            >
              <Upload className="w-4 h-4 text-cyan-400" />
              Import & Analyze
            </Link>
          </div>
        </section>

        {/* Interactive Demo Rally Selector Pills */}
        {fixture && (
          <div className="flex flex-wrap items-center gap-2">
            {fixture.rallies.map((rally, idx) => {
              const isSel = idx === selectedIdx;
              const isWinner = rally.verdict === 'MISSED_RETURN';
              return (
                <button
                  key={rally.id}
                  onClick={() => setSelectedIdx(idx)}
                  className={`px-3 py-2 rounded-xl border text-xs font-semibold flex items-center gap-2 transition ${
                    isSel
                      ? 'bg-slate-800 border-cyan-400 text-white shadow-lg shadow-cyan-500/10'
                      : 'bg-slate-900/60 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                  }`}
                >
                  <span className="font-mono-tabular text-[10px] text-slate-500">
                    PT {rally.pointNumber}
                  </span>
                  <span className={isWinner ? 'text-emerald-300' : 'text-rose-300'}>
                    {formatVerdictLabel(rally.verdict)}
                  </span>
                  <span className="inline-flex items-center gap-0.5 text-[10px] font-mono-tabular">
                    {rally.hitConfirmed ? (
                      <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <XCircle className="w-3 h-3 text-amber-400" />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Live 3D VAR Demo Viewer */}
        {activeEvent && <VarViewer event={activeEvent} />}

        {/* Quick Pair Phone Camera + Architecture Strip */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-5 rounded-xl border border-cyan-500/30 bg-slate-900/60 p-4 flex items-center gap-4">
            <div className="w-24 h-24 rounded-lg bg-white p-1.5 shrink-0 flex items-center justify-center">
              {qrUrl ? <img src={qrUrl} alt="Pair Phone QR" className="w-full h-full" /> : <QrCode className="w-7 h-7 text-slate-400" />}
            </div>
            <div className="space-y-1.5 min-w-0">
              <div className="text-[10px] font-bold uppercase tracking-wider text-cyan-400">
                Pair Phone as Horizontal Camera
              </div>
              <div className="text-sm font-mono-tabular font-bold text-white">{roomCode}</div>
              <div className="flex flex-wrap gap-1.5">
                <Link
                  to={`/camera?room=${encodeURIComponent(roomCode)}`}
                  className="px-2.5 py-1 rounded-lg bg-cyan-400 text-slate-950 font-bold text-[11px]"
                >
                  Open Phone Camera
                </Link>
                <Link
                  to={`/replay?room=${encodeURIComponent(roomCode)}`}
                  className="px-2.5 py-1 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 font-semibold text-[11px]"
                >
                  Open Tablet
                </Link>
              </div>
            </div>
          </div>

          <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 p-4 space-y-1">
              <div className="text-xs font-bold text-emerald-300 uppercase tracking-wider">
                Persistent Bounce Heatmap
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                Stores every tracked bounce locally across refreshes with one-tap{' '}
                <strong className="text-rose-300">Reset Heatmap</strong> and IN/OUT + side filters.
              </p>
            </div>
            <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 p-4 space-y-1">
              <div className="text-xs font-bold text-amber-300 uppercase tracking-wider">
                Local DB Replays + Delete
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                SCORE / OUT &amp; Auto-VAR save synchronized video + 3D telemetry to IndexedDB with
                per-clip and bulk delete controls.
              </p>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
