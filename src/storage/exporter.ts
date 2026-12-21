import type { RallySummary, TableCalibration } from '../types/telemetry';

function triggerDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function dateStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

function csvCell(value: string | number | boolean): string {
  const s = String(value);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportSessionJSON(
  summaries: readonly RallySummary[],
  calibration: TableCalibration,
): void {
  const payload = {
    app: 'PingPong Vision 3D',
    exportedAt: new Date().toISOString(),
    calibration,
    rallyCount: summaries.length,
    rallies: summaries,
  };
  triggerDownload(
    `pingpong-session-${dateStamp()}.json`,
    JSON.stringify(payload, null, 2),
    'application/json;charset=utf-8',
  );
}

export function exportSessionCSV(summaries: readonly RallySummary[]): void {
  const headers = [
    'rally_id',
    'ended_at',
    'outcome',
    'duration_sec',
    'shot_count',
    'peak_speed_kmh',
    'avg_speed_kmh',
    'bounce_id',
    'bounce_t_ms',
    'table_x_cm',
    'table_y_cm',
    'in_bounds',
    'side',
    'bounce_speed_kmh',
  ];

  const rows: string[] = [headers.join(',')];

  for (const r of summaries) {
    if (r.bounces.length === 0) {
      rows.push(
        [
          r.id,
          r.endedAt,
          r.outcome,
          r.durationSec,
          r.shotCount,
          r.peakSpeedKmh,
          r.avgSpeedKmh,
          '',
          '',
          '',
          '',
          '',
          '',
          '',
        ]
          .map(csvCell)
          .join(','),
      );
      continue;
    }

    for (const b of r.bounces) {
      rows.push(
        [
          r.id,
          r.endedAt,
          r.outcome,
          r.durationSec,
          r.shotCount,
          r.peakSpeedKmh,
          r.avgSpeedKmh,
          b.id,
          b.t.toFixed(1),
          b.tableX.toFixed(2),
          b.tableY.toFixed(2),
          b.inBounds,
          b.side,
          b.speedKmh.toFixed(1),
        ]
          .map(csvCell)
          .join(','),
      );
    }
  }

  triggerDownload(
    `pingpong-session-${dateStamp()}.csv`,
    rows.join('\n'),
    'text/csv;charset=utf-8',
  );
}
