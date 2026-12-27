package service

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/config"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/webauthn"
)

func TestSelfHostCreationPolicy(t *testing.T) {
	db := openTestDatabase(t)
	resetTestTables(t, db)
	ctx := context.Background()
	const origin = "https://host.test"
	newService := func(mode string) Protocol {
		return NewProtocolService(db, ProtocolConfig{RPOrigin: origin, RPID: "host.test", Crypto: config.CryptoPolicy{CreatePolicy: mode}, Verifier: webauthn.NoopVerifier{}})
	}
	now := time.Now().UnixMilli()
	ttl := channelTTLSevenDaysMS
	for _, suite := range []string{"", pqSuite} {
		pq := suite == pqSuite
		id := strings.Repeat(ternary(pq, "p", "r"), 21)
		allowed := newService(ternary(pq, "pq-only", "rsa-only"))
		blocked := newService(ternary(pq, "rsa-only", "pq-only"))
		request := CreateBeginInput{UUID: id, CryptoSuite: suite, TTL: &ttl, SecurityProfile: "quick", Timestamp: &now}
		_, err := blocked.CreateBegin(ctx, request)
		requireProtocolError(t, err, "CRYPTO_CREATE_FORBIDDEN", 403)
		begin, err := newService("").CreateBegin(ctx, request)
		if err != nil || begin.CryptoSuite != suite || begin.UUID != ternary(pq, id, "") {
			t.Fatalf("begin %s: %v", suite, err)
		}
		other := request
		other.CryptoSuite = ternary(pq, "", pqSuite)
		_, err = newService("").CreateBegin(ctx, other)
		requireProtocolError(t, err, "CRYPTO_SUITE_MISMATCH", 409)
		_, err = allowed.PublicStatus(ctx, id)
		requireProtocolError(t, err, "NOT_FOUND", 404)
		_, jwk := generateSoftkeyKeyPair(t)
		finish := CreateFinishInput{UUID: id, AdminMode: "password", Timestamp: &now, LockKeyB64u: encodeBase64URL(make([]byte, 32)), SoftkeyPubJWK: jwk, CryptoSuite: ternary(pq, "", pqSuite)}
		_, err = allowed.CreateFinish(ctx, finish)
		requireProtocolError(t, err, "CRYPTO_SUITE_MISMATCH", 409)
		finish.CryptoSuite = suite
		if pq {
			invalid, key := finish, *jwk
			key.X, key.Y = finish.LockKeyB64u, finish.LockKeyB64u
			invalid.SoftkeyPubJWK = &key
			_, err = allowed.CreateFinish(ctx, invalid)
			requireProtocolError(t, err, "BAD_REQUEST", 400)
		}
		_, err = blocked.CreateFinish(ctx, finish)
		requireProtocolError(t, err, "CRYPTO_CREATE_FORBIDDEN", 403)
		created, err := allowed.CreateFinish(ctx, finish)
		if err != nil || created.CryptoSuite != suite || created.ShareURL != origin+"/s/"+ternary(pq, "pq1/", "")+id || created.ManageURL != origin+"/m/"+ternary(pq, "pq1/", "")+id {
			t.Fatalf("finish %s: %v", suite, err)
		}
		status, err := blocked.PublicStatus(ctx, id)
		if err != nil || status.CryptoSuite != suite || (status.Version != nil) != pq {
			t.Fatalf("creation policy affected existing record: %v", err)
		}
		expired := allowed.(*ProtocolService)
		expired.now = func() time.Time { return time.Now().Add(8 * 24 * time.Hour) }
		_, err = expired.CreateBegin(ctx, request)
		requireProtocolError(t, err, "NOT_FOUND", 404)
		_, err = blocked.CreateBegin(ctx, request)
		requireProtocolError(t, err, "NOT_FOUND", 404)
	}
}
