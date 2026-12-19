# Self-Hosted Backend Contract Freeze

This document freezes the protocol-facing contract that the self-hosted backend reproduces today.

## Scope

- Enumerate the current HTTP and WebSocket contract that the frontend depends on
- Freeze the exact-match surfaces that must stay byte-for-byte compatible
- Document the externally visible error semantics
- Call out open ambiguities that must be resolved explicitly instead of drifting implicitly
- Include the file-policy and multipart file-delivery overlay the frontend now depends on

## Exact-Match Surfaces

These helpers are implementation details today, but their outputs are protocol contract and must be reproduced exactly by the self-hosted backend.

| Surface | Current TS location | Why exact match matters | Fixture coverage |
| --- | --- | --- | --- |
| Canonical JSON sorting | `packages/shared/src/canonical.ts` | `intentHash` must match across runtimes | `canonicalJson` |
| `intentHash = SHA-256(canonicalJson)` | `packages/shared/src/canonical.ts` | WebAuthn / softkey proof binding depends on it | `canonicalJson` |
| Cipher bundle AAD string and UTF-8 bytes | `packages/shared/src/protocol.ts` | Receiver decrypt integrity depends on the same AAD | `aad` |
| `lock_key = SHA-256("GL-lockkey" || uuid || lock_secret)` | `packages/frontend/src/crypto/protocol-utils.ts` | Receiver lock proof verification | `challengeDerivation.lock` |
| `lock_proof = SHA-256("GL-lock" || uuid || challenge_id || challenge || lock_key)` | `packages/frontend/src/crypto/protocol-utils.ts` | TOFU preemption defense | `challengeDerivation.lock` |
| `expectedCompoundChallenge = SHA-256("GLv2.5" || uuid || challenge_id || intent_hash || seed)` | `packages/frontend/src/crypto/protocol-utils.ts` | Intent-bound WebAuthn challenge | `challengeDerivation.compound` |
| `deliveryProofChallenge = SHA-256("GL-delivery-proof" || uuid || intent_hash)` | `packages/shared/src/senderAuth.ts` | Detached delivery proof verification | `challengeDerivation.deliveryProof` |
| Multipart chunk IV/AAD derivation (`baseIv XOR chunkIndex`, AAD = `uuid || "chunk" || be32(index)`) | `packages/shared/src/multipart.ts` | Large-file decrypt integrity and anti-reordering | — |
| WebSocket message schemas | `packages/shared/src/ws.ts` | Realtime sync compatibility | `ws` |

The frozen JSON fixtures live at `protocol-fixtures/selfhost-contract-v1.json`.

### Input Encoding Rules

All hash derivations follow the same pattern: each input is encoded independently, then the resulting byte slices are concatenated in order before hashing with SHA-256.

| Parameter kind | Encoding | Examples |
| --- | --- | --- |
| Domain prefix string | UTF-8 → bytes | `"GL-lockkey"`, `"GL-lock"`, `"GLv2.5"`, `"GL-delivery-proof"` |
| UUID | UTF-8 → bytes (the string itself, not decoded) | `uuid` in all derivations |
| Base64url-encoded input | **base64url decode → raw bytes** | `lock_secret`, `challenge_id`, `challenge`, `lock_key`, `seed` |
| Intent hash (hex string) | **UTF-8 → bytes (the 64-char hex string as-is, NOT hex-decoded)** | `intentHash` in compound challenge and delivery proof |

Output encoding varies per function:

| Function | Output encoding |
| --- | --- |
| `lock_key` | base64url |
| `lock_proof` | lowercase hex (64 chars) |
| `expectedCompoundChallenge` | base64url |
| `deliveryProofChallenge` | base64url |
| `intentHash` | lowercase hex (64 chars) |

### Canonical JSON Rules

`canonicalJsonStringify` applies **recursive** alphabetical key sorting:

