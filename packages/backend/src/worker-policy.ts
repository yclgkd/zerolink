import type { CryptoSuite } from '@zerolink/shared';
import { canCreateChannel, DeploymentPolicySchema } from '@zerolink/shared/pq1';

export interface PolicyEnv {
  APP_ENV: string;
  CRYPTO_ACTIVATED_AT?: string;
  CRYPTO_CREATE_POLICY?: string;
  RSA_SUNSET_AT?: string;
}

// Only isolated environments may run without the fixed official release record.
export function deploymentPolicy(env: PolicyEnv) {
  const { CRYPTO_ACTIVATED_AT: activatedAt, CRYPTO_CREATE_POLICY, RSA_SUNSET_AT } = env;
  const isolated = ['test', 'development', 'staging'].includes(env.APP_ENV);
  const result = DeploymentPolicySchema.safeParse(
    isolated && activatedAt === undefined
      ? { deployment: 'selfhost', CRYPTO_CREATE_POLICY, RSA_SUNSET_AT }
      : { deployment: 'official', activatedAt, CRYPTO_CREATE_POLICY, RSA_SUNSET_AT }
  );
  return result.success ? result.data : null;
}

export function creationError(env: PolicyEnv, suite: CryptoSuite, now: number) {
  const config = deploymentPolicy(env);
  if (!config) return 'CRYPTO_POLICY_UNAVAILABLE';
  return canCreateChannel(config, suite, now) ? null : 'CRYPTO_CREATE_FORBIDDEN';
}
