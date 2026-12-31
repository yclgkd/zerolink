import { CRYPTO_SUITE } from '@zerolink/shared';
import { wipeBytes } from '@zerolink/shared/crypto/aes';
import { Pq1BeginSchema } from '@zerolink/shared/pq1';
import { type Pq1ApiClient, pq1ApiClient } from '../api/pq1-client';
import { type Pq1Operation, startPq1Request } from '../stores/pq1-store';
import { executePq1Create, type Pq1CreateInput } from './orchestrator-pq1-create';
import { executePq1Decrypt } from './orchestrator-pq1-decrypt';
import { executePq1Deliver, type Pq1DeliverInput } from './orchestrator-pq1-deliver';
import { executePq1Lock, reconcilePq1Lock } from './orchestrator-pq1-lock';
import { executePq1Delete, type Pq1ManageInput } from './orchestrator-pq1-management';
import type {
  CryptoOrchestratorDeps,
  CryptoOrchestratorResult,
  Pq1LockInput,
} from './orchestrator-types';
import { toError } from './orchestrator-utils';
import { createPq1ReceiverKeyStorage, type Pq1ReceiverKeyStorage } from './storage';

type Channel = { uuid: string; cryptoSuite: typeof CRYPTO_SUITE.PQ1 };
type Options = Pick<CryptoOrchestratorDeps, 'now' | 'randomBytes' | 'kdfParams'> & {
  apiClient?: Pq1ApiClient;
  receiverKeyStorage?: Pq1ReceiverKeyStorage;
};

async function run<T>(
  input: Channel,
  operation: Pq1Operation,
  execute: (
    request: NonNullable<ReturnType<typeof startPq1Request>>
  ) => Promise<CryptoOrchestratorResult<T>>,
  discard?: (data: T) => void
): Promise<CryptoOrchestratorResult<T>> {
  const { uuid, cryptoSuite } = input;
  if (cryptoSuite !== CRYPTO_SUITE.PQ1) return toError('CRYPTO_SUITE_MISMATCH', operation);
  if (!Pq1BeginSchema.safeParse({ uuid, cryptoSuite }).success)
    return toError('BAD_REQUEST', operation);
  const request = startPq1Request(uuid, operation);
  if (!request) return toError('REQUEST_IN_PROGRESS', operation);
  try {
    const result = await execute(request);
    if (!request.active()) {
      if (result.ok) discard?.(result.data);
      return toError('REQUEST_SUPERSEDED', operation);
    }
    request.finish(result.ok ? undefined : result.error.code);
    return result;
  } catch {
    if (!request.active()) return toError('REQUEST_SUPERSEDED', operation);
    request.finish('INTERNAL_ERROR');
    return toError('INTERNAL_ERROR', operation);
  }
}

// The link or explicit creation choice selects this client. No failures dispatch to RSA.
export function createPq1Orchestrator(options: Options = {}) {
  const client = options.apiClient ?? pq1ApiClient;
  const deps = {
    client,
    transport: client.lockTransport,
    storage: options.receiverKeyStorage ?? createPq1ReceiverKeyStorage(),
    now: options.now ?? Date.now,
    randomBytes:
      options.randomBytes ?? ((length: number) => crypto.getRandomValues(new Uint8Array(length))),
    kdfParams: options.kdfParams,
  };
  return {
    createChannel: (input: Pq1CreateInput) =>
      run(input, 'create', ({ active }) =>
        executePq1Create({ ...deps, isCurrent: active }, { ...input })
      ),
    lockChannel: (input: Pq1LockInput) =>
      run(input, 'lock', ({ active }) =>
        executePq1Lock({ ...deps, isCurrent: active }, { ...input })
      ),
    resumeLock: (input: Channel) => run(input, 'resume', () => reconcilePq1Lock(deps, input.uuid)),
    deliverSecret: (input: Omit<Pq1DeliverInput, 'expectedReceiverPubFpr'>) =>
      run(input, 'deliver', async ({ verifiedFingerprint: pin, active }) => {
        if (!pin) return toError('MISSING_RECEIVER_IDENTITY', 'deliver.confirm');
        return executePq1Deliver(
          { ...deps, isCurrent: active },
          { ...input, expectedReceiverPubFpr: pin }
        );
      }),
    deleteChannel: (input: Pq1ManageInput) =>
      run(input, 'delete', ({ active }) =>
        executePq1Delete({ ...deps, isCurrent: active }, { ...input })
      ),
    decryptDelivered: (input: Parameters<typeof executePq1Decrypt>[1]) =>
      run(
        input,
        'decrypt',
        () => executePq1Decrypt(deps, { ...input }),
        ({ payload }) => {
          if (payload.kind === 'file') wipeBytes(payload.bytes);
        }
      ),
  };
}

export const pq1Orchestrator = createPq1Orchestrator();