- Object keys at every nesting level are sorted lexicographically (JavaScript `Array.sort()` default)
- Array element order is preserved; only object keys within arrays are sorted
- `undefined` values are omitted from output (key is dropped)
- `null` is preserved as `null` in the JSON output
- The sorted object is serialized via `JSON.stringify` (standard JSON encoding)

## HTTP Contract Matrix

| Route | Method | Request schema | Success schema | Current frontend caller | Notes |
| --- | --- | --- | --- | --- | --- |
| `/api/create_begin/:uuid` | `POST` | `CreateBeginRequestSchema` | `CreateBeginResponseSchema` | `apiClient.createBegin()` | Always returns `creationOptions`; password-mode compatibility stays frozen for now |
| `/api/create_finish/:uuid` | `POST` | `CreateFinishRequestSchema` | `CreateFinishResponseSchema` | `apiClient.createFinish()` | Accepts `webauthn`, `password`, and legacy `softkey` schema variants; `secure` channels must finalize with `webauthn`, while `quick` channels may use any of the three |
| `/api/lock_begin/:uuid` | `POST` | `LockBeginRequestSchema` | `LockBeginResponseSchema` | `apiClient.lockBegin()` | Begin step for receiver locking; may set caller-binding commit-cookie state via response headers |
| `/api/lock_commit/:uuid` | `POST` | `LockCommitRequestSchema` | `LockCommitResponseSchema` | `apiClient.lockCommit()` | Consumes the active lock challenge; may clear or rotate commit-cookie state via response headers |
| `/api/manage/compound_begin/:uuid` | `POST` | `CompoundBeginRequestSchema` | `CompoundBeginResponseSchema` | `apiClient.compoundBegin()` | Returns current admin mode, security profile, version, and optional receiver identity; may set caller-binding commit-cookie state via response headers |
| `/api/manage/compound_commit/:uuid` | `POST` | `CompoundCommitRequestSchema` or `SoftkeyCompoundCommitRequestSchema` | `CompoundCommitResponseSchema` | `apiClient.compoundCommit()` | Handles update delivery flow; may clear or rotate commit-cookie state via response headers |
| `/api/delete_commit/:uuid` | `POST` | Same commit unions with `intent.op = delete` | `{ ok: true }` | `apiClient.deleteCommit()` | Delete-only alias over compound commit path; inherits the same commit-cookie caller-binding semantics |
| `/api/public/:uuid` | `GET` | none | `PublicStatusResponseSchema` | `apiClient.publicStatus()` and polling fallback | Active-channel public snapshot only; once a channel is tombstoned or lazily purged, canonical external behavior is `404 NOT_FOUND` rather than a `200` terminal snapshot |
| `/api/decrypt_fetch/:uuid` | `GET` | none | `DecryptFetchResponseSchema` | `apiClient.decryptFetch()` | Returns decrypt payload after delivery; the response includes exactly one of `cipherBundle` or `fileRef`, and `cipherVersion` is the delivered payload version (`record.version - 1` in the current DO implementation), not the raw channel record version |
| `/api/file_policy` | `GET` | none | `FilePolicyResponseSchema` | `apiClient.filePolicy()` | Returns deployment file ceilings, legacy inline compatibility bounds, chunk sizing, and multipart capability; frontend uses this to validate whether file delivery is available and to configure upload/chunking limits |
| `/api/file/initiate` | `POST` | `FileUploadInitiateRequestSchema` | `FileUploadInitiateResponseSchema` | `apiClient.fileUploadInitiate()` | When `S3_PUBLIC_ENDPOINT` is set, returns S3 presigned PUT URLs per chunk; when unset, returns relative API-proxied `file/chunk/<token>` targets backed by short-lived signed authorization bound to the current upload session, and the Go API streams chunk bytes on behalf of the browser |
| `/api/file/complete` | `POST` | `FileUploadCompleteRequestSchema` | `FileUploadCompleteResponseSchema` | `apiClient.fileUploadComplete()` | Validates uploaded chunk metadata and returns the typed `fileRef` later embedded in `compound_commit` |
| `/api/file/fetch/:uuid` | `GET` | none | `FileFetchResponseSchema` | `apiClient.fileFetch()` | For delivered multipart payloads, returns one download URL per chunk (presigned S3 when `S3_PUBLIC_ENDPOINT` is set, relative API-proxied short-lived signed `file/download/<token>` targets when unset); inline payloads continue through `decrypt_fetch` only |
| `/api/ws/:uuid` | `GET` + WebSocket upgrade | `WsClientMessageSchema` after subscribe | `WsServerMessageSchema` | `ChannelSync.connect()` | Upgrade must reject non-WS requests with `426` + `{ ok: false, code: "BAD_REQUEST" }` today |

