import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { telemetryBuffer, useAppStore } from '../app/store';
import type { BallSample, BounceEvent, CameraPreset } from '../types/telemetry';
import {
  BALL_RADIUS_M,
  CENTER_LINE_WIDTH_M,
  LINE_WIDTH_M,
  NET_HEIGHT_M,
  NET_TOTAL_WIDTH_M,
  TABLE_HEIGHT_M,
  TABLE_LENGTH_M,
  TABLE_THICKNESS_M,
  TABLE_WIDTH_M,
  tableCmToThreeMeters,
} from './tableGeometry';

export interface TableSceneProps {
  /** 'live' reads directly from Zustand buffers in RAF with zero React re-renders. */
  mode: 'live' | 'external';
  /** External trajectory samples (used by Landing demo and Replay scrubber). */
  samples?: readonly BallSample[];
  /** External bounce events. */
  bounces?: readonly BounceEvent[];
  /** Optional index in `samples` to highlight as current ball position. */
  cursorIndex?: number;
  /** Camera preset view. */
  cameraPreset?: CameraPreset;
  /** Compact height/class override. */
  className?: string;
}

const CAMERA_PRESETS: Record<
  CameraPreset,
  { pos: [number, number, number]; target: [number, number, number] }
> = {
  iso: { pos: [2.65, 2.05, 2.35], target: [0, 0.78, 0] },
  top: { pos: [0, 3.85, 0.01], target: [0, 0.76, 0] },
  side: { pos: [0, 1.18, 3.05], target: [0, 0.85, 0] },
  pov: { pos: [2.95, 1.48, 0.05], target: [-0.25, 0.82, 0] },
};

const LIVE_MAX_TRAIL_POINTS = 32;
const LIVE_TRAIL_WINDOW_MS = 750;
const LIVE_IDLE_HIDE_MS = 1200;
const EXTERNAL_MAX_TRAIL_POINTS = 90;
const MAX_SEGMENTS = EXTERNAL_MAX_TRAIL_POINTS;
const LIVE_MAX_BOUNCE_RINGS = 6;
const LIVE_BOUNCE_FADE_MS = 6000;
const MAX_BOUNCE_RINGS = 12;

function speedToColor(speedKmh: number, isPredicted: boolean): THREE.Color {
  if (isPredicted) return new THREE.Color('#a78bfa'); // violet for Kalman predicted
  const t = Math.max(0, Math.min(1, (speedKmh - 18) / 70));
  const c = new THREE.Color();
  // Cyan -> Amber -> Rose
  if (t < 0.5) {
    c.lerpColors(new THREE.Color('#22d3ee'), new THREE.Color('#f59e0b'), t * 2);
  } else {
    c.lerpColors(new THREE.Color('#f59e0b'), new THREE.Color('#f43f5e'), (t - 0.5) * 2);
  }
  return c;
}

function buildNetMeshTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, 64, 64);
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.55)';
  ctx.lineWidth = 2;
  for (let i = 0; i <= 64; i += 8) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, 64);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(64, i);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(36, 4);
  return tex;
}

