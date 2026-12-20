import { CHANNEL_STATE } from '@zerolink/shared';
import type { Pq1LockCommitSchema } from '@zerolink/shared/pq1';
import type { CommitDeliveryParams, CommitLockParams, VaultRecord } from './SecretVaultTypes.ts';
import { StateTransitionError } from './SecretVaultTypes.ts';

export class SecretVaultStateMachine {
  private readonly record: VaultRecord;

  constructor(record: VaultRecord) {
    this.record = record;
  }

  commitLock(params: CommitLockParams | ReturnType<typeof Pq1LockCommitSchema.parse>): VaultRecord {
    if (
      this.record.state === CHANNEL_STATE.DELETED ||
      this.record.state === CHANNEL_STATE.EXPIRED
    ) {
      throw new StateTransitionError(
        'TERMINAL_STATE',
        `cannot lock when state is ${this.record.state}`
      );
    }

    if (this.record.state !== CHANNEL_STATE.WAITING) {
      throw new StateTransitionError(
        'INVALID_TRANSITION',
        `lock transition requires waiting state, got ${this.record.state}`
      );
    }

    return {
      ...this.record,
      state: CHANNEL_STATE.LOCKED,
      receiver:
        'receiverPubRaw' in params
          ? {
              receiverPubRaw: params.receiverPubRaw,
              receiverPubFpr: params.receiverPubFpr,
              lockedAt: params.lockedAt,
            }
          : {
              pubJwk: params.receiverPubJwk,
              pubFpr: params.receiverPubFpr,
              lockedAt: params.lockedAt,
            },
    };
  }

  commitDelivery({
    cipherBundle,
    fileRef,
    updateDeliveryProof,
    deliveredAt,
    expiresAt,
  }: CommitDeliveryParams): VaultRecord {
    if (
      this.record.state === CHANNEL_STATE.DELETED ||
      this.record.state === CHANNEL_STATE.EXPIRED
    ) {
      throw new StateTransitionError(
        'TERMINAL_STATE',
        `cannot deliver when state is ${this.record.state}`
      );
    }

    if (
      this.record.state !== CHANNEL_STATE.LOCKED &&
      this.record.state !== CHANNEL_STATE.DELIVERED
    ) {
      throw new StateTransitionError(
        'INVALID_TRANSITION',
        `delivery transition requires locked or delivered state, got ${this.record.state}`
      );
    }

    const nextRecord: VaultRecord = {
      ...this.record,
      state: CHANNEL_STATE.DELIVERED,
      deliveredAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      version: this.record.version + 1,
    };

    delete nextRecord.cipherBundle;
    delete nextRecord.fileRef;

    if (cipherBundle) {
      nextRecord.cipherBundle = cipherBundle;
    }

    if (fileRef) {
      nextRecord.fileRef = fileRef;
    }

    if (updateDeliveryProof) {
      nextRecord.updateDeliveryProof = updateDeliveryProof;
    } else {
      delete nextRecord.updateDeliveryProof;
    }

    return nextRecord;
  }

  commitDelete(): VaultRecord {
    if (
      this.record.state === CHANNEL_STATE.DELETED ||
      this.record.state === CHANNEL_STATE.EXPIRED
    ) {
      throw new StateTransitionError(
        'TERMINAL_STATE',
        `cannot delete when state is ${this.record.state}`
      );
    }

    return {
      ...this.record,
      state: CHANNEL_STATE.DELETED,
    };
  }

  expire(): VaultRecord {
    if (
      this.record.state === CHANNEL_STATE.DELETED ||
      this.record.state === CHANNEL_STATE.EXPIRED
    ) {
      throw new StateTransitionError(
        'TERMINAL_STATE',
        `cannot expire when state is ${this.record.state}`
      );
    }

    return {
      ...this.record,
      state: CHANNEL_STATE.EXPIRED,
    };
  }
}
