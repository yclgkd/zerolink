import {
  type AdminMode,
  type ChannelState,
  CRYPTO_SUITE,
  type CryptoSuite,
  type HexString,
  POLL_INTERVAL_MS,
  PublicStatusResponseSchema,
  parseUniqueJson,
  type SecurityProfile,
  UUIDSchema,
  WS_CLOSE_NORMAL,
  WS_PING_INTERVAL_MS,
  WS_RECONNECT_BASE_MS,
  WS_RECONNECT_MAX_MS,
  WsServerMessageSchema,
} from '@zerolink/shared';
import {
  Pq1PublicStatusSchema,
  Pq1WsStateChangedSchema,
  parseChannelJson,
} from '@zerolink/shared/pq1';
import { z } from 'zod';
import { ApiErrorSchema, readBoundedText } from '../api/transport.ts';

// ─── Types ───────────────────────────────────────────────────────────────────

export type ConnectionMode = 'websocket' | 'polling' | 'offline';
export type ChannelClosedReason = 'deleted' | 'expired' | 'not_found';

export interface ChannelStateUpdate {
  readonly cryptoSuite: CryptoSuite;
  readonly state: ChannelState;
  readonly version: number;
  readonly adminMode: AdminMode;
  readonly securityProfile: SecurityProfile;
  readonly receiverPubFpr?: HexString;
}

const MAX_SNAPSHOT_BYTES = 4096;
const [rsaState, closed, pong] = WsServerMessageSchema.options;
const controls = [closed.strict(), pong.strict()] as const;
const rsaMessages = z.discriminatedUnion('type', [rsaState.strict(), ...controls]);
const pq1Messages = z.discriminatedUnion('type', [Pq1WsStateChangedSchema, ...controls]);
const rsaStatus = PublicStatusResponseSchema.strict();

type Snapshot =
  | z.output<typeof rsaStatus>
  | z.output<typeof Pq1PublicStatusSchema>
  | z.output<typeof rsaState>
  | z.output<typeof Pq1WsStateChangedSchema>;

function parseMessage(data: unknown, suite: CryptoSuite) {
  if (
    typeof data !== 'string' ||
    data.length > MAX_SNAPSHOT_BYTES ||
    new TextEncoder().encode(data).byteLength > MAX_SNAPSHOT_BYTES
  )
    return;
  try {
    // Heartbeats and close frames have no suite, so select the entire union before parsing.
    const schema = suite === CRYPTO_SUITE.PQ1 ? pq1Messages : rsaMessages;
    return schema.parse(parseUniqueJson(data, new Set(), true));
  } catch {
    return;
  }
}

function acceptsSnapshot(next: Snapshot, last: ChannelStateUpdate | null): boolean {
  if (next.securityProfile === 'secure' && next.adminMode !== 'webauthn') return false;
  if (next.state === 'waiting' && next.receiverPubFpr !== undefined) return false;
  if (
    'cryptoSuite' in next &&
    (next.state === 'delivered' ? next.version === 0 : next.version !== 0)
  )
    return false;
  if (!last) return true;
  if (next.securityProfile !== last.securityProfile || next.adminMode !== last.adminMode)
    return false;
  const terminal = next.state === 'expired' || next.state === 'deleted';
  if (
    last.receiverPubFpr &&
    (!terminal || next.receiverPubFpr) &&
    last.receiverPubFpr !== next.receiverPubFpr
  )
    return false;
  if (next.state === 'waiting' && last.state !== 'waiting') return false;
  if (next.state === 'locked' && last.state === 'delivered') return false;
  if (!('version' in next) || last.version === -1) return true; // Unversioned RSA polls.
  if (next.version < last.version) return false;
  // Lock keeps the current version. Every delivery increments it.
  if (next.state !== 'delivered') return next.version === last.version;
  return last.state === 'delivered' || next.version > last.version;
}

export interface ChannelSyncCallbacks {
  readonly onStateChange: (update: ChannelStateUpdate) => void;
  readonly onChannelClosed: (reason: ChannelClosedReason) => void;
  readonly onConnectionChange: (mode: ConnectionMode) => void;
}

