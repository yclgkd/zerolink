import {
  CHALLENGE_TTL_MS,
  CRYPTO_SUITE,
  decodeBase64Url,
  encodeBase64Url,
  NONCE_BYTES,
  TIMESTAMP_SKEW_MS,
  verifySoftkeyDeliveryProof,
} from '@zerolink/shared';
import {
  Pq1CompoundCommitSchema,
  Pq1DeleteIntentSchema,
  Pq1UpdateIntentSchema,
} from '@zerolink/shared/pq1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { createPq1ApiClient } from '../api/pq1-client';
import {
  beginPq1Management,
  commitPq1Intent,
  executePq1Delete,
  type Pq1ManageInput,
  type Pq1ManagementDeps,
} from '../crypto/orchestrator-pq1-management';
import {
  exportSoftkeyPublicJwk,
  generateSoftkeyPair,
  wrapSoftkeyPrivateKey,
} from '../crypto/softkey';
import { assertWithWebAuthn } from '../crypto/webauthn';
import { FAST_TEST_ARGON2ID_KDF_PARAMS } from './helpers/crypto-test-params';

vi.mock('../crypto/webauthn', () => ({ assertWithWebAuthn: vi.fn() }));

const { deletion, text, file } = vectors;
const { uuid, timestamp } = deletion.intent;
const cryptoSuite = CRYPTO_SUITE.PQ1;
const challenge = {
  id: deletion.challengeId,
  seed: deletion.challengeSeed,
  expiresAt: timestamp + CHALLENGE_TTL_MS,
};
const id = encodeBase64Url(new Uint8Array([1, 2, 3]));
const credential = { type: 'public-key', id } as const;
const assertion = {
  ...credential,
  rawId: id,
  response: { clientDataJSON: id, authenticatorData: id, signature: id },
};
const passkey = {
  ok: true,
  cryptoSuite,
  challenge,
  currentVersion: deletion.intent.version,
  securityProfile: 'secure',
  adminMode: 'webauthn',
  allowCredentials: [credential],
};
const password = {
  ok: true,
  cryptoSuite,
  challenge,
  currentVersion: deletion.intent.version,
  securityProfile: 'quick',
  adminMode: 'password',
};
const input: Pq1ManageInput = { uuid, cryptoSuite, profile: 'secure' };
const kdfParams = FAST_TEST_ARGON2ID_KDF_PARAMS;

function setup(response: unknown = passkey, commit = Response.json({ ok: true, cryptoSuite })) {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(response))
    .mockResolvedValueOnce(commit);
  const deps = {
    client: createPq1ApiClient({ fetchImpl: send }),
    now: () => timestamp,
    randomBytes: vi.fn((_length: number) => decodeBase64Url(deletion.intent.nonce)),
    kdfParams,
  } satisfies Pq1ManagementDeps;
  return { deps, send };
}

async function begin(deps: Pq1ManagementDeps, channel = input) {
  const result = await beginPq1Management(deps, channel);
  if (!result.ok) throw new Error(result.error.code);
  return result.data;
}

async function passwordInput() {
  const { privateKey, publicKey } = await generateSoftkeyPair();
  const passphrase = 'Example-test-only';
  const wrappedPrivateKey = await wrapSoftkeyPrivateKey(privateKey, passphrase, kdfParams);
  return {
    channel: {
      ...input,
      profile: 'quick',
      softkeyPassphrase: ` ${passphrase} `,
      wrappedPrivateKey,
    } satisfies Pq1ManageInput,
    softkeyPubJwk: await exportSoftkeyPublicJwk(publicKey),
  };
}

async function submit(
  vector: typeof deletion | typeof text | typeof file,
  mode: typeof passkey | typeof password,
  channel: Pq1ManageInput
) {
  const receiver =
    'receiverPubRaw' in vector
      ? { receiverPubRaw: vector.receiverPubRaw, receiverPubFpr: vector.intent.receiverPubFpr }
      : {};
  const { deps, send } = setup({ ...mode, ...receiver, currentVersion: vector.intent.version });
  const result =
    vector.intent.op === 'delete'
      ? await executePq1Delete(deps, channel)
      : await commitPq1Intent(
          deps,
          channel,
          await begin(deps, channel),
          Pq1UpdateIntentSchema.parse(vector.intent)
        );
  expect(result).toMatchObject({
    ok: true,
    data: { intentHash: vector.intentHash, expectedChallenge: vector.challenge },
  });
  return { send };
}

