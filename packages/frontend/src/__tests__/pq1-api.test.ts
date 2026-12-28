import { CHANNEL_TTL_MS, CRYPTO_SUITE } from '@zerolink/shared';
import { describe, expect, it, vi } from 'vitest';
import { createApiClient, createPq1ApiClient } from '../api';

const uuid = 'a'.repeat(21);
const cryptoSuite = CRYPTO_SUITE.PQ1;
const begin = {
  uuid,
  cryptoSuite,
  securityProfile: 'quick',
  timestamp: 1700000000000,
  ttl: CHANNEL_TTL_MS.ONE_HOUR,
} as const;
const state = {
  ok: true,
  cryptoSuite,
  securityProfile: 'quick',
  adminMode: 'password',
  version: 0,
  state: 'waiting',
};
function clients(raw: string, status = 200) {
  const fetchImpl = vi.fn(async () => new Response(raw, { status }));
  const options = { basePath: '/api/', fetchImpl };
  return { fetchImpl, pq: createPq1ApiClient(options), legacy: createApiClient(options) };
}

describe('suite-bound requests', () => {
  it('reads policy without caching or guessing on a missing create route', async () => {
    const policy = { ok: true, createPolicy: 'dual', serverTime: 123, rsaSunsetAt: null };
    const { pq, fetchImpl } = clients(JSON.stringify(policy));
    expect(await pq.cryptoPolicy()).toMatchObject({ ok: true, data: policy });
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/crypto_policy',
      expect.objectContaining({ cache: 'no-store', redirect: 'error' })
    );
    fetchImpl.mockResolvedValueOnce(
      new Response('{"ok":false,"code":"NOT_FOUND"}', { status: 404 })
    );
    expect(await pq.createBegin(begin)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(fetchImpl).toHaveBeenLastCalledWith(
      `/api/pq1/create_begin/${uuid}`,
      expect.objectContaining({ method: 'POST' })
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('preserves self-hosted business errors without forwarding diagnostics', async () => {
    const { pq, legacy } = clients(
      JSON.stringify({ ok: false, code: 'CRYPTO_SUITE_MISMATCH', message: 'unexpected suite' }),
      409
    );
    for (const result of [
      await pq.compoundBegin({ uuid, cryptoSuite }),
      await legacy.publicStatus(uuid),
      await pq.fileDownloadChunk('/chunk'),
    ]) {
      expect(result).toEqual({
        ok: false,
        error: { ok: false, code: 'CRYPTO_SUITE_MISMATCH', status: 409 },
      });
    }
  });
  it('validates the selected channel before legacy stripping', async () => {
    const { pq, legacy, fetchImpl } = clients(JSON.stringify(state));
    expect(await legacy.createBegin(begin)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_REQUEST' },
    });
    expect((await pq.publicStatus('../bad')).ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await legacy.publicStatus(uuid)).ok).toBe(false);
    expect(await pq.publicStatus(uuid)).toMatchObject({ ok: true, data: state });
  });
  it.each([
    JSON.stringify({ ...state, cryptoSuite: undefined }),
    JSON.stringify({ ...state, receiverPubJwk: {} }),
    JSON.stringify(state).replace('{', '{"version":1,'),
    JSON.stringify(state).replace(':0', ':0.0'),
  ])('rejects a mixed or ambiguous payload %#', async (raw) => {
    const { pq } = clients(raw);
    expect((await pq.publicStatus(uuid)).ok).toBe(false);
    expect(await (await pq.lockTransport.publicStatus(uuid)).text()).toBe(raw);
  });
  it('bounds lock and chunk streams even without content length', async () => {
    const { pq, fetchImpl } = clients('x'.repeat(65537));
    await expect(
      pq.lockTransport.lockBegin({ uuid, cryptoSuite } as Parameters<
        typeof pq.lockTransport.lockBegin
      >[0])
    ).rejects.toThrow();
    expect(await pq.fileDownloadChunk('/chunk', 65536)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_RESPONSE' },
    });
    fetchImpl.mockResolvedValueOnce(new Response('x', { headers: { 'Content-Length': '1025' } }));
    expect((await pq.fileDownloadChunk('/chunk', 1024)).ok).toBe(false);
    expect((await pq.fileDownloadChunk('/chunk', 65537)).ok).toBe(true);
  });
});
