import { z } from 'zod';
import {
  AES_GCM,
  ARGON2ID,
  CHALLENGE_BYTES,
  CRYPTO_SUITE,
  LOCK_KEY_BYTES,
  NONCE_BYTES,
  PQ1,
} from './constants.ts';
import {
  AdminModeSchema,
  Argon2idParamsSchema,
  AssertionJSONSchema,
  AttestationJSONSchema,
  Base64UrlSchema,
  ChannelTtlMsSchema,
  CipherBundleSchema,
  CreateBeginResponseSchema,
  FileDownloadChunkTargetSchema,
  FileStorageBackendSchema,
  FileUploadChunkTargetSchema,
  HexStringSchema,
  MultipartFileRefChunkSchema,
  MultipartFileRefSchema,
  Pbkdf2ParamsSchema,
  ReceiverIdentitySchema,
  RSAPublicKeyJWKSchema,
  SecurityProfileSchema,
  SharePayloadKindSchema,
  StoredCredentialSchema,
  StoredUpdateDeliveryProofSchema,
  UnixMsSchema,
  UUIDSchema,
  WrappedPrivateKeySchema,
} from './schemas.ts';

// Reject aliases with non-zero unused bits, including values of the correct encoded length.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
export function pq1Bytes(length?: number) {
  return Base64UrlSchema.refine((value) => {
    if (length !== undefined && value.length !== Math.ceil((length * 4) / 3)) return false;
    const last = alphabet.indexOf(value.slice(-1));
    switch (value.length % 4) {
      case 0:
        return true;
      case 2:
        return (last & 15) === 0;
      case 3:
        return (last & 3) === 0;
      default:
        return false;
    }
  }, 'Noncanonical base64url or incorrect byte length');
}
const suite = { cryptoSuite: z.literal(CRYPTO_SUITE.PQ1) };
const channel = { ...suite, uuid: UUIDSchema };
const success = { ...suite, ok: z.literal(true) };
export const Pq1DigestSchema = HexStringSchema.refine((v) => v.length === 64);
const digest = Pq1DigestSchema;
const version = z.number().int().nonnegative();
const size = z.number().int().positive();
const count = size.max(0x100000000);
const index = version.max(0xffffffff);
const adminMode = z.enum(['webauthn', 'password']);
const profile = { adminMode, securityProfile: SecurityProfileSchema };
const validProfile = (v: { adminMode: string; securityProfile: string }) =>
  v.securityProfile !== 'secure' || v.adminMode === 'webauthn';
const challenge = { id: pq1Bytes(PQ1.CHALLENGE_ID_BYTES), expiresAt: UnixMsSchema };
const receiver = { receiverPubRaw: pq1Bytes(PQ1.PUBLIC_BYTES), receiverPubFpr: digest };
const iv = pq1Bytes(AES_GCM.IV_LENGTH);
const signature = HexStringSchema.refine((v) => v.length === 128);
const signingKey = z.strictObject({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: pq1Bytes(32),
  y: pq1Bytes(32),
  ext: z.literal(true),
  key_ops: z.tuple([z.literal('verify')]),
});

export const Pq1CreateBeginSchema = z.strictObject({
  ...channel,
  timestamp: UnixMsSchema,
  securityProfile: SecurityProfileSchema,
  ttl: ChannelTtlMsSchema,
});
export const Pq1CreateBeginResponseSchema = z.strictObject({
  ...CreateBeginResponseSchema.shape,
  ...channel,
});
const finish = { ...channel, timestamp: UnixMsSchema, lockKeyB64u: pq1Bytes(LOCK_KEY_BYTES) };
export const Pq1CreateFinishSchema = z.discriminatedUnion('adminMode', [
  z.strictObject({ ...finish, adminMode: z.literal('password'), softkeyPubJwk: signingKey }),
  z.strictObject({
    ...finish,
    adminMode: z.literal('webauthn'),
    attestation: AttestationJSONSchema.strict().extend({
      id: pq1Bytes(),
      rawId: pq1Bytes(),
      response: AttestationJSONSchema.shape.response
        .strict()
        .extend({ clientDataJSON: pq1Bytes(), attestationObject: pq1Bytes() }),
    }),
  }),
]);
export const Pq1CreateFinishResponseSchema = z.strictObject({
  ...success,
  uuid: UUIDSchema,
  shareUrl: z.string(),
  manageUrl: z.string(),
});

