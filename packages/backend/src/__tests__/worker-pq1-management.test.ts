import { computeIntentHash } from '@zerolink/shared';
import { Pq1DecryptFetchSchema, verifyPq1DeliveryProof } from '@zerolink/shared/pq1';
import { expect, it, vi } from 'vitest';
import { signedChannel } from './helpers/pq1-management.ts';

vi.mock('../crypto/attestation.ts', () => ({ verifyAttestation: vi.fn() }));

it.each([false, true])('authenticates updates, fetch and delete with secure=%s', async (secure) => {
  const { prepare, fetchPayload, pins } = await signedChannel(secure);
  for (const version of [0, 1]) {
    const { request, submit } = await prepare('update');
    expect(
      (await submit({ ...request, intent: { ...request.intent, cryptoSuite: undefined } })).status
    ).toBe(400);
    expect((await submit({ ...request, intentHash: '0'.repeat(64) })).status).toBe(400);
    expect(
      (await submit({ ...request, intent: { ...request.intent, receiverPubFpr: '0'.repeat(64) } }))
        .status
    ).toBe(403);
    if ('cipherBundle' in request.intent && request.intent.cipherBundle) {
      const corrupted = {
        ...request.intent,
        cipherBundle: { ...request.intent.cipherBundle, aad: 'AQID' },
      };
      expect(
        (
          await submit({
            ...request,
            intent: corrupted,
            intentHash: await computeIntentHash(corrupted),
          })
        ).status
      ).toBe(400);
    }
    const changed = { ...request.intent, timestamp: request.intent.timestamp + 1 };
    expect(
      (await submit({ ...request, intent: changed, intentHash: await computeIntentHash(changed) }))
        .status
    ).toBe(403);
    expect((await submit()).status).toBe(200);
    expect((await submit()).status).toBe(409);
    const payload = Pq1DecryptFetchSchema.parse(await (await fetchPayload()).json());
    expect(payload.cipherVersion).toBe(version);
    expect(await verifyPq1DeliveryProof(payload, pins)).toBe(true);
    expect(await verifyPq1DeliveryProof(payload, { ...pins, senderAuthFpr: '0'.repeat(64) })).toBe(
      false
    );
  }
  const deletion = await prepare('delete');
  expect((await deletion.submit()).status).toBe(200);
  expect((await fetchPayload()).status).toBe(404);
});
