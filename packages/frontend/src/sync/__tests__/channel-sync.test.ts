import { CRYPTO_SUITE, POLL_INTERVAL_MS, SECURITY_PROFILE } from '@zerolink/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelClosedReason, ChannelStateUpdate, ConnectionMode } from '../channel-sync.ts';
import { ChannelSync } from '../channel-sync.ts';

// ─── Mock WebSocket ─────────────────────────────────────────────────────────

class MockWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.OPEN;
  sent: string[] = [];
  listeners: Record<string, Array<(event: unknown) => void>> = {};

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
    // Auto-fire open on next tick
    queueMicrotask(() => this.fireEvent('open', {}));
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    this.listeners[type] = this.listeners[type] ?? [];
    this.listeners[type].push(handler);
  }

  removeEventListener(type: string, handler: (event: unknown) => void): void {
    const handlers = this.listeners[type];
    if (handlers) {
      this.listeners[type] = handlers.filter((h) => h !== handler);
    }
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(_code?: number, _reason?: string): void {
    this.readyState = MockWebSocket.CLOSED;
  }

  fireEvent(type: string, data: unknown): void {
    for (const handler of this.listeners[type] ?? []) {
      handler(data);
    }
  }

  simulateMessage(data: string): void {
    this.fireEvent('message', { data });
  }

  simulateClose(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.fireEvent('close', {});
  }
}

// ─── Setup ──────────────────────────────────────────────────────────────────

let stateChanges: ChannelStateUpdate[];
let closedReasons: string[];
let connectionModes: ConnectionMode[];

