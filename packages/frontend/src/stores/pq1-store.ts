import type { CRYPTO_SUITE } from '@zerolink/shared';
import { Pq1BeginSchema, Pq1DigestSchema } from '@zerolink/shared/pq1';
import { create } from 'zustand';
import {
  type AsyncRequestState,
  createErrorState,
  createIdleRequestState,
  createLoadingState,
  createSuccessState,
} from './request-state';

export type Pq1Operation = 'create' | 'lock' | 'resume' | 'deliver' | 'delete' | 'decrypt';
type Channel = { uuid: string; cryptoSuite: typeof CRYPTO_SUITE.PQ1 };
type Request = AsyncRequestState<Pq1Operation>;

interface Pq1State {
  uuid: string | null;
  request: Request;
  verifiedFingerprint: string | null;
  confirmReceiver: (receiver: Channel & { receiverPubFpr: string }) => boolean;
  reset: () => void;
}

const empty = () => ({
  uuid: null,
  request: createIdleRequestState<Pq1Operation>(),
  verifiedFingerprint: null,
});

// Only workflow status and the confirmed safety-code pin belong in this store.
// Passphrases, fragments, wrapped keys and plaintext stay with the caller.
export const usePq1Store = create<Pq1State>((set, get) => ({
  ...empty(),
  reset: () => set(empty()),
  confirmReceiver: ({ uuid, cryptoSuite, receiverPubFpr }) => {
    if (get().request.status === 'loading') return false;
    if (
      !Pq1BeginSchema.safeParse({ uuid, cryptoSuite }).success ||
      !Pq1DigestSchema.safeParse(receiverPubFpr).success
    ) {
      set(empty());
      return false;
    }
    set({ ...empty(), uuid, verifiedFingerprint: receiverPubFpr });
    return true;
  },
}));

export function startPq1Request(uuid: string, operation: Pq1Operation) {
  const previous = usePq1Store.getState();
  if (previous.uuid === uuid && previous.request.status === 'loading') return null;
  const request = createLoadingState<Pq1Operation>();
  const verifiedFingerprint =
    previous.uuid === uuid && operation === 'deliver' ? previous.verifiedFingerprint : null;
  usePq1Store.setState({ uuid, request, verifiedFingerprint });
  const active = () => usePq1Store.getState().request === request;
  return {
    verifiedFingerprint,
    active,
    finish(error?: string) {
      if (!active()) return;
      usePq1Store.setState({
        request: error ? createErrorState<Pq1Operation>(error) : createSuccessState(operation),
        verifiedFingerprint: error ? null : verifiedFingerprint,
      });
    },
  };
}