export const Pq1BeginSchema = z.strictObject(channel);
export const Pq1CommitResponseSchema = z.strictObject(success);
export const Pq1LockBeginResponseSchema = z.strictObject({
  ...success,
  lockChallenge: z.strictObject({ ...challenge, challenge: pq1Bytes(CHALLENGE_BYTES) }),
});
export const Pq1LockCommitSchema = z.strictObject({
  ...channel,
  ...receiver,
  lockChallengeId: challenge.id,
  lockProof: digest,
  lockedAt: UnixMsSchema,
});
export const Pq1CompoundBeginResponseSchema = z
  .strictObject({
    ...success,
    ...profile,
    currentVersion: version,
    challenge: z.strictObject({ ...challenge, seed: pq1Bytes(CHALLENGE_BYTES) }),
    receiverPubRaw: receiver.receiverPubRaw.optional(),
    receiverPubFpr: digest.optional(),
    allowCredentials: z
      .array(z.strictObject({ type: z.literal('public-key'), id: pq1Bytes() }))
      .optional(),
  })
  .refine(validProfile)
  .refine((v) => (v.receiverPubRaw === undefined) === (v.receiverPubFpr === undefined));

const status = {
  ...suite,
  ...profile,
  version,
  state: z.enum(['waiting', 'locked', 'delivered']),
  receiverPubFpr: digest.optional(),
};
function validStatus(v: {
  adminMode: string;
  securityProfile: string;
  state: string;
  receiverPubFpr?: string | undefined;
}) {
  return validProfile(v) && (v.state === 'waiting') === (v.receiverPubFpr === undefined);
}
export const Pq1PublicStatusSchema = z.strictObject({ ...status, ...success }).refine(validStatus);
export const Pq1WsStateChangedSchema = z
  .strictObject({ ...status, type: z.literal('state_changed') })
  .refine(validStatus);
export const Pq1WsSubscribeSchema = z.strictObject({ ...channel, type: z.literal('subscribe') });

export const Pq1LocalKeySchema = z.strictObject({
  ...channel,
  receiverPubFpr: digest,
  senderAuthFpr: digest,
  updatedAt: UnixMsSchema,
  state: z.enum(['pending', 'confirmed']),
  wrappedSeed: z.strictObject({
    format: z.literal(PQ1.SEED_FORMAT),
    iv,
    encryptedSeed: pq1Bytes(PQ1.SEED_BYTES + 16),
    kdf: z.strictObject({
      kdfType: z.literal('argon2id'),
      version: z.literal(19),
      m: z.literal(ARGON2ID.MEMORY_COST_KB),
      t: z.literal(ARGON2ID.TIME_COST),
      p: z.literal(ARGON2ID.PARALLELISM),
      salt: pq1Bytes(ARGON2ID.SALT_LENGTH),
    }),
  }),
  lastAcceptedDelivery: z
    .strictObject({ version, deliveryHash: digest, acceptedAt: UnixMsSchema })
    .optional(),
});

export const Pq1MaterialSchema = z.strictObject({
  ...suite,
  kemCiphertext: pq1Bytes(PQ1.CIPHERTEXT_BYTES),
  kdfSalt: pq1Bytes(PQ1.SALT_BYTES),
});
export const Pq1CipherBundleSchema = z
  .strictObject({
    ...Pq1MaterialSchema.shape,
    iv,
    aad: pq1Bytes(),
    ciphertext: pq1Bytes(),
    ciphertextHash: digest,
    padBlock: z.union([z.literal(AES_GCM.PAD_BLOCK_DEFAULT), z.literal(AES_GCM.PAD_BLOCK_STRICT)]),
  })
  .refine((v) => {
    const padded = Math.floor((v.ciphertext.length * 3) / 4) - 16;
    return padded > 0 && padded % v.padBlock === 0;
  });

