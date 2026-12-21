export interface Point2D {
  x: number;
  y: number;
}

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
  updatedAt: string;
}

export interface BallSample {
  t: number;                 // performance.now() ms
  px: number;                // raw normalized video X [0..1]
  py: number;                // raw normalized video Y [0..1]
  tableX: number;            // cm [0..274]
  tableY: number;            // cm [0..152.5]
  estZ: number;              // cm (parabolic estimate between bounces)
  vx: number;                // cm/s
  vy: number;                // cm/s
  speedKmh: number;
  confidence: number;        // 0..1
  isPredicted: boolean;      // true when Kalman bridges an occluded frame
}

export interface BounceEvent {
  id: string;
  t: number;
  tableX: number;
  tableY: number;
  inBounds: boolean;
  speedKmh: number;
  side: 'near' | 'far';
}

export interface RallySummary {
  id: string;
  endedAt: string;
  outcome: 'SCORE' | 'OUT';
  durationSec: number;
  shotCount: number;
  peakSpeedKmh: number;
  avgSpeedKmh: number;
  lastShotSamples: BallSample[];   // trailing ~1000ms slice before trigger
  bounces: BounceEvent[];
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
  bbox: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface DemoRallyFixture {
  title: string;
  description: string;
  fps: number;
  durationSec: number;
  samples: BallSample[];
  bounces: BounceEvent[];
  summary: RallySummary;
}

export type WorkerInMessage =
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

export type WorkerOutMessage =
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
      bounce: BounceEvent | null;
      candidate: DetectionCandidate | null;
      procMs: number;
      fps: number;
    }
  | {
      type: 'ERROR';
      message: string;
    };