function createCallbacks() {
  return {
    onStateChange: (update: ChannelStateUpdate) => {
      stateChanges.push(update);
    },
    onChannelClosed: (reason: ChannelClosedReason) => {
      closedReasons.push(reason);
    },
    onConnectionChange: (mode: ConnectionMode) => {
      connectionModes.push(mode);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  stateChanges = [];
  closedReasons = [];
  connectionModes = [];
  MockWebSocket.instances = [];

  // Mock location
  vi.stubGlobal('location', { protocol: 'https:', host: 'example.com' });
  vi.stubGlobal('WebSocket', MockWebSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ─── Tests ──────────────────────────────────────────────────────────────────

function latestWs(): MockWebSocket {
  const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
  if (!ws) throw new Error('No WebSocket instance');
  return ws;
}

const uuid = 'abcdefghijklmnopqrstu';
const waiting = {
  cryptoSuite: CRYPTO_SUITE.PQ1,
  state: 'waiting',
  version: 0,
  adminMode: 'password',
  securityProfile: SECURITY_PROFILE.QUICK,
};
const locked = { ...waiting, state: 'locked', receiverPubFpr: 'a'.repeat(64) };
const delivered = { ...locked, state: 'delivered', version: 1 };
const notFound = JSON.stringify({ ok: false, code: 'NOT_FOUND' });

function sendState(state: object) {
  latestWs().simulateMessage(JSON.stringify({ type: 'state_changed', ...state }));
}

async function connectPq1() {
  const sync = new ChannelSync(uuid, createCallbacks(), CRYPTO_SUITE.PQ1);
  sync.connect();
  await vi.advanceTimersByTimeAsync(0);
  return sync;
}

describe('ChannelSync', () => {
  it('connects to correct WS URL', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(latestWs().url).toBe('wss://example.com/api/ws/abcdefghijklmnopqrstu');
  });

  it('sends subscribe message on open', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    const ws = latestWs();
    expect(ws.sent).toHaveLength(1);
    // biome-ignore lint/style/noNonNullAssertion: array length verified above
    expect(JSON.parse(ws.sent[0]!)).toEqual({
      type: 'subscribe',
      uuid: 'abcdefghijklmnopqrstu',
    });
  });

  it('sets connection mode to websocket on open', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    expect(connectionModes).toContain('websocket');
  });

  it('fires onStateChange for state_changed messages', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    const ws = latestWs();
    ws.simulateMessage(
      JSON.stringify({
        type: 'state_changed',
        state: 'locked',
        version: 1,
        adminMode: 'webauthn',
        securityProfile: SECURITY_PROFILE.SECURE,
        receiverPubFpr: 'ab01cd02',
      })
    );

    expect(stateChanges).toHaveLength(1);
    expect(stateChanges[0]?.state).toBe('locked');
    expect(stateChanges[0]?.version).toBe(1);
  });

  it('fires onChannelClosed for channel_closed messages', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    const ws = latestWs();
    sendState({ state: 'waiting', version: 0, adminMode: 'password', securityProfile: 'quick' });
    ws.simulateMessage(JSON.stringify({ type: 'channel_closed', reason: 'deleted' }));

    expect(closedReasons).toEqual(['deleted']);
  });

  it('ignores pong messages', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    const ws = latestWs();
    ws.simulateMessage(JSON.stringify({ type: 'pong' }));

    expect(stateChanges).toHaveLength(0);
    expect(closedReasons).toHaveLength(0);
  });

  it('rejects out-of-order version updates', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    const ws = latestWs();

    // First update: version 5
    ws.simulateMessage(
      JSON.stringify({
        type: 'state_changed',
        state: 'locked',
        version: 5,
        adminMode: 'webauthn',
        securityProfile: SECURITY_PROFILE.SECURE,
      })
    );

    // Second update: version 3 (out of order, should be ignored)
    ws.simulateMessage(
      JSON.stringify({
        type: 'state_changed',
        state: 'waiting',
        version: 3,
        adminMode: 'webauthn',
        securityProfile: SECURITY_PROFILE.SECURE,
      })
    );

    expect(stateChanges).toHaveLength(1);
    expect(stateChanges[0]?.version).toBe(5);
  });

  it('reconnects with exponential backoff on WS close', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    const ws = latestWs();
    ws.simulateClose();

    // Should switch to polling mode
    expect(connectionModes).toContain('polling');

    // After 1s (first backoff), should attempt reconnect
    await vi.advanceTimersByTimeAsync(1000);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('disconnects cleanly', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    sync.disconnect();

    expect(connectionModes).toContain('offline');
    expect(latestWs().readyState).toBe(MockWebSocket.CLOSED);
  });

  it('sends ping at interval', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    const ws = latestWs();
    const initialSent = ws.sent.length;

    // Advance by ping interval (25s)
    await vi.advanceTimersByTimeAsync(25_000);

    expect(ws.sent.length).toBeGreaterThan(initialSent);
    // biome-ignore lint/style/noNonNullAssertion: length checked above
    const lastSent = JSON.parse(ws.sent[ws.sent.length - 1]!);
    expect(lastSent).toEqual({ type: 'ping' });

    sync.disconnect();
  });

  it('ignores invalid JSON messages', async () => {
    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    const ws = latestWs();
    ws.simulateMessage('not json');

    expect(stateChanges).toHaveLength(0);

    sync.disconnect();
  });

  it('treats polling 404 responses as terminal channel closure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, code: 'NOT_FOUND' }), {
            headers: { 'Content-Type': 'application/json' },
            status: 404,
          })
      )
    );

    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    sync.handleVisibilityHidden();
    await sync.handleVisibilityVisible();

    expect(closedReasons).toEqual(['not_found']);
    expect(sync.getConnectionMode()).toBe('offline');
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('uses ws: protocol for non-https', async () => {
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173' });

    const sync = new ChannelSync('abcdefghijklmnopqrstu', createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);

    expect(latestWs().url).toBe('ws://localhost:5173/api/ws/abcdefghijklmnopqrstu');

    sync.disconnect();
  });
});

