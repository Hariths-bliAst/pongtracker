import type { DetectionCandidate, Point2D } from '../types/telemetry';

export const PROC_WIDTH = 480;
export const PROC_HEIGHT = 270;

export interface DetectorOptions {
  ballColor: 'white' | 'orange';
  threshold: number;          // motion/foreground sensitivity (recommended 15..80)
  minArea?: number;
  maxArea?: number;
  minCircularity?: number;
  /** Expected apparent ball diameter in processing pixels (computed from calibrated table width). */
  expectedBallDiamPx?: number;
  /** Disable local ring contrast filter when testing tiny/edge synthetic blobs. */
  skipRingContrast?: boolean;
}

/**
 * Off-thread ball detector combining:
 * 1. Adaptive static background model (bgLuma + bgRed) + frame-to-frame motion gate
 *    (eliminates trailing ghost blobs and revealed white pillars/walls behind moving hands)
 * 2. Auto-exposure flicker guard
 * 3. ROI polygon mask (skips outside pixels in O(1))
 * 4. Strict apparent ball diameter area & bbox caps (rejects arms, hands, paddles, shirts)
 * 5. Local 8-point ring contrast check (rejects bright patches inside large white shirts/glare)
 * 6. Connected-component circularity + multi-candidate scoring
 */
export class BallDetector {
  readonly width: number;
  readonly height: number;
  private readonly pixelCount: number;
  private readonly prevLuma: Uint8Array;
  private readonly bgLuma: Float32Array;
  private readonly bgRed: Float32Array;
  private readonly binaryMask: Uint8Array;
  private readonly visited: Uint8Array;
  private readonly queue: Int32Array;
  private hasPrev = false;

  constructor(width = PROC_WIDTH, height = PROC_HEIGHT) {
    this.width = width;
    this.height = height;
    this.pixelCount = width * height;
    this.prevLuma = new Uint8Array(this.pixelCount);
    this.bgLuma = new Float32Array(this.pixelCount);
    this.bgRed = new Float32Array(this.pixelCount);
    this.binaryMask = new Uint8Array(this.pixelCount);
    this.visited = new Uint8Array(this.pixelCount);
    this.queue = new Int32Array(this.pixelCount);
  }

  reset(): void {
    this.hasPrev = false;
    this.prevLuma.fill(0);
    this.bgLuma.fill(0);
    this.bgRed.fill(0);
    this.binaryMask.fill(0);
    this.visited.fill(0);
  }

  /**
   * Returns up to `maxCandidates` ball candidates sorted descending by score.
   */
  detectCandidates(
    rgba: Uint8ClampedArray,
    roiMask: Uint8Array,
    opts: DetectorOptions,
    predictedNormPt?: Point2D | null,
    maxCandidates = 6,
  ): DetectionCandidate[] {
    const { width, height, pixelCount, prevLuma, bgLuma, bgRed, binaryMask, visited, queue } = this;
    const motionThresh = Math.max(8, Math.min(120, opts.threshold));
    const diam = Math.max(4, Math.min(16, opts.expectedBallDiamPx ?? 7));
    const minArea = opts.minArea ?? 3;
    const maxArea = opts.maxArea ?? Math.min(220, Math.round(diam * diam * 3.2));
    const maxBboxSpan = Math.max(18, Math.round(diam * 4.2));
    const minCircularity = opts.minCircularity ?? 0.44;
    const isWhite = opts.ballColor === 'white';
    const bgThresh = motionThresh * 0.75;
    const frameThresh = motionThresh * 0.55;
    const bgAlpha = 0.035;

    binaryMask.fill(0);
    visited.fill(0);

    // 1. Seed background model on first frame
    if (!this.hasPrev) {
      for (let i = 0; i < pixelCount; i++) {
        const idx = i * 4;
        const r = rgba[idx];
        const g = rgba[idx + 1];
        const b = rgba[idx + 2];
        const luma = (77 * r + 150 * g + 29 * b) >> 8;
        prevLuma[i] = luma;
        bgLuma[i] = luma;
        bgRed[i] = r;
      }
      this.hasPrev = true;
      return [];
    }

    // 2. Dual foreground (vs static background) + motion (vs prev frame) + color gate
    let roiPixels = 0;
    let changedPixels = 0;

    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = (77 * r + 150 * g + 29 * b) >> 8;

      const prevL = prevLuma[i];
      const bgL = bgLuma[i];
      const bgR = bgRed[i];
      const frameDeltaAbs = luma > prevL ? luma - prevL : prevL - luma;
      const bgDeltaAbs = luma > bgL ? luma - bgL : bgL - luma;

      if (roiMask[i] !== 0) {
        roiPixels++;
        if (frameDeltaAbs >= motionThresh) {
          changedPixels++;
        }

        let fgPass = false;
        if (isWhite) {
          // Ball must be BRIGHTER than both the static background and previous frame.
          // Rejects trailing ghost blobs and white pillars revealed behind a dark hand.
          if (luma - bgL >= bgThresh && luma - prevL >= frameThresh && luma >= 145) {
            const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
            const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
            const sat = (maxC - minC) / (maxC + 1);
            fgPass = sat <= 0.36;
          }
        } else {
          // Orange ball must stand out in red channel or luminance vs static background AND move
          const redVsBg = r - bgR >= motionThresh * 0.8;
          if ((redVsBg || bgDeltaAbs >= bgThresh) && frameDeltaAbs >= frameThresh) {
            fgPass = r >= 135 && r > g * 1.12 && r > b * 1.55 && g > b * 1.05;
          }
        }

        if (fgPass) {
          binaryMask[i] = 1;
        }
      }

      // Slowly adapt static background only on mostly-stationary pixels
      if (frameDeltaAbs < motionThresh * 0.6) {
        bgLuma[i] = bgL + (luma - bgL) * bgAlpha;
        bgRed[i] = bgR + (r - bgR) * bgAlpha;
      }
      prevLuma[i] = luma;
    }

