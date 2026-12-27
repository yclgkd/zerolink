-- name: AcquireChannelAdvisoryLock :exec
SELECT pg_advisory_xact_lock($1);

-- name: GetChannel :one
SELECT
  uuid,
  state,
  created_at,
  expires_at,
  ttl_ms,
  security_profile,
  admin_mode,
  admin_credential,
  lock_key,
  receiver_pub_jwk,
  receiver_pub_fpr,
  locked_at,
  cipher_bundle,
  update_delivery_proof,
  delivered_at,
  version,
  file_ref,
  crypto_suite,
  receiver_pub_raw
FROM channels
WHERE uuid = $1
LIMIT 1;

-- name: UpsertChannel :one
INSERT INTO channels (
  uuid,
  state,
  created_at,
  expires_at,
  ttl_ms,
  security_profile,
  admin_mode,
  admin_credential,
  lock_key,
  receiver_pub_jwk,
  receiver_pub_fpr,
  locked_at,
  cipher_bundle,
  update_delivery_proof,
  delivered_at,
  version,
  file_ref,
  crypto_suite,
  receiver_pub_raw
) VALUES (
  $1,
  $2,
  $3,
  $4,
  $5,
  $6,
  $7,
  $8,
  $9,
  $10,
  $11,
  $12,
  $13,
  $14,
  $15,
  $16,
  $17,
  $18,
  $19
)
ON CONFLICT (uuid) DO UPDATE SET
  state = EXCLUDED.state,
  crypto_suite = EXCLUDED.crypto_suite,
  receiver_pub_raw = EXCLUDED.receiver_pub_raw,
  created_at = EXCLUDED.created_at,
  expires_at = EXCLUDED.expires_at,
  ttl_ms = EXCLUDED.ttl_ms,
  security_profile = EXCLUDED.security_profile,
  admin_mode = EXCLUDED.admin_mode,
  admin_credential = EXCLUDED.admin_credential,
  lock_key = EXCLUDED.lock_key,
  receiver_pub_jwk = EXCLUDED.receiver_pub_jwk,
  receiver_pub_fpr = EXCLUDED.receiver_pub_fpr,
  locked_at = EXCLUDED.locked_at,
  cipher_bundle = EXCLUDED.cipher_bundle,
  file_ref = EXCLUDED.file_ref,
  update_delivery_proof = EXCLUDED.update_delivery_proof,
  delivered_at = EXCLUDED.delivered_at,
  version = EXCLUDED.version
RETURNING
  uuid,
  state,
  created_at,
  expires_at,
  ttl_ms,
  security_profile,
  admin_mode,
  admin_credential,
  lock_key,
  receiver_pub_jwk,
  receiver_pub_fpr,
  locked_at,
  cipher_bundle,
  update_delivery_proof,
  delivered_at,
  version,
  file_ref,
  crypto_suite,
  receiver_pub_raw;

-- name: DeleteChannel :exec
DELETE FROM channels
WHERE uuid = $1;

-- name: GetActiveChallenge :one
SELECT
  channel_id,
  kind,
  challenge_id,
  challenge_value,
  challenge_seed,
  issued_at,
  expires_at,
  consumed_at,
  commit_token_mode
FROM active_challenges
WHERE channel_id = $1
  AND kind = $2
LIMIT 1;

-- name: UpsertActiveChallenge :one
INSERT INTO active_challenges (
  channel_id,
  kind,
  challenge_id,
  challenge_value,
  challenge_seed,
  issued_at,
  expires_at,
  consumed_at,
  commit_token_mode
) VALUES (
  $1,
  $2,
  $3,
  $4,
  $5,
  $6,
  $7,
  $8,
  $9
)
ON CONFLICT (channel_id, kind) DO UPDATE SET
  challenge_id = EXCLUDED.challenge_id,
  challenge_value = EXCLUDED.challenge_value,
  challenge_seed = EXCLUDED.challenge_seed,
  issued_at = EXCLUDED.issued_at,
  expires_at = EXCLUDED.expires_at,
  consumed_at = EXCLUDED.consumed_at,
  commit_token_mode = EXCLUDED.commit_token_mode
RETURNING
  channel_id,
  kind,
  challenge_id,
  challenge_value,
  challenge_seed,
  issued_at,
  expires_at,
  consumed_at,
  commit_token_mode;