const dimensions = { chunkCount: count, chunkSizeBytes: size, totalPlaintextBytes: size };
const file = { ...Pq1MaterialSchema.shape, ...dimensions, baseIv: iv, totalCiphertextBytes: size };
const chunk = { index, ciphertextHash: digest, ciphertextBytes: size };
function validChunks(v: {
  chunkCount: number;
  chunkSizeBytes: number;
  totalPlaintextBytes: number;
  totalCiphertextBytes: number;
  chunks: { index: number; ciphertextBytes: number }[];
}) {
  const { chunkCount, chunkSizeBytes, totalPlaintextBytes } = v;
  return (
    chunkCount === Math.ceil(totalPlaintextBytes / chunkSizeBytes) &&
    v.chunks.length === chunkCount &&
    v.totalCiphertextBytes === totalPlaintextBytes + chunkCount * 16 &&
    v.chunks.every(
      (part, i) =>
        part.index === i &&
        part.ciphertextBytes ===
          16 + Math.min(chunkSizeBytes, totalPlaintextBytes - i * chunkSizeBytes)
    )
  );
}
export const Pq1FileRefSchema = z
  .strictObject({
    ...file,
    storageBackend: FileStorageBackendSchema,
    chunks: z.array(
      z.strictObject({ ...chunk, storageKey: z.string().regex(/^[A-Za-z0-9_./-]+$/) })
    ),
  })
  .refine(validChunks)
  .refine((v) => new Set(v.chunks.map((c) => c.storageKey)).size === v.chunkCount);
export const Pq1FileInitiateSchema = z.strictObject({
  ...suite,
  channelUuid: UUIDSchema,
  chunkCount: count,
  totalCiphertextBytes: size,
});
export const Pq1FileCompleteSchema = z
  .strictObject({
    ...file,
    channelUuid: UUIDSchema,
    uploadId: pq1Bytes(),
    chunks: z.array(z.strictObject({ ...chunk, etag: z.string().min(1) })),
  })
  .refine(validChunks);
const ordered = (v: { chunks: { index: number }[] }) => v.chunks.every((c, i) => c.index === i);
export const Pq1FileInitiateResponseSchema = z
  .strictObject({
    ...success,
    uploadId: pq1Bytes(),
    chunks: z.array(FileUploadChunkTargetSchema.strict()).min(1),
  })
  .refine(ordered);
export const Pq1FileCompleteResponseSchema = z.strictObject({
  ...success,
  fileRef: Pq1FileRefSchema,
});
export const Pq1FileFetchResponseSchema = z
  .strictObject({ ...success, chunks: z.array(FileDownloadChunkTargetSchema.strict()).min(1) })
  .refine(ordered);

const common = { ...suite, version, timestamp: UnixMsSchema, nonce: pq1Bytes(NONCE_BYTES) };
const update = { ...common, expireAt: UnixMsSchema.nullable() };
const intent = { ...update, op: z.literal('update'), uuid: UUIDSchema, receiverPubFpr: digest };
export const Pq1UpdateIntentSchema = z.discriminatedUnion('payloadKind', [
  z.strictObject({
    ...intent,
    payloadKind: z.literal('text'),
    cipherBundle: Pq1CipherBundleSchema,
  }),
  z.strictObject({ ...intent, payloadKind: z.literal('file'), fileRef: Pq1FileRefSchema }),
]);
export const Pq1DeleteIntentSchema = z.strictObject({
  ...common,
  op: z.literal('delete'),
  uuid: UUIDSchema,
});
export const Pq1IntentSchema = z.union([Pq1UpdateIntentSchema, Pq1DeleteIntentSchema]);
const commit = { ...channel, intentHash: digest, intent: Pq1IntentSchema };
export const Pq1CompoundCommitSchema = z
  .union([
    z.strictObject({ ...commit, adminMode: z.literal('password'), softkeySignature: signature }),
    z.strictObject({
      ...commit,
      assertion: AssertionJSONSchema.strict().extend({
        id: pq1Bytes(),
        rawId: pq1Bytes(),
        response: AssertionJSONSchema.shape.response.strict().extend({
          clientDataJSON: pq1Bytes(),
          authenticatorData: pq1Bytes(),
          signature: pq1Bytes(),
          userHandle: pq1Bytes().nullable().optional(),
        }),
      }),
    }),
  ])
  .refine((v) => v.uuid === v.intent.uuid);