    // Auto-exposure flicker guard: skip whole-frame lighting shifts
    if (roiPixels > 0 && changedPixels / roiPixels > 0.08) {
      return [];
    }

    // 3. 4-connected BFS connected-component extraction + strict ball geometry & ring contrast
    const predPxX = predictedNormPt ? predictedNormPt.x * width : -1;
    const predPxY = predictedNormPt ? predictedNormPt.y * height : -1;
    const idealArea = Math.max(12, Math.PI * (diam * 0.5) * (diam * 0.5));

    const candidates: DetectionCandidate[] = [];

    for (let i = 0; i < pixelCount; i++) {
      if (binaryMask[i] === 0 || visited[i] !== 0) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = i;
      visited[i] = 1;

      let area = 0;
      let sumX = 0;
      let sumY = 0;
      let sumLuma = 0;
      let sumRed = 0;
      let perimeter = 0;
      let minX = width;
      let maxX = 0;
      let minY = height;
      let maxY = 0;

      while (head < tail) {
        const curr = queue[head++];
        const cx = curr % width;
        const cy = (curr - cx) / width;
        const pIdx = curr * 4;
        const pr = rgba[pIdx];
        const pg = rgba[pIdx + 1];
        const pb = rgba[pIdx + 2];

        area++;
        sumX += cx;
        sumY += cy;
        sumLuma += (77 * pr + 150 * pg + 29 * pb) >> 8;
        sumRed += pr;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        let isBoundary = false;

        if (cx > 0) {
          const n = curr - 1;
          if (binaryMask[n] === 1) {
            if (visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else {
            isBoundary = true;
          }
        } else {
          isBoundary = true;
        }

        if (cx < width - 1) {
          const n = curr + 1;
          if (binaryMask[n] === 1) {
            if (visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else {
            isBoundary = true;
          }
        } else {
          isBoundary = true;
        }

        if (cy > 0) {
          const n = curr - width;
          if (binaryMask[n] === 1) {
            if (visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else {
            isBoundary = true;
          }
        } else {
          isBoundary = true;
        }

        if (cy < height - 1) {
          const n = curr + width;
          if (binaryMask[n] === 1) {
            if (visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else {
            isBoundary = true;
          }
        } else {
          isBoundary = true;
        }

        if (isBoundary) {
          perimeter++;
        }
      }

      if (area < minArea || area > maxArea) continue;

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      if (bw > maxBboxSpan || bh > maxBboxSpan) continue;

      const aspect = bw / bh;
      if (aspect < 0.32 || aspect > 3.1) continue;

      const rawCircularity =
        perimeter > 0 ? Math.min(1, (4 * Math.PI * area) / (perimeter * perimeter)) : 0;
      const requiredCirc = area < 12 ? Math.min(0.40, minCircularity) : minCircularity;
      if (rawCircularity < requiredCirc) continue;

      // Local 8-point isolation ring contrast check (rejects patches inside bright shirts/walls)
      if (!opts.skipRingContrast) {
        const pad = 2;
        const midX = (minX + maxX) >> 1;
        const midY = (minY + maxY) >> 1;
        const ringPts: Array<[number, number]> = [
          [minX - pad, minY - pad],
          [midX, minY - pad],
          [maxX + pad, minY - pad],
          [maxX + pad, midY],
          [maxX + pad, maxY + pad],
          [midX, maxY + pad],
          [minX - pad, maxY + pad],
          [minX - pad, midY],
        ];
        let ringSum = 0;
        let ringCount = 0;
        for (let k = 0; k < ringPts.length; k++) {
          const rx = ringPts[k][0];
          const ry = ringPts[k][1];
          if (rx < 0 || rx >= width || ry < 0 || ry >= height) continue;
          const rIdx = (ry * width + rx) * 4;
          const rr = rgba[rIdx];
          if (isWhite) {
            const rg = rgba[rIdx + 1];
            const rb = rgba[rIdx + 2];
            ringSum += (77 * rr + 150 * rg + 29 * rb) >> 8;
          } else {
            ringSum += rr;
          }
          ringCount++;
        }
        if (ringCount >= 4) {
          const ringMean = ringSum / ringCount;
          if (isWhite) {
            if (sumLuma / area - ringMean < 16) continue;
          } else {
            if (sumRed / area - ringMean < 18) continue;
          }
        }
      }

      const centroidX = sumX / area;
      const centroidY = sumY / area;

      let proximityBonus = 1;
      if (predPxX >= 0 && predPxY >= 0) {
        const dist = Math.hypot(centroidX - predPxX, centroidY - predPxY);
        proximityBonus = 0.45 + 0.55 * Math.exp(-dist / 50);
      }

      const sizeScore = Math.exp(-Math.abs(Math.log(area / idealArea)) * 0.55);
      const score = rawCircularity * 0.55 * proximityBonus + sizeScore * 0.45 * proximityBonus;

      candidates.push({
        x: (centroidX + 0.5) / width,
        y: (centroidY + 0.5) / height,
        area,
        circularity: rawCircularity,
        score,
        bbox: { minX, minY, maxX, maxY },
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.length > maxCandidates ? candidates.slice(0, maxCandidates) : candidates;
  }

  /**
   * Convenience wrapper returning the single highest-scoring candidate.
   */
  detect(
    rgba: Uint8ClampedArray,
    roiMask: Uint8Array,
    opts: DetectorOptions,
    predictedNormPt?: Point2D | null,
  ): DetectionCandidate | null {
    return this.detectCandidates(rgba, roiMask, opts, predictedNormPt, 1)[0] ?? null;
  }
}
