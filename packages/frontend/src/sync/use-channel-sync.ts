import { CRYPTO_SUITE, type CryptoSuite } from '@zerolink/shared';
import { useLayoutEffect, useRef, useState } from 'react';
import {
  type ChannelClosedReason,
  type ChannelStateUpdate,
  ChannelSync,
  type ConnectionMode,
} from './channel-sync.ts';

export interface UseChannelSyncOptions {
  readonly onStateChange: (update: ChannelStateUpdate) => void;
  readonly onChannelClosed: (reason: ChannelClosedReason) => void;
}

export interface UseChannelSyncResult {
  readonly connectionMode: ConnectionMode;
}

/**
 * React hook that manages real-time channel synchronization.
 * Automatically connects on mount, handles visibility changes,
 * and cleans up on unmount.
 */
export function useChannelSync(
  uuid: string | undefined,
  options: UseChannelSyncOptions,
  cryptoSuite: CryptoSuite = CRYPTO_SUITE.RSA
): UseChannelSyncResult {
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('offline');
  const callbacks = useRef(options);

  // Switch callbacks at commit, after the old subscription has been detached.
  useLayoutEffect(() => {
    callbacks.current = options;
  }, [options]);

  useLayoutEffect(() => {
    setConnectionMode('offline');
    if (!uuid) return;

    let active = true;
    const sync = new ChannelSync(
      uuid,
      {
        onStateChange: (update) => {
          if (active) callbacks.current.onStateChange(update);
        },
        onChannelClosed: (reason) => {
          if (active) callbacks.current.onChannelClosed(reason);
        },
        onConnectionChange: (mode) => {
          if (active) setConnectionMode(mode);
        },
      },
      cryptoSuite
    );

    sync.connect();

    // Visibility change handler
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void sync.handleVisibilityVisible();
      } else {
        sync.handleVisibilityHidden();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', handleVisibility);
      sync.disconnect();
    };
  }, [uuid, cryptoSuite]);

  return { connectionMode };
}