When `SELFHOST_API_S3_PUBLIC_ENDPOINT` is set (external S3 reachable by the browser), chunk bytes
go directly to S3 presigned URLs returned by `/api/file/initiate` and `/api/file/fetch/:uuid`.
When unset (e.g., Docker-internal Garage), the Go API issues short-lived signed proxy targets under
`/api/file/chunk/{token}` (PUT) and `/api/file/download/{token}` (GET). The browser receives those
targets as relative `file/...` URLs so custom API base paths still work. Upload targets are bound to
the current signed upload session, and download targets are bound to the current channel/file version
plus chunk metadata so deletion or replacement immediately invalidates older targets without relying on
process-local state.

### Multipart Delivery Overlay

- All new `payloadKind: "file"` deliveries use object storage `fileRef`; only text payloads use inline `cipherBundle`. The `multipartThresholdBytes` in `/api/file_policy` is retained as a legacy compatibility/config bound, but it does not switch new file writes between inline and multipart.
- Update intents must carry exactly one of `cipherBundle` or `fileRef`; multipart deliveries also require `payloadKind: "file"`.
- `/api/decrypt_fetch/:uuid` still remains the source of truth for delivery metadata and returns exactly one of `cipherBundle` or `fileRef`.
- `/api/file/fetch/:uuid` is only meaningful after `decrypt_fetch` reveals a multipart `fileRef`.

## Error Semantics Matrix

| Code | HTTP status | Current source | Meaning |
| --- | --- | --- | --- |
| `BAD_REQUEST` | `400` | Worker edge validation | Malformed JSON, schema mismatch, invalid UUID, path/body UUID mismatch |
| `BAD_REQUEST` | `426` | Worker WS upgrade gate | `/api/ws/:uuid` hit without `Upgrade: websocket` |
| `METHOD_NOT_ALLOWED` | `405` | Worker router | Wrong HTTP verb; `Allow` header is set |
| `NOT_FOUND` | `404` | Worker router or DO | Unknown API route, missing channel, finalized terminal state, or `/api/file/fetch/:uuid` when no multipart file payload is available |
| `BAD_REQUEST` | `400` | File coordination routes / S3 metadata validation | Invalid file-policy input, malformed multipart metadata, missing chunks, or S3 presign/stat validation failure |
| `STORAGE_ERROR` | `502` | Self-host file proxy routes | Proxied upload/download could not reach the configured object storage backend |
| `NOT_IMPLEMENTED` | `501` | Worker router | Placeholder route matched but no implementation exists |
| `INTERNAL_ERROR` | `500` | Worker or DO | Unexpected exception or invalid upstream response |
| `RATE_LIMITED` | `429` | DO | Application-layer throttling; `Retry-After` may be present |
| `CHANNEL_NOT_DELIVERED` | `409` | DO decrypt-fetch read path | Channel exists, but ciphertext is not yet available for decrypt |
| `CHALLENGE_INVALID` | `401` | DO | Challenge missing, expired, or otherwise invalid |
| `CHALLENGE_CONSUMED` | `409` | DO | Challenge already used |
| `LOCK_FORBIDDEN` | `403` | DO | Invalid transition, terminal state, or lock not allowed |
| `VERSION_MISMATCH` | `409` | DO | Stale or out-of-order update/delete intent |
| `NONCE_REPLAY` | `409` | DO | Nonce already consumed |
| `TIMESTAMP_OUT_OF_RANGE` | `400` | DO | Timestamp outside allowed skew window |
| `INTENT_HASH_MISMATCH` | `400` | DO | Signed payload does not match declared `intentHash` |
| `CIPHER_BUNDLE_INVALID` | `400` | DO | Cipher bundle integrity / shape rejection |
| `ASSERTION_INVALID` | `403` | DO | WebAuthn or softkey signature verification failed |
| `ATTESTATION_UNVERIFIABLE` | `403` | DO | Creation attestation validation failed |

