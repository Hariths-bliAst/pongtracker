# PingPong Vision 3D — Offline VAR & Bat-Contact Edition

Single-camera **offline table tennis VAR, bat-contact inference, and 3D trajectory replay** built with React, TypeScript, Vite, Tailwind CSS, Three.js, Zustand, IndexedDB, and Vitest.

> **Why Offline Record → Analyze → VAR Replay?**
> Dropping real-time streaming eliminates WebRTC latency and lets a dedicated Web Worker run heavier dual-object tracking (**ball + bat**), hybrid static-ball anchoring, and causal rally segmentation without dropping UI frames.

## Architecture & Routes (`HashRouter`)

- **`/` (Demo VAR Showcase)** — Plays 4 deterministic synthetic rallies from `public/demo-rallies.json` (`Clean Winner`, `Out Long`, `Net Fault`, `No Bat Contact`) inside the synchronized 3D VAR viewer with zero cameras required.
- **`/record` (Offline Recorder)** — Mobile-first rear camera capture (`720p`/`1080p`, `30`/`60fps`, `0°/90°/180°/270°` horizontal rotation for portrait-locked phones, Wake Lock, torch, optional **Audio-Spike Assist** transient capture), local `.webm`/`.mp4` download, and direct handoff to VAR analysis.
- **`/replay` (VAR & Replay Lab)** — Import/drop a recorded video, run the guided **Tap 4 Corners** + **`NET`** height anchor calibration (with Airspace ROI masking & localStorage JSON preset import/export), analyze offline via `src/cv/analyze.worker.ts`, review dynamically sliced VAR clips (`0.1x / 0.25x / 0.5x / 1x` + frame step + `Origin → Net → Impact` bookmarks), filter the 2D top-down bounce heatmap, export PNG frames for ML labeling, and export JSON/CSV session logs.

## Key Modules

- `src/cv/homography.ts` & `src/cv/camera3d.ts` — 4-point DLT homography + 3D side-elevated camera pose solver (`elevationDeg`, `netTop` anchor refinement, optical `Z` height, zero-parallax bounce ground projection).
- `src/cv/ballDetector.ts` — **Hybrid Dual-Signal Detector**: background-subtracted fast motion path + periodic pure-appearance **static anchor path** so resting balls stay pinned instead of drifting or disappearing.
- `src/cv/batDetector.ts` & `src/cv/onnxAdapter.ts` — Red/black paddle rubber detector with principal-axis orientation `angleRad`, plus a clean pluggable **ONNX Runtime Web** interface behind a feature flag for future YOLO-nano models.
- `src/cv/contactEngine.ts` — **Hit / No-Hit Classifier** confirming `HIT` via `±3` frame ball-to-bat proximity + velocity direction reversal / speed jump (optionally assisted by recorded audio peaks).
- `src/cv/physicsTracker.ts` & `src/cv/kalman.ts` — 3D ballistic tracker (`g = -981 cm/s²`, drag, elastic bounce restitution, 3-frame confirmation) and state-aware Kalman filter (`TRACKING | OCCLUDED | STATIONARY | LOST`).
- `src/cv/rallyEngine.ts` & `src/replay/varClipper.ts` — Deterministic VAR Rally State Machine auto-detecting `OUT_LONG`, `OUT_WIDE`, `NET_FAULT`, `DOUBLE_BOUNCE`, `MISSED_RETURN`, and `NO_CONTACT_FAULT`, slicing every clip dynamically from prior contact + `0.45s` pre-roll through `0.60s` post-roll (clamped `1.5–6.0s`).
- `src/replay/varStore.ts` — IndexedDB persistence keeping the last 20 `VarEvent` records.

## Honest Single-Camera Caveats

- A single overhead or side-elevated camera cannot guarantee physical contact during full bat occlusion; `HIT` / `NO HIT` is inferred from ball-to-bat proximity, kinematic impulse, and optional audio peaks.
- In extreme glare, motion blur, or complex indoor backgrounds, the classical red/black bat & white/orange ball fallback is best used as a prototype before swapping in a custom fine-tuned ONNX detector.

## Collecting ML Images for a Custom ONNX Model

1. Record short clips from your **exact mount height and angle** with no people in frame.
2. Cover hard edge cases (**~300–800 frames** to start): static resting balls, fast motion blur, lamp glare, edge-on/tilted bats, and **near-miss passes** where the bat does not touch the ball.
3. Pause inside `/replay` and click **Save Frame** to export PNG images directly.
4. Label two YOLO classes (`ball`, `bat`) in CVAT, Roboflow, or Label Studio (tight blade boxes; include motion streak on fast mid-flight balls).
5. Train a nano YOLO detector with light augmentations (flips + brightness jitter; avoid heavy rotation/shear), export to `.onnx`, and plug into `src/cv/onnxAdapter.ts`.

## Local Development & Tests

```bash
npm install
npm test          # Vitest: homography, camera3d, contactEngine, rallyEngine, detector, physicsTracker
npx tsc --noEmit  # Strict TypeScript check
npm run build     # Production Vite SPA + offline analyze worker
```
