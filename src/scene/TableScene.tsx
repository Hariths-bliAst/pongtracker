import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type {
  BallSample,
  BounceEvent,
  CameraPreset,
  ContactEvent,
  PointVerdict,
} from '../types/telemetry';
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
  /** Trajectory samples for the active VAR event / demo rally. */
  samples: readonly BallSample[];
  /** Bounce events for the active VAR event / demo rally. */
  bounces?: readonly BounceEvent[];
  /** Bat contact / near-miss events rendered as a 3D translucent Bat Ghost paddle. */
  contacts?: readonly ContactEvent[];
  /** Optional verdict coloring the decisive trajectory segment. */
  verdict?: PointVerdict;
  /** Index in `samples` to highlight as current ball position. */
  cursorIndex?: number;
  /** Camera preset view. */
  cameraPreset?: CameraPreset;
  className?: string;
}

const CAMERA_PRESETS: Record<
  CameraPreset,
  { pos: [number, number, number]; target: [number, number, number] }
> = {
  iso: { pos: [2.65, 2.05, 2.35], target: [0, 0.78, 0] },
  top: { pos: [0, 3.85, 0.01], target: [0, 0.76, 0] },
  side: { pos: [0, 1.12, 2.95], target: [0, 0.85, 0] },
  pov: { pos: [2.95, 1.48, 0.05], target: [-0.25, 0.82, 0] },
};

const MAX_SEGMENTS = 240;
const MAX_BOUNCE_RINGS = 12;

