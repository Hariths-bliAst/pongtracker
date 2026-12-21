# PingPong Vision 3D

Real-time, zero-backend **table tennis optical tracking, 3D trajectory visualization, and performance analytics** built with React, TypeScript, Vite, Tailwind CSS, Three.js, PeerJS (WebRTC), Zustand, and an off-thread CV Web Worker.

## Architecture

1. **Phone Overhead Camera (`#/camera`)** — Streams 720p/1080p video (30/60fps) peer-to-peer over WebRTC (`PeerJS`, room code `ppv3d-XXXX`) with wake-lock, camera flip, torch toggle, and remote pause/settings DataChannel controls.
2. **Tablet Command Center (`#/dashboard`)** — Ingests frames via `requestVideoFrameCallback`, downscales to `480×270` inside `src/cv/cv.worker.ts`, applies ROI polygon masking + frame differencing + HSV/luminance gating + connected-component circularity filtering + 2D constant-velocity Kalman filter (bridging up to 5 occluded frames) + 4-point DLT homography (`pixel ↔ cm`).
3. **3D & 2D Presentation** — Exact-scale ITTF Three.js table (`2.74m × 1.525m × 0.76m`, `0.1525m` net) reading directly from ring buffers at 60fps, paired with a 2D top-down bounce heatmap, rolling replay scrubber (`0.25x / 0.5x / 1x`), and `SCORE` / `OUT` triggers (`S` / `O` shortcuts) freezing the trailing 1.0s shot.
4. **Local Presets & Export** — Save/load 4-corner calibrations in `localStorage` and export logged rally summaries as JSON or CSV.

## Quick Start

```bash
npm install
npm run dev
```

Open:
- `/` — Interactive 3D demo rally + QR code pairing generator
- `/#/dashboard` — Tablet command center (includes a **Sim Feed** button to test the live CV worker on a single device)
- `/#/camera?room=ppv3d-XXXX` — Mobile overhead camera sender

## Testing & Production Build

```bash
npm test          # Vitest suite (DLT homography, ROI mask, Kalman, bounce detector, ring buffer)
npx tsc --noEmit  # Strict TypeScript check
npm run build     # Vite SPA + ES module Web Worker bundle into dist/
```

## GitHub Pages Deployment

Push to `main` to trigger [.github/workflows/deploy.yml](.github/workflows/deploy.yml). Routing uses `HashRouter` and `vite.config.ts` reads `VITE_BASE_PATH` dynamically so routes and `demo-rally.json` work on any repository subpath.
