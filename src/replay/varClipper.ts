import type { VarBookmarks } from '../types/telemetry';

export const MIN_VAR_CLIP_SEC = 1.5;
export const MAX_VAR_CLIP_SEC = 6.0;
export const PRE_ROLL_SEC = 0.45;
export const POST_ROLL_SEC = 0.60;

export interface VarClipWindow {
  clipStartSec: number;
  clipEndSec: number;
  bookmarks: VarBookmarks;
}

/**
 * Dynamically calculates causal VAR clip boundaries from the decisive shot's origin
 * (last contact/bounce on the opponent's side) through the point-ending event + post-roll.
 * Never uses a hardcoded 5-second cut.
 */
export function computeDynamicVarWindow(
  pointEndSec: number,
  originContactSec: number | null,
  netCrossSec: number | null,
  decisiveEventSec: number,
  videoDurationSec: number,
): VarClipWindow {
  const safeDuration = Math.max(pointEndSec + 0.1, videoDurationSec);
  const clipEndSec = Number(Math.min(safeDuration, pointEndSec + POST_ROLL_SEC).toFixed(2));

  const fallbackOrigin = netCrossSec !== null
    ? Math.max(0, netCrossSec - 0.55)
    : Math.max(0, pointEndSec - 1.8);

  const resolvedOrigin = originContactSec !== null ? originContactSec : fallbackOrigin;
  const rawStart = resolvedOrigin - PRE_ROLL_SEC;

  // Clamp clip duration cleanly between [1.5s, 6.0s]
  const earliestAllowed = Math.max(0, clipEndSec - MAX_VAR_CLIP_SEC);
  const latestAllowed = Math.max(0, clipEndSec - MIN_VAR_CLIP_SEC);
  const clipStartSec = Number(
    Math.max(0, Math.min(latestAllowed, Math.max(earliestAllowed, rawStart))).toFixed(2),
  );

  return {
    clipStartSec,
    clipEndSec,
    bookmarks: {
      originMarkerSec: Number(Math.max(clipStartSec, Math.min(clipEndSec, resolvedOrigin)).toFixed(2)),
      netCrossMarkerSec:
        netCrossSec !== null && netCrossSec >= clipStartSec && netCrossSec <= clipEndSec
          ? Number(netCrossSec.toFixed(2))
          : null,
      decisiveEventMarkerSec: Number(
        Math.max(clipStartSec, Math.min(clipEndSec, decisiveEventSec)).toFixed(2),
      ),
    },
  };
}