export const Pq1DeleteCommitSchema = Pq1CompoundCommitSchema.refine(
  (v) => v.intent.op === 'delete'
);

const meta = z.strictObject({ ...update, payloadKind: SharePayloadKindSchema });
const deliveryAuth = z.discriminatedUnion('adminMode', [
  z.strictObject({
    adminMode: z.literal('password'),
    meta,
    signer: z.strictObject({ softkeyPubJwk: signingKey }),
    proof: z.strictObject({ softkeySignature: signature }),
  }),
  z.strictObject({
    adminMode: z.literal('webauthn'),
    meta,
    signer: z.strictObject({ credentialId: pq1Bytes(), publicKey: pq1Bytes() }),
    proof: z.strictObject({
      clientDataJSON: pq1Bytes(),
      authenticatorData: pq1Bytes(),
      signature: pq1Bytes(),
    }),
  }),
]);
const fetch = {
  ...success,
  receiverPubFpr: digest,
  cipherVersion: version,
  deliveredAt: UnixMsSchema,
  deliveryAuth,
};
export const Pq1DecryptFetchSchema = z
  .union([
    z.strictObject({ ...fetch, cipherBundle: Pq1CipherBundleSchema }),
    z.strictObject({ ...fetch, fileRef: Pq1FileRefSchema }),
  ])
  .refine(
    (v) =>
      v.deliveryAuth.meta.version === v.cipherVersion &&
      v.deliveryAuth.meta.payloadKind === ('fileRef' in v ? 'file' : 'text')
  );

export const Pq1ContextSchema = z.strictObject({
  uuid: UUIDSchema,
  version,
  receiverPubFpr: digest,
  payloadKind: SharePayloadKindSchema,
  materialHash: digest,
});
export const Pq1ChunkSchema = z
  .strictObject({ ...dimensions, index })
  .refine(
    (v) =>
      v.index < v.chunkCount && Math.ceil(v.totalPlaintextBytes / v.chunkSizeBytes) === v.chunkCount
  );
export const Pq1LockProofSchema = z.strictObject({
  uuid: UUIDSchema,
  receiverPubFpr: digest,
  lockChallengeId: challenge.id,
  lockChallenge: pq1Bytes(CHALLENGE_BYTES),
});

export type Pq1UpdateIntent = z.output<typeof Pq1UpdateIntentSchema>;
export type Pq1DeleteIntent = z.output<typeof Pq1DeleteIntentSchema>;
export type Pq1DecryptFetch = z.output<typeof Pq1DecryptFetchSchema>;
export type Pq1LocalKey = z.output<typeof Pq1LocalKeySchema>;
export type Pq1Context = z.input<typeof Pq1ContextSchema>;
export type Pq1LockProof = z.input<typeof Pq1LockProofSchema>;
export type Pq1Chunk = z.input<typeof Pq1ChunkSchema>;

