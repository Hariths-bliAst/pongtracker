export type ControlMessage =
  | { type: 'ping'; sentAt: number }
  | { type: 'pong'; sentAt: number }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'request-stream' }
  | {
      type: 'hello';
      width: number;
      height: number;
      fps: number;
      rotation: number;
    }
  | {
      type: 'camera-settings';
      fps: 30 | 60;
      resolution: '720p' | '1080p';
      facingMode?: 'environment' | 'user';
    }
  | {
      type: 'status';
      streaming: boolean;
      width: number;
      height: number;
      fps: number;
    }
  | {
      type: 'detection';
      detected: boolean;
      x?: number;
      y?: number;
      speedKmh?: number;
      confidence?: number;
      ballColor: 'white' | 'orange';
      threshold: number;
    };

export function isControlMessage(data: unknown): data is ControlMessage {
  if (!data || typeof data !== 'object') return false;
  const msg = data as Record<string, unknown>;
  switch (msg.type) {
    case 'ping':
    case 'pong':
      return typeof msg.sentAt === 'number';
    case 'pause':
    case 'resume':
    case 'request-stream':
      return true;
    case 'hello':
      return (
        typeof msg.width === 'number' &&
        typeof msg.height === 'number' &&
        typeof msg.fps === 'number' &&
        typeof msg.rotation === 'number'
      );
    case 'camera-settings':
      return (
        (msg.fps === 30 || msg.fps === 60) &&
        (msg.resolution === '720p' || msg.resolution === '1080p')
      );
    case 'status':
      return (
        typeof msg.streaming === 'boolean' &&
        typeof msg.width === 'number' &&
        typeof msg.height === 'number' &&
        typeof msg.fps === 'number'
      );
    case 'detection':
      return (
        typeof msg.detected === 'boolean' &&
        (msg.ballColor === 'white' || msg.ballColor === 'orange') &&
        typeof msg.threshold === 'number'
      );
    default:
      return false;
  }
}
