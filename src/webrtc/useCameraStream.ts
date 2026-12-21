import { useCallback, useEffect, useRef, useState } from 'react';

export type CameraRotation = 0 | 90 | 180 | 270;

export interface CameraConfig {
  resolution: '720p' | '1080p';
  fps: 30 | 60;
  facingMode: 'environment' | 'user';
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

/**
 * Manages rear/front getUserMedia capture, optional 90/180/270-degree canvas rotation
 * so a portrait-locked phone mounted sideways outputs a true horizontal 16:9 MediaStream,
 * wake lock, and torch capability.
 */
export function useCameraStream(initial: CameraConfig) {
  const [config, setConfig] = useState<CameraConfig>(initial);
  const [rotation, setRotationState] = useState<CameraRotation>(0);
  const [rawStream, setRawStream] = useState<MediaStream | null>(null);
  const [outputStream, setOutputStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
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
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);

  const cleanupRotation = useCallback(() => {
    if (rotStreamRef.current) {
      for (const track of rotStreamRef.current.getTracks()) {
        track.stop();
      }
      rotStreamRef.current = null;
    }
    if (rotVideoRef.current) {
      rotVideoRef.current.srcObject = null;
      rotVideoRef.current = null;
    }
  }, []);

  const stopStream = useCallback(() => {
    cleanupRotation();
    if (rawStreamRef.current) {
      for (const track of rawStreamRef.current.getTracks()) {
        track.stop();
      }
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
  }, [cleanupRotation]);

  // Build rotated landscape outputStream whenever rawStream or rotation changes
  useEffect(() => {
    cleanupRotation();

    if (!rawStream) {
      setOutputStream(null);
      return;
    }

    const track = rawStream.getVideoTracks()[0];
    const settings = track?.getSettings() ?? {};
    const rawW = settings.width ?? (config.resolution === '1080p' ? 1920 : 1280);
    const rawH = settings.height ?? (config.resolution === '1080p' ? 1080 : 720);
    const actualFps = Math.round(settings.frameRate ?? config.fps);
    const isPortraitRaw = rawH > rawW;

    if (rotation === 0) {
      setOutputStream(rawStream);
      setStats({
        width: rawW,
        height: rawH,
        rawWidth: rawW,
        rawHeight: rawH,
        fps: actualFps,
        isPortraitRaw,
      });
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
    let rvfcId = 0;

    const drawFrame = () => {
      if (cancelled || hiddenVideo.readyState < 2) return;
      const vw = hiddenVideo.videoWidth || rawW;
      const vh = hiddenVideo.videoHeight || rawH;
      const targetOutW = swap ? vh : vw;
      const targetOutH = swap ? vw : vh;

      if (canvas.width !== targetOutW || canvas.height !== targetOutH) {
        canvas.width = targetOutW;
        canvas.height = targetOutH;
      }

      ctx.save();
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.drawImage(hiddenVideo, -vw / 2, -vh / 2, vw, vh);
      ctx.restore();
    };

    const hasRvfc = 'requestVideoFrameCallback' in hiddenVideo;
    if (hasRvfc) {
      const onFrame = () => {
        if (cancelled) return;
        drawFrame();
        rvfcId = (
          hiddenVideo as HTMLVideoElement & {
            requestVideoFrameCallback: (cb: () => void) => number;
          }
        ).requestVideoFrameCallback(onFrame);
      };
      rvfcId = (
        hiddenVideo as HTMLVideoElement & {
          requestVideoFrameCallback: (cb: () => void) => number;
        }
      ).requestVideoFrameCallback(onFrame);
    } else {
      const loop = () => {
        if (cancelled) return;
        drawFrame();
        rafId = requestAnimationFrame(loop);
      };
      rafId = requestAnimationFrame(loop);
    }

    const captureFn = canvas.captureStream?.bind(canvas);
    if (!captureFn) {
      setOutputStream(rawStream);
      return;
    }

    const rotatedStream = captureFn(Math.min(60, Math.max(24, actualFps || config.fps)));
    rotStreamRef.current = rotatedStream;
    setOutputStream(rotatedStream);
    setStats({
      width: outW,
      height: outH,
      rawWidth: rawW,
      rawHeight: rawH,
      fps: actualFps,
      isPortraitRaw,
    });

    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (hasRvfc && 'cancelVideoFrameCallback' in hiddenVideo) {
        (
          hiddenVideo as HTMLVideoElement & {
            cancelVideoFrameCallback: (id: number) => void;
          }
        ).cancelVideoFrameCallback(rvfcId);
      }
      cleanupRotation();
    };
  }, [rawStream, rotation, config.resolution, config.fps, cleanupRotation]);

  const startStream = useCallback(
    async (override?: Partial<CameraConfig>): Promise<MediaStream | null> => {
      const target: CameraConfig = { ...config, ...override };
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
          audio: false,
          video: {
            facingMode: { ideal: target.facingMode },
            width: { ideal: width },
            height: { ideal: height },
            aspectRatio: { ideal: 16 / 9 },
            frameRate: { ideal: target.fps },
          },
        });
      } catch {
        // Fallback with minimal constraints if a mobile browser rejects ideal resolution/aspect
        try {
          nextStream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { facingMode: target.facingMode },
          });
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : 'Unable to access camera. Check permissions.';
          setError(msg);
          return null;
        }
      }

      rawStreamRef.current = nextStream;
      setRawStream(nextStream);

      const track = nextStream.getVideoTracks()[0];
      if (track) {
        const caps = track.getCapabilities?.() as { torch?: boolean } | undefined;
        setTorchSupported(Boolean(caps?.torch));
      }

      return nextStream;
    },
    [config, stopStream],
  );

  const cycleRotation = useCallback(() => {
    setRotationState((prev) => (((prev + 90) % 360) as CameraRotation));
  }, []);

  const setRotation = useCallback((deg: CameraRotation) => {
    setRotationState(deg);
  }, []);

  const lockLandscapeFullscreen = useCallback(async () => {
    try {
      const el = document.documentElement;
      if (el.requestFullscreen && !document.fullscreenElement) {
        await el.requestFullscreen();
      }
    } catch {
      // Fullscreen may be unsupported (e.g., iOS Safari)
    }
    try {
      const orient = screen.orientation as ScreenOrientation & {
        lock?: (mode: 'landscape') => Promise<void>;
      };
      if (orient?.lock) {
        await orient.lock('landscape');
      }
    } catch {
      // Orientation lock optional
    }
  }, []);

  const toggleTorch = useCallback(async () => {
    const track = rawStreamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      // Device rejected torch constraint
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
    if (!nav.wakeLock) {
      setWakeLockActive(false);
      return;
    }
    try {
      const sentinel = await nav.wakeLock.request('screen');
      wakeLockRef.current = sentinel;
      setWakeLockActive(true);
      sentinel.addEventListener?.('release', () => {
        setWakeLockActive(false);
      });
    } catch {
      setWakeLockActive(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      stopStream();
      void wakeLockRef.current?.release().catch(() => undefined);
    };
  }, [stopStream]);

  return {
    config,
    rotation,
    stream: outputStream,
    rawStream,
    error,
    stats,
    torchSupported,
    torchOn,
    wakeLockActive,
    startStream,
    stopStream,
    cycleRotation,
    setRotation,
    lockLandscapeFullscreen,
    toggleTorch,
    setWakeLock,
  };
}
