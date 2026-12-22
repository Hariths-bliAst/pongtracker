import type { BatSample, DetectionCandidate } from '../types/telemetry';

export interface OnnxDetectorConfig {
  enabled: boolean;
  modelUrl?: string;
  ballClassId?: number;
  batClassId?: number;
  confThreshold?: number;
}

export interface OnnxFrameDetection {
  balls: DetectionCandidate[];
  bats: BatSample[];
}

/**
 * Pluggable interface for a future custom ONNX Runtime Web YOLO-nano model
 * trained on overhead `ball` and `bat` classes.
 */
export interface OnnxModelAdapter {
  readonly isLoaded: boolean;
  load(): Promise<boolean>;
  infer(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    tMs: number,
    frameIndex: number,
  ): Promise<OnnxFrameDetection | null>;
  dispose(): void;
}

/**
 * Default no-op adapter used when no custom `.onnx` model is configured.
 * Allows seamless fallback to classical computer vision detectors.
 */
export function createNoopOnnxAdapter(): OnnxModelAdapter {
  return {
    isLoaded: false,
    async load() {
      return false;
    },
    async infer() {
      return null;
    },
    dispose() {
      // nothing to release
    },
  };
}