## Channel State Machine

The backend must enforce these state transitions exactly. Any transition not listed below must be rejected with `LOCK_FORBIDDEN`.

| From | To | Trigger | Notes |
| --- | --- | --- | --- |
| `waiting` | `locked` | `lock_commit` | Valid `lock_proof` required |
| `locked` | `delivered` | `compound_commit` | First delivery; cipher bundle required |
| `delivered` | `delivered` | `compound_commit` | Update delivery; version must increment |
| `waiting`, `locked`, `delivered` | `deleted` | `delete_commit` | Valid sender auth (WebAuthn or softkey) |
| any non-terminal | `expired` | TTL expiration | Automatic; no API trigger |

Terminal states (`deleted`, `expired`) allow no outbound transitions. Once a terminal state has been finalized into a tombstone, or an expired record has been lazily purged, subsequent external requests canonically return `NOT_FOUND`. `LOCK_FORBIDDEN` remains the invalid-transition code for active non-terminal records.

Valid states: `waiting`, `locked`, `delivered`, `deleted`, `expired`.

Valid admin modes: `webauthn`, `password`, `softkey` (legacy alias for `password`; must be accepted everywhere `password` is).

Valid security profiles: `quick`, `secure`.

Admin-mode binding invariant: `secure` channels must use `webauthn` at `create_finish`; `quick` channels may use `webauthn`, `password`, or `softkey`.

## WebSocket Compatibility

- Client messages are validated against `WsClientMessageSchema`
- Server messages are validated against `WsServerMessageSchema`
- Frontend behavior is WS-first and HTTP-polling fallback second
- Message ordering requirement is semantic, not just transport-level: frontend only accepts `version >= lastVersion`
- Server message types: `state_changed`, `channel_closed` (reasons: `deleted` | `expired`), `pong`
- Client message types: `subscribe`, `ping`

### Polling Fallback

When WebSocket disconnects, the frontend falls back to polling `/api/public/:uuid` every 18 seconds (`POLL_INTERVAL_MS`). This path is compatibility-equivalent, not byte-for-byte identical, to WebSocket `state_changed`: the response still uses `PublicStatusResponseSchema`, which has no `version`, and the frontend reuses its local `lastVersion` when turning poll responses into `ChannelStateUpdate`s. Canonical external behavior for missing, deleted, or expired channels is `404 NOT_FOUND`; the frontend still tolerates legacy `200` terminal snapshots, but the Go backend should target the tombstone-driven `404` semantics.

## Open Ambiguities

These points are intentionally frozen as open questions so the Go implementation does not guess.

1. Commit-cookie binding is a backend-only security mechanism today. The frontend does not read it, but the self-hosted backend must preserve equivalent begin/commit caller binding before M4/M5 lands.
2. `create_begin` always returns `creationOptions` even though password-mode creation does not consume WebAuthn in the same way. Keep the response shape stable unless a separate frontend contract change is made.
3. Rate-limit bucket sizes and windows are not part of the shared schema contract. The self-hosted backend should preserve code/status semantics first, then document policy separately.
4. WebSocket transport can only be replaced if `/api/ws/:uuid` semantics and the current polling fallback remain compatible without frontend changes.

