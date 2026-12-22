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
        { urls: 'stun:stun.cloudflare.com:3478' },
        {
          urls: 'turn:openrelay.metered.ca:80',
          username: 'openrelayproject',
          credential: 'openrelayproject',
        },
        {
          urls: 'turn:openrelay.metered.ca:443',
          username: 'openrelayproject',
          credential: 'openrelayproject',
        },
        {
          urls: 'turn:openrelay.metered.ca:443?transport=tcp',
          username: 'openrelayproject',
          credential: 'openrelayproject',
        },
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

function getPeerConnection(conn: DataConnection | MediaConnection | null): RTCPeerConnection | undefined {
  return (conn as unknown as { peerConnection?: RTCPeerConnection } | null)?.peerConnection;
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
  private hasActiveStream = false;
  private pingTimer: number | null = null;
  private streamWatchdogTimer: number | null = null;
  private streamRetryCount = 0;
  private destroyed = false;
  private readonly cb: HostCallbacks;

  constructor(roomCode: string, callbacks: HostCallbacks) {
    this.roomCode = roomCode;
    this.cb = callbacks;
    this.init();
  }

  private init(): void {
    if (this.destroyed) return;
    this.cb.onStateChange('connecting', `Registering room ${this.roomCode}...`);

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
      if (this.dataConn && this.dataConn !== conn && this.dataConn.open) {
        this.dataConn.close();
      }
      this.dataConn = conn;
      this.attachDataHandlers(conn);
    });

    this.peer.on('call', (call) => {
      if (this.destroyed) return;
      if (this.mediaConn && this.mediaConn !== call) {
        this.mediaConn.close();
      }
      this.mediaConn = call;
      call.answer(); // receive-only

      call.on('stream', (remoteStream) => {
        if (this.destroyed) return;
        this.hasActiveStream = true;
        this.clearStreamWatchdog();
        this.cb.onRemoteStream(remoteStream);
        this.cb.onStateChange('connected', 'Streaming live');
      });

      call.on('close', () => {
        if (this.destroyed || this.mediaConn !== call) return;
        this.hasActiveStream = false;
        this.cb.onRemoteStream(null);
        if (this.dataConn?.open) {
          this.cb.onStateChange('connected', 'Paired — waiting for video...');
          this.startStreamWatchdog();
        } else {
          this.cb.onStateChange('waiting', 'Camera stream closed');
        }
      });

      call.on('error', (err) => {
        if (this.destroyed) return;
        if (this.dataConn?.open) {
          this.cb.onStateChange('connected', `Video issue: ${err.message}`);
          this.startStreamWatchdog();
        } else {
          this.cb.onStateChange('error', err.message);
        }
      });

      // Monitor ICE state for actionable network feedback
      window.setTimeout(() => {
        const pc = getPeerConnection(call);
        if (!pc) return;
        pc.addEventListener('iceconnectionstatechange', () => {
          if (this.destroyed || this.mediaConn !== call) return;
          if (pc.iceConnectionState === 'failed') {
            this.cb.onStateChange(
              'reconnecting',
              'NAT/Firewall blocked — connect both to same Wi-Fi',
            );
            this.sendCommand({ type: 'request-stream' });
          } else if (
            pc.iceConnectionState === 'connected' ||
            pc.iceConnectionState === 'completed'
          ) {
            if (this.hasActiveStream) {
              this.cb.onStateChange('connected', 'Streaming live');
            }
          }
        });
      }, 200);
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
          `Room ID ${this.roomCode} is already in use. Tap Reconnect or regenerate code.`,
        );
      } else if (!this.dataConn?.open) {
        this.cb.onStateChange('error', err.message || 'WebRTC connection error');
      }
    });
  }

  private attachDataHandlers(conn: DataConnection): void {
    conn.on('open', () => {
      if (this.destroyed || this.dataConn !== conn) return;
      this.startPingLoop();
      this.streamRetryCount = 0;
      if (this.hasActiveStream) {
        this.cb.onStateChange('connected', 'Streaming live');
      } else {
        this.cb.onStateChange('connected', 'Paired — starting video...');
        this.startStreamWatchdog();
      }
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

    conn.on('error', (err) => {
      if (this.destroyed || this.dataConn !== conn) return;
      if (!this.hasActiveStream) {
        this.cb.onStateChange('reconnecting', err.message || 'Control channel interrupted');
      }
    });

    conn.on('close', () => {
      if (this.dataConn !== conn) return;
      this.stopPingLoop();
      this.clearStreamWatchdog();
      this.cb.onRttUpdate(null);
      if (!this.destroyed && !this.hasActiveStream) {
        this.cb.onStateChange('waiting', 'Phone disconnected');
      }
    });

    window.setTimeout(() => {
      const pc = getPeerConnection(conn);
      if (!pc) return;
      pc.addEventListener('iceconnectionstatechange', () => {
        if (this.destroyed || this.dataConn !== conn) return;
        if (pc.iceConnectionState === 'failed') {
          this.cb.onStateChange(
            'reconnecting',
            'NAT/Firewall blocked — connect both to same Wi-Fi',
          );
        }
      });
    }, 200);
  }

  private startStreamWatchdog(): void {
    this.clearStreamWatchdog();
    this.streamWatchdogTimer = window.setInterval(() => {
      if (this.destroyed || this.hasActiveStream) {
        this.clearStreamWatchdog();
        return;
      }
      if (!this.dataConn?.open) {
        this.clearStreamWatchdog();
        return;
      }
      if (this.streamRetryCount >= 3) {
        this.clearStreamWatchdog();
        this.cb.onStateChange(
          'connected',
          'Paired — video blocked by NAT. Use same Wi-Fi.',
        );
        return;
      }
      this.streamRetryCount++;
      this.sendCommand({ type: 'request-stream' });
    }, 4000);
  }

  private clearStreamWatchdog(): void {
    if (this.streamWatchdogTimer !== null) {
      window.clearInterval(this.streamWatchdogTimer);
      this.streamWatchdogTimer = null;
    }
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
    try {
      this.dataConn.send(msg);
      return true;
    } catch {
      return false;
    }
  }

  reconnect(): void {
    if (this.destroyed) return;
    this.stopPingLoop();
    this.clearStreamWatchdog();
    this.hasActiveStream = false;
    this.mediaConn?.close();
    this.dataConn?.close();
    this.peer?.destroy();
    this.mediaConn = null;
    this.dataConn = null;
    this.peer = null;
    this.cb.onRemoteStream(null);
    this.init();
  }

  destroy(): void {
    this.destroyed = true;
    this.stopPingLoop();
    this.clearStreamWatchdog();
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
 * Mobile phone sender that connects to a DashboardPeerHost roomCode (ppv3d-XXXX).
 * Opens DataChannel FIRST, then calls with MediaStream once DataChannel is open
 * to avoid simultaneous PeerJS broker signaling races.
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
      this.cb.onStateChange('connecting', `Signaling ready — pairing with ${this.roomCode}...`);

      // 1. Open DataChannel FIRST
      const conn = this.peer.connect(this.roomCode, {
        reliable: true,
        serialization: 'json',
      });
      this.dataConn = conn;

      conn.on('open', () => {
        if (this.destroyed || this.dataConn !== conn) return;
        this.cb.onStateChange('connected', 'Paired — starting video...');
        // 2. Initiate media call AFTER DataChannel is open
        this.startMediaCall();
      });

      conn.on('data', (raw) => {
        if (!isControlMessage(raw)) return;
        if (raw.type === 'ping') {
          try {
            conn.send({ type: 'pong', sentAt: raw.sentAt } satisfies ControlMessage);
          } catch {
            // ignore
          }
          return;
        }
        if (raw.type === 'request-stream') {
          this.startMediaCall();
          return;
        }
        this.cb.onControlMessage(raw);
      });

      conn.on('error', (err) => {
        if (this.destroyed || this.dataConn !== conn) return;
        this.scheduleReconnect(err.message || 'Control channel error');
      });

      conn.on('close', () => {
        if (!this.destroyed && this.dataConn === conn) {
          this.scheduleReconnect('Dashboard disconnected');
        }
      });

      window.setTimeout(() => {
        const pc = getPeerConnection(conn);
        if (!pc) return;
        pc.addEventListener('iceconnectionstatechange', () => {
          if (this.destroyed || this.dataConn !== conn) return;
          if (pc.iceConnectionState === 'failed') {
            this.cb.onStateChange(
              'reconnecting',
              'NAT/Firewall blocked — connect both to same Wi-Fi',
            );
          }
        });
      }, 200);
    });

    this.peer.on('disconnected', () => {
      if (this.destroyed) return;
      this.cb.onStateChange('reconnecting', 'Signaling disconnected, retrying...');
      window.setTimeout(() => {
        if (!this.destroyed && this.peer && !this.peer.destroyed && this.peer.disconnected) {
          this.peer.reconnect();
        }
      }, 1500);
    });

    this.peer.on('error', (err) => {
      if (this.destroyed) return;
      const errType = (err as { type?: string }).type ?? '';
      if (errType === 'peer-unavailable') {
        this.scheduleReconnect(`Room ${this.roomCode} not open on tablet yet. Retrying...`);
      } else {
        this.scheduleReconnect(err.message || 'Connection error');
      }
    });
  }

  private startMediaCall(): void {
    if (this.destroyed || !this.peer || this.peer.destroyed || !this.peer.open) return;

    if (this.mediaConn) {
      try {
        this.mediaConn.close();
      } catch {
        // ignore
      }
      this.mediaConn = null;
    }

    try {
      const call = this.peer.call(this.roomCode, this.stream);
      this.mediaConn = call;

      call.on('close', () => {
        if (this.destroyed || this.mediaConn !== call) return;
        // Keep DataChannel alive and retry only the media stream
        if (this.dataConn?.open) {
          this.cb.onStateChange('connected', 'Video paused — re-calling tablet...');
          window.setTimeout(() => {
            if (!this.destroyed && this.dataConn?.open && !this.mediaConn) {
              this.startMediaCall();
            }
          }, 1500);
        }
      });

      call.on('error', (err) => {
        if (this.destroyed || this.mediaConn !== call) return;
        if (this.dataConn?.open) {
          this.cb.onStateChange('connected', `Video retrying: ${err.message}`);
        } else {
          this.scheduleReconnect(err.message);
        }
      });

      window.setTimeout(() => {
        const pc = getPeerConnection(call);
        if (!pc) return;
        pc.addEventListener('iceconnectionstatechange', () => {
          if (this.destroyed || this.mediaConn !== call) return;
          if (
            pc.iceConnectionState === 'connected' ||
            pc.iceConnectionState === 'completed'
          ) {
            this.cb.onStateChange('connected', 'Streaming live');
          } else if (pc.iceConnectionState === 'failed') {
            this.cb.onStateChange(
              'reconnecting',
              'NAT/Firewall blocked — connect both to same Wi-Fi',
            );
          }
        });
      }, 200);
    } catch (err) {
      if (this.dataConn?.open) {
        this.cb.onStateChange(
          'connected',
          err instanceof Error ? `Video call failed: ${err.message}` : 'Video call failed',
        );
      }
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.destroyed || this.reconnectTimer !== null) return;
    this.reconnectAttempt++;
    const delayMs = Math.min(5000, 1500 * Math.pow(1.4, this.reconnectAttempt - 1));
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
    const pc = getPeerConnection(this.mediaConn);
    if (pc && videoTrack) {
      const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
      if (sender) {
        void sender.replaceTrack(videoTrack).catch(() => {
          if (this.dataConn?.open) this.startMediaCall();
        });
        return;
      }
    }
    if (this.dataConn?.open) {
      this.startMediaCall();
    }
  }

  sendStatus(msg: ControlMessage): void {
    if (this.dataConn && this.dataConn.open) {
      try {
        this.dataConn.send(msg);
      } catch {
        // ignore transient send errors
      }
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
