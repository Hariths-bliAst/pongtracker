import type { Point2D } from '../types/telemetry';

// Exact ITTF Regulation Dimensions (in centimeters)
export const TABLE_LENGTH_CM = 274;
export const TABLE_WIDTH_CM = 152.5;
export const TABLE_HEIGHT_CM = 76;
export const TABLE_THICKNESS_CM = 2.5;
export const NET_HEIGHT_CM = 15.25;
export const NET_OVERHANG_CM = 15.25;
export const NET_X_CM = TABLE_LENGTH_CM / 2; // 137 cm
export const CENTER_Y_CM = TABLE_WIDTH_CM / 2; // 76.25 cm
export const BALL_DIAMETER_CM = 4.0;
export const BALL_RADIUS_CM = BALL_DIAMETER_CM / 2; // 2.0 cm
export const LINE_WIDTH_CM = 2.0;
export const CENTER_LINE_WIDTH_CM = 0.3;

// Ordered: Top-Left, Top-Right, Bottom-Right, Bottom-Left
export const ITTF_CORNERS_CM: [Point2D, Point2D, Point2D, Point2D] = [
  { x: 0, y: 0 },
  { x: TABLE_LENGTH_CM, y: 0 },
  { x: TABLE_LENGTH_CM, y: TABLE_WIDTH_CM },
  { x: 0, y: TABLE_WIDTH_CM },
];

// Scale factors in meters for Three.js scene
export const CM_TO_M = 0.01;
export const TABLE_LENGTH_M = TABLE_LENGTH_CM * CM_TO_M; // 2.74
export const TABLE_WIDTH_M = TABLE_WIDTH_CM * CM_TO_M; // 1.525
export const TABLE_HEIGHT_M = TABLE_HEIGHT_CM * CM_TO_M; // 0.76
export const TABLE_THICKNESS_M = TABLE_THICKNESS_CM * CM_TO_M; // 0.025
export const NET_HEIGHT_M = NET_HEIGHT_CM * CM_TO_M; // 0.1525
export const NET_TOTAL_WIDTH_M = (TABLE_WIDTH_CM + NET_OVERHANG_CM * 2) * CM_TO_M; // 1.83
export const BALL_RADIUS_M = BALL_RADIUS_CM * CM_TO_M; // 0.02
export const LINE_WIDTH_M = LINE_WIDTH_CM * CM_TO_M; // 0.02
export const CENTER_LINE_WIDTH_M = CENTER_LINE_WIDTH_CM * CM_TO_M; // 0.003

/**
 * Converts ITTF table coordinates (cm, origin at Top-Left surface corner)
 * to Three.js world coordinates (meters, origin centered below table center).
 */
export function tableCmToThreeMeters(
  xCm: number,
  yCm: number,
  zCm = 0,
): { x: number; y: number; z: number } {
  return {
    x: (xCm - NET_X_CM) * CM_TO_M,
    y: (TABLE_HEIGHT_CM + zCm) * CM_TO_M,
    z: (yCm - CENTER_Y_CM) * CM_TO_M,
  };
}
