import { useCallback, useEffect, useRef, useState } from 'react';

export type CameraRotation = 0 | 90 | 180 | 270;

export interface RecorderConfig {
  resolution: '720p' | '1080p';
  fps: 30 | 60;
  facingMode: 'environment' | 'user';
  audioAssist: boolean;
}

export interface RecordedClip {
  blob: Blob;
  url: string;
  name: string;
  mimeType: string;
  durationSec: number;
  audioSpikesSec: number[];
}

export interface TrackStats {
  width: number;
  height: number;
  rawWidth: number;
  rawHeight: number;
  fps: number;
  isPortraitRaw: boolean;
}

interface WakeLockSentinelLike {
  release: () => Promise<void>;
  addEventListener?: (event: string, listener: () => void) => void;
}

function pickSupportedMimeType(): string {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4',
  ];
  for (const type of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

/**
 * Offline overhead camera recorder with:
 * - Horizontal rotation canvas (0°/90°/180°/270°) for portrait-locked phones
 * - MediaRecorder local capture (.webm/.mp4) with download helper
 * - Optional Web Audio transient spike detector for bat-contact timing assist
 * - Wake Lock, Torch, and exposure/focus lock hints where supported
 */
export function useCameraRecorder(initial: RecorderConfig) {
  const [config, setConfig] = useState<RecorderConfig>(initial);
  const [rotation, setRotationState] = useState<CameraRotation>(0);
  const [rawStream, setRawStream] = useState<MediaStream | null>(null);
  const [outputStream, setOutputStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [lastClip, setLastClip] = useState<RecordedClip | null>(null);
  const [audioLevel, setAudioLevel] = useState(0);
  const [stats, setStats] = useState<TrackStats>({
    width: 0,
    height: 0,
    rawWidth: 0,
    rawHeight: 0,
    fps: 0,
    isPortraitRaw: false,
  });
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [wakeLockActive, setWakeLockActive] = useState(false);

  const rawStreamRef = useRef<MediaStream | null>(null);
  const rotCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rotVideoRef = useRef<HTMLVideoElement | null>(null);
  const rotStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordStartRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);

  // Audio spike detector refs
  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioRafRef = useRef(0);
  const audioSpikesRef = useRef<number[]>([]);
  const lastSpikeRef = useRef(-1);

  const cleanupRotation = useCallback(() => {
    if (rotStreamRef.current) {
      for (const track of rotStreamRef.current.getTracks()) track.stop();
      rotStreamRef.current = null;
    }
    if (rotVideoRef.current) {
      rotVideoRef.current.srcObject = null;
      rotVideoRef.current = null;
    }
  }, []);

  const stopAudioMonitor = useCallback(() => {
    if (audioRafRef.current) {
      cancelAnimationFrame(audioRafRef.current);
      audioRafRef.current = 0;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    setAudioLevel(0);
  }, []);

  const stopStream = useCallback(() => {
    stopAudioMonitor();
    cleanupRotation();
    if (rawStreamRef.current) {
      for (const track of rawStreamRef.current.getTracks()) track.stop();
      rawStreamRef.current = null;
    }
    setRawStream(null);
    setOutputStream(null);
    setStats({
      width: 0,
      height: 0,
      rawWidth: 0,
      rawHeight: 0,
      fps: 0,
      isPortraitRaw: false,
    });
    setTorchOn(false);
    setTorchSupported(false);
  }, [cleanupRotation, stopAudioMonitor]);

  // Build rotated outputStream when rawStream or rotation changes
  useEffect(() => {
    cleanupRotation();
    if (!rawStream) {
      setOutputStream(null);
      return;
    }

    const vTrack = rawStream.getVideoTracks()[0];
    const settings = vTrack?.getSettings() ?? {};
    const rawW = settings.width ?? (config.resolution === '1080p' ? 1920 : 1280);
    const rawH = settings.height ?? (config.resolution === '1080p' ? 1080 : 720);
    const actualFps = Math.round(settings.frameRate ?? config.fps);
    const isPortraitRaw = rawH > rawW;

    if (rotation === 0) {
      setOutputStream(rawStream);
      setStats({ width: rawW, height: rawH, rawWidth: rawW, rawHeight: rawH, fps: actualFps, isPortraitRaw });
      return;
    }

    const swap = rotation === 90 || rotation === 270;
    const outW = swap ? rawH : rawW;
    const outH = swap ? rawW : rawH;
    const canvas = rotCanvasRef.current ?? document.createElement('canvas');
    rotCanvasRef.current = canvas;
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setOutputStream(rawStream);
      return;
    }

    const hiddenVideo = document.createElement('video');
    hiddenVideo.muted = true;
    hiddenVideo.playsInline = true;
    hiddenVideo.autoplay = true;
    hiddenVideo.srcObject = rawStream;
    void hiddenVideo.play().catch(() => undefined);
    rotVideoRef.current = hiddenVideo;

    let cancelled = false;
    let rafId = 0;

    const drawLoop = () => {
      if (cancelled) return;
      if (hiddenVideo.readyState >= 2) {
        const vw = hiddenVideo.videoWidth || rawW;
        const vh = hiddenVideo.videoHeight || rawH;
        const tw = swap ? vh : vw;
        const th = swap ? vw : vh;
        if (canvas.width !== tw || canvas.height !== th) {
          canvas.width = tw;
          canvas.height = th;
        }
        ctx.save();
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate((rotation * Math.PI) / 180);
        ctx.drawImage(hiddenVideo, -vw / 2, -vh / 2, vw, vh);
        ctx.restore();
      }
      rafId = requestAnimationFrame(drawLoop);
    };
    drawLoop();

    const captureFn = canvas.captureStream?.bind(canvas);
    if (!captureFn) {
      setOutputStream(rawStream);
      return;
    }
    const rotStream = captureFn(Math.min(60, Math.max(24, actualFps || config.fps)));
    // Forward audio tracks if present
    for (const aTrack of rawStream.getAudioTracks()) {
      rotStream.addTrack(aTrack);
    }
    rotStreamRef.current = rotStream;
    setOutputStream(rotStream);
    setStats({ width: outW, height: outH, rawWidth: rawW, rawHeight: rawH, fps: actualFps, isPortraitRaw });

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      cleanupRotation();
    };
  }, [rawStream, rotation, config.resolution, config.fps, cleanupRotation]);

  const startStream = useCallback(
    async (override?: Partial<RecorderConfig>): Promise<MediaStream | null> => {
      const target: RecorderConfig = { ...config, ...override };
      setConfig(target);
      setError(null);

      if (!navigator.mediaDevices?.getUserMedia) {
        setError('Camera API unavailable. Open over HTTPS or localhost.');
        return null;
      }

      stopStream();
      const width = target.resolution === '1080p' ? 1920 : 1280;
      const height = target.resolution === '1080p' ? 1080 : 720;

      let nextStream: MediaStream;
      try {
        nextStream = await navigator.mediaDevices.getUserMedia({
          audio: target.audioAssist,
          video: {
            facingMode: { ideal: target.facingMode },
            width: { ideal: width },
            height: { ideal: height },
            aspectRatio: { ideal: 16 / 9 },
            frameRate: { ideal: target.fps },
          },
        });
      } catch {
        try {
          nextStream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { facingMode: target.facingMode },
          });
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Unable to access camera.');
          return null;
        }
      }

      // Apply optional exposure/focus lock hints silently where supported
      const track = nextStream.getVideoTracks()[0];
      if (track) {
        const caps = track.getCapabilities?.() as Record<string, unknown> | undefined;
        setTorchSupported(Boolean(caps?.torch));
        try {
          const adv: Record<string, string> = {};
          if (Array.isArray(caps?.focusMode) && caps.focusMode.includes('continuous')) {
            adv.focusMode = 'continuous';
          }
          if (Array.isArray(caps?.exposureMode) && caps.exposureMode.includes('continuous')) {
            adv.exposureMode = 'continuous';
          }
          if (Object.keys(adv).length > 0) {
            await track.applyConstraints({ advanced: [adv as unknown as MediaTrackConstraintSet] });
          }
        } catch {
          // hints are optional
        }
      }

      rawStreamRef.current = nextStream;
      setRawStream(nextStream);
      return nextStream;
    },
    [config, stopStream],
  );

  const startAudioMonitor = useCallback((stream: MediaStream) => {
    stopAudioMonitor();
    if (stream.getAudioTracks().length === 0) return;
    try {
      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);
      let runningPeak = 0.08;

      const loop = () => {
        analyser.getByteTimeDomainData(buf);
        let maxDev = 0;
        for (let i = 0; i < buf.length; i++) {
          const dev = Math.abs(buf[i] - 128) / 128;
          if (dev > maxDev) maxDev = dev;
        }
        setAudioLevel(maxDev);
        runningPeak = runningPeak * 0.96 + maxDev * 0.04;
        const elapsed = (performance.now() - recordStartRef.current) / 1000;
        if (maxDev > Math.max(0.22, runningPeak * 2.4) && elapsed - lastSpikeRef.current > 0.14) {
          lastSpikeRef.current = elapsed;
          audioSpikesRef.current.push(Number(elapsed.toFixed(3)));
        }
        audioRafRef.current = requestAnimationFrame(loop);
      };
      loop();
    } catch {
      // audio assist optional
    }
  }, [stopAudioMonitor]);

  const startRecording = useCallback(() => {
    const active = outputStream ?? rawStreamRef.current;
    if (!active || typeof MediaRecorder === 'undefined') {
      setError('Start camera preview first before recording.');
      return;
    }

    chunksRef.current = [];
    audioSpikesRef.current = [];
    lastSpikeRef.current = -1;
    recordStartRef.current = performance.now();
    setElapsedSec(0);

    const mimeType = pickSupportedMimeType();
    const rec = mimeType
      ? new MediaRecorder(active, { mimeType, videoBitsPerSecond: 6_000_000 })
      : new MediaRecorder(active);
    recorderRef.current = rec;

    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunksRef.current.push(ev.data);
      }
    };

    rec.onstop = () => {
      stopAudioMonitor();
      if (timerRef.current !== null) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
      const durationSec = Math.max(0.2, Number(((performance.now() - recordStartRef.current) / 1000).toFixed(2)));
      const finalType = mimeType || 'video/webm';
      const blob = new Blob(chunksRef.current, { type: finalType });
      const url = URL.createObjectURL(blob);
      const ext = finalType.includes('mp4') ? 'mp4' : 'webm';
      setLastClip({
        blob,
        url,
        name: `pong-rally-${new Date().toISOString().slice(11, 19).replace(/:/g, '-')}.${ext}`,
        mimeType: finalType,
        durationSec,
        audioSpikesSec: [...audioSpikesRef.current],
      });
      setIsRecording(false);
    };

    rec.start(200);
    if (config.audioAssist) {
      startAudioMonitor(active);
    }
    timerRef.current = window.setInterval(() => {
      setElapsedSec((performance.now() - recordStartRef.current) / 1000);
    }, 100);
    setIsRecording(true);
  }, [outputStream, config.audioAssist, startAudioMonitor, stopAudioMonitor]);

  const stopRecording = useCallback(() => {
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      rec.stop();
    }
  }, []);

  const downloadLastClip = useCallback(() => {
    if (!lastClip) return;
    const a = document.createElement('a');
    a.href = lastClip.url;
    a.download = lastClip.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }, [lastClip]);

  const cycleRotation = useCallback(() => {
    setRotationState((prev) => ((prev + 90) % 360) as CameraRotation);
  }, []);

  const setRotation = useCallback((deg: CameraRotation) => {
    setRotationState(deg);
  }, []);

  const toggleTorch = useCallback(async () => {
    const track = rawStreamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] });
      setTorchOn(next);
    } catch {
      // ignore
    }
  }, [torchOn, torchSupported]);

  const setWakeLock = useCallback(async (enabled: boolean) => {
    if (!enabled) {
      await wakeLockRef.current?.release().catch(() => undefined);
      wakeLockRef.current = null;
      setWakeLockActive(false);
      return;
    }
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock) return;
    try {
      const sentinel = await nav.wakeLock.request('screen');
      wakeLockRef.current = sentinel;
      setWakeLockActive(true);
      sentinel.addEventListener?.('release', () => setWakeLockActive(false));
    } catch {
      setWakeLockActive(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        recorderRef.current.stop();
      }
      stopStream();
      void wakeLockRef.current?.release().catch(() => undefined);
    };
  }, [stopStream]);

  return {
    config,
    rotation,
    stream: outputStream,
    error,
    stats,
    isRecording,
    elapsedSec,
    lastClip,
    audioLevel,
    torchSupported,
    torchOn,
    wakeLockActive,
    startStream,
    stopStream,
    startRecording,
    stopRecording,
    downloadLastClip,
    cycleRotation,
    setRotation,
    toggleTorch,
    setWakeLock,
  };
}
