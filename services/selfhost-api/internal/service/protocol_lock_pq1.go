package service

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store"
)

func pq1Domain(purpose string) []byte {
	return []byte("ZeroLink/pq1/" + pqSuite + "/" + purpose + "\x00")
}

func (in LockCommitInput) verifyPQ1Lock(challenge, lockKey string) error {
	if !canonicalBytes(lockKey, 32) || !canonicalBytes(challenge, createChallengeBytes) {
		return challengeInvalid("invalid stored lock challenge")
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(in.ReceiverPubRaw)
	if err != nil || len(raw) != 1216 {
		return badRequest("invalid receiver public key")
	}
	sum := sha256.Sum256(append(pq1Domain("receiver"), raw...))
	if !constantTimeEqualString(hex.EncodeToString(sum[:]), in.ReceiverPubFpr) {
		return lockForbidden("receiver fingerprint mismatch")
	}
	fields, err := json.Marshal(map[string]string{
		"uuid":            in.UUID,
		"lockChallengeId": in.LockChallengeID,
		"lockChallenge":   challenge,
		"receiverPubFpr":  in.ReceiverPubFpr,
	})
	if err != nil {
		return err
	}
	key, err := base64.RawURLEncoding.DecodeString(lockKey)
	if err != nil {
		return err
	}
	mac := hmac.New(sha256.New, key)
	mac.Write(pq1Domain("lock-proof"))
	mac.Write(fields)
	if !constantTimeEqualString(hex.EncodeToString(mac.Sum(nil)), in.LockProof) {
		return lockForbidden("lock proof mismatch")
	}
	return nil
}

func (in LockCommitInput) bindReceiver(channel *store.Channel, challenge string) error {
	if in.CryptoSuite == pqSuite {
		if err := in.verifyPQ1Lock(challenge, *channel.LockKey); err != nil {
			return err
		}
		channel.ReceiverPubRaw = stringPtr(in.ReceiverPubRaw)
		return nil
	}
	expected, err := computeLockProof(in.UUID, in.LockChallengeID, challenge, *channel.LockKey)
	if err != nil {
		return err
	}
	if !constantTimeEqualString(expected, in.LockProof) {
		return lockForbidden("lock proof mismatch")
	}
	fingerprint, err := computeReceiverFingerprint(in.ReceiverPubJWK)
	if err != nil || !constantTimeEqualString(fingerprint, in.ReceiverPubFpr) {
		return lockForbidden("receiver public key mismatch")
	}
	channel.ReceiverPubJWK, err = json.Marshal(in.ReceiverPubJWK)
	return err
}
