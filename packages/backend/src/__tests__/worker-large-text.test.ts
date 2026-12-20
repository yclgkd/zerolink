import { AES_GCM, MAX_PLAINTEXT_BYTES } from '@zerolink/shared';
import { Pq1DecryptFetchSchema, verifyPq1DeliveryProof } from '@zerolink/shared/pq1';
import { expect, it } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { encodeBase64Url, sha256Hex } from '../crypto/bytes.ts';
import {
  asBase64Url,
  asHex,
  asUnixMs,
  createChannelRecord,
  createCipherBundle,
  createMockState,
  env,
} from '../do/__tests__/helpers/vault-fixtures.ts';
import { SecretVault, TERMINAL_TOMBSTONE_KEY } from '../do/SecretVault.ts';
import { signedChannel } from './helpers/pq1-management.ts';
import { uuid } from './helpers/pq1-worker.ts';

it('round trips a signed maximum-size text across restart and drops overflow on replacement', async () => {
  const { h, prepare, fetchPayload, pins } = await signedChannel(false);
  const instance = h.getVault(uuid);
  const { snapshot, state } = instance;
  const padBlock = AES_GCM.PAD_BLOCK_STRICT;
  const bytes = new Uint8Array(MAX_PLAINTEXT_BYTES + padBlock + AES_GCM.TAG_LENGTH_BITS / 8);
  bytes[bytes.length - 1] = 1;
  const ciphertext = encodeBase64Url(bytes);
  const update = await prepare('update', undefined, {
    ...vectors.text.intent.cipherBundle,
    padBlock,
    ciphertext,
    ciphertextHash: await sha256Hex([bytes]),
  });
  expect((await update.submit()).status).toBe(200);
  for (const value of snapshot.values()) {
    expect(JSON.stringify(value).length).toBeLessThan(2 * 1024 * 1024);
  }
  instance.vault = new SecretVault(state, instance.vault.env);
  const payload = Pq1DecryptFetchSchema.parse(await (await fetchPayload()).json());
  expect('cipherBundle' in payload && payload.cipherBundle?.ciphertext === ciphertext).toBe(true);
  expect(await verifyPq1DeliveryProof(payload, pins)).toBe(true);
  expect((await (await prepare('update')).submit()).status).toBe(200);
  expect([...snapshot.values()].some((v) => JSON.stringify(v).length > 64 * 1024)).toBe(false);
});

it('fails closed on missing overflow and purges all remaining parts on expiry', async () => {
  const { state, snapshot } = createMockState();
  const vault = new SecretVault(state, env);
  const record = createChannelRecord('delivered');
  const ciphertext = asBase64Url('A'.repeat(3 * 1024 * 1024));
  await vault.initialize({
    ...record,
    createdAt: asUnixMs(Date.now()),
    expiresAt: asUnixMs(Date.now() + 60_000),
    cipherBundle: createCipherBundle(record.uuid, 0, asHex('a'.repeat(64)), { ciphertext }),
  });
  expect((await vault.getRecord()).cipherBundle?.ciphertext === ciphertext).toBe(true);
  const part = [...snapshot].find(([, value]) => typeof value === 'string' && value.length > 1024);
  expect(part).toBeDefined();
  if (part) snapshot.delete(part[0]);
  await expect(vault.getRecord()).rejects.toMatchObject({ code: 'CIPHER_BUNDLE_INVALID' });
  await vault.alarm(Date.now() + 61_000);
  expect([...snapshot.keys()]).toEqual([TERMINAL_TOMBSTONE_KEY]);
});