-- name: MarkChallengeConsumed :one
UPDATE active_challenges
SET consumed_at = $3
WHERE channel_id = $1
  AND kind = $2
RETURNING
  channel_id,
  kind,
  challenge_id,
  challenge_value,
  challenge_seed,
  issued_at,
  expires_at,
  consumed_at,
  commit_token_mode;

-- name: DeleteActiveChallenge :exec
DELETE FROM active_challenges
WHERE channel_id = $1
  AND kind = $2;

-- name: DeleteExpiredChallengesForChannel :execrows
DELETE FROM active_challenges
WHERE channel_id = $1
  AND expires_at IS NOT NULL
  AND expires_at <= $2;

-- name: ListExpiredChannelIDs :many
SELECT uuid
FROM channels
WHERE expires_at <= $1
ORDER BY uuid;

-- name: ListExpiredEphemeraChannelIDs :many
SELECT channel_id
FROM (
  SELECT active_challenges.channel_id
  FROM active_challenges
  WHERE active_challenges.expires_at IS NOT NULL
    AND active_challenges.expires_at <= $1
  UNION
  SELECT used_nonces.channel_id
  FROM used_nonces
  WHERE used_nonces.expires_at <= $1
) AS expired_ephemera
ORDER BY channel_id;

-- name: GetUsedNonce :one
SELECT
  channel_id,
  nonce,
  used_at,
  expires_at
FROM used_nonces
WHERE channel_id = $1
  AND nonce = $2
LIMIT 1;

-- name: UpsertUsedNonce :one
INSERT INTO used_nonces (
  channel_id,
  nonce,
  used_at,
  expires_at
) VALUES (
  $1,
  $2,
  $3,
  $4
)
ON CONFLICT (channel_id, nonce) DO UPDATE SET
  used_at = EXCLUDED.used_at,
  expires_at = EXCLUDED.expires_at
RETURNING
  channel_id,
  nonce,
  used_at,
  expires_at;

-- name: DeleteExpiredUsedNoncesForChannel :execrows
DELETE FROM used_nonces
WHERE channel_id = $1
  AND expires_at <= $2;

-- name: GetTerminalTombstone :one
SELECT
  channel_id,
  reason,
  finalized_at
FROM terminal_tombstones
WHERE channel_id = $1
LIMIT 1;

-- name: UpsertTerminalTombstone :one
INSERT INTO terminal_tombstones (
  channel_id,
  reason,
  finalized_at
) VALUES (
  $1,
  $2,
  $3
)
ON CONFLICT (channel_id) DO UPDATE SET
  finalized_at = terminal_tombstones.finalized_at
RETURNING
  channel_id,
  reason,
  finalized_at;

-- name: InitRSAGrantHorizon :exec
-- Before v0.9 the server did not track direct URLs. On an upgrade, allow
-- one full legacy upload lifetime after the previous server has stopped.
INSERT INTO service_metadata (metadata_key, metadata_value)
SELECT 'rsa_presign_until_ms',
  CASE WHEN EXISTS (SELECT 1 FROM channels WHERE crypto_suite = 'RSA-OAEP-256')
    OR EXISTS (SELECT 1 FROM terminal_tombstones)
  THEN sqlc.arg(legacy_until_ms)::bigint::text ELSE '0' END
ON CONFLICT (metadata_key) DO NOTHING;

-- name: RecordRSAGrant :execrows
UPDATE service_metadata
SET metadata_value = GREATEST(metadata_value::bigint, sqlc.arg(until_ms)::bigint)::text
WHERE metadata_key = 'rsa_presign_until_ms';

-- name: RSAGrantHorizon :one
SELECT metadata_value::bigint AS until_ms FROM service_metadata
WHERE metadata_key = 'rsa_presign_until_ms' FOR UPDATE;

-- name: CapRSAChannelExpiry :exec
UPDATE channels SET expires_at = sqlc.arg(deadline)::timestamptz
WHERE crypto_suite = 'RSA-OAEP-256' AND expires_at > sqlc.arg(deadline)::timestamptz;

-- name: CapRSAChallengeExpiry :exec
UPDATE active_challenges AS a SET expires_at = c.expires_at
FROM channels AS c WHERE a.channel_id = c.uuid AND c.crypto_suite = 'RSA-OAEP-256'
  AND a.expires_at > c.expires_at;
