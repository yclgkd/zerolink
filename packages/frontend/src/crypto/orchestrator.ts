import { CRYPTO_SUITE } from '@zerolink/shared';
import { apiClient as defaultApiClient } from '../api/client';
import { useCreateStore, useDecryptStore, useDeliverStore, useLockStore } from '../stores';
import { executeCreateChannel } from './orchestrator-create';
import { executeDecryptDelivered } from './orchestrator-decrypt';
import { executeDeleteChannel } from './orchestrator-delete';
import { executeDeliverSecret } from './orchestrator-deliver';
import { executeLockChannel } from './orchestrator-lock';
import type { CryptoOrchestratorResult, ResolvedDeps } from './orchestrator-types';
import { toError } from './orchestrator-utils';
import { createIndexedDbReceiverKeyStorage } from './storage';

// Re-export the full public surface so existing imports from './orchestrator' continue to work.
export type {
  CreateChannelInput,
  CreateChannelOutput,
  CryptoOrchestrator,
  CryptoOrchestratorDeps,
  CryptoOrchestratorError,
  CryptoOrchestratorErrorCode,
  CryptoOrchestratorResult,
  DecryptDeliveredInput,
  DecryptDeliveredOutput,
  DeleteChannelInput,
  DeleteChannelOutput,
  DeliverSecretInput,
  DeliverSecretOutput,
  LockChannelInput,
  LockChannelOutput,
} from './orchestrator-types';

// Structural typing permits a PQ1 input to be passed to a legacy method.
// Reject it before destructuring can silently remove the suite.
function legacy<I extends object, T>(execute: (input: I) => Promise<CryptoOrchestratorResult<T>>) {
  return (input: I) =>
    'cryptoSuite' in input && input.cryptoSuite !== CRYPTO_SUITE.RSA
      ? Promise.resolve(toError('CRYPTO_SUITE_MISMATCH', 'legacy.validate'))
      : execute(input);
}

/**
 * Creates and configures the main cryptographic orchestrator instance.
 */
export function createCryptoOrchestrator(
  deps: import('./orchestrator-types').CryptoOrchestratorDeps = {}
): import('./orchestrator-types').CryptoOrchestrator {
  const resolved: ResolvedDeps = {
    client: deps.apiClient ?? defaultApiClient,
    receiverKeyStorage: deps.receiverKeyStorage ?? createIndexedDbReceiverKeyStorage(),
    createStore: deps.createStore ?? useCreateStore,
    lockStore: deps.lockStore ?? useLockStore,
    deliverStore: deps.deliverStore ?? useDeliverStore,
    decryptStore: deps.decryptStore ?? useDecryptStore,
    now: deps.now ?? (() => Date.now()),
    randomBytes:
      deps.randomBytes ?? ((length: number) => crypto.getRandomValues(new Uint8Array(length))),
    kdfParams: deps.kdfParams,
  };

  let createChannelQueue = Promise.resolve();

  return {
    createChannel: legacy((input) => {
      const next = createChannelQueue.then(() => executeCreateChannel(resolved, input));
      createChannelQueue = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    }),
    lockChannel: legacy((input) => executeLockChannel(resolved, input)),
    deliverSecret: legacy((input) => executeDeliverSecret(resolved, input)),
    deleteChannel: legacy((input) => executeDeleteChannel(resolved, input)),
    decryptDelivered: legacy((input) => executeDecryptDelivered(resolved, input)),
  };
}

/**
 * Default singleton instance of the CryptoOrchestrator.
 */
let defaultCryptoOrchestrator: import('./orchestrator-types').CryptoOrchestrator | null = null;

function getDefaultCryptoOrchestrator(): import('./orchestrator-types').CryptoOrchestrator {
  if (!defaultCryptoOrchestrator) {
    defaultCryptoOrchestrator = createCryptoOrchestrator();
  }
  return defaultCryptoOrchestrator;
}

export const cryptoOrchestrator: import('./orchestrator-types').CryptoOrchestrator = {
  createChannel: (input) => getDefaultCryptoOrchestrator().createChannel(input),
  lockChannel: (input) => getDefaultCryptoOrchestrator().lockChannel(input),
  deliverSecret: (input) => getDefaultCryptoOrchestrator().deliverSecret(input),
  deleteChannel: (input) => getDefaultCryptoOrchestrator().deleteChannel(input),
  decryptDelivered: (input) => getDefaultCryptoOrchestrator().decryptDelivered(input),
};
