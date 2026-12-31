import { expect, test } from '@playwright/test';
import type { CryptoOrchestratorResult } from '../../src/crypto/orchestrator-types';

for (const profile of ['quick', 'secure'] as const) {
  test(`PQ1 ${profile} text, replacement file, recovery and deletion`, async ({ page }) => {
    if (profile === 'secure') {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      });
    }
    // Use the Worker origin for HTTP and WebSockets. Only serve test modules through Vite.
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost:8798') return route.abort();
      if (url.pathname.startsWith('/api/')) return route.continue();
      url.port = '4198';
      return route.fulfill({ response: await route.fetch({ url: url.href }) });
    });
    await page.goto('/api/crypto_policy');
    const result = await page.evaluate(async (selected) => {
      const load = (path: string) => import(/* @vite-ignore */ path);
      const { pq1Orchestrator: flow, createPq1ReceiverKeyStorage } = (await load(
        '/src/crypto/index.ts'
      )) as typeof import('../../src/crypto');
      const { usePq1Store } = (await load(
        '/src/stores/index.ts'
      )) as typeof import('../../src/stores');
      const { pq1ApiClient: api } = (await load(
        '/src/api/pq1-client.ts'
      )) as typeof import('../../src/api/pq1-client');
      const { ChannelSync } = (await load(
        '/src/sync/channel-sync.ts'
      )) as typeof import('../../src/sync/channel-sync');
      function success<T>(result: CryptoOrchestratorResult<T>) {
        if (!result.ok) throw new Error([result.error.stage, result.error.code].join(' '));
        return result.data;
      }
      const uuid = crypto.randomUUID().replaceAll('-', '').slice(0, 21);
      const channel = { uuid, cryptoSuite: 'MLKEM768-X25519' } as const;
      const quick = selected === 'quick';
      const auth = quick ? { softkeyPassphrase: 'Example-only management' } : {};
      const created = success(
        await flow.createChannel({
          ...channel,
          profile: selected,
          ...auth,
          useCompatibilityMode: quick,
        })
      );
      const fragment = new URLSearchParams(new URL(created.shareUrlWithFragment).hash.slice(1));
      const passphrase = 'Example-only receiver';
      const receiver = { ...channel, passphrase, senderAuthFpr: fragment.get('af') ?? '' };
      const manage = {
        ...channel,
        profile: selected,
        ...auth,
        ...(created.wrappedPrivateKey ? { wrappedPrivateKey: created.wrappedPrivateKey } : {}),
      };
      const observed: string[] = [];
      let onChannelClosed!: (reason: string) => void;
      const closed = new Promise<string>((resolve) => {
        onChannelClosed = resolve;
      });
      const sync = new ChannelSync(
        uuid,
        {
          onConnectionChange: () => {},
          onStateChange: ({ state, version }) =>
            observed.push(`${sync.getConnectionMode()}-${state}-${version}`),
          onChannelClosed,
        },
        channel.cryptoSuite
      );
      sync.connect();
      try {
        const locked = success(
          await flow.lockChannel({ ...receiver, lockSecretB64u: fragment.get('k') ?? '' })
        );
        const pin = { ...channel, receiverPubFpr: locked.receiverPubFpr };
        success(await flow.resumeLock(channel));
        const confirm = () => {
          if (!usePq1Store.getState().confirmReceiver(pin)) throw new Error('Confirmation failed');
        };
        confirm();
        const plaintext = 'PQ1 · 你好';
        success(await flow.deliverSecret({ ...manage, plaintext }));
        const first = success(await flow.decryptDelivered(receiver));
        const storage = createPq1ReceiverKeyStorage();
        const before = await storage.load(uuid);
        if (!before?.lastAcceptedDelivery) throw new Error('Missing acceptance');
        const bytes = new Uint8Array(4 * 1024 * 1024 + 27);
        bytes.fill(137);
        bytes[0] = 19;
        confirm();
        const delivered = success(
          await flow.deliverSecret({
            ...manage,
            plaintext: '',
            file: { fileName: 'sample.bin', mediaType: 'application/octet-stream', bytes },
          })
        );
        const updated = success(await flow.decryptDelivered(receiver));
        const stale = await storage.acceptDelivery(before, before.lastAcceptedDelivery);
        const after = await storage.load(uuid);
        const file = updated.payload;
        if (quick) {
          // Simulate a network that blocks WebSockets. Wait for a real HTTP poll.
          sync.disconnect();
          const original = window.WebSocket;
          Object.defineProperty(window, 'WebSocket', {
            configurable: true,
            value: class {
              constructor() {
                throw new Error('WebSockets blocked');
              }
            },
          });
          let polling: InstanceType<typeof ChannelSync> | undefined;
          try {
            await new Promise<void>((resolve, reject) => {
              polling = new ChannelSync(
                uuid,
                {
                  onConnectionChange: () => {},
                  onStateChange: (update) => {
                    observed.push(
                      `${polling?.getConnectionMode()}-${update.state}-${update.version}`
                    );
                    if (update.state === 'delivered' && update.version === 2) resolve();
                    else reject(new Error('Unexpected fallback state'));
                  },
                  onChannelClosed: () => reject(new Error('Unexpected channel closure')),
                },
                channel.cryptoSuite
              );
              polling.connect();
            });
          } finally {
            polling?.disconnect();
            Object.defineProperty(window, 'WebSocket', {
              configurable: true,
              writable: true,
              value: original,
            });
          }
        }
        // Deletion still works after native KEM support disappears.
        Object.defineProperty(crypto.subtle, 'generateKey', {
          value: () => {
            throw new Error('KEM unavailable');
          },
        });
        success(await flow.deleteChannel(manage));
        const terminal = await api.publicStatus(uuid);
        return {
          text: first.payload.kind === 'text' && first.payload.text === plaintext,
          file:
            file.kind === 'file' &&
            file.fileName === 'sample.bin' &&
            file.bytes.length === bytes.length &&
            file.bytes.every((b, i) => b === bytes[i]),
          chunks: delivered.intent.payloadKind === 'file' && delivered.intent.fileRef.chunkCount,
          versions: [
            first.cipherVersion,
            updated.cipherVersion,
            after?.lastAcceptedDelivery?.version,
          ],
          rejectedStale: !stale,
          deleted: !terminal.ok && terminal.error.status === 404,
          closeReason: quick ? undefined : await closed,
          observed,
        };
      } finally {
        sync.disconnect();
      }
    }, profile);
    expect(result).toMatchObject({
      text: true,
      file: true,
      chunks: 2,
      versions: [0, 1, 1],
      rejectedStale: true,
      deleted: true,
    });
    if (profile === 'quick') expect(result.observed).toContain('polling-delivered-2');
    else expect(result.closeReason).toBe('deleted');
    expect(result.observed).toEqual(
      expect.arrayContaining([
        'websocket-locked-0',
        'websocket-delivered-1',
        'websocket-delivered-2',
      ])
    );
  });
}
