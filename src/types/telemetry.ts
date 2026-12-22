export interface Point2D {
  x: number;
  y: number;
}

export type TrackState = 'TRACKING' | 'OCCLUDED' | 'STATIONARY' | 'LOST';

export type RallyState =
  | 'IDLE'
  | 'SERVE_READY'
  | 'IN_RALLY'
  | 'POINT_PENDING'
  | 'POINT_ENDED';

export type PointVerdict =
  | 'OUT_LONG'
  | 'OUT_WIDE'
  | 'NET_FAULT'
  | 'DOUBLE_BOUNCE'
  | 'MISSED_RETURN'
  | 'NO_CONTACT_FAULT';

export interface TableCalibration {
  id: string;
  name: string;
  // Ordered: Top-Left, Top-Right, Bottom-Right, Bottom-Left in normalized [0..1] video space
  corners: [Point2D, Point2D, Point2D, Point2D];
  roiPolygon: Point2D[];
  ballColor: 'white' | 'orange';
  threshold: number;
  /** Optional normalized [0..1] pixel of top-center of net (137, 76.25, 15.25) cm for 3D height anchor */
  netTop?: Point2D;
  cameraMode?: 'auto' | 'side3d' | 'overhead';
  /** Optional ONNX Runtime Web feature flag (future custom ball+bat model) */
  useOnnxDetector?: boolean;
  updatedAt: string;
}

export interface BoundingBoxPx {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface BallSample {
  t: number;                 // ms from start of clip
  frameIndex?: number;
  px: number;                // raw normalized video X [0..1]
  py: number;                // raw normalized video Y [0..1]
  tableX: number;            // cm [0..274]
  tableY: number;            // cm [0..152.5]
  estZ: number;              // cm (optical height in side3d or parabolic estimate in overhead)
  vx: number;                // cm/s
  vy: number;                // cm/s
  speedKmh: number;
  confidence: number;        // 0..1
  isPredicted: boolean;      // true when bridging an occluded frame
  trackState?: TrackState;
}

export interface BatSample {
  t: number;                 // ms from start of clip
  frameIndex: number;
  bbox: BoundingBoxPx;       // in 480x270 processing coordinates
  center: Point2D;           // normalized [0..1] video coordinates
  angleRad: number;          // principal axis angle in image space
  color: 'red' | 'black';
  confidence: number;        // 0..1
}

export interface ContactEvent {
  id: string;
  t: number;                 // ms
  frameIndex: number;
  tableX: number;
  tableY: number;
  hitConfirmed: boolean;
  minBatDistPx: number;
  speedJumpKmh: number;
  audioAssisted: boolean;
  side: 'near' | 'far';
  batAngleRad?: number;
}

export interface BounceEvent {
  id: string;
  t: number;                 // ms
  tableX: number;
  tableY: number;
  inBounds: boolean;
  speedKmh: number;
  side: 'near' | 'far';
  confidence?: number;
  distanceFromLineCm?: number; // negative = inside, positive = outside
}

export interface VarBookmarks {
  originMarkerSec: number;
  netCrossMarkerSec: number | null;
  decisiveEventMarkerSec: number;
}

export interface VarEvent {
  id: string;
  pointNumber: number;
  title?: string;
  createdAt: string;
  verdict: PointVerdict;
  winnerSide: 'near' | 'far' | null;
  hitConfirmed: boolean;
  minBatDistPx: number;
  reviewSuggested: boolean;
  distanceOutCm: number;
  peakSpeedKmh: number;
  avgSpeedKmh: number;
  shotCount: number;
  clipStartSec: number;
  clipEndSec: number;
  bookmarks: VarBookmarks;
  samples: BallSample[];
  batSamples: BatSample[];
  bounces: BounceEvent[];
  contacts: ContactEvent[];
  manualOverride?: PointVerdict;
  hasVideoBlob?: boolean;
}

export interface DemoRalliesFixture {
  title: string;
  description: string;
  rallies: VarEvent[];
}

export type CameraPreset = 'iso' | 'top' | 'side' | 'pov';

export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'waiting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface DetectionCandidate {
  x: number;          // normalized [0..1]
  y: number;          // normalized [0..1]
  area: number;       // pixels at processing resolution
  circularity: number;
  score: number;
  bbox: BoundingBoxPx;
  source?: 'motion' | 'anchor' | 'onnx';
}

export interface AnalyzeSummaryResult {
  events: VarEvent[];
  allSamples: BallSample[];
  allBatSamples: BatSample[];
  allBounces: BounceEvent[];
  allContacts: ContactEvent[];
  durationSec: number;
  elevationDeg: number;
  activeCameraMode: 'side3d' | 'overhead';
  processedFrames: number;
}

export type AnalyzeWorkerInMessage =
  | {
      type: 'START_ANALYSIS';
      calibration: TableCalibration;
      durationSec: number;
      audioSpikesSec: number[];
      targetFps: number;
    }
  | {
      type: 'FRAME';
      t: number;            // ms
      frameIndex: number;
      rgba: ArrayBuffer;
      width: number;
      height: number;
    }
  | {
      type: 'FINISH_ANALYSIS';
    }
  | {
      type: 'CANCEL';
    };

export type AnalyzeWorkerOutMessage =
  | {
      type: 'READY';
      validCalibration: boolean;
      reason?: string;
      elevationDeg?: number;
      activeCameraMode?: 'side3d' | 'overhead';
    }
  | {
      type: 'PROGRESS';
      frameIndex: number;
      ballsFound: number;
      batsFound: number;
    }
  | {
      type: 'COMPLETE';
      result: AnalyzeSummaryResult;
    }
  | {
      type: 'ERROR';
      message: string;
    };

export type LiveWorkerInMessage =
  | {
      type: 'INIT';
      calibration: TableCalibration;
    }
  | {
      type: 'UPDATE_CALIBRATION';
      calibration: TableCalibration;
    }
  | {
      type: 'PROCESS_FRAME';
      t: number;
      bitmap?: ImageBitmap;
      rgba?: ArrayBuffer;
      width: number;
      height: number;
    }
  | {
      type: 'RESET';
    };

export type LiveWorkerOutMessage =
  | {
      type: 'READY';
      validCalibration: boolean;
      reason?: string;
      elevationDeg?: number;
      activeCameraMode?: 'side3d' | 'overhead';
    }
  | {
      type: 'TELEMETRY';
      t: number;
      sample: BallSample | null;
      bats: BatSample[];
      bounce: BounceEvent | null;
      candidate: DetectionCandidate | null;
      procMs: number;
      fps: number;
    }
  | {
      type: 'ERROR';
      message: string;
    };

/** Helper to render human-readable verdict labels */
export function formatVerdictLabel(verdict: PointVerdict): string {
  switch (verdict) {
    case 'OUT_LONG':
      return 'OUT LONG';
    case 'OUT_WIDE':
      return 'OUT WIDE';
    case 'NET_FAULT':
      return 'NET FAULT';
    case 'DOUBLE_BOUNCE':
      return 'DOUBLE BOUNCE';
    case 'MISSED_RETURN':
      return 'CLEAN WINNER';
    case 'NO_CONTACT_FAULT':
      return 'NO BAT CONTACT';
  }
}