export function TableScene({
  mode,
  samples,
  bounces,
  cursorIndex,
  cameraPreset = 'iso',
  className = '',
}: TableSceneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const propsRef = useRef({ mode, samples, bounces, cursorIndex });
  const cameraGoalRef = useRef<{
    pos: THREE.Vector3;
    target: THREE.Vector3;
    active: boolean;
  }>({
    pos: new THREE.Vector3(...CAMERA_PRESETS[cameraPreset].pos),
    target: new THREE.Vector3(...CAMERA_PRESETS[cameraPreset].target),
    active: false,
  });

  useEffect(() => {
    propsRef.current = { mode, samples, bounces, cursorIndex };
  }, [mode, samples, bounces, cursorIndex]);

  useEffect(() => {
    const preset = CAMERA_PRESETS[cameraPreset];
    cameraGoalRef.current = {
      pos: new THREE.Vector3(...preset.pos),
      target: new THREE.Vector3(...preset.target),
      active: true,
    };
  }, [cameraPreset]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#020617');
    scene.fog = new THREE.Fog('#020617', 6, 15);

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    const camera = new THREE.PerspectiveCamera(42, width / height, 0.05, 40);
    const initCam = CAMERA_PRESETS.iso;
    camera.position.set(...initCam.pos);

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.target.set(...initCam.target);
    controls.minDistance = 1.1;
    controls.maxDistance = 8.5;
    controls.maxPolarAngle = Math.PI * 0.49;
    controls.addEventListener('start', () => {
      cameraGoalRef.current.active = false;
    });

    // Studio Lighting
    scene.add(new THREE.AmbientLight('#94a3b8', 0.65));
    const keyLight = new THREE.DirectionalLight('#f8fafc', 1.45);
    keyLight.position.set(2.5, 5.0, 2.2);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight('#38bdf8', 0.55);
    fillLight.position.set(-3.2, 2.5, -2.5);
    scene.add(fillLight);

    // Subtle floor grid
    const grid = new THREE.GridHelper(10, 20, '#1e293b', '#0f172a');
    grid.position.y = 0;
    scene.add(grid);

    // === Exact-Scale ITTF Table ===
    const tableGroup = new THREE.Group();
    scene.add(tableGroup);

    // Table top slab
    const topGeo = new THREE.BoxGeometry(TABLE_LENGTH_M, TABLE_THICKNESS_M, TABLE_WIDTH_M);
    const topMat = new THREE.MeshStandardMaterial({
      color: '#0c2f59',
      roughness: 0.58,
      metalness: 0.08,
    });
    const tableTop = new THREE.Mesh(topGeo, topMat);
    tableTop.position.set(0, TABLE_HEIGHT_M - TABLE_THICKNESS_M / 2, 0);
    tableGroup.add(tableTop);

    // Dark side apron
    const apronMat = new THREE.MeshStandardMaterial({
      color: '#0f172a',
      roughness: 0.4,
      metalness: 0.65,
    });
    const apron = new THREE.Mesh(
      new THREE.BoxGeometry(TABLE_LENGTH_M - 0.14, 0.055, TABLE_WIDTH_M - 0.14),
      apronMat,
    );
    apron.position.set(0, TABLE_HEIGHT_M - TABLE_THICKNESS_M - 0.0275, 0);
    tableGroup.add(apron);

    // White ITTF markings (raised 0.8mm to prevent z-fighting)
    const lineMat = new THREE.MeshBasicMaterial({ color: '#f8fafc' });
    const lineY = TABLE_HEIGHT_M + 0.0008;

    // 2 end lines
    const endLineGeo = new THREE.PlaneGeometry(LINE_WIDTH_M, TABLE_WIDTH_M);
    for (const sign of [-1, 1]) {
      const mesh = new THREE.Mesh(endLineGeo, lineMat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(sign * (TABLE_LENGTH_M / 2 - LINE_WIDTH_M / 2), lineY, 0);
      tableGroup.add(mesh);
    }

    // 2 side lines
    const sideLineGeo = new THREE.PlaneGeometry(TABLE_LENGTH_M, LINE_WIDTH_M);
    for (const sign of [-1, 1]) {
      const mesh = new THREE.Mesh(sideLineGeo, lineMat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(0, lineY, sign * (TABLE_WIDTH_M / 2 - LINE_WIDTH_M / 2));
      tableGroup.add(mesh);
    }

    // 3mm center line
    const centerLine = new THREE.Mesh(
      new THREE.PlaneGeometry(TABLE_LENGTH_M, CENTER_LINE_WIDTH_M),
      lineMat,
    );
    centerLine.rotation.x = -Math.PI / 2;
    centerLine.position.set(0, lineY, 0);
    tableGroup.add(centerLine);

    // 4 metallic legs + crossbars
    const legGeo = new THREE.BoxGeometry(0.05, TABLE_HEIGHT_M - TABLE_THICKNESS_M, 0.05);
    const legMat = new THREE.MeshStandardMaterial({
      color: '#1e293b',
      roughness: 0.35,
      metalness: 0.78,
    });
    const legX = TABLE_LENGTH_M / 2 - 0.32;
    const legZ = TABLE_WIDTH_M / 2 - 0.22;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const leg = new THREE.Mesh(legGeo, legMat);
        leg.position.set(sx * legX, (TABLE_HEIGHT_M - TABLE_THICKNESS_M) / 2, sz * legZ);
        tableGroup.add(leg);
      }
      const brace = new THREE.Mesh(
        new THREE.BoxGeometry(0.035, 0.035, legZ * 2),
        legMat,
      );
      brace.position.set(sx * legX, 0.26, 0);
      tableGroup.add(brace);
    }

    // Net mesh + top white tape + overhang posts
    const netTex = buildNetMeshTexture();
    const netMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(NET_TOTAL_WIDTH_M, NET_HEIGHT_M),
      new THREE.MeshBasicMaterial({
        map: netTex,
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    netMesh.rotation.y = Math.PI / 2;
    netMesh.position.set(0, TABLE_HEIGHT_M + NET_HEIGHT_M / 2, 0);
    tableGroup.add(netMesh);

    const netTape = new THREE.Mesh(
      new THREE.BoxGeometry(0.008, 0.015, NET_TOTAL_WIDTH_M),
      new THREE.MeshBasicMaterial({ color: '#f1f5f9' }),
    );
    netTape.position.set(0, TABLE_HEIGHT_M + NET_HEIGHT_M, 0);
    tableGroup.add(netTape);

    const postGeo = new THREE.CylinderGeometry(0.01, 0.01, NET_HEIGHT_M + 0.04, 12);
    const postMat = new THREE.MeshStandardMaterial({
      color: '#64748b',
      metalness: 0.85,
      roughness: 0.25,
    });
    for (const sign of [-1, 1]) {
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.set(0, TABLE_HEIGHT_M + NET_HEIGHT_M / 2 - 0.01, sign * (NET_TOTAL_WIDTH_M / 2));
      tableGroup.add(post);
    }

    // === Dynamic Ball + Shadow Disc ===
    const ballMesh = new THREE.Mesh(
      new THREE.SphereGeometry(BALL_RADIUS_M * 1.45, 24, 24),
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        emissive: '#38bdf8',
        emissiveIntensity: 0.55,
        roughness: 0.2,
      }),
    );
    ballMesh.visible = false;
    scene.add(ballMesh);

    const ballShadow = new THREE.Mesh(
      new THREE.CircleGeometry(BALL_RADIUS_M * 1.9, 20),
      new THREE.MeshBasicMaterial({
        color: '#000000',
        transparent: true,
        opacity: 0.42,
        depthWrite: false,
      }),
    );
    ballShadow.rotation.x = -Math.PI / 2;
    ballShadow.position.y = TABLE_HEIGHT_M + 0.0015;
    ballShadow.visible = false;
    scene.add(ballShadow);

    // === Clean Segmented Speed-Colored Trajectory Line (breaks on gaps/jumps — no spiderweb!) ===
    const trailPositions = new Float32Array(MAX_SEGMENTS * 2 * 3);
    const trailColors = new Float32Array(MAX_SEGMENTS * 2 * 3);
    const trailGeo = new THREE.BufferGeometry();
    trailGeo.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3));
    trailGeo.setAttribute('color', new THREE.BufferAttribute(trailColors, 3));
    trailGeo.setDrawRange(0, 0);

    const trailLine = new THREE.LineSegments(
      trailGeo,
      new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.92,
      }),
    );
    scene.add(trailLine);

    // Subtle vertical drop-line connecting current ball to its table-surface shadow for clear 3D height
    const dropPositions = new Float32Array(6);
    const dropGeo = new THREE.BufferGeometry();
    dropGeo.setAttribute('position', new THREE.BufferAttribute(dropPositions, 3));
    const dropLine = new THREE.Line(
      dropGeo,
      new THREE.LineBasicMaterial({
        color: '#38bdf8',
        transparent: true,
        opacity: 0.45,
      }),
    );
    dropLine.visible = false;
    scene.add(dropLine);

    // === Bounce Rings Pool ===
    const ringGeo = new THREE.RingGeometry(0.025, 0.044, 32);
    const dotGeo = new THREE.CircleGeometry(0.016, 20);
    const bouncePool: Array<{
      ring: THREE.Mesh;
      ringMat: THREE.MeshBasicMaterial;
      dot: THREE.Mesh;
      dotMat: THREE.MeshBasicMaterial;
    }> = [];
    for (let i = 0; i < MAX_BOUNCE_RINGS; i++) {
      const ringMat = new THREE.MeshBasicMaterial({
        color: '#10b981',
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.visible = false;
      scene.add(ring);

      const dotMat = new THREE.MeshBasicMaterial({
        color: '#10b981',
        transparent: true,
        opacity: 0,
        depthWrite: false,
      });
      const dot = new THREE.Mesh(dotGeo, dotMat);
      dot.rotation.x = -Math.PI / 2;
      dot.visible = false;
      scene.add(dot);

      bouncePool.push({ ring, ringMat, dot, dotMat });
    }

    let rafId = 0;

    const renderLoop = () => {
      rafId = requestAnimationFrame(renderLoop);

      // Smooth camera preset transitions
      const goal = cameraGoalRef.current;
      if (goal.active) {
        camera.position.lerp(goal.pos, 0.08);
        controls.target.lerp(goal.target, 0.08);
        if (
          camera.position.distanceTo(goal.pos) < 0.01 &&
          controls.target.distanceTo(goal.target) < 0.01
        ) {
          goal.active = false;
        }
      }
      controls.update();

      // Pull active samples/bounces without React re-renders
      const p = propsRef.current;
      let activeSamples: readonly BallSample[];
      let activeBounces: readonly BounceEvent[];
      let headIdx: number;

      if (p.mode === 'live') {
        activeSamples = telemetryBuffer.toArray();
        activeBounces = useAppStore.getState().liveBounces;
        headIdx = activeSamples.length - 1;
      } else {
        activeSamples = p.samples ?? [];
        activeBounces = p.bounces ?? [];
        headIdx =
          typeof p.cursorIndex === 'number'
            ? Math.max(0, Math.min(activeSamples.length - 1, p.cursorIndex))
            : activeSamples.length - 1;
      }

      // Draw clean, gap-broken trajectory (short trailing 0.75s in live mode, auto-hidden when idle)
      const nowMs = performance.now();
      const headSample =
        activeSamples.length > 0 && headIdx >= 0 ? activeSamples[headIdx] : null;
      const liveIdleFade =
        p.mode === 'live' && headSample
          ? nowMs - headSample.t > LIVE_IDLE_HIDE_MS
            ? 0
            : Math.max(0, Math.min(1, 1 - Math.max(0, nowMs - headSample.t - 650) / 550))
          : 1;

      if (headSample && liveIdleFade > 0.02) {
        const maxPts = p.mode === 'live' ? LIVE_MAX_TRAIL_POINTS : EXTERNAL_MAX_TRAIL_POINTS;
        const rawStart = Math.max(0, headIdx - maxPts + 1);
        const minTrailT = p.mode === 'live' ? headSample.t - LIVE_TRAIL_WINDOW_MS : -Infinity;

        const posAttr = trailGeo.getAttribute('position') as THREE.BufferAttribute;
        const colAttr = trailGeo.getAttribute('color') as THREE.BufferAttribute;
        let segCount = 0;

        for (let i = rawStart; i < headIdx && segCount < MAX_SEGMENTS; i++) {
          const s0 = activeSamples[i];
          const s1 = activeSamples[i + 1];
          if (s0.t < minTrailT) continue;

          // Break segment cleanly on time gap > 120ms or jump > 65cm (no crisscross clutter!)
          const dtGap = s1.t - s0.t;
          const distGap = Math.hypot(s1.tableX - s0.tableX, s1.tableY - s0.tableY);
          if (dtGap <= 0 || dtGap > 120 || distGap > 65) continue;

          const w0 = tableCmToThreeMeters(s0.tableX, s0.tableY, s0.estZ);
          const w1 = tableCmToThreeMeters(s1.tableX, s1.tableY, s1.estZ);
          const vBase = segCount * 2;

          posAttr.setXYZ(vBase, w0.x, w0.y, w0.z);
          posAttr.setXYZ(vBase + 1, w1.x, w1.y, w1.z);

          const c0 = speedToColor(s0.speedKmh, s0.isPredicted);
          const c1 = speedToColor(s1.speedKmh, s1.isPredicted);
          const f0 = ((i - rawStart + 1) / (headIdx - rawStart + 1)) * liveIdleFade;
          const f1 = ((i - rawStart + 2) / (headIdx - rawStart + 1)) * liveIdleFade;

          colAttr.setXYZ(vBase, c0.r * f0, c0.g * f0, c0.b * f0);
          colAttr.setXYZ(vBase + 1, c1.r * f1, c1.g * f1, c1.b * f1);
          segCount++;
        }

        posAttr.needsUpdate = true;
        colAttr.needsUpdate = true;
        trailGeo.setDrawRange(0, segCount * 2);

        // Current ball position + ground shadow + vertical height drop-line
        const hw = tableCmToThreeMeters(headSample.tableX, headSample.tableY, headSample.estZ);
        ballMesh.position.set(hw.x, hw.y, hw.z);
        ballMesh.visible = true;
        const mat = ballMesh.material as THREE.MeshStandardMaterial;
        mat.emissive.set(headSample.isPredicted ? '#a78bfa' : '#38bdf8');
        mat.transparent = liveIdleFade < 0.99;
        mat.opacity = liveIdleFade;

        ballShadow.position.set(hw.x, TABLE_HEIGHT_M + 0.002, hw.z);
        const shadowScale = Math.max(0.55, 1.2 - headSample.estZ / 60);
        ballShadow.scale.setScalar(shadowScale);
        (ballShadow.material as THREE.MeshBasicMaterial).opacity = 0.42 * liveIdleFade;
        ballShadow.visible = true;

        const dAttr = dropGeo.getAttribute('position') as THREE.BufferAttribute;
        dAttr.setXYZ(0, hw.x, TABLE_HEIGHT_M + 0.002, hw.z);
        dAttr.setXYZ(1, hw.x, hw.y, hw.z);
        dAttr.needsUpdate = true;
        (dropLine.material as THREE.LineBasicMaterial).opacity = 0.42 * liveIdleFade;
        dropLine.visible = true;
      } else {
        trailGeo.setDrawRange(0, 0);
        ballMesh.visible = false;
        ballShadow.visible = false;
        dropLine.visible = false;
      }

      // Draw pulsing bounce rings (capped at 6 & auto-fading after 6s in live mode)
      const headT = headSample ? headSample.t : Infinity;
      const bounceLimit = p.mode === 'live' ? LIVE_MAX_BOUNCE_RINGS : MAX_BOUNCE_RINGS;
      const visibleBounces = activeBounces
        .filter((b) =>
          p.mode === 'live' ? nowMs - b.t < LIVE_BOUNCE_FADE_MS : b.t <= headT + 20,
        )
        .slice(-bounceLimit);
      const pulsePhase = (nowMs % 1400) / 1400;

      for (let i = 0; i < MAX_BOUNCE_RINGS; i++) {
        const slot = bouncePool[i];
        const b = visibleBounces[i];
        if (!b) {
          slot.ring.visible = false;
          slot.dot.visible = false;
          continue;
        }
        const bw = tableCmToThreeMeters(b.tableX, b.tableY, 0);
        const colorHex = b.inBounds ? '#10b981' : '#f43f5e';
        const isLatest = i === visibleBounces.length - 1;
        const ageFade =
          p.mode === 'live'
            ? Math.max(0, 1 - (nowMs - b.t) / LIVE_BOUNCE_FADE_MS)
            : 1;

        slot.dot.visible = true;
        slot.dot.position.set(bw.x, TABLE_HEIGHT_M + 0.0025, bw.z);
        slot.dotMat.color.set(colorHex);
        slot.dotMat.opacity = (isLatest ? 0.95 : 0.55) * ageFade;

        slot.ring.visible = true;
        slot.ring.position.set(bw.x, TABLE_HEIGHT_M + 0.003, bw.z);
        slot.ringMat.color.set(colorHex);
        if (isLatest) {
          const s = 1 + pulsePhase * 2.0;
          slot.ring.scale.setScalar(s);
          slot.ringMat.opacity = (1 - pulsePhase) * 0.85 * ageFade;
        } else {
          slot.ring.scale.setScalar(1.0);
          slot.ringMat.opacity = 0.32 * ageFade;
        }
      }

      renderer.render(scene, camera);
    };

    renderLoop();

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(1, Math.floor(entry.contentRect.width));
        const h = Math.max(1, Math.floor(entry.contentRect.height));
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      }
    });
    resizeObserver.observe(container);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      controls.dispose();
      netTex.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  return (
    <div
      ref={containerRef}
      className={`relative w-full h-full min-h-[260px] overflow-hidden bg-slate-950 ${className}`}
    />
  );
}