// A creation placeholder (empty lock key) is never a completed waiting channel.
const record = {
  uuid: UUIDSchema,
  createdAt: UnixMsSchema,
  expiresAt: UnixMsSchema,
  ttl: ChannelTtlMsSchema,
  securityProfile: SecurityProfileSchema,
  version,
  lockKey: pq1Bytes(LOCK_KEY_BYTES),
  adminCredential: z.union([
    StoredCredentialSchema.strict(),
    z.strictObject({ type: z.literal('softkey'), softkeyPubJwk: signingKey }),
  ]),
};
const rsaRecord = {
  ...record,
  adminMode: AdminModeSchema,
  cryptoSuite: z.literal(CRYPTO_SUITE.RSA).optional(),
};
const pqRecord = { ...record, adminMode, ...suite };
const rsaReceiver = ReceiverIdentitySchema.strict().extend({
  pubJwk: RSAPublicKeyJWKSchema.strict(),
});
const pqReceiver = z.strictObject({ ...receiver, lockedAt: UnixMsSchema });
const storedProof = z.discriminatedUnion('adminMode', [
  deliveryAuth.options[0].omit({ signer: true }),
  deliveryAuth.options[1].omit({ signer: true }),
]);
const delivered = { state: z.literal('delivered'), deliveredAt: UnixMsSchema };
const legacyMeta = StoredUpdateDeliveryProofSchema.options[0].shape.meta.strict();
const legacyProof = z.discriminatedUnion('adminMode', [
  StoredUpdateDeliveryProofSchema.options[0].strict().extend({
    meta: legacyMeta,
    proof: StoredUpdateDeliveryProofSchema.options[0].shape.proof.strict(),
  }),
  StoredUpdateDeliveryProofSchema.options[1].strict().extend({
    meta: legacyMeta,
    proof: StoredUpdateDeliveryProofSchema.options[1].shape.proof.strict(),
  }),
]);
const rsaDelivery = {
  ...rsaRecord,
  ...delivered,
  receiver: rsaReceiver,
  updateDeliveryProof: legacyProof.optional(),
};
const pqDelivery = {
  ...pqRecord,
  ...delivered,
  receiver: pqReceiver,
  updateDeliveryProof: storedProof,
};

export const ActiveChannelSchema = z
  .union([
    z.strictObject({ ...rsaRecord, state: z.literal('waiting') }),
    z.strictObject({ ...rsaRecord, state: z.literal('locked'), receiver: rsaReceiver }),
    z.strictObject({ ...rsaDelivery, cipherBundle: CipherBundleSchema.strict() }),
    z.strictObject({
      ...rsaDelivery,
      fileRef: MultipartFileRefSchema.strict().safeExtend({
        chunks: z.array(MultipartFileRefChunkSchema.strict()).min(1),
      }),
    }),
    z.strictObject({ ...pqRecord, state: z.literal('waiting') }),
    z.strictObject({ ...pqRecord, state: z.literal('locked'), receiver: pqReceiver }),
    z.strictObject({ ...pqDelivery, cipherBundle: Pq1CipherBundleSchema }),
    z.strictObject({ ...pqDelivery, fileRef: Pq1FileRefSchema }),
  ])
  .refine((v) => validProfile(v) && (v.adminMode === 'webauthn') === !('type' in v.adminCredential))
  .refine(
    (v) =>
      v.cryptoSuite !== CRYPTO_SUITE.PQ1 ||
      v.state !== 'delivered' ||
      (v.version === v.updateDeliveryProof.meta.version + 1 &&
        v.adminMode === v.updateDeliveryProof.adminMode &&
        v.updateDeliveryProof.meta.payloadKind === ('fileRef' in v ? 'file' : 'text'))
  );

export const LegacyLocalKeySchema = z.strictObject({
  uuid: UUIDSchema,
  receiverPubFpr: digest,
  senderAuthFpr: digest.optional(),
  updatedAt: UnixMsSchema,
  wrappedPrivateKey: WrappedPrivateKeySchema.strict().extend({
    kdf: z.discriminatedUnion('kdfType', [
      Argon2idParamsSchema.strict(),
      Pbkdf2ParamsSchema.strict(),
    ]),
  }),
  lastAcceptedDelivery: z
    .strictObject({
      version,
      deliveryHash: digest.optional(),
      ciphertextHash: digest.optional(),
      acceptedAt: UnixMsSchema,
    })
    .refine((v) => v.deliveryHash !== undefined || v.ciphertextHash !== undefined)
    .optional(),
});
