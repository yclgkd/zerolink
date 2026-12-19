import { describe, expect, it } from 'vitest';
import { CRYPTO_SUITE } from '../constants.ts';
import {
  activeExpiry,
  canCreateChannel,
  cryptoPolicyAt,
  DeploymentPolicySchema,
  RSA_TRANSITION_MS,
} from '../crypto-policy.ts';

const { RSA, PQ1 } = CRYPTO_SUITE;
const t0 = Date.parse('2031-01-01T12:00:00.123Z');
const cutoff = t0 + 7 * 86400000;
const iso = (time: number) => new Date(time).toISOString();
const config = {
  deployment: 'official',
  activatedAt: iso(t0),
  CRYPTO_CREATE_POLICY: 'pq-only',
  RSA_SUNSET_AT: iso(cutoff),
};
const official = DeploymentPolicySchema.parse(config);
const delivery = (expireAt: number | null) => ({
  createdAt: t0 - 1,
  ttl: 3600000 as const,
  expireAt,
});

describe('v0.9 deployment policy', () => {
  it.each([-1, 0, 1])('checks the creation commit at T0 %+i ms', (delta) => {
    expect(canCreateChannel(official, RSA, t0 + delta)).toBe(delta < 0);
    expect(canCreateChannel(official, PQ1, t0 + delta)).toBe(delta >= 0);
    expect(activeExpiry(official, RSA, t0 + delta, cutoff + 1)).toBe(cutoff);
  });
  it('exposes the same absolute deadline after a restart', () => {
    expect(RSA_TRANSITION_MS).toBe(604800000);
    expect(cryptoPolicyAt(DeploymentPolicySchema.parse(config), cutoff + 1)).toEqual({
      ok: true,
      serverTime: cutoff + 1,
      createPolicy: 'pq-only',
      rsaSunsetAt: cutoff,
    });
  });
  it.each([-1, 0, 1])('checks access and stale grants at D %+i ms', (delta) => {
    const now = cutoff + delta;
    for (const update of [cutoff, cutoff + 86400000]) {
      expect(activeExpiry(official, RSA, now, cutoff + 100, delivery(update))).toBe(
        delta < 0 ? cutoff : null
      );
    }
    expect(activeExpiry(official, PQ1, now, cutoff + 100)).toBe(cutoff + 100);
  });
  it('never revives an expired channel or extends an earlier expiry without an update', () => {
    for (const expiresAt of [cutoff - 1, cutoff, cutoff + 1]) {
      expect(activeExpiry(official, RSA, t0, expiresAt)).toBe(Math.min(expiresAt, cutoff));
    }
    expect(activeExpiry(official, RSA, t0, t0, delivery(cutoff + 1))).toBeNull();
    expect(activeExpiry(official, PQ1, t0, t0 - 1, delivery(cutoff + 1))).toBeNull();
    expect(activeExpiry(official, RSA, t0, cutoff + 1, delivery(t0 + 1))).toBe(t0 + 1);
  });
  it('resets a previously extended delivery to the original TTL on explicit null', () => {
    const signed = delivery(null);
    for (const suite of [RSA, PQ1]) {
      expect(activeExpiry(official, suite, t0, cutoff + 100, signed)).toBe(
        signed.createdAt + signed.ttl
      );
      expect(activeExpiry(official, suite, t0 + signed.ttl, cutoff + 100, signed)).toBeNull();
      expect(activeExpiry(official, suite, t0, cutoff + 100, delivery(cutoff + 500))).toBe(
        suite === RSA ? cutoff : cutoff + 500
      );
    }
    expect(signed.expireAt).toBeNull();
  });
  it.each([
    undefined,
    'dual',
    'pq-only',
    'rsa-only',
  ])('isolates self-host creation policy %s from official cutoff', (policy) => {
    const parsed = DeploymentPolicySchema.parse({
      deployment: 'selfhost',
      CRYPTO_CREATE_POLICY: policy,
    });
    expect(canCreateChannel(parsed, RSA, cutoff)).toBe(policy !== 'pq-only');
    expect(canCreateChannel(parsed, PQ1, cutoff)).toBe(policy !== 'rsa-only');
    expect(cryptoPolicyAt(parsed, cutoff).rsaSunsetAt).toBeNull();
    for (const suite of [RSA, PQ1])
      expect(activeExpiry(parsed, suite, cutoff, cutoff + 1)).toBe(cutoff + 1);
  });
  it('permits an independent self-host cutoff only with pq-only', () => {
    const policy = DeploymentPolicySchema.parse({
      deployment: 'selfhost',
      CRYPTO_CREATE_POLICY: 'pq-only',
      RSA_SUNSET_AT: '2032-01-01T00:00:00Z',
    });
    const deadline = Date.parse('2032-01-01T00:00:00Z');
    expect(activeExpiry(policy, RSA, cutoff, deadline + 1)).toBe(deadline);
    expect(activeExpiry(policy, RSA, deadline, deadline + 1)).toBeNull();
    expect(activeExpiry(policy, PQ1, deadline, deadline + 1)).toBe(deadline + 1);
  });
  it.each([
    {},
    { deployment: 'official' },
    { ...config, CRYPTO_CREATE_POLICY: 'dual' },
    { ...config, CRYPTO_CREATE_POLICY: undefined },
    { ...config, RSA_SUNSET_AT: undefined },
    { ...config, RSA_SUNSET_AT: iso(cutoff + 1) },
    { deployment: 'selfhost', CRYPTO_CREATE_POLICY: 'unknown' },
    { deployment: 'selfhost', RSA_SUNSET_AT: iso(cutoff) },
    { deployment: 'selfhost', CRYPTO_CREATE_POLICY: 'rsa-only', RSA_SUNSET_AT: iso(cutoff) },
    ...['', '2031-02-29T00:00:00Z', '2031-01-01T00:00:00+08:00', '2031-01-01'].map(
      (RSA_SUNSET_AT) => ({
        deployment: 'selfhost',
        CRYPTO_CREATE_POLICY: 'pq-only',
        RSA_SUNSET_AT,
      })
    ),
  ])('rejects invalid or contradictory configuration %#', (input) => {
    expect(DeploymentPolicySchema.safeParse(input).success).toBe(false);
  });
});
