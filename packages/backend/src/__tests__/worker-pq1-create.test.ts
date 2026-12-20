import { CHANNEL_TTL_MS, CRYPTO_SUITE } from '@zerolink/shared';
import {
  ActiveChannelSchema,
  Pq1CreateBeginResponseSchema,
  Pq1CreateFinishResponseSchema,
  Pq1PublicStatusSchema,
} from '@zerolink/shared/pq1';
import { expect, it } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { CHANNEL_RECORD_KEY, CREATION_CHALLENGE_KEY } from '../do/SecretVault.ts';
import { dispatch as raw } from './helpers/worker-fixtures.ts';
import { createWorkerProtocolHarness } from './helpers/worker-protocol-fixtures.ts';

const { uuid, lockKey } = vectors.text.lock;
const cryptoSuite = CRYPTO_SUITE.PQ1;
const begin = {
  uuid,
  cryptoSuite,
  securityProfile: 'quick',
  ttl: CHANNEL_TTL_MS.ONE_DAY,
  timestamp: Date.now(),
};
const finish = {
  uuid,
  cryptoSuite,
  adminMode: 'password',
  timestamp: Date.now(),
  softkeyPubJwk: vectors.softkeyPubJwk,
  lockKeyB64u: lockKey,
};
const path = `/api/pq1/create_begin/${uuid}`;
const complete = `/api/create_finish/${uuid}`;

it('pins the suite through finish and keeps placeholders private', async () => {
  const { dispatch, getVault, env } = createWorkerProtocolHarness();
  const response = await dispatch(path, 'POST', begin);
  const created = Pq1CreateBeginResponseSchema.parse(await response.json());
  expect(created).toMatchObject({ uuid, cryptoSuite });
  const { snapshot } = getVault(uuid);
  const challenge = snapshot.get(CREATION_CHALLENGE_KEY);
  expect(challenge).toBeTruthy();
  expect((await dispatch(`/api/public/${uuid}`, 'GET')).status).toBe(404);
  expect((await dispatch(complete, 'POST', { ...finish, cryptoSuite: undefined })).status).toBe(
    409
  );
  expect(snapshot.get(CREATION_CHALLENGE_KEY)).toBe(challenge);
  const links = Pq1CreateFinishResponseSchema.parse(
    await (await dispatch(complete, 'POST', finish)).json()
  );
  expect(links).toMatchObject({
    uuid,
    shareUrl: `${env.RP_ORIGIN}/s/pq1/${uuid}`,
    manageUrl: `${env.RP_ORIGIN}/m/pq1/${uuid}`,
  });
  expect(ActiveChannelSchema.parse(snapshot.get(CHANNEL_RECORD_KEY)).cryptoSuite).toBe(cryptoSuite);
  expect(
    Pq1PublicStatusSchema.parse(await (await dispatch(`/api/public/${uuid}`, 'GET')).json()).version
  ).toBe(0);
  expect((await dispatch(`/api/lock_begin/${uuid}`, 'POST', { uuid })).status).toBe(409);
  expect((await dispatch(`/api/manage/compound_begin/${uuid}`, 'POST', { uuid })).status).toBe(409);
  const record = ActiveChannelSchema.parse(snapshot.get(CHANNEL_RECORD_KEY));
  for (const corrupt of [
    { ...record, cryptoSuite: null },
    { ...record, cryptoSuite: 'unknown' },
    {
      ...record,
      cryptoSuite: undefined,
      receiver: { receiverPubRaw: vectors.text.receiverPubRaw },
    },
  ]) {
    snapshot.set(CHANNEL_RECORD_KEY, corrupt);
    expect((await dispatch(`/api/public/${uuid}`, 'GET')).status).toBe(409);
  }
});

it('checks the original JSON and the route before issuing challenges', async () => {
  const { env, dispatch, getVault } = createWorkerProtocolHarness();
  for (const body of [
    { ...begin, cryptoSuite: null },
    { ...begin, cryptoSuite: undefined },
    { ...begin, receiverPubJwk: {} },
    { ...begin, extra: true },
  ]) {
    expect((await dispatch(path, 'POST', body)).status).toBe(400);
  }
  const duplicate = JSON.stringify(begin).replace('{', '{"\\u0075uid":"ignored",');
  expect((await raw(env, path, 'POST', duplicate, true)).status).toBe(400);
  expect((await dispatch(`/api/create_begin/${uuid}`, 'POST', begin)).status).toBe(409);
  expect(getVault(uuid).snapshot.size).toBe(0);
});

it('checks pq1 creation policy at both boundaries', async () => {
  const { dispatch, getVault } = createWorkerProtocolHarness({ CRYPTO_CREATE_POLICY: 'rsa-only' });
  expect((await dispatch(path, 'POST', begin)).status).toBe(403);
  const h = createWorkerProtocolHarness();
  expect((await h.dispatch(path, 'POST', begin)).status).toBe(200);
  h.getVault(uuid).vault.env.CRYPTO_CREATE_POLICY = 'rsa-only';
  expect((await h.dispatch(complete, 'POST', finish)).status).toBe(403);
  expect(getVault(uuid).snapshot.size).toBe(0);
});
