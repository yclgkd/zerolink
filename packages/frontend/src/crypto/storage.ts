import {
  canonicalJsonStringify,
  type HexString,
  type UUID,
  type WrappedPrivateKey,
} from '@zerolink/shared';
import { LegacyLocalKeySchema, type Pq1LocalKey, Pq1LocalKeySchema } from '@zerolink/shared/pq1';

type Pq1Delivery = NonNullable<Pq1LocalKey['lastAcceptedDelivery']>;

export interface Pq1ReceiverKeyStorage {
  checkWritable(): Promise<void>;
  load(uuid: string): Promise<Pq1LocalKey | null>;
  reserve(record: Pq1LocalKey): Promise<void>;
  confirm(record: Pq1LocalKey): Promise<boolean>;
  discardPending(record: Pq1LocalKey): Promise<boolean>;
  acceptDelivery(expected: Pq1LocalKey, next: Pq1Delivery): Promise<boolean>;
}

export function canAcceptPq1Delivery(
  previous: Pq1Delivery | undefined,
  next: Pick<Pq1Delivery, 'version' | 'deliveryHash'>
): boolean {
  return (
    !previous ||
    next.version > previous.version ||
    (next.version === previous.version && next.deliveryHash === previous.deliveryHash)
  );
}

function keyIdentity({ lastAcceptedDelivery: _, ...key }: Pq1LocalKey) {
  return canonicalJsonStringify(key);
}

export interface LastAcceptedDelivery {
  version: number;
  deliveryHash?: HexString | string | undefined;
  ciphertextHash?: HexString | string | undefined;
  acceptedAt: number;
}

/**
 * Encapsulates the encrypted private key and receiver identity for a specific channel.
 */
export interface ReceiverKeyEnvelope {
  uuid: UUID | string;
  receiverPubFpr: HexString | string;
  senderAuthFpr?: HexString | string | undefined;
  lastAcceptedDelivery?: LastAcceptedDelivery | undefined;
  wrappedPrivateKey: WrappedPrivateKey;
  updatedAt: number;
}

/**
 * Persists receiver keys securely on the local device across browser sessions.
 */
export interface ReceiverKeyStorage {
  save: (envelope: ReceiverKeyEnvelope) => Promise<void>;
  load: (uuid: UUID | string) => Promise<ReceiverKeyEnvelope | null>;
  remove: (uuid: UUID | string) => Promise<void>;
}

/**
 * Options to configure the underlying IndexedDB storage layer.
 */
export interface IndexedDbReceiverKeyStorageOptions {
  dbName?: string;
  storeName?: string;
  version?: number;
}

interface StorageErrorLike extends Error {
  code: 'KEY_STORAGE_ERROR';
}

function keyStorageError(message: string, cause?: unknown): StorageErrorLike {
  const error = new Error(message) as StorageErrorLike;
  error.name = 'KeyStorageError';
  error.code = 'KEY_STORAGE_ERROR';
  if (cause !== undefined) {
    (error as Error & { cause?: unknown }).cause = cause;
  }
  return error;
}

function assertIndexedDbAvailable(): IDBFactory {
  if (typeof indexedDB === 'undefined') {
    throw keyStorageError('IndexedDB is not available in this environment');
  }
  return indexedDB;
}

function requestToPromise<T>(request: IDBRequest<T>, operation: string): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(keyStorageError(`IndexedDB ${operation} request failed`, request.error));
  });
}

function initializeDatabase(
  dbName: string,
  version: number,
  storeName: string
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let idb: IDBFactory;
    try {
      idb = assertIndexedDbAvailable();
    } catch (error) {
      reject(error);
      return;
    }

    const request = idb.open(dbName, version);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName, { keyPath: 'uuid' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(keyStorageError(`IndexedDB open failed for ${dbName}`, request.error));
  });
}

/**
 * Creates the default IndexedDB-backed storage for wrapped receiver private keys.
 */
export function createIndexedDbReceiverKeyStorage(
  options: IndexedDbReceiverKeyStorageOptions = {}
): ReceiverKeyStorage {
  return createReceiverKeyStores(options);
}

export function createPq1ReceiverKeyStorage(
  options: IndexedDbReceiverKeyStorageOptions = {}
): Pq1ReceiverKeyStorage {
  return createReceiverKeyStores(options).pq1;
}

