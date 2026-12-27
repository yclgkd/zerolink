package service

import (
	"crypto/elliptic"
	"encoding/base64"
	"math/big"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store"
)

const pqSuite = store.CryptoSuitePQ1

func canonicalBytes(value string, size int) bool {
	if len(value) != base64.RawURLEncoding.EncodedLen(size) {
		return false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(value)
	return err == nil && len(raw) == size
}

func suiteForWire(channel *store.Channel) string {
	if channel.CryptoSuite == store.CryptoSuiteRSA {
		return ""
	}
	return channel.CryptoSuite
}

func requireSuite(channel *store.Channel, suite string) error {
	if channel.LockKey == nil || *channel.LockKey == "" {
		return notFound("channel not created")
	}
	return matchSuite(channel, suite)
}

func matchSuite(channel *store.Channel, suite string) error {
	if suite != "" && suite != pqSuite {
		return badRequest("unknown crypto suite")
	}
	if suite != suiteForWire(channel) {
		return &ProtocolError{Status: 409, Code: "CRYPTO_SUITE_MISMATCH", Message: "channel suite mismatch"}
	}
	return nil
}

func (s *ProtocolService) checkCreation(suite string) error {
	if suite != "" && suite != pqSuite {
		return badRequest("unknown crypto suite")
	}
	switch s.cryptoPolicy.Mode() {
	case "dual":
		return nil
	case "rsa-only":
		if suite == "" {
			return nil
		}
	case "pq-only":
		if suite == pqSuite {
			return nil
		}
	default:
		return &ProtocolError{Status: 503, Code: "CRYPTO_POLICY_UNAVAILABLE", Message: "invalid creation policy"}
	}
	return &ProtocolError{Status: 403, Code: "CRYPTO_CREATE_FORBIDDEN", Message: "suite disabled for new channels"}
}

func validPQ1Registration(input CreateFinishInput) bool {
	if !canonicalBytes(input.LockKeyB64u, 32) {
		return false
	}
	switch input.AdminMode {
	case "password":
		key := input.SoftkeyPubJWK
		if input.Attestation != nil || key == nil || !canonicalBytes(key.X, 32) || !canonicalBytes(key.Y, 32) {
			return false
		}
		x, _ := base64.RawURLEncoding.DecodeString(key.X)
		y, _ := base64.RawURLEncoding.DecodeString(key.Y)
		return elliptic.P256().IsOnCurve(new(big.Int).SetBytes(x), new(big.Int).SetBytes(y))
	case "webauthn":
		a := input.Attestation
		if input.SoftkeyPubJWK != nil || a == nil || a.ID != a.RawID {
			return false
		}
		for _, v := range []string{a.ID, a.RawID, a.Response.ClientDataJSON, a.Response.AttestationObject} {
			if v == "" || !canonicalBytes(v, base64.RawURLEncoding.DecodedLen(len(v))) {
				return false
			}
		}
		return true
	}
	return false
}