## Fixture Consumption Rules

- Add new fixture groups by extending `protocol-fixtures/selfhost-contract-v1.json` instead of scattering constants across tests
- Keep fixture inputs ASCII and transport-safe unless a protocol requirement needs otherwise
- Treat fixture updates as contract changes: update this document, fixture JSON, and the tests together

## v0.9.0 dual protocol contract (P0 / P1)

This section freezes inputs and outputs for subsequent implementation. The deployed paths still use the v0.8 contract above. [@zerolink/shared/pq1](../packages/shared/src/pq1.ts) provides validation and byte construction only. It activates no routes, migrations, production timers or browser fallback.

### Suites and dispatch

| Surface | RSA | pq1 |
| --- | --- | --- |
| Immutable `cryptoSuite` | `RSA-OAEP-256` | `MLKEM768-X25519` |
| Share and manage | `/s/:uuid#k=…[&af=…]` and `/m/:uuid[#wk=…]` | `/s/pq1/:uuid#k=…&af=…` and `/m/pq1/:uuid[#wk=…]` |
| Creation POST | `/api/create_begin/:uuid` | `/api/pq1/create_begin/:uuid` |
| Receiver and payload | Original JWK, SPKI fingerprint and `encContentKey` | `receiverPubRaw`, domain-separated fingerprint, one `kemCiphertext` and `kdfSalt` per delivery |

- Select legacy parsing only on the old creation path, for a known RSA channel or for a valid historical record or local key with no pq1 markers. Preserve old requests, responses, WS, AAD, fingerprints, signatures and storage. Missing, null, unknown or conflicting fields never trigger fallback. Apply rate and byte limits before `parseChannelJson` on the raw JSON. Reject duplicate keys at all depths, including escaped aliases, mixed suites and unknown pq1 fields before schema stripping.
- The pq1 path reveals the suite. First lock requires exactly one valid `k` and `af`, optionally restored from one validated session. Retain local pins across fragment removal. Quick uses one original-format `wk`, Secure uses a passkey. Check suite, UUID and both exact same-origin URLs without queries or fragments before appending fragments. Keep fragments, key material, passwords and plaintext out of requests, logs and traces. Changing suites requires a new channel.
- Reuse the remaining endpoints, error envelope, challenges, cookies, nonces and version rules above. Every pq1 channel JSON object at the top level carries the suite, except policy, file policy, heartbeat, close frames and errors. GET dispatches by stored record. Clients check the path and local expectations. For POST, match path, request, record and intent UUIDs and suites wherever present before mutations or challenge consumption. Stop on an old backend's 404.
- Creation begin supplies explicit TTL. Check the echoed UUID and suite before creating credentials. Finish echoes both too. A placeholder with an empty lock key has no completed creation. Lock and management begin carry UUID and suite. Recompute the fingerprint on lock commit. Management begin returns the raw key and fingerprint together only after lock. Quick allows password or WebAuthn, Secure requires WebAuthn. Keep the `softkey` alias for RSA only.
- pq1 public and WS `state_changed` carry record version. Omit the fingerprint in waiting and require it in locked and delivered. Subscribe binds UUID and suite. Updates are informational and cannot switch suites on reordering. Bind file initiate and complete to `channelUuid`, suite and upload session. Complete supplies explicit `chunkCount`. Retain ownership, ETag, hash, limits, order and download authorization checks. See [strict schemas](../packages/shared/src/pq1-schemas.ts) for field layouts.

### pq1 byte specification

`||` concatenates bytes. `D(x)` means UTF-8 of `ZeroLink/pq1/MLKEM768-X25519/`, the ASCII purpose name and one zero byte. This function is independent of deadline D below. `H` is SHA-256. `J` is compact UTF-8 JSON with recursively sorted keys and preserved array order. Protocol keys and signed strings use ASCII. Storage keys permit letters, digits and `_./-`. Integers use decimal notation from 0 through 2^53−1 with no sign, fraction or exponent. Timestamps use UTC Unix milliseconds. A UUID is 21 literal NanoID characters. Digests, fingerprints and lock proofs use lowercase hex and retain ASCII encoding in concatenations. Other binary fields use unpadded canonical Base64URL with zero unused bits. Decode these before concatenation, keeping encoded strings inside JSON.

