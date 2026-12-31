import { CRYPTO_SUITE, encodeBase64Url } from '@zerolink/shared';
import { supportsNativeXWing } from '@zerolink/shared/crypto/xwing';
import { beforeEach, expect, it, vi } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { createPq1ApiClient } from '../api';
import { createPq1Orchestrator } from '../crypto';
import { executePq1Decrypt } from '../crypto/orchestrator-pq1-decrypt';
import { assertWithWebAuthn } from '../crypto/webauthn';
import { usePq1Store } from '../stores';

vi.mock('../crypto/orchestrator-pq1-decrypt', () => ({ executePq1Decrypt: vi.fn() }));
vi.mock('../crypto/webauthn', () => ({ assertWithWebAuthn: vi.fn() }));
vi.mock('@zerolink/shared/crypto/xwing', () => ({ supportsNativeXWing: vi.fn() }));

const cryptoSuite = CRYPTO_SUITE.PQ1;
const { uuid, receiverPubFpr } = vectors.text.intent;
const channel = { uuid, cryptoSuite };
const other = { ...channel, uuid: 'b'.repeat(21) };
const input = { ...channel, profile: 'secure', plaintext: 'sample' } as const;
const id = encodeBase64Url(Uint8Array.of(1, 2, 3));
const credential = { id, type: 'public-key' } as const;
const timestamp = 1700000000000;
const begin = {
  ok: true,
  cryptoSuite,
  adminMode: 'webauthn',
  allowCredentials: [credential],
  securityProfile: 'secure',
  currentVersion: 0,
  receiverPubRaw: vectors.text.receiverPubRaw,
  receiverPubFpr,
  challenge: {
    id: vectors.deletion.challengeId,
    seed: vectors.deletion.challengeSeed,
    expiresAt: timestamp + 60000,
  },
};
const state = usePq1Store.getState;
function setup() {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(begin));
  const flow = createPq1Orchestrator({
    apiClient: createPq1ApiClient({ fetchImpl }),
    now: () => timestamp,
  });
  return { flow, fetchImpl };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(supportsNativeXWing).mockResolvedValue(true);
  state().reset();
});

it('requires confirmation for the selected channel and clears a mismatched safety code', async () => {
  const { flow, fetchImpl } = setup();
  expect(state().confirmReceiver({ ...other, receiverPubFpr })).toBe(true);
  expect(await flow.deliverSecret(input)).toMatchObject({
    error: { code: 'MISSING_RECEIVER_IDENTITY' },
  });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(state().confirmReceiver({ ...channel, receiverPubFpr: 'a'.repeat(64) })).toBe(true);
  expect(await flow.deliverSecret(input)).toMatchObject({ error: { code: 'INTEGRITY_MISMATCH' } });
  expect(state()).toMatchObject({
    uuid,
    verifiedFingerprint: null,
    request: { status: 'error', errorCode: 'INTEGRITY_MISMATCH' },
  });
  expect((await flow.deliverSecret(input)).ok).toBe(false);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('never authorizes a stale passkey prompt after the channel changes', async () => {
  const { flow, fetchImpl } = setup();
  vi.mocked(assertWithWebAuthn).mockImplementationOnce(async () => {
    state().reset();
    state().confirmReceiver({ ...other, receiverPubFpr });
    return {
      ok: true,
      data: {
        ...credential,
        rawId: id,
        response: { clientDataJSON: id, signature: id, authenticatorData: id },
      },
    };
  });
  expect(await flow.deleteChannel(input)).toMatchObject({ error: { code: 'REQUEST_SUPERSEDED' } });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(state()).toMatchObject({
    uuid: other.uuid,
    verifiedFingerprint: receiverPubFpr,
    request: { status: 'idle' },
  });
  expect(supportsNativeXWing).not.toHaveBeenCalled();
});

it('drops late plaintext and blocks duplicate requests without publishing secrets to the store', async () => {
  const { flow } = setup();
  const bytes = Uint8Array.of(1, 2, 3);
  const passphrase = 'Test-only-password';
  vi.mocked(executePq1Decrypt).mockImplementationOnce(async () => {
    expect(JSON.stringify(state())).not.toContain(passphrase);
    expect(await flow.resumeLock(channel)).toMatchObject({
      error: { code: 'REQUEST_IN_PROGRESS' },
    });
    state().reset();
    return {
      ok: true,
      data: {
        deliveredAt: timestamp,
        receiverPubFpr,
        cipherVersion: 0,
        payload: { kind: 'file', fileName: 'example', mediaType: 'text/plain', size: 3, bytes },
      },
    };
  });
  expect(await flow.decryptDelivered({ ...channel, passphrase })).toMatchObject({
    error: { code: 'REQUEST_SUPERSEDED' },
  });
  expect(bytes).toEqual(new Uint8Array(3));
  expect(state().request.status).toBe('idle');
});
it('does not return old ownership or errors to a new channel', async () => {
  const { flow, fetchImpl } = setup();
  state().confirmReceiver({ ...channel, receiverPubFpr });
  fetchImpl.mockImplementationOnce(async () => {
    state().reset();
    state().confirmReceiver({ ...other, receiverPubFpr });
    return Response.json({ ok: false, code: 'NOT_FOUND' }, { status: 404 });
  });
  expect(await flow.deliverSecret(input)).toMatchObject({
    ok: false,
    error: { code: 'REQUEST_SUPERSEDED' },
  });
  expect(state()).toMatchObject({ uuid: other.uuid, request: { status: 'idle' } });
});
it('rejects absent or foreign suites before selecting a flow', async () => {
  const { flow, fetchImpl } = setup();
  for (const operation of Object.values(flow)) {
    for (const invalid of [undefined, CRYPTO_SUITE.RSA]) {
      expect(await operation({ ...input, cryptoSuite: invalid } as never)).toMatchObject({
        error: { code: 'CRYPTO_SUITE_MISMATCH' },
      });
    }
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(executePq1Decrypt).not.toHaveBeenCalled();
});
