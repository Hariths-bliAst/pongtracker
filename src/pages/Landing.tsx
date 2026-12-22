import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  CheckCircle2,
  Film,
  Sparkles,
  Upload,
  Video,
  XCircle,
} from 'lucide-react';
import { VarViewer } from '../scene/VarViewer';
import {
  type DemoRalliesFixture,
  formatVerdictLabel,
  type VarEvent,
} from '../types/telemetry';

export function Landing() {
  const [fixture, setFixture] = useState<DemoRalliesFixture | null>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);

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
              to="/record"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-slate-200 bg-slate-900 border border-slate-700/80 hover:border-cyan-500/60 transition"
            >
              <Video className="w-3.5 h-3.5 text-cyan-400" />
              Record
            </Link>
            <Link
              to="/replay"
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

        {/* Architecture Strip */}
        <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 p-4 space-y-1">
            <div className="text-xs font-bold text-cyan-300 uppercase tracking-wider">
              1. Hybrid Ball Anchor
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Combines frame-differencing + static background subtraction with a periodic
              appearance anchor so resting balls stay pinned on the table instead of drifting.
            </p>
          </div>
          <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 p-4 space-y-1">
            <div className="text-xs font-bold text-emerald-300 uppercase tracking-wider">
              2. Bat-Contact Inference
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Detects red & black paddles (plus pluggable ONNX YOLO-nano hook), confirming HIT vs
              NO HIT via ±3 frame proximity, velocity reversal, and optional audio spikes.
            </p>
          </div>
          <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 p-4 space-y-1">
            <div className="text-xs font-bold text-amber-300 uppercase tracking-wider">
              3. Causal Dynamic VAR
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Slices every point from the opponent&apos;s prior stroke/bounce through impact +
              post-roll (`1.5–6.0s`) with clickable Origin → Net → Impact bookmarks.
            </p>
          </div>
        </section>
      </main>
    </div>
  );
}
