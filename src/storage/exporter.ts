import type { TableCalibration, VarEvent } from '../types/telemetry';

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

export function exportVarEventsJSON(
  events: readonly VarEvent[],
  calibration: TableCalibration,
): void {
  const payload = {
    app: 'PingPong Vision 3D — Offline VAR & Bat-Contact Edition',
    exportedAt: new Date().toISOString(),
    calibration,
    eventCount: events.length,
    events,
  };
  triggerDownload(
    `pong-var-session-${dateStamp()}.json`,
    JSON.stringify(payload, null, 2),
    'application/json;charset=utf-8',
  );
}

export function exportVarEventsCSV(events: readonly VarEvent[]): void {
  const headers = [
    'point_number',
    'event_id',
    'verdict',
    'manual_override',
    'winner_side',
    'hit_confirmed',
    'min_bat_dist_px',
    'review_suggested',
    'distance_out_cm',
    'clip_start_sec',
    'clip_end_sec',
    'peak_speed_kmh',
    'avg_speed_kmh',
    'shot_count',
    'bounce_table_x_cm',
    'bounce_table_y_cm',
    'bounce_in_bounds',
  ];

  const rows: string[] = [headers.join(',')];

  for (const ev of events) {
    if (ev.bounces.length === 0) {
      rows.push(
        [
          ev.pointNumber,
          ev.id,
          ev.verdict,
          ev.manualOverride ?? '',
          ev.winnerSide ?? '',
          ev.hitConfirmed,
          ev.minBatDistPx,
          ev.reviewSuggested,
          ev.distanceOutCm,
          ev.clipStartSec,
          ev.clipEndSec,
          ev.peakSpeedKmh,
          ev.avgSpeedKmh,
          ev.shotCount,
          '',
          '',
          '',
        ]
          .map(csvCell)
          .join(','),
      );
      continue;
    }

    for (const b of ev.bounces) {
      rows.push(
        [
          ev.pointNumber,
          ev.id,
          ev.verdict,
          ev.manualOverride ?? '',
          ev.winnerSide ?? '',
          ev.hitConfirmed,
          ev.minBatDistPx,
          ev.reviewSuggested,
          ev.distanceOutCm,
          ev.clipStartSec,
          ev.clipEndSec,
          ev.peakSpeedKmh,
          ev.avgSpeedKmh,
          ev.shotCount,
          b.tableX.toFixed(2),
          b.tableY.toFixed(2),
          b.inBounds,
        ]
          .map(csvCell)
          .join(','),
      );
    }
  }

  triggerDownload(
    `pong-var-session-${dateStamp()}.csv`,
    rows.join('\n'),
    'text/csv;charset=utf-8',
  );
}
