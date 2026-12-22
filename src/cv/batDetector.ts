import type { BatSample } from '../types/telemetry';
import { PROC_HEIGHT, PROC_WIDTH } from './ballDetector';

export interface BatDetectorOptions {
  minArea?: number;
  maxArea?: number;
  bgDiffThresh?: number;
}

/**
 * Classical fallback paddle/bat detector for overhead/side-elevated views where humans
 * are cropped out. Detects red and black table-tennis rubbers (moving vs background for
 * black rubber to avoid static dark furniture) and computes principal-axis blade angle.
 * Designed to sit cleanly behind the pluggable OnnxModelAdapter interface.
 */
export class BatDetector {
  readonly width: number;
  readonly height: number;
  private readonly pixelCount: number;
  private readonly bgLuma: Float32Array;
  private readonly redMask: Uint8Array;
  private readonly blackMask: Uint8Array;
  private readonly visited: Uint8Array;
  private readonly queue: Int32Array;
  private hasBg = false;

  constructor(width = PROC_WIDTH, height = PROC_HEIGHT) {
    this.width = width;
    this.height = height;
    this.pixelCount = width * height;
    this.bgLuma = new Float32Array(this.pixelCount);
    this.redMask = new Uint8Array(this.pixelCount);
    this.blackMask = new Uint8Array(this.pixelCount);
    this.visited = new Uint8Array(this.pixelCount);
    this.queue = new Int32Array(this.pixelCount);
  }

  reset(): void {
    this.hasBg = false;
    this.bgLuma.fill(0);
    this.redMask.fill(0);
    this.blackMask.fill(0);
    this.visited.fill(0);
  }

  detect(
    rgba: Uint8ClampedArray,
    tMs: number,
    frameIndex: number,
    opts?: BatDetectorOptions,
  ): BatSample[] {
    const { pixelCount, bgLuma, redMask, blackMask } = this;
    const minArea = opts?.minArea ?? 180;
    const maxArea = opts?.maxArea ?? 4500;
    const bgDiffThresh = opts?.bgDiffThresh ?? 28;

    if (!this.hasBg) {
      for (let i = 0; i < pixelCount; i++) {
        const idx = i * 4;
        bgLuma[i] = (77 * rgba[idx] + 150 * rgba[idx + 1] + 29 * rgba[idx + 2]) >> 8;
      }
      this.hasBg = true;
      return [];
    }

    redMask.fill(0);
    blackMask.fill(0);

    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = (77 * r + 150 * g + 29 * b) >> 8;
      const bgL = bgLuma[i];

      // Red rubber signature (distinct from warm wooden walls via strong r/g and r/b ratios)
      if (r >= 125 && r > g * 1.48 && r > b * 1.48 && r - g >= 35) {
        redMask[i] = 1;
      }

      // Black rubber signature (must differ strongly from background to ignore static dark legs)
      if (luma <= 48 && bgL - luma >= bgDiffThresh) {
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        const sat = (maxC - minC) / (maxC + 1);
        if (sat <= 0.35) {
          blackMask[i] = 1;
        }
      }

      // Slowly update background on stable pixels
      if (Math.abs(luma - bgL) < 16) {
        bgLuma[i] = bgL + (luma - bgL) * 0.025;
      }
    }

    const found: BatSample[] = [
      ...this.extractBats(redMask, 'red', tMs, frameIndex, minArea, maxArea),
      ...this.extractBats(blackMask, 'black', tMs, frameIndex, minArea, maxArea),
    ];

    found.sort((a, b) => b.confidence - a.confidence);
    return found.slice(0, 4);
  }

  private extractBats(
    mask: Uint8Array,
    color: 'red' | 'black',
    tMs: number,
    frameIndex: number,
    minArea: number,
    maxArea: number,
  ): BatSample[] {
    const { width, height, pixelCount, visited, queue } = this;
    visited.fill(0);
    const out: BatSample[] = [];

    for (let i = 0; i < pixelCount; i++) {
      if (mask[i] === 0 || visited[i] !== 0) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = i;
      visited[i] = 1;

      let area = 0;
      let sumX = 0;
      let sumY = 0;
      let sumXX = 0;
      let sumYY = 0;
      let sumXY = 0;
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
        sumXX += cx * cx;
        sumYY += cy * cy;
        sumXY += cx * cy;

        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        if (cx > 0) {
          const n = curr - 1;
          if (mask[n] === 1 && visited[n] === 0) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
        if (cx < width - 1) {
          const n = curr + 1;
          if (mask[n] === 1 && visited[n] === 0) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
        if (cy > 0) {
          const n = curr - width;
          if (mask[n] === 1 && visited[n] === 0) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
        if (cy < height - 1) {
          const n = curr + width;
          if (mask[n] === 1 && visited[n] === 0) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
      }

      if (area < minArea || area > maxArea) continue;

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      const bboxArea = bw * bh;
      const fillRatio = area / Math.max(1, bboxArea);
      // Solid paddle face/tilt should have reasonable fill density
      if (fillRatio < 0.34) continue;

      const aspect = bw / bh;
      if (aspect < 0.18 || aspect > 5.5) continue;

      const meanX = sumX / area;
      const meanY = sumY / area;

      // Principal axis orientation via second-order central moments
      const mu20 = sumXX / area - meanX * meanX;
      const mu02 = sumYY / area - meanY * meanY;
      const mu11 = sumXY / area - meanX * meanY;
      const angleRad = 0.5 * Math.atan2(2 * mu11, mu20 - mu02);

      const confidence = Math.max(0.35, Math.min(0.95, fillRatio * 0.65 + (color === 'red' ? 0.25 : 0.15)));

      out.push({
        t: tMs,
        frameIndex,
        bbox: { minX, minY, maxX, maxY },
        center: { x: (meanX + 0.5) / width, y: (meanY + 0.5) / height },
        angleRad,
        color,
        confidence: Number(confidence.toFixed(2)),
      });
    }

    return out;
  }
}
