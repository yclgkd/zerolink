// @vitest-environment jsdom
import {
  CRYPTO_SUITE,
  computeSoftkeyPublicKeyFingerprint,
  encodeBase64Url,
} from '@zerolink/shared';
import { supportsNativeXWing } from '@zerolink/shared/crypto/xwing';
import { pq1LockKey } from '@zerolink/shared/pq1';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient, createPq1ApiClient } from '../api';
import { createCryptoOrchestrator } from '../crypto/orchestrator';
import { createPq1Orchestrator } from '../crypto/orchestrator-pq1';
import { executePq1Create } from '../crypto/orchestrator-pq1-create';
import { registerWithWebAuthn } from '../crypto/webauthn';
import { usePq1Store } from '../stores';
import { FAST_TEST_ARGON2ID_KDF_PARAMS } from './helpers/crypto-test-params';
import {
  VALID_UUID as uuid,
  VALID_ATTESTATION,
  VALID_SENDER_AUTH_FPR,
} from './helpers/orchestrator-fixtures';

vi.mock('@zerolink/shared/crypto/xwing', () => ({ supportsNativeXWing: vi.fn() }));
vi.mock('../crypto/webauthn', () => ({ registerWithWebAuthn: vi.fn() }));

const cryptoSuite = CRYPTO_SUITE.PQ1;
const input = { uuid, cryptoSuite, profile: 'secure' } as const;
const quick = {
  ...input,
  profile: 'quick',
  useCompatibilityMode: true,
  softkeyPassphrase: 'Local test password',
} as const;
const policy = { ok: true, createPolicy: 'dual', serverTime: 1700000000000, rsaSunsetAt: null };
const creationOptions = {
  rp: { id: location.hostname, name: 'ZeroLink' },
  user: { id: encodeBase64Url(new TextEncoder().encode(uuid)), name: 'test', displayName: 'Test' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  challenge: encodeBase64Url(new Uint8Array(32)),
};
const begin = { ok: true, cryptoSuite, uuid, creationOptions };
const links = {
  ok: true,
  cryptoSuite,
  uuid,
  shareUrl: `${location.origin}/s/pq1/${uuid}`,
  manageUrl: `${location.origin}/m/pq1/${uuid}`,
};
function setup(...responses: unknown[]) {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(responses.shift()));
  const client = createPq1ApiClient({ fetchImpl });
  const deps = {
    client,
    now: Date.now,
    randomBytes: (n: number) => new Uint8Array(n).fill(3),
    kdfParams: FAST_TEST_ARGON2ID_KDF_PARAMS,
  };
  return { deps, fetchImpl };
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(supportsNativeXWing).mockResolvedValue(true);
  vi.mocked(registerWithWebAuthn).mockResolvedValue({ ok: true, data: VALID_ATTESTATION });
});

describe('PQ1 creation', () => {
  it('does not finish a passkey registration after leaving the channel', async () => {
    const { deps, fetchImpl } = setup(policy, begin, links);
    const flow = createPq1Orchestrator({ apiClient: deps.client });
    vi.mocked(registerWithWebAuthn).mockImplementationOnce(async () => {
      usePq1Store.getState().reset();
      return { ok: true, data: VALID_ATTESTATION };
    });
    expect(await flow.createChannel(input)).toMatchObject({
      ok: false,
      error: { code: 'REQUEST_SUPERSEDED' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it.each([
    input,
    quick,
  ])('pins the sender for $profile and only submits the derived lock key', async (request) => {
    const { deps, fetchImpl } = setup(policy, begin, links);
    const result = await executePq1Create(deps, request);
    if (!result.ok) throw new Error(result.error.code);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      '/api/crypto_policy',
      `/api/pq1/create_begin/${uuid}`,
      `/api/create_finish/${uuid}`,
    ]);
    const body = String(fetchImpl.mock.calls[2]?.[1]?.body);
    const posted = JSON.parse(body);
    const { lockSecretB64u, shareUrlWithFragment, wrappedPrivateKey } = result.data;
    expect(posted).toMatchObject({
      uuid,
      cryptoSuite,
      lockKeyB64u: await pq1LockKey(uuid, lockSecretB64u),
    });
    expect(body).not.toContain(lockSecretB64u);
    expect(body).not.toContain(quick.softkeyPassphrase);
    expect(body).not.toContain('encryptedKey');
    const password = request.profile === 'quick';
    expect(Boolean(wrappedPrivateKey)).toBe(password);
    expect(registerWithWebAuthn).toHaveBeenCalledTimes(password ? 0 : 1);
    const af = password
      ? await computeSoftkeyPublicKeyFingerprint(posted.softkeyPubJwk)
      : VALID_SENDER_AUTH_FPR;
    expect(shareUrlWithFragment).toBe(`${links.shareUrl}#k=${lockSecretB64u}&af=${af}`);
  });
  it.each([
    { ...begin, cryptoSuite: undefined },
    {
      ...begin,
      creationOptions: {
        ...creationOptions,
        publicKey: { ...creationOptions, pubKeyCredParams: [], challenge: 'YQ' },
      },
    },
    { ...begin, uuid: 'b'.repeat(21) },
    {
      ...begin,
      creationOptions: { ...creationOptions, rp: { ...creationOptions.rp, id: 'other.invalid' } },
    },
    {
      ...begin,
      creationOptions: { ...creationOptions, user: { ...creationOptions.user, id: 'YQ' } },
    },
    { ...begin, creationOptions: { ...creationOptions, challenge: 'bad' } },
  ])('stops before registration on invalid begin %#', async (invalid) => {
    const { deps, fetchImpl } = setup(policy, invalid);
    expect(await executePq1Create(deps, input)).toMatchObject({
      ok: false,
      error: {
        stage: 'create.begin',
        code: invalid.cryptoSuite ? 'INTEGRITY_MISMATCH' : 'CRYPTO_SUITE_MISMATCH',
      },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(registerWithWebAuthn).not.toHaveBeenCalled();
  });
  it('never appends secrets to substituted links', async () => {
    const { deps } = setup(policy, begin, { ...links, manageUrl: `${links.manageUrl}?x` });
    expect(await executePq1Create(deps, quick)).toMatchObject({
      ok: false,
      error: { stage: 'create.links' },
    });
  });
  it('refuses unsupported creation and never retries another profile or suite', async () => {
    const { deps, fetchImpl } = setup({ ...policy, createPolicy: 'rsa-only' }, null);
    vi.mocked(supportsNativeXWing).mockResolvedValueOnce(false);
    for (const code of [
      'KEM_UNAVAILABLE',
      'CRYPTO_CREATE_FORBIDDEN',
      'CRYPTO_POLICY_UNAVAILABLE',
    ]) {
      expect(await executePq1Create(deps, input)).toMatchObject({ ok: false, error: { code } });
    }
    expect(await executePq1Create(deps, { ...quick, profile: 'secure' })).toMatchObject({
      ok: false,
      error: { code: 'PROFILE_BLOCKED' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(registerWithWebAuthn).not.toHaveBeenCalled();
  });
  it('rejects a marked PQ1 request at every legacy entry point', async () => {
    const { fetchImpl } = setup();
    const legacy = createCryptoOrchestrator({ apiClient: createApiClient({ fetchImpl }) });
    const request = {
      ...input,
      passphrase: 'test passphrase',
      plaintext: 'abc',
      lockSecretB64u: 'foo',
    };
    for (const operation of Object.values(legacy)) {
      expect(await operation(request)).toMatchObject({
        ok: false,
        error: { code: 'CRYPTO_SUITE_MISMATCH' },
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
