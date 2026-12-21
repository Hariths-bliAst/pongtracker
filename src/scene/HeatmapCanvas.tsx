import { useEffect, useRef } from 'react';
import type { BounceEvent } from '../types/telemetry';
import { NET_X_CM, TABLE_LENGTH_CM, TABLE_WIDTH_CM } from './tableGeometry';

export interface HeatmapCanvasProps {
  bounces: readonly BounceEvent[];
  className?: string;
}

const PAD_X_CM = 28;
const PAD_Y_CM = 20;

export function HeatmapCanvas({ bounces, className = '' }: HeatmapCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(200, Math.floor(rect.width));
    const h = Math.max(120, Math.floor(rect.height));

    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // Outer apron background
    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, w, h);

    const worldW = TABLE_LENGTH_CM + PAD_X_CM * 2;
    const worldH = TABLE_WIDTH_CM + PAD_Y_CM * 2;
    const scale = Math.min(w / worldW, h / worldH);
    const drawW = worldW * scale;
    const drawH = worldH * scale;
    const offsetX = (w - drawW) / 2;
    const offsetY = (h - drawH) / 2;

    const toPx = (tx: number, ty: number) => ({
      x: offsetX + (tx + PAD_X_CM) * scale,
      y: offsetY + (ty + PAD_Y_CM) * scale,
    });

    // Playing surface rectangle
    const tl = toPx(0, 0);
    const tw = TABLE_LENGTH_CM * scale;
    const th = TABLE_WIDTH_CM * scale;

    ctx.fillStyle = '#0c2f59';
    ctx.fillRect(tl.x, tl.y, tw, th);

    // Subtle zone guides (short / mid / deep lines at 45cm / 90cm from net)
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    for (const xCm of [45, 91, 183, 229]) {
      const pTop = toPx(xCm, 0);
      const pBot = toPx(xCm, TABLE_WIDTH_CM);
      ctx.beginPath();
      ctx.moveTo(pTop.x, pTop.y);
      ctx.lineTo(pBot.x, pBot.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // White border + center line
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.85)';
    ctx.lineWidth = 2;
    ctx.strokeRect(tl.x, tl.y, tw, th);

    const clA = toPx(0, TABLE_WIDTH_CM / 2);
    const clB = toPx(TABLE_LENGTH_CM, TABLE_WIDTH_CM / 2);
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.5)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(clA.x, clA.y);
    ctx.lineTo(clB.x, clB.y);
    ctx.stroke();

    // Net line
    const netTop = toPx(NET_X_CM, -8);
    const netBot = toPx(NET_X_CM, TABLE_WIDTH_CM + 8);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(netTop.x, netTop.y);
    ctx.lineTo(netBot.x, netBot.y);
    ctx.stroke();

    // Labels
    ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
    ctx.font = '600 9px ui-monospace, monospace';
    ctx.fillText('FAR', tl.x + 6, tl.y + 12);
    ctx.fillText('NEAR', tl.x + tw - 30, tl.y + 12);

    // Gaussian heat blobs
    ctx.save();
    for (const b of bounces) {
      const pt = toPx(b.tableX, b.tableY);
      const radius = 26 * scale;
      const grad = ctx.createRadialGradient(pt.x, pt.y, 1, pt.x, pt.y, radius);
      if (b.inBounds) {
        grad.addColorStop(0, 'rgba(16, 185, 129, 0.55)');
        grad.addColorStop(0.45, 'rgba(34, 211, 238, 0.22)');
        grad.addColorStop(1, 'rgba(16, 185, 129, 0)');
      } else {
        grad.addColorStop(0, 'rgba(244, 63, 94, 0.65)');
        grad.addColorStop(0.5, 'rgba(244, 63, 94, 0.2)');
        grad.addColorStop(1, 'rgba(244, 63, 94, 0)');
      }
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Crisp bounce markers
    for (let i = 0; i < bounces.length; i++) {
      const b = bounces[i];
      const pt = toPx(b.tableX, b.tableY);
      const isLatest = i === bounces.length - 1;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, isLatest ? 5 : 3.2, 0, Math.PI * 2);
      ctx.fillStyle = b.inBounds ? '#10b981' : '#f43f5e';
      ctx.fill();
      ctx.lineWidth = isLatest ? 2 : 1;
      ctx.strokeStyle = '#f8fafc';
      ctx.stroke();
    }
  }, [bounces]);

  const total = bounces.length;
  const inCount = bounces.filter((b) => b.inBounds).length;
  const nearCount = bounces.filter((b) => b.side === 'near').length;
  const inPct = total > 0 ? Math.round((inCount / total) * 100) : 0;
  const nearPct = total > 0 ? Math.round((nearCount / total) * 100) : 0;
  const farPct = total > 0 ? 100 - nearPct : 0;

  return (
    <div className={`flex flex-col gap-2 ${className}`}>
      <div className="relative w-full aspect-[16/9] rounded-lg border border-slate-800 overflow-hidden bg-slate-950">
        <canvas ref={canvasRef} className="w-full h-full block" />
        {total === 0 && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span className="text-[11px] font-medium uppercase tracking-wider text-slate-500 bg-slate-950/75 px-2.5 py-1 rounded-full border border-slate-800">
              Awaiting Bounces
            </span>
          </div>
        )}
      </div>

      <div className="grid grid-cols-3 gap-1.5 text-center">
        <div className="rounded-md bg-slate-900/90 border border-slate-800/80 py-1 px-1.5">
          <div className="text-[9px] uppercase tracking-wider text-slate-500">Bounces</div>
          <div className="text-xs font-semibold font-mono-tabular text-slate-100">{total}</div>
        </div>
        <div className="rounded-md bg-slate-900/90 border border-slate-800/80 py-1 px-1.5">
          <div className="text-[9px] uppercase tracking-wider text-slate-500">IN Rate</div>
          <div className="text-xs font-semibold font-mono-tabular text-emerald-400">
            {total > 0 ? `${inPct}%` : '—'}
          </div>
        </div>
        <div className="rounded-md bg-slate-900/90 border border-slate-800/80 py-1 px-1.5">
          <div className="text-[9px] uppercase tracking-wider text-slate-500">Far / Near</div>
          <div className="text-xs font-semibold font-mono-tabular text-cyan-300">
            {total > 0 ? `${farPct}/${nearPct}` : '—'}
          </div>
        </div>
      </div>
    </div>
  );
}
