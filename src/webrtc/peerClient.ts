import Peer, { type DataConnection, type MediaConnection, type PeerOptions } from 'peerjs';
import type { ConnectionState } from '../types/telemetry';
import { type ControlMessage, isControlMessage } from './protocol';

const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PEER_CONFIG_KEY = 'ppv3d_peer_server_config_v1';

export interface PeerServerConfig {
  host?: string;
  port?: number;
  path?: string;
  secure?: boolean;
}

export function generateRoomCode(): string {
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    suffix += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
  }
  return `ppv3d-${suffix}`;
}

export function normalizeRoomCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (!cleaned) return generateRoomCode();
  if (cleaned.startsWith('PPV3D-')) {
    return `ppv3d-${cleaned.slice(6)}`;
  }
  if (cleaned.startsWith('PPV3D')) {
    return `ppv3d-${cleaned.slice(5)}`;
  }
  return `ppv3d-${cleaned.slice(0, 8)}`;
}

export function loadPeerServerConfig(): PeerServerConfig {
  try {
    const raw = window.localStorage.getItem(PEER_CONFIG_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed ? parsed : {};
  } catch {
    return {};
  }
}

function buildPeerOptions(config?: PeerServerConfig): PeerOptions {
  const cfg = config ?? loadPeerServerConfig();
  const opts: PeerOptions = {
    debug: 0,
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ],
    },
  };
  if (cfg.host) {
    opts.host = cfg.host;
    if (cfg.port) opts.port = cfg.port;
    if (cfg.path) opts.path = cfg.path;
    if (typeof cfg.secure === 'boolean') opts.secure = cfg.secure;
  }
  return opts;
}

export interface HostCallbacks {
  onStateChange: (state: ConnectionState, message?: string) => void;
  onRemoteStream: (stream: MediaStream | null) => void;
  onControlMessage: (msg: ControlMessage) => void;
  onRttUpdate: (rttMs: number | null) => void;
}

/**
 * Tablet / Dashboard host listening on roomCode (ppv3d-XXXX) for incoming WebRTC
 * camera stream + DataChannel control connection.
 */
export class DashboardPeerHost {
  readonly roomCode: string;
  private peer: Peer | null = null;
  private dataConn: DataConnection | null = null;
  private mediaConn: MediaConnection | null = null;
  private pingTimer: number | null = null;
  private destroyed = false;
  private readonly cb: HostCallbacks;

  constructor(roomCode: string, callbacks: HostCallbacks) {
    this.roomCode = roomCode;
    this.cb = callbacks;
    this.init();
  }

  private init(): void {
    if (this.destroyed) return;
    this.cb.onStateChange('connecting');

    try {
      this.peer = new Peer(this.roomCode, buildPeerOptions());
    } catch (err) {
      this.cb.onStateChange('error', err instanceof Error ? err.message : 'PeerJS init failed');
      return;
    }

    this.peer.on('open', () => {
      if (this.destroyed) return;
      this.cb.onStateChange('waiting', `Listening on ${this.roomCode}`);
    });

    this.peer.on('connection', (conn) => {
      if (this.destroyed) return;
      if (this.dataConn && this.dataConn.open) {
        this.dataConn.close();
      }
      this.dataConn = conn;
      this.attachDataHandlers(conn);
    });

    this.peer.on('call', (call) => {
      if (this.destroyed) return;
      if (this.mediaConn) {
        this.mediaConn.close();
      }
      this.mediaConn = call;
      call.answer(); // receive-only

      call.on('stream', (remoteStream) => {
        if (this.destroyed) return;
        this.cb.onRemoteStream(remoteStream);
        this.cb.onStateChange('connected', 'Live camera stream connected');
      });

      call.on('close', () => {
        if (this.destroyed) return;
        this.cb.onRemoteStream(null);
        this.cb.onStateChange('waiting', 'Camera stream closed');
      });

      call.on('error', (err) => {
        if (this.destroyed) return;
        this.cb.onStateChange('error', err.message);
      });
    });

    this.peer.on('disconnected', () => {
      if (this.destroyed) return;
      this.cb.onStateChange('reconnecting', 'Signaling disconnected, reconnecting...');
      window.setTimeout(() => {
        if (!this.destroyed && this.peer && !this.peer.destroyed && this.peer.disconnected) {
          this.peer.reconnect();
        }
      }, 1500);
    });

    this.peer.on('error', (err) => {
      if (this.destroyed) return;
      const errType = (err as { type?: string }).type ?? '';
      if (errType === 'unavailable-id') {
        this.cb.onStateChange(
          'error',
          `Room ID ${this.roomCode} is already in use. Regenerate a new room code.`,
        );
      } else {
        this.cb.onStateChange('error', err.message || 'WebRTC connection error');
      }
    });
  }

  private attachDataHandlers(conn: DataConnection): void {
    conn.on('open', () => {
      if (this.destroyed) return;
      this.startPingLoop();
      this.cb.onStateChange('connected', 'Paired with phone');
    });

    conn.on('data', (raw) => {
      if (!isControlMessage(raw)) return;
      if (raw.type === 'pong') {
        const rtt = Math.max(0, Math.round(performance.now() - raw.sentAt));
        this.cb.onRttUpdate(rtt);
        return;
      }
      this.cb.onControlMessage(raw);
    });

    conn.on('close', () => {
      this.stopPingLoop();
      this.cb.onRttUpdate(null);
      if (!this.destroyed) {
        this.cb.onStateChange('waiting', 'Phone disconnected');
      }
    });
  }

