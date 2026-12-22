import { PROC_HEIGHT, PROC_WIDTH } from '../cv/ballDetector';
import type {
  AnalyzeSummaryResult,
  AnalyzeWorkerOutMessage,
  TableCalibration,
} from '../types/telemetry';

export interface ExtractProgress {
  percent: number;
  frameIndex: number;
  totalFrames: number;
  ballsFound: number;
  batsFound: number;
  stage: string;
}

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve) => {
    const onSeeked = () => {
      video.removeEventListener('seeked', onSeeked);
      resolve();
    };
    video.addEventListener('seeked', onSeeked);
    video.currentTime = timeSec;
  });
}

function loadVideoMetadata(video: HTMLVideoElement, url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onLoaded = () => {
      cleanup();
      if (Number.isFinite(video.duration) && video.duration > 0) {
        resolve(video.duration);
      } else {
        // Fallback probe for WebM blobs without duration header
        video.currentTime = 1e6;
        video.addEventListener(
          'timeupdate',
          function onTime() {
            video.removeEventListener('timeupdate', onTime);
            const d = video.duration;
            video.currentTime = 0;
            resolve(Number.isFinite(d) && d > 0 ? d : 10);
          },
          { once: true },
        );
      }
    };
    const onErr = () => {
      cleanup();
      reject(new Error('Could not decode video file. Try MP4 or WebM.'));
    };
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onErr);
    };
    video.addEventListener('loadedmetadata', onLoaded);
    video.addEventListener('error', onErr);
    video.src = url;
    video.load();
  });
}

/**
 * Decodes frames from a local recorded/imported video and feeds them sequentially
 * into `analyze.worker.ts` for offline ball + bat tracking, hit inference, and dynamic VAR clipping.
 */
export async function extractAndAnalyzeClip(
  videoUrl: string,
  calibration: TableCalibration,
  audioSpikesSec: number[],
  targetFps = 25,
  onProgress?: (p: ExtractProgress) => void,
  signal?: AbortSignal,
): Promise<AnalyzeSummaryResult> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  const durationSec = await loadVideoMetadata(video, videoUrl);
  // Keep very long clips snappy by capping total analyzed frames around 1200 (~48s @ 25fps)
  const effectiveFps = Math.max(10, Math.min(targetFps, Math.floor(1200 / Math.max(1, durationSec))));
  const totalFrames = Math.max(2, Math.floor(durationSec * effectiveFps));

  const canvas = document.createElement('canvas');
  canvas.width = PROC_WIDTH;
  canvas.height = PROC_HEIGHT;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable.');

  const worker = new Worker(new URL('../cv/analyze.worker.ts', import.meta.url), {
    type: 'module',
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onMsg = (e: MessageEvent<AnalyzeWorkerOutMessage>) => {
        if (e.data.type === 'READY') {
          worker.removeEventListener('message', onMsg);
          if (e.data.validCalibration) resolve();
          else reject(new Error(e.data.reason ?? 'Invalid calibration corners.'));
        }
      };
      worker.addEventListener('message', onMsg);
      worker.postMessage({
        type: 'START_ANALYSIS',
        calibration,
        durationSec,
        audioSpikesSec,
        targetFps: effectiveFps,
      });
    });

    let lastBalls = 0;
    let lastBats = 0;

    const completePromise = new Promise<AnalyzeSummaryResult>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<AnalyzeWorkerOutMessage>) => {
        const msg = e.data;
        if (msg.type === 'PROGRESS') {
          lastBalls = msg.ballsFound;
          lastBats = msg.batsFound;
        } else if (msg.type === 'COMPLETE') {
          resolve(msg.result);
        } else if (msg.type === 'ERROR') {
          reject(new Error(msg.message));
        }
      };
      worker.onerror = (err) => reject(new Error(err.message || 'Analysis worker error'));
    });

    for (let i = 0; i < totalFrames; i++) {
      if (signal?.aborted) {
        worker.postMessage({ type: 'CANCEL' });
        throw new Error('Analysis cancelled.');
      }

      const timeSec = (i / effectiveFps);
      await seekVideo(video, Math.min(durationSec - 0.01, timeSec));
      ctx.drawImage(video, 0, 0, PROC_WIDTH, PROC_HEIGHT);
      const img = ctx.getImageData(0, 0, PROC_WIDTH, PROC_HEIGHT);
      const buf = img.data.buffer.slice(0);

      worker.postMessage(
        {
          type: 'FRAME',
          t: timeSec * 1000,
          frameIndex: i,
          rgba: buf,
          width: PROC_WIDTH,
          height: PROC_HEIGHT,
        },
        [buf],
      );

      if (onProgress && (i % 3 === 0 || i === totalFrames - 1)) {
        onProgress({
          percent: Math.round(((i + 1) / totalFrames) * 92),
          frameIndex: i + 1,
          totalFrames,
          ballsFound: lastBalls,
          batsFound: lastBats,
          stage: `Tracking ball & bat (${i + 1}/${totalFrames})`,
        });
      }
    }

    onProgress?.({
      percent: 95,
      frameIndex: totalFrames,
      totalFrames,
      ballsFound: lastBalls,
      batsFound: lastBats,
      stage: 'Inferring hits & slicing VAR clips...',
    });

    worker.postMessage({ type: 'FINISH_ANALYSIS' });
    const result = await completePromise;
    onProgress?.({
      percent: 100,
      frameIndex: totalFrames,
      totalFrames,
      ballsFound: result.allSamples.length,
      batsFound: result.allBatSamples.length,
      stage: `Done — ${result.events.length} VAR event(s)`,
    });
    return result;
  } finally {
    worker.terminate();
    video.src = '';
  }
}