| Result | Input and calculation |
| --- | --- |
| Receiver fingerprint | `hex(H(D(receiver) || raw-public[1216]))` |
| Lock key | `H(D(lock-key) || uuid || k[32])` |
| Lock proof | `hex(HMAC-SHA-256(lockKey, D(lock-proof) || J({uuid,lockChallengeId,lockChallenge,receiverPubFpr})))`, 16-byte ID and 32-byte challenge |
| Local seed AAD | `D(seed) || J({uuid,receiverPubFpr,format:"raw-seed-v1"})` |
| Material digest | `materialHash = hex(H(D(material) || kemCiphertext[1120] || kdfSalt[32]))` |
| Context C | `{uuid,version,receiverPubFpr,payloadKind,materialHash}` using the pre-commit update intent version |
| HKDF info and text AAD | `D(content-key) || J(C)` and `D(text) || J(C)` respectively. Text `aad` must equal the Base64URL of the recomputed bytes |
| Chunk AAD and IV | `D(chunk) || J({...C,index,chunkCount,chunkSizeBytes,totalPlaintextBytes})`. XOR the random 12-byte base IV with the zero-based uint32 index left-padded to 96 bits in big-endian order |
| Intent digest | `intentHash = hex(H(J(intent)))`, including suite, UUID, operation, version, timestamp and a 24-byte nonce |
| Update challenge | `H(D(update) || uuid || intentHash)` for the detached delivery proof |
| Delete challenge | `H(D(delete) || uuid || challengeId[16] || intentHash || seed[32])`, with management authentication only |

1. Generate receiver keys with native WebCrypto. Wrap the exported 32-byte raw-seed with Argon2id v19 (65536 KiB, 3 passes, parallelism 1, independent 16-byte salt, 32-byte output) and AES-256-GCM (random 12-byte IV, 16-byte tag). Preserve IndexedDB `zerolink-crypto` / `receiver-keys` / v1 / UUID. Add a pending entry transactionally, wait for commit, then verify non-extractable private key recovery before lock. Confirm only on matching fingerprint. Preserve ambiguous results, prevent overwrite and avoid bulk migration.
2. Encapsulate once per update for a whole text or file. Use a non-extractable HKDF base key, fresh 32-byte salt and HKDF-SHA-256 to derive a non-extractable AES-256-GCM key. Keep original text padding and file envelope. Append the tag to ciphertext. Chunk count is the ceiling of total plaintext bytes divided by chunk size. All but the last chunk are full, each gains a 16-byte tag. Retry identical bytes or restart with fresh encapsulation and IV.
3. Updates also sign the receiver fingerprint, mandatory `payloadKind`, `expireAt` (integer or explicit null) and exactly one complete `cipherBundle` or `fileRef`. Deletes have no payload. Password mode signs raw challenge bytes using ES256 with a 64-byte P1363 signature in lowercase hex. WebAuthn retains challenge, RP and origin binding. Increment record version on successful delivery. Rebuild the signed intent using `deliveryAuth.meta.version === cipherVersion`. Verify suite, receiver, pinned sender SPKI fingerprint, signature, hashes and replay state before decryption. Store `lastAcceptedDelivery = {version,deliveryHash:intentHash,acceptedAt}` only after complete success. Reject older versions and differing hashes at the same version. Only RSA allows the legacy path with both pin and proof absent.
4. The server holds the lock verifier, so it cannot independently establish receiver identity. Recompute the fingerprint from the key and compare the safety code out of band. Trust in the frontend and original link is required. Management and release signatures remain classical. Status and authenticated deletion remain available without KEM support. Distinguish browser capability, lost keys and authentication failure. Preserve nonterminal records on failure.