  private startPingLoop(): void {
    this.stopPingLoop();
    this.pingTimer = window.setInterval(() => {
      if (this.dataConn && this.dataConn.open) {
        this.dataConn.send({ type: 'ping', sentAt: performance.now() } satisfies ControlMessage);
      }
    }, 2000);
  }

  private stopPingLoop(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  sendCommand(msg: ControlMessage): boolean {
    if (!this.dataConn || !this.dataConn.open) return false;
    this.dataConn.send(msg);
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.stopPingLoop();
    this.mediaConn?.close();
    this.dataConn?.close();
    this.peer?.destroy();
    this.mediaConn = null;
    this.dataConn = null;
    this.peer = null;
  }
}

export interface SenderCallbacks {
  onStateChange: (state: ConnectionState, message?: string) => void;
  onControlMessage: (msg: ControlMessage) => void;
}

/**
 * Mobile phone sender that connects to a DashboardPeerHost roomCode (ppv3d-XXXX),
 * pushes the local MediaStream, and exchanges control messages.
 */
export class CameraPeerSender {
  readonly roomCode: string;
  private peer: Peer | null = null;
  private dataConn: DataConnection | null = null;
  private mediaConn: MediaConnection | null = null;
  private stream: MediaStream;
  private destroyed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private readonly cb: SenderCallbacks;

  constructor(roomCode: string, stream: MediaStream, callbacks: SenderCallbacks) {
    this.roomCode = roomCode;
    this.stream = stream;
    this.cb = callbacks;
    this.connect();
  }

  private connect(): void {
    if (this.destroyed) return;
    this.cb.onStateChange(
      this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
      `Connecting to ${this.roomCode}...`,
    );

    try {
      this.peer = new Peer(buildPeerOptions());
    } catch (err) {
      this.cb.onStateChange('error', err instanceof Error ? err.message : 'PeerJS init failed');
      return;
    }

    this.peer.on('open', () => {
      if (this.destroyed || !this.peer) return;
      this.reconnectAttempt = 0;

      // DataChannel for control commands
      const conn = this.peer.connect(this.roomCode, { reliable: true });
      this.dataConn = conn;

      conn.on('open', () => {
        if (this.destroyed) return;
        this.cb.onStateChange('connected', 'Streaming to Dashboard');
      });

      conn.on('data', (raw) => {
        if (!isControlMessage(raw)) return;
        if (raw.type === 'ping') {
          conn.send({ type: 'pong', sentAt: raw.sentAt } satisfies ControlMessage);
          return;
        }
        this.cb.onControlMessage(raw);
      });

      conn.on('close', () => {
        if (!this.destroyed) this.scheduleReconnect('Dashboard disconnected');
      });

      // MediaChannel carrying overhead camera stream
      const call = this.peer.call(this.roomCode, this.stream);
      this.mediaConn = call;

      call.on('close', () => {
        if (!this.destroyed) this.scheduleReconnect('Stream ended by dashboard');
      });

      call.on('error', (err) => {
        if (!this.destroyed) this.scheduleReconnect(err.message);
      });
    });

    this.peer.on('error', (err) => {
      if (this.destroyed) return;
      const errType = (err as { type?: string }).type ?? '';
      if (errType === 'peer-unavailable') {
        this.scheduleReconnect(`Room ${this.roomCode} not found yet. Retrying...`);
      } else {
        this.scheduleReconnect(err.message || 'Connection error');
      }
    });
  }

  private scheduleReconnect(reason: string): void {
    if (this.destroyed || this.reconnectTimer !== null) return;
    this.reconnectAttempt++;
    const delayMs = Math.min(8000, 1000 * Math.pow(1.6, this.reconnectAttempt - 1));
    this.cb.onStateChange('reconnecting', reason);

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.cleanupPeerOnly();
      this.connect();
    }, delayMs);
  }

  replaceStream(nextStream: MediaStream): void {
    this.stream = nextStream;
    const videoTrack = nextStream.getVideoTracks()[0];
    const pc = (this.mediaConn as unknown as { peerConnection?: RTCPeerConnection })?.peerConnection;
    if (pc && videoTrack) {
      const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
      if (sender) {
        void sender.replaceTrack(videoTrack);
        return;
      }
    }
    if (this.peer && !this.peer.destroyed && this.peer.open) {
      this.mediaConn?.close();
      this.mediaConn = this.peer.call(this.roomCode, nextStream);
    }
  }

  sendStatus(msg: ControlMessage): void {
    if (this.dataConn && this.dataConn.open) {
      this.dataConn.send(msg);
    }
  }

  private cleanupPeerOnly(): void {
    this.mediaConn?.close();
    this.dataConn?.close();
    this.peer?.destroy();
    this.mediaConn = null;
    this.dataConn = null;
    this.peer = null;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupPeerOnly();
  }
}