// ─── ChannelSync ─────────────────────────────────────────────────────────────

/**
 * Manages real-time synchronization for a single channel.
 * Primary: WebSocket via Durable Object.
 * Fallback: HTTP polling at POLL_INTERVAL_MS when WS is unavailable.
 *
 * Lifecycle: connect() → receives updates → disconnect()
 * Visibility-aware: pauses when hidden, resumes on visible.
 */
export class ChannelSync {
  private readonly uuid: string;
  private readonly callbacks: ChannelSyncCallbacks;
  private readonly cryptoSuite: CryptoSuite;

  private ws: WebSocket | null = null;
  private wsBound = false;
  private connectionMode: ConnectionMode = 'offline';
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private activePoll: AbortController | null = null;
  private last: ChannelStateUpdate | null = null;
  private disposed = false;

  constructor(
    uuid: string,
    callbacks: ChannelSyncCallbacks,
    cryptoSuite: CryptoSuite = CRYPTO_SUITE.RSA
  ) {
    this.uuid = uuid;
    this.callbacks = callbacks;
    this.cryptoSuite = cryptoSuite;
    this.disposed =
      !UUIDSchema.safeParse(uuid).success ||
      (cryptoSuite !== CRYPTO_SUITE.RSA && cryptoSuite !== CRYPTO_SUITE.PQ1);
  }

  // ─── Public API ──────────────────────────────────────────────────────────

  connect(): void {
    if (this.disposed || this.ws) return;
    this.connectWebSocket();
  }

  disconnect(): void {
    this.disposed = true;
    this.cleanup();
    this.setConnectionMode('offline');
  }

  /**
   * Called when tab becomes visible. Fetches a snapshot then reconnects WS.
   */
  async handleVisibilityVisible(): Promise<void> {
    if (this.disposed) return;
    this.cleanup();
    await this.pollOnce(true);
  }

  /**
   * Called when tab becomes hidden. Disconnects WS and stops polling.
   */
  handleVisibilityHidden(): void {
    if (this.disposed) return;
    this.cleanup();
    this.setConnectionMode('offline');
  }

  getConnectionMode(): ConnectionMode {
    return this.connectionMode;
  }

  // ─── WebSocket ───────────────────────────────────────────────────────────

  private connectWebSocket(): void {
    if (this.disposed) return;
    this.clearReconnectTimer();
    // Keep polling through failed subscriptions, even if the server repeatedly opens a socket.
    this.startPolling();

    try {
      const protocol = globalThis.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${protocol}//${globalThis.location.host}/api/ws/${this.uuid}`;
      const ws = new WebSocket(url);
      this.ws = ws;
      this.wsBound = false;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.startPing();
        ws.send(
          JSON.stringify({
            type: 'subscribe',
            uuid: this.uuid,
            ...(this.cryptoSuite === CRYPTO_SUITE.PQ1 ? { cryptoSuite: this.cryptoSuite } : {}),
          })
        );
        if (this.connectionMode === 'offline') this.setConnectionMode('websocket');
      });

      ws.addEventListener('message', (event) => {
        if (this.ws === ws) this.handleWsMessage(event.data);
      });

      ws.addEventListener('close', () => {
        if (this.ws === ws) this.handleWsDisconnect();
      });

