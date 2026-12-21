import { useCallback, useEffect, useRef, useState } from 'react';

export interface CameraConfig {
  resolution: '720p' | '1080p';
  fps: 30 | 60;
  facingMode: 'environment' | 'user';
}

export interface TrackStats {
  width: number;
  height: number;
  fps: number;
}

interface WakeLockSentinelLike {
  release: () => Promise<void>;
  addEventListener?: (event: string, listener: () => void) => void;
}

export function useCameraStream(initial: CameraConfig) {
  const [config, setConfig] = useState<CameraConfig>(initial);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<TrackStats>({ width: 0, height: 0, fps: 0 });
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [wakeLockActive, setWakeLockActive] = useState(false);

  const streamRef = useRef<MediaStream | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    setStream(null);
    setStats({ width: 0, height: 0, fps: 0 });
    setTorchOn(false);
    setTorchSupported(false);
  }, []);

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

      try {
        const nextStream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: target.facingMode },
            width: { ideal: width },
            height: { ideal: height },
            frameRate: { ideal: target.fps, max: target.fps },
          },
        });

        streamRef.current = nextStream;
        setStream(nextStream);

        const track = nextStream.getVideoTracks()[0];
        if (track) {
          const settings = track.getSettings();
          setStats({
            width: settings.width ?? width,
            height: settings.height ?? height,
            fps: Math.round(settings.frameRate ?? target.fps),
          });
          const caps = track.getCapabilities?.() as { torch?: boolean } | undefined;
          setTorchSupported(Boolean(caps?.torch));
        }

        return nextStream;
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Unable to access camera. Check permissions.';
        setError(msg);
        return null;
      }
    },
    [config, stopStream],
  );

  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0];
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
    stream,
    error,
    stats,
    torchSupported,
    torchOn,
    wakeLockActive,
    startStream,
    stopStream,
    toggleTorch,
    setWakeLock,
  };
}
