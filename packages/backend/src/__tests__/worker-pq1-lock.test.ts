import {
  Pq1CommitResponseSchema,
  Pq1PublicStatusSchema,
  Pq1WsStateChangedSchema,
} from '@zerolink/shared/pq1';
import { expect, it, vi } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { LOCK_CHALLENGE_KEY } from '../do/SecretVault.ts';
import { channel, prepareLock, receiverPubFpr, uuid } from './helpers/pq1-worker.ts';
import { asCallerHeaders } from './helpers/worker-protocol-fixtures.ts';

it('binds the public key and cookie before consuming a lock challenge', async () => {
  const { h, commit, request } = await prepareLock();
  expect((await commit(request, asCallerHeaders())).ok).toBe(false);
  for (const data of [
    { ...request, receiverPubRaw: vectors.file.receiverPubRaw },
    { ...request, lockProof: '0'.repeat(64) },
    { ...request, receiverPubFpr: '0'.repeat(64) },
  ]) {
    expect((await commit(data)).status).toBe(403);
  }
  expect((await commit({ ...request, receiverPubJwk: {} })).status).toBe(400);
  expect(h.getVault(uuid).snapshot.get(LOCK_CHALLENGE_KEY)).not.toHaveProperty('consumedAt');
  expect(Pq1CommitResponseSchema.parse(await (await commit()).json()).ok).toBe(true);
  expect((await commit()).ok).toBe(false);
  const status = Pq1PublicStatusSchema.parse(
    await (await h.dispatch(`/api/public/${uuid}`, 'GET')).json()
  );
  expect(status).toMatchObject({ receiverPubFpr, state: 'locked' });
});

it('validates pq1 subscriptions and broadcasts only after a matching subscribe', async () => {
  const { h, commit } = await prepareLock();
  const { vault, state } = h.getVault(uuid);
  const socket = () => {
    let value: unknown;
    return {
      send: vi.fn(),
      close: vi.fn(),
      serializeAttachment: (v: unknown) => {
        value = v;
      },
      deserializeAttachment: () => value,
    };
  };
  const ready = socket(),
    idle = socket();
  vi.spyOn(state, 'getWebSockets').mockReturnValue([ready, idle] as unknown as WebSocket[]);
  for (const invalid of [
    { type: 'subscribe', uuid },
    { type: 'subscribe', ...channel, uuid: vectors.file.intent.uuid },
  ]) {
    const wrong = socket();
    await vault.webSocketMessage(wrong as unknown as WebSocket, JSON.stringify(invalid));
    expect(wrong.close).toHaveBeenCalled();
    expect(wrong.send).not.toHaveBeenCalled();
  }
  await vault.webSocketMessage(
    ready as unknown as WebSocket,
    JSON.stringify({ type: 'subscribe', ...channel })
  );
  expect((await commit()).ok).toBe(true);
  expect(idle.send).not.toHaveBeenCalled();
  expect(
    ready.send.mock.calls.map(([raw]) => Pq1WsStateChangedSchema.parse(JSON.parse(raw)).state)
  ).toEqual(['waiting', 'locked']);
});