      ws.addEventListener('error', () => {
        // Error event is followed by close event; handled there
      });
    } catch {
      this.handleWsDisconnect();
    }
  }

  private handleWsMessage(data: unknown): void {
    const msg = parseMessage(data, this.cryptoSuite);
    if (msg?.type === 'pong') return;
    if (msg?.type === 'channel_closed') {
      if (this.wsBound) this.closeChannel(msg.reason);
      return;
    }
    // A malformed or conflicting stream can no longer authenticate a suite-free close frame.
    if (
      !msg ||
      msg.state === 'deleted' ||
      msg.state === 'expired' ||
      !acceptsSnapshot(msg, this.last)
    ) {
      this.wsBound = false;
      this.startPolling();
      return;
    }
    this.wsBound = true;
    this.reconnectAttempt = 0;
    this.stopPolling();
    this.setConnectionMode('websocket');
    this.acceptSnapshot(msg);
  }

  private acceptSnapshot(next: Snapshot): void {
    const { state, adminMode, securityProfile, receiverPubFpr } = next;
    const version = 'version' in next ? next.version : (this.last?.version ?? -1);
    if (
      this.last?.version === version &&
      this.last.state === state &&
      this.last.receiverPubFpr === receiverPubFpr
    )
      return;
    this.last = {
      cryptoSuite: this.cryptoSuite,
      state,
      version,
      adminMode,
      securityProfile,
      ...(receiverPubFpr ? { receiverPubFpr } : {}),
    };
    this.callbacks.onStateChange(this.last);
  }

  private closeChannel(reason: ChannelClosedReason): void {
    this.disconnect();
    this.callbacks.onChannelClosed(reason);
  }

  private handleWsDisconnect(): void {
    this.stopPing();
    this.ws = null;

    if (this.disposed) return;

    // Start polling as fallback immediately
    this.startPolling();
    this.setConnectionMode('polling');

    // Schedule WS reconnect with exponential backoff
    const delay = Math.min(WS_RECONNECT_BASE_MS * 2 ** this.reconnectAttempt, WS_RECONNECT_MAX_MS);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.connectWebSocket();
    }, delay);
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, WS_PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  // ─── Polling Fallback ────────────────────────────────────────────────────

  private startPolling(): void {
    if (this.pollTimer !== null) return;
    this.pollTimer = setInterval(() => {
      this.setConnectionMode('polling');
      if (!this.activePoll) void this.pollOnce();
    }, POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    this.activePoll?.abort();
    this.activePoll = null;
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async pollOnce(reconnect = false): Promise<void> {
    this.activePoll?.abort();
    const poll = new AbortController();
    this.activePoll = poll;
    const timeout = setTimeout(() => poll.abort(), POLL_INTERVAL_MS * 2);
    try {
      const response = await fetch(`/api/public/${this.uuid}`, {
        cache: 'no-store',
        redirect: 'error',
        signal: poll.signal,
      });
      if (poll.signal.aborted || (response.status !== 200 && response.status !== 404)) return;
      const raw = await readBoundedText(response, MAX_SNAPSHOT_BYTES);
      if (poll.signal.aborted) return;
      if (response.status === 404) {
        // A legacy server may not know a pq1 channel. A bare error cannot bind its suite.
        if (!this.last && this.cryptoSuite === CRYPTO_SUITE.PQ1) return;
        const error = ApiErrorSchema.parse(parseUniqueJson(raw, new Set(), true));
        if (error.code === 'NOT_FOUND') this.closeChannel('not_found');
        return;
      }

      const snapshot =
        this.cryptoSuite === CRYPTO_SUITE.PQ1
          ? parseChannelJson(raw, this.cryptoSuite, Pq1PublicStatusSchema)
          : parseChannelJson(raw, this.cryptoSuite, rsaStatus);
      if (!acceptsSnapshot(snapshot, this.last)) return;
      if (snapshot.state === 'deleted' || snapshot.state === 'expired') {
        this.closeChannel(snapshot.state);
        return;
      }
      this.acceptSnapshot(snapshot);
    } catch {
      // Keep the last trusted state through network, protocol and parsing failures.
    } finally {
      clearTimeout(timeout);
      if (this.activePoll === poll) {
        this.activePoll = null;
        if (reconnect) this.connectWebSocket();
      }
    }
  }

  // ─── Cleanup ─────────────────────────────────────────────────────────────

  private cleanup(): void {
    this.stopPing();
    this.stopPolling();
    this.clearReconnectTimer();

    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close(WS_CLOSE_NORMAL, 'disconnect');
      } catch {
        // Already closed
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setConnectionMode(mode: ConnectionMode): void {
    if (mode !== this.connectionMode) {
      this.connectionMode = mode;
      this.callbacks.onConnectionChange(mode);
    }
  }
}