describe('suite-bound snapshots', () => {
  it('does not start either transport for an invalid UUID or unknown suite', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const sync of [
      new ChannelSync('../untrusted', createCallbacks()),
      // @ts-expect-error Invalid runtime input must never select legacy mode.
      new ChannelSync(uuid, createCallbacks(), 'unknown'),
    ]) {
      sync.connect();
      await sync.handleVisibilityVisible();
    }
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects impossible first versions from either transport without poisoning recovery', async () => {
    const sync = await connectPq1();
    for (const invalid of [
      { ...waiting, version: 2 },
      { ...locked, version: 1 },
      { ...delivered, version: 0 },
    ]) {
      sendState(invalid);
      vi.stubGlobal('fetch', async () => Response.json({ ok: true, ...invalid }));
      await sync.handleVisibilityVisible();
    }
    sendState(locked);
    sendState(delivered);
    expect(stateChanges).toEqual([locked, delivered]);
    sync.disconnect();
  });

  it('accepts a slow poll across the next tick and reconnects after a stalled resume', async () => {
    const sync = await connectPq1();
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(() => resolve(Response.json({ ok: true, ...locked })), POLL_INTERVAL_MS + 100);
        })
    );
    vi.stubGlobal('fetch', fetchMock);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2 + 100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stateChanges).toEqual([locked]);
    vi.stubGlobal(
      'fetch',
      (_url: string, { signal }: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('timeout')));
        })
    );
    const resume = sync.handleVisibilityVisible();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    await resume;
    expect(MockWebSocket.instances).toHaveLength(2);
    sync.disconnect();
  });

  it('binds pq1 subscriptions and accepts a same-version lock and successive deliveries', async () => {
    const sync = await connectPq1();
    expect(latestWs().sent).toEqual([
      JSON.stringify({ type: 'subscribe', uuid, cryptoSuite: CRYPTO_SUITE.PQ1 }),
    ]);
    sendState(waiting);
    sendState({ ...waiting, version: 2 });
    sendState(locked);
    sendState({ ...locked, version: 2 });
    sendState(waiting);
    sendState({ ...delivered, version: 0 });
    sendState(delivered);
    sendState(delivered);
    sendState({ ...locked, version: 2 });
    sendState({ ...delivered, version: 2 });
    sendState(delivered);
    expect(stateChanges).toEqual([waiting, locked, delivered, { ...delivered, version: 2 }]);
    sync.disconnect();
  });

  it('rejects conflicting identities without advancing the accepted version', async () => {
    const sync = await connectPq1();
    sendState(locked);
    sendState({ ...delivered, version: 2, receiverPubFpr: 'b'.repeat(64) });
    sendState({ ...delivered, version: 2, adminMode: 'webauthn' });
    sendState({ ...delivered, version: 2, adminMode: 'webauthn', securityProfile: 'secure' });
    sendState(delivered);
    expect(stateChanges).toEqual([locked, delivered]);
    sync.disconnect();
  });

  it('rejects malformed, oversized and mixed pq1 wire messages on both transports', async () => {
    const sync = await connectPq1();
    const { cryptoSuite: _, ...legacy } = waiting;
    const malformed = [
      legacy,
      { ...waiting, cryptoSuite: null },
      { ...waiting, cryptoSuite: CRYPTO_SUITE.RSA },
      { ...waiting, cryptoSuite: 'other' },
      { ...waiting, uuid: 'other' },
      { ...waiting, receiverPubFpr: locked.receiverPubFpr },
      { ...waiting, state: 'locked' },
      { ...waiting, state: 'deleted' },
      { ...waiting, adminMode: 'softkey' },
      { ...waiting, securityProfile: 'secure' },
      { ...locked, receiverPubFpr: 'abc' },
      { ...locked, receiverPubJwk: {} },
      { ...locked, version: undefined },
    ];
    const invalid = (envelope: object) => {
      const raw = JSON.stringify({ ...envelope, ...waiting });
      return [
        ...malformed.map((body) => JSON.stringify({ ...envelope, ...body })),
        raw.replace('"version"', '"ver\\u0073ion":1,"version"'),
        raw.replace('"version":0', '"version":0e0'),
        ' '.repeat(65_536) + raw,
      ];
    };
    for (const raw of invalid({ type: 'state_changed' })) latestWs().simulateMessage(raw);
    for (const raw of invalid({ ok: true })) {
      vi.stubGlobal('fetch', async () => new Response(raw));
      await sync.handleVisibilityVisible();
    }
    expect(stateChanges).toEqual([]);
    expect(closedReasons).toEqual([]);
    sync.disconnect();
  });

  it('rejects pq1 and duplicate fields on RSA channels, preserving unversioned polling', async () => {
    const sync = new ChannelSync(uuid, createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);
    const legacy = { state: 'waiting', adminMode: 'softkey', securityProfile: 'quick' };
    sendState(waiting);
    sendState({ ...legacy, version: 1, receiverPubRaw: 'invalid' });
    latestWs().simulateMessage(
      JSON.stringify({ type: 'state_changed', ...legacy, version: 1 }).replace(
        '"version"',
        '"version":2,"version"'
      )
    );
    sendState({ ...legacy, version: 0 });
    const snapshot = { ...legacy, state: 'locked', receiverPubFpr: locked.receiverPubFpr };
    for (const data of [waiting, { ...legacy, uuid: 'other' }, snapshot, legacy]) {
      vi.stubGlobal('fetch', async () => Response.json({ ok: true, ...data }));
      await sync.handleVisibilityVisible();
    }
    expect(stateChanges).toEqual([
      { ...legacy, version: 0, cryptoSuite: CRYPTO_SUITE.RSA },
      { ...snapshot, version: 0, cryptoSuite: CRYPTO_SUITE.RSA },
    ]);
    sync.disconnect();
  });

  it('continues polling across reconnects until a matching WS snapshot arrives', async () => {
    const sync = await connectPq1();
    sendState(waiting);
    const fetchMock = vi.fn(async (_url: string) => Response.json({ ok: true, ...locked }));
    vi.stubGlobal('fetch', fetchMock);
    const oldWs = latestWs();
    oldWs.simulateClose();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(sync.getConnectionMode()).toBe('polling');
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/public/${uuid}`);
    expect(stateChanges).toEqual([waiting, locked]);
    oldWs.simulateMessage(JSON.stringify({ type: 'channel_closed', reason: 'deleted' }));
    oldWs.simulateClose();
    sendState(waiting);
    sendState(delivered);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sync.getConnectionMode()).toBe('websocket');
    expect(stateChanges).toEqual([waiting, locked, delivered]);
    expect(closedReasons).toEqual([]);
    sync.disconnect();
  });

  it('uses pq1 poll versions and rejects older or conflicting HTTP snapshots', async () => {
    const sync = await connectPq1();
    sendState(delivered);
    const newer = { ...delivered, version: 2 };
    for (const data of [
      newer,
      delivered,
      locked,
      { ...newer, version: 3, receiverPubFpr: 'b'.repeat(64) },
    ]) {
      vi.stubGlobal('fetch', async () => Response.json({ ok: true, ...data }));
      await sync.handleVisibilityVisible();
    }
    expect(stateChanges).toEqual([delivered, newer]);
    sync.disconnect();
  });

  it('requires a matching snapshot on the current socket before accepting a close', async () => {
    await connectPq1();
    sendState(waiting);
    latestWs().simulateClose();
    await vi.advanceTimersByTimeAsync(1000);
    const closed = { type: 'channel_closed', reason: 'expired' };
    latestWs().simulateMessage(JSON.stringify(closed));
    sendState(waiting);
    latestWs().simulateMessage(JSON.stringify({ ...closed, uuid: 'other' }));
    latestWs().simulateMessage(JSON.stringify({ ...closed, cryptoSuite: CRYPTO_SUITE.PQ1 }));
    latestWs().simulateMessage(JSON.stringify(closed));
    sendState(waiting);
    sendState({ ...locked, cryptoSuite: CRYPTO_SUITE.RSA });
    latestWs().simulateMessage(JSON.stringify(closed));
    expect(closedReasons).toEqual([]);
    sendState(waiting);
    latestWs().simulateMessage(JSON.stringify(closed));
    latestWs().simulateMessage(JSON.stringify(closed));
    sendState(locked);
    expect(closedReasons).toEqual(['expired']);
    expect(stateChanges).toEqual([waiting]);
  });

  it.each([
    notFound,
    JSON.stringify({ ok: false, code: 'NOT_FOUND', message: 'channel not found' }),
  ])('only accepts 404 %s as terminal for a known pq1 channel', async (errorBody) => {
    const sync = await connectPq1();
    const poll = async (body: string, status: number) => {
      vi.stubGlobal('fetch', async () => new Response(body, { status }));
      await sync.handleVisibilityVisible();
    };
    await poll(errorBody, 404);
    expect(closedReasons).toEqual([]);
    sendState(waiting);
    await poll('unknown path', 404);
    await poll(errorBody, 500);
    await poll('{"ok":false,"code":"BAD_REQUEST"}', 404);
    await poll('{"ok":false,"code":"OTHER","code":"NOT_FOUND"}', 404);
    await poll('{"ok":false,"code":"NOT_FOUND","uuid":"other"}', 404);
    await poll('{"ok":false,"code":"NOT_FOUND","message":null}', 404);
    expect(closedReasons).toEqual([]);
    await poll(errorBody, 404);
    expect(closedReasons).toEqual(['not_found']);
    expect(sync.getConnectionMode()).toBe('offline');
  });

  it('keeps legacy 200 terminal status support without accepting a terminal WS snapshot', async () => {
    const sync = new ChannelSync(uuid, createCallbacks());
    sync.connect();
    await vi.advanceTimersByTimeAsync(0);
    const profile = { securityProfile: 'quick', adminMode: 'password' };
    sendState({ ...profile, state: 'locked', version: 0, receiverPubFpr: locked.receiverPubFpr });
    sendState({ ...profile, state: 'expired', version: 1 });
    expect(closedReasons).toEqual([]);
    vi.stubGlobal('fetch', async () => Response.json({ ...profile, ok: true, state: 'expired' }));
    await sync.handleVisibilityVisible();
    expect(closedReasons).toEqual(['expired']);
    expect(stateChanges).toHaveLength(1);
  });

  it('discards a late terminal poll when a new WebSocket snapshot wins', async () => {
    const sync = await connectPq1();
    sendState(waiting);
    latestWs().simulateClose();
    let resolve!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        })
    );
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    sendState(locked);
    resolve(new Response(notFound, { status: 404 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(closedReasons).toEqual([]);
    expect(sync.getConnectionMode()).toBe('websocket');
    sync.disconnect();
  });

  it('ignores outstanding polls after hiding, replacing or disposing a channel', async () => {
    const sync = await connectPq1();
    sendState(waiting);
    let resolve!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        })
    );
    const resume = sync.handleVisibilityVisible();
    sync.handleVisibilityHidden();
    resolve(Response.json({ ok: true, ...locked }));
    await resume;
    expect(MockWebSocket.instances).toHaveLength(1);
    const stale = sync.handleVisibilityVisible();
    const resolveStale = resolve;
    const current = sync.handleVisibilityVisible();
    resolve(Response.json({ ok: true, ...delivered }));
    await current;
    resolveStale(new Response(notFound, { status: 404 }));
    await stale;
    expect(MockWebSocket.instances).toHaveLength(2);
    const disposed = sync.handleVisibilityVisible();
    sync.disconnect();
    resolve(new Response(notFound, { status: 404 }));
    await disposed;
    expect(stateChanges).toEqual([waiting, delivered]);
    expect(closedReasons).toEqual([]);
    expect(MockWebSocket.instances).toHaveLength(2);
  });
});