function createReceiverKeyStores(
  options: IndexedDbReceiverKeyStorageOptions
): ReceiverKeyStorage & { pq1: Pq1ReceiverKeyStorage } {
  const dbName = options.dbName ?? 'zerolink-crypto';
  const storeName = options.storeName ?? 'receiver-keys';
  const version = options.version ?? 1;

  let dbPromise: Promise<IDBDatabase> | undefined;

  async function transact<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => Promise<T>
  ): Promise<T> {
    try {
      assertIndexedDbAvailable();
      dbPromise ??= initializeDatabase(dbName, version, storeName).catch((error) => {
        dbPromise = undefined;
        throw error;
      });
      const db = await dbPromise;
      const tx = db.transaction(storeName, mode, { durability: 'strict' });
      // A successful request can still be rolled back before the transaction commits.
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(keyStorageError('Storage transaction aborted', tx.error));
      });
      const [result] = await Promise.all([operation(tx.objectStore(storeName)), done]);
      return result;
    } catch (error) {
      if (error instanceof Error && error.name === 'KeyStorageError') throw error;
      throw keyStorageError('Receiver key storage failed');
    }
  }

  async function read(store: IDBObjectStore, uuid: string): Promise<unknown> {
    return requestToPromise(store.get(uuid), 'get');
  }

  function transition(expected: Pq1LocalKey, action: 'confirm' | 'discard') {
    return transact('readwrite', async (store) => {
      const value = await read(store, expected.uuid);
      if (value === undefined) return false;
      const current = Pq1LocalKeySchema.parse(value);
      if (
        current.receiverPubFpr !== expected.receiverPubFpr ||
        current.senderAuthFpr !== expected.senderAuthFpr ||
        current.wrappedSeed.encryptedSeed !== expected.wrappedSeed.encryptedSeed ||
        current.wrappedSeed.iv !== expected.wrappedSeed.iv ||
        current.wrappedSeed.kdf.salt !== expected.wrappedSeed.kdf.salt
      )
        return false;
      if (current.state === 'confirmed') return action === 'confirm';
      if (action === 'confirm') {
        await requestToPromise(store.put({ ...current, state: 'confirmed' }), 'confirm');
      } else {
        await requestToPromise(store.delete(expected.uuid), 'discard');
      }
      return true;
    });
  }

  return {
    // Legacy operations must never read, replace or clear a pq1 reservation.
    save: (envelope) =>
      transact('readwrite', async (store) => {
        const record = LegacyLocalKeySchema.parse(envelope);
        const current = await read(store, record.uuid);
        if (current !== undefined) LegacyLocalKeySchema.parse(current);
        await requestToPromise(store.put(record), 'put');
      }),
    load: (uuid) =>
      transact('readonly', async (store) => {
        const value = await read(store, uuid);
        return value === undefined ? null : LegacyLocalKeySchema.parse(value);
      }),
    remove: (uuid) =>
      transact('readwrite', async (store) => {
        const current = await read(store, uuid);
        if (current === undefined) return;
        LegacyLocalKeySchema.parse(current);
        await requestToPromise(store.delete(uuid), 'delete');
      }),
    pq1: {
      checkWritable: () =>
        transact('readwrite', async (store) => {
          // This sentinel cannot be a channel UUID. Neither change is visible outside the transaction.
          const key = await requestToPromise(store.add({ uuid: 'pq1:write-check' }), 'check');
          await requestToPromise(store.delete(key), 'cleanup');
        }),
      load: (uuid) =>
        transact('readonly', async (store) => {
          const value = await read(store, uuid);
          return value === undefined ? null : Pq1LocalKeySchema.parse(value);
        }),
      reserve: (input) =>
        transact('readwrite', async (store) => {
          const record = Pq1LocalKeySchema.parse(input);
          if (record.state !== 'pending' || record.lastAcceptedDelivery)
            throw keyStorageError('Expected a new pending key');
          await requestToPromise(store.add(record), 'reserve');
        }),
      confirm: (record) => transition(record, 'confirm'),
      discardPending: (record) => transition(record, 'discard'),
      acceptDelivery: (expected, next) =>
        transact('readwrite', async (store) => {
          const candidate = Pq1LocalKeySchema.parse(expected);
          const delivery = Pq1LocalKeySchema.shape.lastAcceptedDelivery.parse(next);
          if (candidate.state !== 'confirmed' || !delivery) return false;

          // Another tab can advance the delivery while the file is being decrypted.
          const value = await read(store, candidate.uuid);
          if (value === undefined) return false;
          const current = Pq1LocalKeySchema.parse(value);
          if (
            keyIdentity(current) !== keyIdentity(candidate) ||
            !canAcceptPq1Delivery(current.lastAcceptedDelivery, delivery)
          )
            return false;
          if (current.lastAcceptedDelivery?.version === delivery.version) return true;

          await requestToPromise(
            store.put({ ...current, lastAcceptedDelivery: delivery }),
            'accept delivery'
          );
          return true;
        }),
    },
  };
}
