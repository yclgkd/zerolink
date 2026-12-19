import { z } from 'zod';
import { CRYPTO_SUITE } from './constants.ts';
import { ChannelTtlMsSchema, UnixMsSchema } from './schemas.ts';
import type { CryptoSuite } from './types.ts';

export const CryptoSuiteSchema = z.enum(CRYPTO_SUITE);
export const CreatePolicySchema = z.enum(['dual', 'pq-only', 'rsa-only']);
export const CRYPTO_POLICY_PATH = '/api/crypto_policy';
export const CRYPTO_ERRORS = {
  CRYPTO_CREATE_FORBIDDEN: 403,
  CRYPTO_SUITE_MISMATCH: 409,
  CRYPTO_POLICY_UNAVAILABLE: 503,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
} as const;

export const CryptoPolicyResponseSchema = z
  .strictObject({
    ok: z.literal(true),
    createPolicy: CreatePolicySchema,
    serverTime: UnixMsSchema,
    rsaSunsetAt: UnixMsSchema.nullable(),
  })
  .refine((p) => p.rsaSunsetAt === null || p.createPolicy === 'pq-only');

const utc = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/)
  .refine((value) => {
    const ms = Date.parse(value);
    return (
      ms >= 0 &&
      new Date(ms).toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'))
    );
  })
  .transform((value) => Date.parse(value));

export const RSA_TRANSITION_MS = 168 * 60 * 60 * 1000;

// The release record supplies the original activation instant, never the process clock.
export const DeploymentPolicySchema = z
  .discriminatedUnion('deployment', [
    z.strictObject({
      deployment: z.literal('official'),
      activatedAt: utc,
      CRYPTO_CREATE_POLICY: z.literal('pq-only'),
      RSA_SUNSET_AT: utc,
    }),
    z.strictObject({
      deployment: z.literal('selfhost'),
      CRYPTO_CREATE_POLICY: CreatePolicySchema.default('dual'),
      RSA_SUNSET_AT: utc.optional(),
    }),
  ])
  .refine((config) =>
    config.deployment === 'official'
      ? config.RSA_SUNSET_AT === config.activatedAt + RSA_TRANSITION_MS
      : config.RSA_SUNSET_AT === undefined || config.CRYPTO_CREATE_POLICY === 'pq-only'
  );

type DeploymentPolicy = z.output<typeof DeploymentPolicySchema>;

export function cryptoPolicyAt(config: DeploymentPolicy, now: number) {
  const beforeCutover = config.deployment === 'official' && now < config.activatedAt;
  return CryptoPolicyResponseSchema.parse({
    ok: true,
    serverTime: now,
    createPolicy: beforeCutover ? 'rsa-only' : config.CRYPTO_CREATE_POLICY,
    rsaSunsetAt: beforeCutover ? null : (config.RSA_SUNSET_AT ?? null),
  });
}

// Re-evaluate at both begin and final commit. Existing channels use activeExpiry only.
export function canCreateChannel(
  config: DeploymentPolicy,
  suite: CryptoSuite,
  now: number
): boolean {
  const { createPolicy } = cryptoPolicyAt(config, now);
  return (
    (suite === CRYPTO_SUITE.RSA && createPolicy !== 'pq-only') ||
    (suite === CRYPTO_SUITE.PQ1 && createPolicy !== 'rsa-only')
  );
}

// An update with an explicit null resets to the original TTL, even if a
// previous signed delivery extended the channel. A read uses its current expiry.
const expiryUpdate = z.strictObject({
  createdAt: UnixMsSchema,
  ttl: ChannelTtlMsSchema,
  expireAt: UnixMsSchema.nullable(),
});

export function activeExpiry(
  config: DeploymentPolicy,
  suite: CryptoSuite,
  now: number,
  expiresAt: number,
  update?: z.input<typeof expiryUpdate>
): number | null {
  UnixMsSchema.parse(now);
  CryptoSuiteSchema.parse(suite);
  const deadline = suite === CRYPTO_SUITE.RSA ? config.RSA_SUNSET_AT : undefined;
  const current = UnixMsSchema.parse(expiresAt);
  if (now >= current || (deadline !== undefined && now >= deadline)) return null;

  let expiry: number = current;
  if (update !== undefined) {
    const { createdAt, ttl, expireAt } = expiryUpdate.parse(update);
    expiry = UnixMsSchema.parse(expireAt ?? createdAt + ttl);
  }
  if (deadline !== undefined) expiry = Math.min(expiry, deadline);
  return now < expiry ? expiry : null;
}
