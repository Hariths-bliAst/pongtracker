import type { DetectionCandidate, Point2D } from '../types/telemetry';

export const PROC_WIDTH = 480;
export const PROC_HEIGHT = 270;

export interface DetectorOptions {
  ballColor: 'white' | 'orange';
  threshold: number;       // motion diff sensitivity (recommended 15..80)
  minArea?: number;
  maxArea?: number;
  minCircularity?: number;
}

/**
 * Off-thread ball detector using ROI masking, frame differencing,
 * HSV/luminance color gating, and connected-component circularity filtering.
 */
export class BallDetector {
  readonly width: number;
  readonly height: number;
  private readonly pixelCount: number;
  private readonly prevLuma: Uint8Array;
  private readonly binaryMask: Uint8Array;
  private readonly visited: Uint8Array;
  private readonly queue: Int32Array;
  private hasPrev = false;

  constructor(width = PROC_WIDTH, height = PROC_HEIGHT) {
    this.width = width;
    this.height = height;
    this.pixelCount = width * height;
    this.prevLuma = new Uint8Array(this.pixelCount);
    this.binaryMask = new Uint8Array(this.pixelCount);
    this.visited = new Uint8Array(this.pixelCount);
    this.queue = new Int32Array(this.pixelCount);
  }

  reset(): void {
    this.hasPrev = false;
    this.prevLuma.fill(0);
    this.binaryMask.fill(0);
    this.visited.fill(0);
  }

  detect(
    rgba: Uint8ClampedArray,
    roiMask: Uint8Array,
    opts: DetectorOptions,
    predictedNormPt?: Point2D | null,
  ): DetectionCandidate | null {
    const { width, height, pixelCount, prevLuma, binaryMask, visited, queue } = this;
    const motionThresh = Math.max(8, Math.min(120, opts.threshold));
    const minArea = opts.minArea ?? 3;
    const maxArea = opts.maxArea ?? 650;
    const minCircularity = opts.minCircularity ?? 0.42;
    const isWhite = opts.ballColor === 'white';

    binaryMask.fill(0);
    visited.fill(0);

    // 1. Frame diff + color gate (skipping pixels outside ROI in O(1))
    // Track total motion-diff ratio to guard against auto-exposure flicker jumps.
    let roiPixels = 0;
    let changedPixels = 0;

    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      // Fast integer luminance approximation (ITU-R BT.601)
      const luma = (77 * r + 150 * g + 29 * b) >> 8;

      if (this.hasPrev && roiMask[i] !== 0) {
        roiPixels++;
        const diff = luma > prevLuma[i] ? luma - prevLuma[i] : prevLuma[i] - luma;
        if (diff >= motionThresh) {
          changedPixels++;
          let colorPass = false;
          if (isWhite) {
            const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
            const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
            const sat = (maxC - minC) / (maxC + 1);
            colorPass = luma >= 140 && sat <= 0.38;
          } else {
            colorPass = r >= 135 && r > g * 1.1 && r > b * 1.5 && g > b * 1.05;
          }
          if (colorPass) {
            binaryMask[i] = 1;
          }
        }
      }

      prevLuma[i] = luma;
    }

    if (!this.hasPrev) {
      this.hasPrev = true;
      return null;
    }

    // Auto-exposure flicker guard: if > 8% of ROI changed at once, skip this frame
    if (roiPixels > 0 && changedPixels / roiPixels > 0.08) {
      return null;
    }

    // 2. 4-connected BFS connected-component extraction + circularity check
    const predPxX = predictedNormPt ? predictedNormPt.x * width : -1;
    const predPxY = predictedNormPt ? predictedNormPt.y * height : -1;

    let best: DetectionCandidate | null = null;

    for (let i = 0; i < pixelCount; i++) {
      if (binaryMask[i] === 0 || visited[i] !== 0) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = i;
      visited[i] = 1;

      let area = 0;
      let sumX = 0;
      let sumY = 0;
      let perimeter = 0;
      let minX = width;
      let maxX = 0;
      let minY = height;
      let maxY = 0;

      while (head < tail) {
        const curr = queue[head++];
        const cx = curr % width;
        const cy = (curr - cx) / width;

        area++;
        sumX += cx;
        sumY += cy;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        let isBoundary = false;

        // Left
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

        // Right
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

        // Up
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

        // Down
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
      const aspect = bw / bh;
      if (aspect < 0.30 || aspect > 3.30) continue;

      // Discrete perimeter slightly overestimates small blobs; relax slightly when area < 12
      const rawCircularity =
        perimeter > 0 ? Math.min(1, (4 * Math.PI * area) / (perimeter * perimeter)) : 0;
      const requiredCirc = area < 12 ? Math.min(0.42, minCircularity) : minCircularity;
      if (rawCircularity < requiredCirc) continue;

      const centroidX = sumX / area;
      const centroidY = sumY / area;

      let proximityBonus = 1;
      if (predPxX >= 0 && predPxY >= 0) {
        const dist = Math.hypot(centroidX - predPxX, centroidY - predPxY);
        proximityBonus = 0.45 + 0.55 * Math.exp(-dist / 55);
      }

      // Prefer compact circular blobs matching typical table-tennis ball apparent size
      const idealArea = 28;
      const sizeScore = Math.exp(-Math.abs(Math.log(area / idealArea)) * 0.45);
      const score = rawCircularity * 0.6 * proximityBonus + sizeScore * 0.4 * proximityBonus;

      if (!best || score > best.score) {
        best = {
          x: (centroidX + 0.5) / width,
          y: (centroidY + 0.5) / height,
          area,
          circularity: rawCircularity,
          score,
          bbox: { minX, minY, maxX, maxY },
        };
      }
    }

    return best;
  }
}
