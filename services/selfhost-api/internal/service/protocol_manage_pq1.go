package service

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store"
)

const pq1MaxInteger = 1<<53 - 1

func canonicalPQ1Value(value string) bool {
	return value != "" && canonicalBytes(value, base64.RawURLEncoding.DecodedLen(len(value)))
}

func (a AssertionJSON) validPQ1() bool {
	response := a.Response
	return a.ID == a.RawID && canonicalPQ1Value(a.ID) &&
		canonicalPQ1Value(response.ClientDataJSON) && canonicalPQ1Value(response.AuthenticatorData) &&
		canonicalPQ1Value(response.Signature) && (response.UserHandle == nil || canonicalPQ1Value(*response.UserHandle))
}

func (bundle CipherBundle) validPQ1() bool {
	padded := int64(base64.RawURLEncoding.DecodedLen(len(bundle.Ciphertext))) - aesGCMTagBytes
	return bundle.EncContentKey == "" && canonicalBytes(bundle.IV, 12) &&
		canonicalBytes(bundle.KEMCiphertext, 1120) && canonicalBytes(bundle.KDFSalt, 32) &&
		canonicalPQ1Value(bundle.AAD) && canonicalPQ1Value(bundle.Ciphertext) &&
		isLowerHex(bundle.CiphertextHash, 64) && (bundle.PadBlock == 4096 || bundle.PadBlock == 8192) &&
		padded > 0 && padded%bundle.PadBlock == 0
}

func pq1TextAAD(bundle CipherBundle, intent ManageIntent, receiverPubFpr string) (string, error) {
	kem, err := base64.RawURLEncoding.Strict().DecodeString(bundle.KEMCiphertext)
	if err != nil {
		return "", err
	}
	salt, err := base64.RawURLEncoding.Strict().DecodeString(bundle.KDFSalt)
	if err != nil {
		return "", err
	}
	material := sha256.Sum256(append(append(pq1Domain("material"), kem...), salt...))
	context, err := json.Marshal(map[string]any{
		"uuid":           intent.UUID,
		"version":        intent.Version,
		"receiverPubFpr": receiverPubFpr,
		"payloadKind":    "text",
		"materialHash":   hex.EncodeToString(material[:]),
	})
	if err != nil {
		return "", err
	}
	return encodeBase64URL(append(pq1Domain("text"), context...)), nil
}

func (input CompoundCommitInput) challengeBytes(challenge *store.ActiveChallenge) ([]byte, error) {
	if input.CryptoSuite == "" {
		return computeExpectedCompoundChallengeBytes(input.UUID, input.IntentHash, challenge, input.Intent.Op)
	}
	if input.CryptoSuite != pqSuite || (input.Intent.Op != "update" && input.Intent.Op != "delete") {
		return nil, badRequest("invalid pq1 compound request")
	}
	// Updates carry a detached proof. Only deletion binds the one-time challenge.
	hash := sha256.New()
	hash.Write(pq1Domain(input.Intent.Op))
	hash.Write([]byte(input.UUID))
	if input.Intent.Op == "delete" {
		if challenge == nil || challenge.ChallengeID == nil || challenge.ChallengeSeed == nil ||
			!canonicalBytes(*challenge.ChallengeID, compoundChallengeIDBytes) ||
			!canonicalBytes(*challenge.ChallengeSeed, createChallengeBytes) {
			return nil, challengeInvalid("invalid compound challenge")
		}
		id, _ := base64.RawURLEncoding.DecodeString(*challenge.ChallengeID)
		seed, _ := base64.RawURLEncoding.DecodeString(*challenge.ChallengeSeed)
		hash.Write(id)
		hash.Write([]byte(input.IntentHash))
		hash.Write(seed)
	} else {
		hash.Write([]byte(input.IntentHash))
	}
	return hash.Sum(nil), nil
}

func validatePQ1DeliveryProof(channel *store.Channel, mode string, meta, proof map[string]any) error {
	kind := "text"
	if len(channel.FileRef) > 0 {
		kind = "file"
	}
	nonce, _ := meta["nonce"].(string)
	expiry, present := meta["expireAt"]
	if channel.DeliveredAt == nil || channel.Version < 1 || channel.Version > pq1MaxInteger || len(meta) != 6 ||
		mode != string(resolveChannelAdminMode(channel)) ||
		meta["cryptoSuite"] != pqSuite || meta["payloadKind"] != kind ||
		meta["version"] != float64(channel.Version-1) || meta["timestamp"] != float64(channel.DeliveredAt.UnixMilli()) ||
		!canonicalBytes(nonce, 24) || !present || (expiry != nil && expiry != float64(channel.ExpiresAt.UnixMilli())) {
		return errors.New("invalid pq1 delivery metadata")
	}
	switch store.AdminMode(mode) {
	case store.AdminModeWebAuthn:
		if len(proof) != 3 {
			return errors.New("invalid pq1 assertion proof")
		}
		for _, key := range []string{"clientDataJSON", "authenticatorData", "signature"} {
			value, _ := proof[key].(string)
			if !canonicalPQ1Value(value) {
				return errors.New("invalid pq1 assertion proof")
			}
		}
	case store.AdminModePassword:
		signature, _ := proof["softkeySignature"].(string)
		if len(proof) != 1 || !isLowerHex(signature, 128) {
			return errors.New("invalid pq1 password proof")
		}
	default:
		return errors.New("invalid pq1 admin mode")
	}
	return nil
}
