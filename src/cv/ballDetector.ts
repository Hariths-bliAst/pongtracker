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
 * Hybrid Dual-Signal Ball Detector:
 * 1. FAST PATH (every frame): Static background model (bgLuma + bgRed) + frame-to-frame
 *    motion gate + color gate + ball diameter caps + 8-point ring contrast + circularity.
 * 2. STATIC ANCHOR PATH (low rate or when fast path misses): Pure appearance-based detector
 *    (NO motion requirement) that detects resting/stationary balls on the table or floor so
 *    static balls never drift or disappear!
 */
export class HybridBallDetector {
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
   * FAST PATH: Returns up to `maxCandidates` moving ball candidates sorted descending by score.
   */
  detectCandidates(
    rgba: Uint8ClampedArray,
    roiMask: Uint8Array,
    opts: DetectorOptions,
    predictedNormPt?: Point2D | null,
    maxCandidates = 6,
  ): DetectionCandidate[] {
    const { pixelCount, prevLuma, bgLuma, bgRed, binaryMask } = this;
    const motionThresh = Math.max(8, Math.min(120, opts.threshold));
    const diam = Math.max(4, Math.min(16, opts.expectedBallDiamPx ?? 7));
    const isWhite = opts.ballColor === 'white';
    const bgThresh = motionThresh * 0.75;
    const frameThresh = motionThresh * 0.55;
    const bgAlpha = 0.035;

    binaryMask.fill(0);

    // Seed background model on first frame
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
          if (luma - bgL >= bgThresh && luma - prevL >= frameThresh && luma >= 160) {
            const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
            const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
            const sat = (maxC - minC) / (maxC + 1);
            fgPass = sat <= 0.28;
          }
        } else {
          // Strict vivid orange gate: rejects muted brown wood fences & terracotta pots
          const redVsBg = r - bgR >= motionThresh * 0.85;
          if ((redVsBg || bgDeltaAbs >= bgThresh) && frameDeltaAbs >= frameThresh) {
            const chroma = (r - b) / (r + 1);
            fgPass =
              r >= 155 &&
              b <= 110 &&
              r - b >= 70 &&
              g >= 55 &&
              g <= r * 0.94 &&
              chroma >= 0.42;
          }
        }

        if (fgPass) {
          binaryMask[i] = 1;
        }
      }

      if (frameDeltaAbs < motionThresh * 0.6) {
        bgLuma[i] = bgL + (luma - bgL) * bgAlpha;
        bgRed[i] = bgR + (r - bgR) * bgAlpha;
      }
      prevLuma[i] = luma;
    }

    // Auto-exposure flicker guard
    if (roiPixels > 0 && changedPixels / roiPixels > 0.08) {
      return [];
    }

    return this.extractBlobs(rgba, opts, diam, predictedNormPt, maxCandidates, 'motion');
  }

  /**
   * STATIC ANCHOR PATH: Pure appearance-based detector (NO motion required!)
   * Finds stationary/resting balls on the table or floor to prevent static drift/disappearance.
   */
  detectStaticAnchor(
    rgba: Uint8ClampedArray,
    roiMask: Uint8Array,
    opts: DetectorOptions,
    predictedNormPt?: Point2D | null,
  ): DetectionCandidate | null {
    const { pixelCount, binaryMask } = this;
    const diam = Math.max(4, Math.min(16, opts.expectedBallDiamPx ?? 7));
    const isWhite = opts.ballColor === 'white';

    binaryMask.fill(0);

    for (let i = 0; i < pixelCount; i++) {
      if (roiMask[i] === 0) continue;
      const idx = i * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = (77 * r + 150 * g + 29 * b) >> 8;

      if (isWhite) {
        if (luma >= 185) {
          const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
          const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
          const sat = (maxC - minC) / (maxC + 1);
          if (sat <= 0.22) {
            binaryMask[i] = 1;
          }
        }
      } else {
        // Strict vivid orange static anchor gate
        const chroma = (r - b) / (r + 1);
        if (
          r >= 165 &&
          b <= 105 &&
          r - b >= 80 &&
          g >= 60 &&
          g <= r * 0.92 &&
          chroma >= 0.46
        ) {
          binaryMask[i] = 1;
        }
      }
    }

    const strictOpts: DetectorOptions = {
      ...opts,
      minArea: Math.max(4, opts.minArea ?? 4),
      maxArea: Math.min(160, opts.maxArea ?? Math.round(diam * diam * 2.4)),
      minCircularity: Math.max(0.58, opts.minCircularity ?? 0.58),
    };

    const hits = this.extractBlobs(rgba, strictOpts, diam, predictedNormPt, 1, 'anchor');
    return hits[0] ?? null;
  }

  /**
   * Combined convenience method returning best moving candidate (with optional static anchor fallback).
   */
  detect(
    rgba: Uint8ClampedArray,
    roiMask: Uint8Array,
    opts: DetectorOptions,
    predictedNormPt?: Point2D | null,
  ): DetectionCandidate | null {
    return this.detectCandidates(rgba, roiMask, opts, predictedNormPt, 1)[0] ?? null;
  }

  private extractBlobs(
    rgba: Uint8ClampedArray,
    opts: DetectorOptions,
    diam: number,
    predictedNormPt: Point2D | null | undefined,
    maxCandidates: number,
    source: 'motion' | 'anchor',
  ): DetectionCandidate[] {
    const { width, height, pixelCount, binaryMask, visited, queue } = this;
    const minArea = opts.minArea ?? 3;
    const maxArea = opts.maxArea ?? Math.min(220, Math.round(diam * diam * 3.2));
    const maxBboxSpan = Math.max(18, Math.round(diam * 4.2));
    const minCircularity = opts.minCircularity ?? 0.44;
    const isWhite = opts.ballColor === 'white';
    const predPxX = predictedNormPt ? predictedNormPt.x * width : -1;
    const predPxY = predictedNormPt ? predictedNormPt.y * height : -1;
    const idealArea = Math.max(12, Math.PI * (diam * 0.5) * (diam * 0.5));

    visited.fill(0);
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
          } else isBoundary = true;
        } else isBoundary = true;

        if (cx < width - 1) {
          const n = curr + 1;
          if (binaryMask[n] === 1) {
            if (visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else isBoundary = true;
        } else isBoundary = true;

        if (cy > 0) {
          const n = curr - width;
          if (binaryMask[n] === 1) {
            if (visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else isBoundary = true;
        } else isBoundary = true;

        if (cy < height - 1) {
          const n = curr + width;
          if (binaryMask[n] === 1) {
            if (visited[n] === 0) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else isBoundary = true;
        } else isBoundary = true;

        if (isBoundary) perimeter++;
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
        source,
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.length > maxCandidates ? candidates.slice(0, maxCandidates) : candidates;
  }
}

export { HybridBallDetector as BallDetector };
