export type ControlMessage =
  | { type: 'ping'; sentAt: number }
  | { type: 'pong'; sentAt: number }
  | { type: 'pause' }
  | { type: 'resume' }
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
      return true;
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
    default:
      return false;
  }
}