### Policy and deadline

`GET /api/crypto_policy` returns `Cache-Control: no-store` and `{ok:true,createPolicy,serverTime,rsaSunsetAt}`. Times use milliseconds, with null for an unset deadline. Clients display policy. Servers enforce it at both begin and finish commit. Select deployment from trusted configuration. Configuration timestamps use `YYYY-MM-DDTHH:mm:ss[.SSS]Z`.

- Official activation T0 comes from the fixed release record `activatedAt`. Require explicit `CRYPTO_CREATE_POLICY=pq-only` and `RSA_SUNSET_AT=D=T0+604800000 ms`. Allow RSA creation before T0 and only pq1 from T0. Reject unfinished RSA creations crossing T0. Restarts, patches and rollback cannot move T0 or postpone D.
- Self-host defaults to `dual` with no deadline. `rsa-only` and `pq-only` affect creation only. An independent deadline requires `pq-only`. Invalid or contradictory settings block startup or release. Pause creation on unknown policy and retain the last valid policy for existing channels.
- Recheck current expiry before every access, commit and authorization. Reads use current expiry. On delivery an explicit null restores `createdAt + ttl`, while an integer selects the signed instant. Only RSA applies `min(protocol expiry, D)` without editing signed `expireAt`. At expiry, deny status, management, ciphertext, realtime and file proxy operations. Never resurrect expired or deleted records. Cap challenges and grants. Reject an unsafe cutoff if prior S3 presigned URLs cannot expire or be revoked in time. Close WS and clean up asynchronously and idempotently. Previously downloaded bytes cannot be recalled.
- Retain `{ok:false,code}`. Malformed or mixed structures give 400 `BAD_REQUEST`, forbidden creation gives 403 `CRYPTO_CREATE_FORBIDDEN`, valid but conflicting suites give 409 `CRYPTO_SUITE_MISMATCH`, and unavailable policy gives 503 `CRYPTO_POLICY_UNAVAILABLE`. Terminal 404 `NOT_FOUND` takes priority. Preserve authentication errors without disclosing underlying decryption details.

### Verification and review scope

The [v0.8.0 synthetic fixture](../protocol-fixtures/rsa-v0.8.0.json) uses crypto functions from tag commit `9e3a4d1` and contains wrapped test keys, historical links, signed text and a two-chunk file. The original v1 vectors are unchanged. The [pq1 fixture](../protocol-fixtures/pq1.json) uses the first two public cases from [X-Wing draft 11 Appendix C](https://datatracker.ietf.org/doc/html/draft-connolly-cfrg-xwing-kem-11#appendix-C). Parameters follow the [Chrome guide](https://developer.chrome.com/docs/modern-web-guidance/guides/security/client-side-encryption) and [WebCrypto draft](https://wicg.github.io/webcrypto-modern-algos/). Incompatible changes require a new identifier.

- `pnpm test` checks legacy recovery, policy boundaries and damaged inputs. `pnpm test:protocol` requires a dedicated test database and recomputes vectors separately in Worker tests and Go. No new production route or database migration is included.
- Set `PQ1_BROWSER_A` and `PQ1_BROWSER_B` to distinct browser executables and run `pnpm --filter @zerolink/frontend test:e2e:pq1`. Missing native support or equal builds fail the test. It uses temporary profiles, real IndexedDB, process restarts and no traces. Tested both ways on Chrome 159.0.8154.108 and Brave (Chromium 159.0.8154.59), with Chromium 145.0.7632.6 as a negative control. Set `PQ1_BROWSER_LEGACY` to an unsupported Chromium executable to reproduce that control. If omitted, the test simulates a key generation failure in bundled Chromium.
- This review covers protocol bytes and design boundaries. Production deadline enforcement, live storage upgrades, mobile devices, in-place rollback and independent security review remain integration and release checks.