function segmentColor(
  sample: BallSample,
  verdict: PointVerdict | undefined,
  isNearNet: boolean,
  isDecisiveTail: boolean,
): THREE.Color {
  if (sample.isPredicted || sample.trackState === 'OCCLUDED') {
    return new THREE.Color('#a78bfa');
  }
  if (isDecisiveTail && verdict) {
    if (verdict === 'MISSED_RETURN') return new THREE.Color('#10b981');
    return new THREE.Color('#f43f5e');
  }
  if (isNearNet) return new THREE.Color('#f59e0b');
  return new THREE.Color('#22d3ee');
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
  samples,
  bounces = [],
  contacts = [],
  verdict,
  cursorIndex,
  cameraPreset = 'iso',
  className = '',
}: TableSceneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const propsRef = useRef({ samples, bounces, contacts, verdict, cursorIndex });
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
    propsRef.current = { samples, bounces, contacts, verdict, cursorIndex };
  }, [samples, bounces, contacts, verdict, cursorIndex]);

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
    controls.minDistance = 1.0;
    controls.maxDistance = 8.5;
    controls.maxPolarAngle = Math.PI * 0.49;
    controls.addEventListener('start', () => {
      cameraGoalRef.current.active = false;
    });

    // Studio Lighting
    scene.add(new THREE.AmbientLight('#94a3b8', 0.7));
    const keyLight = new THREE.DirectionalLight('#f8fafc', 1.45);
    keyLight.position.set(2.5, 5.0, 2.2);
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight('#38bdf8', 0.55);
    fillLight.position.set(-3.2, 2.5, -2.5);
    scene.add(fillLight);

    const grid = new THREE.GridHelper(10, 20, '#1e293b', '#0f172a');
    scene.add(grid);

    // === Exact-Scale ITTF Table ===
    const tableGroup = new THREE.Group();
    scene.add(tableGroup);

    const tableTop = new THREE.Mesh(
      new THREE.BoxGeometry(TABLE_LENGTH_M, TABLE_THICKNESS_M, TABLE_WIDTH_M),
      new THREE.MeshStandardMaterial({ color: '#0c2f59', roughness: 0.58, metalness: 0.08 }),
    );
    tableTop.position.set(0, TABLE_HEIGHT_M - TABLE_THICKNESS_M / 2, 0);
    tableGroup.add(tableTop);

    const apron = new THREE.Mesh(
      new THREE.BoxGeometry(TABLE_LENGTH_M - 0.14, 0.055, TABLE_WIDTH_M - 0.14),
      new THREE.MeshStandardMaterial({ color: '#0f172a', roughness: 0.4, metalness: 0.65 }),
    );
    apron.position.set(0, TABLE_HEIGHT_M - TABLE_THICKNESS_M - 0.0275, 0);
    tableGroup.add(apron);

    const lineMat = new THREE.MeshBasicMaterial({ color: '#f8fafc' });
    const lineY = TABLE_HEIGHT_M + 0.0008;

    const endLineGeo = new THREE.PlaneGeometry(LINE_WIDTH_M, TABLE_WIDTH_M);
    for (const sign of [-1, 1]) {
      const m = new THREE.Mesh(endLineGeo, lineMat);
      m.rotation.x = -Math.PI / 2;
      m.position.set(sign * (TABLE_LENGTH_M / 2 - LINE_WIDTH_M / 2), lineY, 0);
      tableGroup.add(m);
    }

    const sideLineGeo = new THREE.PlaneGeometry(TABLE_LENGTH_M, LINE_WIDTH_M);
    for (const sign of [-1, 1]) {
      const m = new THREE.Mesh(sideLineGeo, lineMat);
      m.rotation.x = -Math.PI / 2;
      m.position.set(0, lineY, sign * (TABLE_WIDTH_M / 2 - LINE_WIDTH_M / 2));
      tableGroup.add(m);
    }

    const centerLine = new THREE.Mesh(
      new THREE.PlaneGeometry(TABLE_LENGTH_M, CENTER_LINE_WIDTH_M),
      lineMat,
    );
    centerLine.rotation.x = -Math.PI / 2;
    centerLine.position.set(0, lineY, 0);
    tableGroup.add(centerLine);

    const legGeo = new THREE.BoxGeometry(0.05, TABLE_HEIGHT_M - TABLE_THICKNESS_M, 0.05);
    const legMat = new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.35, metalness: 0.78 });
    const legX = TABLE_LENGTH_M / 2 - 0.32;
    const legZ = TABLE_WIDTH_M / 2 - 0.22;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const leg = new THREE.Mesh(legGeo, legMat);
        leg.position.set(sx * legX, (TABLE_HEIGHT_M - TABLE_THICKNESS_M) / 2, sz * legZ);
        tableGroup.add(leg);
      }
      const brace = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.035, legZ * 2), legMat);
      brace.position.set(sx * legX, 0.26, 0);
      tableGroup.add(brace);
    }

    const netTex = buildNetMeshTexture();
    const netMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(NET_TOTAL_WIDTH_M, NET_HEIGHT_M),
      new THREE.MeshBasicMaterial({ map: netTex, transparent: true, side: THREE.DoubleSide, depthWrite: false }),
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
    const postMat = new THREE.MeshStandardMaterial({ color: '#64748b', metalness: 0.85, roughness: 0.25 });
    for (const sign of [-1, 1]) {
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.set(0, TABLE_HEIGHT_M + NET_HEIGHT_M / 2 - 0.01, sign * (NET_TOTAL_WIDTH_M / 2));
      tableGroup.add(post);
    }

    // === Dynamic Ball + Shadow + Vertical Drop Line ===
    const ballMesh = new THREE.Mesh(
      new THREE.SphereGeometry(BALL_RADIUS_M * 1.5, 24, 24),
      new THREE.MeshStandardMaterial({ color: '#ffffff', emissive: '#38bdf8', emissiveIntensity: 0.55, roughness: 0.2 }),
    );
    ballMesh.visible = false;
    scene.add(ballMesh);

    const ballShadow = new THREE.Mesh(
      new THREE.CircleGeometry(BALL_RADIUS_M * 2.0, 20),
      new THREE.MeshBasicMaterial({ color: '#000000', transparent: true, opacity: 0.45, depthWrite: false }),
    );
    ballShadow.rotation.x = -Math.PI / 2;
    ballShadow.position.y = TABLE_HEIGHT_M + 0.0015;
    ballShadow.visible = false;
    scene.add(ballShadow);

    const dropGeo = new THREE.BufferGeometry();
    dropGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
    const dropLine = new THREE.Line(
      dropGeo,
      new THREE.LineBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.45 }),
    );
    dropLine.visible = false;
    scene.add(dropLine);

    // === 3D Bat Ghost Paddle Mesh (shown near contact frames ±140ms) ===
    const batGroup = new THREE.Group();
    const bladeMat = new THREE.MeshStandardMaterial({
      color: '#10b981',
      emissive: '#10b981',
      emissiveIntensity: 0.45,
      transparent: true,
      opacity: 0.72,
      roughness: 0.35,
    });
    const blade = new THREE.Mesh(new THREE.CylinderGeometry(0.082, 0.082, 0.012, 24), bladeMat);
    blade.rotation.z = Math.PI / 2;
    batGroup.add(blade);
    const handle = new THREE.Mesh(
      new THREE.BoxGeometry(0.02, 0.10, 0.03),
      new THREE.MeshStandardMaterial({ color: '#cbd5e1', transparent: true, opacity: 0.75 }),
    );
    handle.position.y = -0.115;
    batGroup.add(handle);
    batGroup.visible = false;
    scene.add(batGroup);

    // === Gap-Broken Trajectory LineSegments ===
    const trailPositions = new Float32Array(MAX_SEGMENTS * 2 * 3);
    const trailColors = new Float32Array(MAX_SEGMENTS * 2 * 3);
    const trailGeo = new THREE.BufferGeometry();
    trailGeo.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3));
    trailGeo.setAttribute('color', new THREE.BufferAttribute(trailColors, 3));
    trailGeo.setDrawRange(0, 0);

    const trailLine = new THREE.LineSegments(
      trailGeo,
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95 }),
    );
    scene.add(trailLine);

    // === Bounce Rings Pool ===
    const ringGeo = new THREE.RingGeometry(0.026, 0.048, 32);
    const dotGeo = new THREE.CircleGeometry(0.017, 20);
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

      const p = propsRef.current;
      const activeSamples = p.samples;
      const activeBounces = p.bounces;
      const activeContacts = p.contacts;
      const headIdx =
        activeSamples.length > 0
          ? typeof p.cursorIndex === 'number'
            ? Math.max(0, Math.min(activeSamples.length - 1, p.cursorIndex))
            : activeSamples.length - 1
          : -1;

      const headSample = headIdx >= 0 ? activeSamples[headIdx] : null;
      const headT = headSample ? headSample.t : -Infinity;

      if (headSample) {
        const startIdx = Math.max(0, headIdx - MAX_SEGMENTS + 1);
        const posAttr = trailGeo.getAttribute('position') as THREE.BufferAttribute;
        const colAttr = trailGeo.getAttribute('color') as THREE.BufferAttribute;
        let segCount = 0;

        for (let i = startIdx; i < headIdx && segCount < MAX_SEGMENTS; i++) {
          const s0 = activeSamples[i];
          const s1 = activeSamples[i + 1];
          const dtGap = s1.t - s0.t;
          const distGap = Math.hypot(s1.tableX - s0.tableX, s1.tableY - s0.tableY);
          if (dtGap <= 0 || dtGap > 180 || distGap > 85) continue;

          const w0 = tableCmToThreeMeters(s0.tableX, s0.tableY, s0.estZ);
          const w1 = tableCmToThreeMeters(s1.tableX, s1.tableY, s1.estZ);
          const vBase = segCount * 2;
          posAttr.setXYZ(vBase, w0.x, w0.y, w0.z);
          posAttr.setXYZ(vBase + 1, w1.x, w1.y, w1.z);

          const isNearNet = Math.abs(s1.tableX - 137) < 18;
          const isTail = i >= activeSamples.length - Math.max(10, Math.floor(activeSamples.length * 0.25));
          const c0 = segmentColor(s0, p.verdict, isNearNet, isTail);
          const c1 = segmentColor(s1, p.verdict, isNearNet, isTail);
          const fade0 = 0.28 + 0.72 * ((i - startIdx + 1) / (headIdx - startIdx + 1));
          const fade1 = 0.28 + 0.72 * ((i - startIdx + 2) / (headIdx - startIdx + 1));

          colAttr.setXYZ(vBase, c0.r * fade0, c0.g * fade0, c0.b * fade0);
          colAttr.setXYZ(vBase + 1, c1.r * fade1, c1.g * fade1, c1.b * fade1);
          segCount++;
        }

        posAttr.needsUpdate = true;
        colAttr.needsUpdate = true;
        trailGeo.setDrawRange(0, segCount * 2);

        const hw = tableCmToThreeMeters(headSample.tableX, headSample.tableY, headSample.estZ);
        ballMesh.position.set(hw.x, hw.y, hw.z);
        ballMesh.visible = true;
        const bMat = ballMesh.material as THREE.MeshStandardMaterial;
        bMat.emissive.set(
          headSample.isPredicted
            ? '#a78bfa'
            : headSample.trackState === 'STATIONARY'
              ? '#fbbf24'
              : '#38bdf8',
        );

        ballShadow.position.set(hw.x, TABLE_HEIGHT_M + 0.002, hw.z);
        ballShadow.scale.setScalar(Math.max(0.55, 1.2 - headSample.estZ / 60));
        ballShadow.visible = true;

        const dAttr = dropGeo.getAttribute('position') as THREE.BufferAttribute;
        dAttr.setXYZ(0, hw.x, TABLE_HEIGHT_M + 0.002, hw.z);
        dAttr.setXYZ(1, hw.x, hw.y, hw.z);
        dAttr.needsUpdate = true;
        dropLine.visible = true;
      } else {
        trailGeo.setDrawRange(0, 0);
        ballMesh.visible = false;
        ballShadow.visible = false;
        dropLine.visible = false;
      }

      // 3D Bat Ghost paddle shown within ±160ms of a ContactEvent
      let activeContact: ContactEvent | null = null;
      let bestContactDiff = 160;
      for (const c of activeContacts) {
        const diff = Math.abs(c.t - headT);
        if (diff <= bestContactDiff) {
          bestContactDiff = diff;
          activeContact = c;
        }
      }

      if (activeContact && headSample) {
        const cw = tableCmToThreeMeters(
          activeContact.tableX,
          activeContact.tableY,
          Math.max(10, headSample.estZ),
        );
        const offsetSide = activeContact.side === 'far' ? -0.045 : 0.045;
        batGroup.position.set(cw.x + offsetSide, cw.y, cw.z);
        batGroup.rotation.set(0, 0, activeContact.batAngleRad ?? (activeContact.side === 'far' ? -0.25 : 0.25));
        const col = activeContact.hitConfirmed ? '#10b981' : '#f59e0b';
        bladeMat.color.set(col);
        bladeMat.emissive.set(col);
        bladeMat.opacity = (1 - bestContactDiff / 180) * 0.78;
        batGroup.visible = true;
      } else {
        batGroup.visible = false;
      }

      // Bounce rings
      const visibleBounces = activeBounces
        .filter((b) => b.t <= headT + 25)
        .slice(-MAX_BOUNCE_RINGS);
      const pulsePhase = (performance.now() % 1400) / 1400;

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

        slot.dot.visible = true;
        slot.dot.position.set(bw.x, TABLE_HEIGHT_M + 0.0025, bw.z);
        slot.dotMat.color.set(colorHex);
        slot.dotMat.opacity = isLatest ? 0.95 : 0.6;

        slot.ring.visible = true;
        slot.ring.position.set(bw.x, TABLE_HEIGHT_M + 0.003, bw.z);
        slot.ringMat.color.set(colorHex);
        if (isLatest) {
          slot.ring.scale.setScalar(1 + pulsePhase * 2.1);
          slot.ringMat.opacity = (1 - pulsePhase) * 0.88;
        } else {
          slot.ring.scale.setScalar(1.0);
          slot.ringMat.opacity = 0.35;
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