beforeEach(() => {
  vi.mocked(assertWithWebAuthn).mockReset().mockResolvedValue({ ok: true, data: assertion });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('pq1 management authorization', () => {
  it.each([deletion, text, file])('binds the WebAuthn challenge to $intentHash', async (vector) => {
    const { intent, intentHash, challenge: expectedChallenge } = vector;
    const channel = { ...input, uuid: intent.uuid };
    const { send } = await submit(vector, passkey, channel);
    expect(assertWithWebAuthn).toHaveBeenCalledExactlyOnceWith({
      profile: channel.profile,
      requestOptions: {
        publicKey: { challenge: expectedChallenge, allowCredentials: [credential] },
      },
    });
    const path = intent.op === 'delete' ? 'delete_commit' : 'manage/compound_commit';
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      `/api/manage/compound_begin/${intent.uuid}`,
      `/api/${path}/${intent.uuid}`,
    ]);
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({
      cryptoSuite,
      uuid: intent.uuid,
    });
    expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toEqual({
      cryptoSuite,
      uuid: intent.uuid,
      intent,
      intentHash,
      assertion,
    });
  });

  it.each([
    deletion,
    text,
    file,
  ])('signs $intentHash with the wrapped password key', async (vector) => {
    const { channel, softkeyPubJwk } = await passwordInput();
    const { send } = await submit(vector, password, { ...channel, uuid: vector.intent.uuid });
    const payload = Pq1CompoundCommitSchema.parse(
      JSON.parse(String(send.mock.calls[1]?.[1]?.body))
    );
    if (!('softkeySignature' in payload)) throw new Error('Expected a password signature');
    expect(payload.intent).toEqual(vector.intent);
    expect(
      await verifySoftkeyDeliveryProof({
        softkeyPubJwk,
        signatureHex: payload.softkeySignature,
        expectedChallengeBytes: decodeBase64Url(vector.challenge),
      })
    ).toBe(true);
    expect(assertWithWebAuthn).not.toHaveBeenCalled();
  });

  it('deletes a waiting channel at version zero without a receiver', async () => {
    const { deps } = setup({ ...passkey, currentVersion: 0 });
    expect(await executePq1Delete(deps, input)).toMatchObject({
      ok: true,
      data: { intent: { op: 'delete', uuid, version: 0 } },
    });
  });

  it('allows deletion of a locked channel without importing the receiver key', async () => {
    const { deps } = setup({
      ...passkey,
      receiverPubRaw: text.receiverPubRaw,
      receiverPubFpr: text.intent.receiverPubFpr,
    });
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    expect(await executePq1Delete(deps, input)).toMatchObject({
      ok: true,
      data: { intent: deletion.intent },
    });
    expect(deps.randomBytes).toHaveBeenCalledExactlyOnceWith(NONCE_BYTES);
    expect(importKey).not.toHaveBeenCalled();
  });

  it('requires a valid local channel, suite and profile before begin', async () => {
    const { deps, send } = setup();
    for (const change of [{ uuid: 'x' }, { cryptoSuite: CRYPTO_SUITE.RSA }, { profile: 'other' }]) {
      expect((await executePq1Delete(deps, { ...input, ...change } as Pq1ManageInput)).ok).toBe(
        false
      );
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('blocks invalid begin responses before authorizing', async () => {
    for (const change of [
      { cryptoSuite: undefined },
      { cryptoSuite: CRYPTO_SUITE.RSA },
      { securityProfile: 'quick' },
      { challenge: { ...challenge, expiresAt: timestamp } },
      { allowCredentials: [] },
      { allowCredentials: [credential, credential] },
      { receiverPubRaw: text.receiverPubRaw, receiverPubFpr: file.intent.receiverPubFpr },
    ]) {
      const { deps, send } = setup({ ...passkey, ...change });
      expect((await executePq1Delete(deps, input)).ok).toBe(false);
      expect(send).toHaveBeenCalledOnce();
    }
    expect(assertWithWebAuthn).not.toHaveBeenCalled();
  });

  it('rechecks the path, suite, profile, challenge and signed fields at commit', async () => {
    const { deps, send } = setup();
    const snapshot = await begin(deps);
    expect(snapshot.uuid).toBe(uuid);
    const intent = Pq1DeleteIntentSchema.parse(deletion.intent);
    for (const [channel, data, signed, code] of [
      [{ ...input, uuid: file.intent.uuid }, snapshot, intent, 'INTEGRITY_MISMATCH'],
      [input, { ...snapshot, uuid: file.intent.uuid }, intent, 'INTEGRITY_MISMATCH'],
      [input, snapshot, { ...intent, uuid: file.intent.uuid }, 'INTEGRITY_MISMATCH'],
      [input, { ...snapshot, cryptoSuite: CRYPTO_SUITE.RSA }, intent, 'CRYPTO_SUITE_MISMATCH'],
      [input, snapshot, { ...intent, cryptoSuite: CRYPTO_SUITE.RSA }, 'CRYPTO_SUITE_MISMATCH'],
      [{ ...input, profile: 'quick' }, snapshot, intent, 'PROFILE_BLOCKED'],
      [input, { ...snapshot, currentVersion: intent.version + 1 }, intent, 'VERSION_MISMATCH'],
      [
        input,
        snapshot,
        { ...intent, timestamp: timestamp - TIMESTAMP_SKEW_MS - 1 },
        'TIMESTAMP_OUT_OF_RANGE',
      ],
    ] as const) {
      const result = await commitPq1Intent(
        deps,
        channel,
        data as typeof snapshot,
        signed as typeof intent
      );
      expect(result).toMatchObject({ ok: false, error: { code } });
    }
    deps.now = () => challenge.expiresAt;
    expect(await commitPq1Intent(deps, input, snapshot, intent)).toMatchObject({
      error: { code: 'CHALLENGE_INVALID' },
    });
    expect(assertWithWebAuthn).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it('requires a matching locked receiver before authorizing an update', async () => {
    const { deps, send } = setup({ ...passkey, currentVersion: text.intent.version });
    const snapshot = await begin(deps);
    const intent = Pq1UpdateIntentSchema.parse(text.intent);
    for (const receiver of [
      {},
      { receiverPubRaw: file.receiverPubRaw, receiverPubFpr: intent.receiverPubFpr },
      { receiverPubRaw: file.receiverPubRaw, receiverPubFpr: file.intent.receiverPubFpr },
    ]) {
      const result = await commitPq1Intent(
        deps,
        input,
        { ...snapshot, ...receiver } as typeof snapshot,
        intent
      );
      expect(result.ok).toBe(false);
    }
    expect(assertWithWebAuthn).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it('stops if a passkey prompt outlives the challenge or the channel changes', async () => {
    for (const change of ['expiry', 'channel']) {
      const { deps, send } = setup();
      const channel = { ...input };
      vi.mocked(assertWithWebAuthn).mockImplementationOnce(async () => {
        if (change === 'expiry') deps.now = () => challenge.expiresAt;
        else channel.uuid = file.intent.uuid;
        return { ok: true, data: assertion };
      });
      expect((await executePq1Delete(deps, channel)).ok).toBe(false);
      expect(send).toHaveBeenCalledOnce();
    }
  });

  it('rejects a cancelled or mismatched passkey without fallback', async () => {
    vi.mocked(assertWithWebAuthn)
      .mockResolvedValueOnce({ ok: false, error: { ok: false, code: 'NOT_ALLOWED' } })
      .mockResolvedValueOnce({
        ok: true,
        data: { ...assertion, rawId: encodeBase64Url(new Uint8Array(1)) },
      });
    for (const code of ['WEBAUTHN_ERROR', 'ASSERTION_INVALID']) {
      const { deps, send } = setup();
      expect(await executePq1Delete(deps, input)).toMatchObject({ error: { code } });
      expect(send).toHaveBeenCalledOnce();
    }
  });

  it('requires the password and wrapped key together and never switches modes', async () => {
    const { channel } = await passwordInput();
    for (const [response, candidate] of [
      [password, { ...channel, softkeyPassphrase: '' }],
      [password, { ...channel, softkeyPassphrase: 'wrong-password' }],
      [password, { ...input, profile: 'quick', softkeyPassphrase: channel.softkeyPassphrase }],
      [{ ...password, allowCredentials: [credential] }, channel],
      [passkey, { ...channel, profile: 'secure' }],
    ] as const) {
      const { deps, send } = setup(response);
      expect((await executePq1Delete(deps, candidate)).ok).toBe(false);
      expect(send).toHaveBeenCalledOnce();
    }
    expect(assertWithWebAuthn).not.toHaveBeenCalled();
  });

  it('stops on nonce generation failure before prompting for a passkey', async () => {
    const { deps, send } = setup();
    deps.randomBytes.mockImplementationOnce(() => {
      throw new Error('Unavailable');
    });
    expect(await executePq1Delete(deps, input)).toMatchObject({
      error: { code: 'CRYPTO_ERROR', stage: 'delete.intent' },
    });
    expect(send).toHaveBeenCalledOnce();
    expect(assertWithWebAuthn).not.toHaveBeenCalled();
  });

  it('returns a failed commit without retrying a legacy endpoint', async () => {
    const response = Response.json({ ok: false, code: 'VERSION_MISMATCH' }, { status: 409 });
    const { deps, send } = setup(passkey, response);
    expect(await executePq1Delete(deps, input)).toMatchObject({
      error: { code: 'VERSION_MISMATCH', stage: 'delete.commit' },
    });
    expect(send).toHaveBeenCalledTimes(2);
  });
});
