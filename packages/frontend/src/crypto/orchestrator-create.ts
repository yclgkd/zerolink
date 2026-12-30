import type { CredentialCreationOptionsJSON } from '@github/webauthn-json';
import type {
  AttestationJSON,
  ECDSAPublicKeyJWK,
  HexString,
  WrappedPrivateKey,
} from '@zerolink/shared';
import {
  CHANNEL_TTL_MS,
  computeSenderAuthFingerprintFromAttestation,
  computeSoftkeyPublicKeyFingerprint,
} from '@zerolink/shared';
import type {
  CreateChannelInput,
  CreateChannelOutput,
  CryptoOrchestratorResult,
  ResolvedDeps,
} from './orchestrator-types';
import {
  ensurePassphrase,
  mapWebAuthnError,
  normalizePassphrase,
  randomBase64Url,
  toError,
} from './orchestrator-utils';
import { buildShareUrlWithFragment, deriveLockKeyB64u } from './protocol-utils';
import { exportSoftkeyPublicJwk, generateSoftkeyPair, wrapSoftkeyPrivateKey } from './softkey';
import { registerWithWebAuthn } from './webauthn';

export async function executeCreateChannel(
  deps: ResolvedDeps,
  input: CreateChannelInput
): Promise<CryptoOrchestratorResult<CreateChannelOutput>> {
  if (input.useCompatibilityMode) {
    const passphraseError = ensurePassphrase(
      input.softkeyPassphrase ?? '',
      'create.softkey-passphrase',
      'Channel password'
    );
    if (passphraseError) {
      return passphraseError;
    }
  }

  const state = deps.createStore.getState();
  state.startCreateBegin();

  const beginRes = await deps.client.createBegin({
    uuid: input.uuid,
    timestamp: deps.now(),
    securityProfile: input.profile,
    ttl: input.ttl ?? CHANNEL_TTL_MS.ONE_HOUR,
  });
  if (!beginRes.ok) {
    state.failCreateBegin(beginRes.error.code);
    return toError(beginRes.error.code, 'create.begin');
  }

  state.completeCreateBegin(beginRes.data);
  const lockSecretB64u = input.lockSecretB64u ?? randomBase64Url(32, deps.randomBytes);

  let lockKeyB64u: import('@zerolink/shared').Base64Url;
  try {
    lockKeyB64u = await deriveLockKeyB64u(input.uuid, lockSecretB64u);
  } catch {
    return toError('CRYPTO_ERROR', 'create.lock-key');
  }

  const credential = await prepareAdminCredential(
    input,
    beginRes.data.creationOptions,
    deps.kdfParams
  );
  if (!credential.ok) {
    state.failCreateFinish(credential.error.code);
    return credential;
  }
  const { proof, senderAuthFpr, wrappedPrivateKey } = credential.data;
  state.startCreateFinish();
  const finishRes = await deps.client.createFinish({
    ...proof,
    uuid: input.uuid,
    lockKeyB64u,
    timestamp: deps.now(),
  });
  if (!finishRes.ok) {
    state.failCreateFinish(finishRes.error.code);
    return toError(finishRes.error.code, 'create.finish');
  }
  state.completeCreateFinish(finishRes.data);
  state.setCreatedProfile(input.profile);
  return {
    ok: true,
    data: {
      shareUrl: finishRes.data.shareUrl,
      manageUrl: finishRes.data.manageUrl,
      shareUrlWithFragment: buildShareUrlWithFragment(
        finishRes.data.shareUrl,
        lockSecretB64u,
        senderAuthFpr
      ),
      lockSecretB64u,
      lockKeyB64u,
      ...(wrappedPrivateKey ? { wrappedPrivateKey } : {}),
    },
  };
}

interface AdminCredential {
  proof:
    | { adminMode: 'password'; softkeyPubJwk: ECDSAPublicKeyJWK }
    | { adminMode: 'webauthn'; attestation: AttestationJSON };
  senderAuthFpr: HexString;
  wrappedPrivateKey?: WrappedPrivateKey;
}

export async function prepareAdminCredential(
  input: CreateChannelInput,
  creationOptions: Record<string, unknown>,
  kdfParams: ResolvedDeps['kdfParams']
): Promise<CryptoOrchestratorResult<AdminCredential>> {
  if (input.useCompatibilityMode) {
    try {
      const keypair = await generateSoftkeyPair();
      const softkeyPubJwk = await exportSoftkeyPublicJwk(keypair.publicKey);
      const senderAuthFpr = await computeSoftkeyPublicKeyFingerprint(softkeyPubJwk);
      const wrappedPrivateKey = await wrapSoftkeyPrivateKey(
        keypair.privateKey,
        normalizePassphrase(input.softkeyPassphrase ?? ''),
        kdfParams
      );
      return {
        ok: true,
        data: { proof: { adminMode: 'password', softkeyPubJwk }, senderAuthFpr, wrappedPrivateKey },
      };
    } catch {
      return toError('CRYPTO_ERROR', 'create.softkey');
    }
  }
  const regRes = await registerWithWebAuthn({
    profile: input.profile,
    creationOptions: creationOptions as unknown as CredentialCreationOptionsJSON,
  });
  if (!regRes.ok) return mapWebAuthnError(regRes.error.code, 'create.register');
  try {
    const senderAuthFpr = await computeSenderAuthFingerprintFromAttestation(regRes.data);
    return {
      ok: true,
      data: { proof: { adminMode: 'webauthn', attestation: regRes.data }, senderAuthFpr },
    };
  } catch {
    return toError('CRYPTO_ERROR', 'create.sender-auth');
  }
}
