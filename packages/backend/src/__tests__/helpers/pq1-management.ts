import {
  computeCredentialPublicKeyFingerprint,
  computeIntentHash,
  computeSoftkeyPublicKeyFingerprint,
  decodeBase64Url,
  ECDSAPublicKeyJWKSchema,
  encodeBase64Url,
} from '@zerolink/shared';
import {
  Pq1CompoundBeginResponseSchema,
  pq1ContentContext,
  pq1DeleteChallenge,
  pq1TextAad,
  pq1UpdateChallenge,
} from '@zerolink/shared/pq1';
import { expect, vi } from 'vitest';
import vectors from '../../../../../protocol-fixtures/pq1.json';
import { verifyAttestation } from '../../crypto/attestation.ts';
import { bytesToHex } from '../../crypto/bytes.ts';
import { asBase64Url, RP_ID, RP_ORIGIN } from '../../do/__tests__/helpers/vault-fixtures.ts';
import { channel, prepareLock, receiverPubFpr, uuid } from './pq1-worker.ts';
import { createMockAuthenticator } from './webauthn-fixtures.ts';
import { asCallerHeaders, getCookieHeader } from './worker-protocol-fixtures.ts';

export async function signedChannel(secure: boolean) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const softkeyPubJwk = ECDSAPublicKeyJWKSchema.parse(
    await crypto.subtle.exportKey('jwk', pair.publicKey)
  );
  const authenticator = await createMockAuthenticator(asBase64Url('AQID'));
  if (secure)
    vi.mocked(verifyAttestation).mockResolvedValueOnce({
      verified: true,
      fmt: 'none',
      credentialId: authenticator.credentialId,
      publicKey: authenticator.publicKeyCose,
      aaguid: asBase64Url('AQID'),
      signCount: 1,
    });
  const senderAuthFpr = secure
    ? await computeCredentialPublicKeyFingerprint(authenticator.publicKeyCose)
    : await computeSoftkeyPublicKeyFingerprint(softkeyPubJwk);
  const { h, commit } = await prepareLock(
    secure
      ? {
          adminMode: 'webauthn',
          attestation: {
            id: 'AQID',
            rawId: 'AQID',
            type: 'public-key',
            response: { clientDataJSON: 'AQID', attestationObject: 'AQID' },
          },
        }
      : { adminMode: 'password', softkeyPubJwk },
    secure ? 'secure' : 'quick'
  );
  expect((await commit()).status).toBe(200);

  async function prepare(
    op: 'update' | 'delete',
    fileRef?: unknown,
    bundle = vectors.text.intent.cipherBundle
  ) {
    const response = await h.dispatch(
      `/api/manage/compound_begin/${uuid}`,
      'POST',
      channel,
      asCallerHeaders()
    );
    const {
      challenge,
      currentVersion: version,
      receiverPubRaw,
    } = Pq1CompoundBeginResponseSchema.parse(await response.json());
    expect(receiverPubRaw).toBe(vectors.text.receiverPubRaw);
    const headers = asCallerHeaders(getCookieHeader(response, 'zl-compound-commit'));
    const base = {
      ...channel,
      version,
      timestamp: Date.now(),
      nonce: encodeBase64Url(crypto.getRandomValues(new Uint8Array(24))),
    };
    const aad = encodeBase64Url(
      pq1TextAad(
        await pq1ContentContext({ uuid, version, receiverPubFpr, payloadKind: 'text' }, bundle)
      )
    );
    const payload = fileRef
      ? { payloadKind: 'file', fileRef }
      : { payloadKind: 'text', cipherBundle: { ...bundle, aad } };
    const intent =
      op === 'delete'
        ? { ...base, op }
        : { ...base, op, receiverPubFpr, expireAt: null, ...payload };
    const intentHash = await computeIntentHash(intent);
    const proof =
      op === 'delete'
        ? await pq1DeleteChallenge(uuid, intentHash, challenge.id, challenge.seed)
        : await pq1UpdateChallenge(uuid, intentHash);
    const auth = secure
      ? {
          assertion: await authenticator.signAssertion({
            rpId: RP_ID,
            rpOrigin: RP_ORIGIN,
            challenge: proof,
            signCount: version + 2,
          }),
        }
      : {
          adminMode: 'password',
          softkeySignature: bytesToHex(
            new Uint8Array(
              await crypto.subtle.sign(
                { name: 'ECDSA', hash: 'SHA-256' },
                pair.privateKey,
                Uint8Array.from(decodeBase64Url(proof))
              )
            )
          ),
        };
    const request = { ...channel, intent, intentHash, ...auth };
    const submit = (body: object = request) =>
      h.dispatch(
        `/api/${op === 'delete' ? 'delete_commit' : 'manage/compound_commit'}/${uuid}`,
        'POST',
        body,
        headers
      );
    return { request, submit };
  }
  const fetchPayload = () => h.dispatch(`/api/decrypt_fetch/${uuid}`, 'GET');
  return {
    h,
    prepare,
    fetchPayload,
    pins: { senderAuthFpr, receiverPubFpr, uuid, rpId: RP_ID, rpOrigin: RP_ORIGIN },
  };
}
