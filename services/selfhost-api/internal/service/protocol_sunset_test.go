package service

import (
	"context"
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/config"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store"
)

func TestRSASunsetKeepsSignedExpiryAndDeniesAtDeadline(t *testing.T) {
	db := openTestDatabase(t)
	resetTestTables(t, db)
	ctx := t.Context()
	current := time.Now().UTC().Truncate(time.Millisecond)
	deadline := current.Add(30 * time.Second)
	setup := NewProtocolService(db, ProtocolConfig{RPID: "localhost"})
	id := strings.Repeat("u", 21)
	key, jwk := generateSoftkeyKeyPair(t)
	_, fingerprint := createAndLockPasswordChannel(t, setup, id, current.UnixMilli(), jwk)
	// Simulate a restart with a valid independent cutoff and no direct grants.
	if _, err := db.Pool().Exec(ctx, "INSERT INTO service_metadata (metadata_key,metadata_value) VALUES ('rsa_presign_until_ms','0') ON CONFLICT (metadata_key) DO UPDATE SET metadata_value='0'"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := db.Pool().Exec(context.Background(), "DELETE FROM service_metadata WHERE metadata_key='rsa_presign_until_ms'"); err != nil {
			t.Error(err)
		}
	})
	if err := db.PrepareRSASunset(ctx, deadline, current); err != nil {
		t.Fatal(err)
	}
	svc := NewProtocolService(db, ProtocolConfig{RPID: "localhost", Crypto: config.CryptoPolicy{CreatePolicy: "pq-only", RSASunsetAt: deadline}}).(*ProtocolService)
	svc.now = func() time.Time { return current }
	status, err := svc.PublicStatus(ctx, id)
	if err != nil || !status.ExpiresAt.Equal(deadline) {
		t.Fatalf("status %v %v", status, err)
	}
	var last CompoundCommitInput
	for i, expiry := range []string{"null", strconv.FormatInt(current.Add(24*time.Hour).UnixMilli(), 10)} {
		begin, err := svc.CompoundBegin(ctx, CompoundBeginInput{UUID: id})
		if err != nil || begin.Challenge.ExpiresAt != deadline.UnixMilli() {
			t.Fatalf("challenge %v %v", begin.Challenge.ExpiresAt, err)
		}
		intent := ManageIntent{
			UUID: id, Op: "update", Version: int64(i), Timestamp: current.UnixMilli(),
			Nonce:          encodeBase64URL([]byte("selfhost-sunset-00000" + strconv.Itoa(i))),
			ReceiverPubFpr: fingerprint,
			CipherBundle:   buildCipherBundle(t, id, int64(i), fingerprint, []byte("ciphertext")),
			ExpireAt:       json.RawMessage(expiry),
		}
		last = CompoundCommitInput{UUID: id, AdminMode: "password", Intent: intent, IntentHash: mustIntentHash(t, intent)}
		challenge, err := last.challengeBytes(&store.ActiveChallenge{ChallengeID: &begin.Challenge.ID, ChallengeSeed: &begin.Challenge.Seed})
		if err != nil {
			t.Fatal(err)
		}
		last.SoftkeySignature = signSoftkeyPayload(t, key, challenge)
		if _, err := svc.CompoundCommit(ctx, last); err != nil {
			t.Fatal(err)
		}
		fetched, err := svc.DecryptFetch(ctx, id)
		var proof struct{ Meta ManageIntent }
		if err != nil || !fetched.ExpiresAt.Equal(deadline) || json.Unmarshal(fetched.DeliveryAuth, &proof) != nil || string(proof.Meta.ExpireAt) != expiry {
			t.Fatalf("signed expiry lost for %s: %v", expiry, err)
		}
	}
	current = deadline.Add(-time.Millisecond)
	state, err := svc.RealtimeState(ctx, id)
	if err != nil || !state.ExpiresAt.Equal(deadline) {
		t.Fatalf("before deadline: %v", err)
	}
	current = deadline
	_, err = svc.CompoundCommit(ctx, last)
	requireProtocolError(t, err, "NOT_FOUND", 404)
	_, err = svc.CompoundBegin(ctx, CompoundBeginInput{UUID: id})
	requireProtocolError(t, err, "NOT_FOUND", 404)
	_, err = svc.DecryptFetch(ctx, id)
	requireProtocolError(t, err, "NOT_FOUND", 404)
	_, err = svc.RealtimeState(ctx, id)
	requireProtocolError(t, err, "NOT_FOUND", 404)
	_, err = setup.PublicStatus(ctx, id)
	requireProtocolError(t, err, "NOT_FOUND", 404)
}

func TestProtocolServiceProtocolRegressionSuiteRSAV080(t *testing.T) {
	var fixture struct {
		Envelope       struct{ UUID string }
		ReceiverPubJWK RSAPublicKeyJWK
		Text, File     DecryptFetchOutput
	}
	data, err := os.ReadFile("../../../../protocol-fixtures/rsa-v0.8.0.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	fpr, err := computeReceiverFingerprint(fixture.ReceiverPubJWK)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []DecryptFetchOutput{fixture.Text, fixture.File} {
		var auth struct {
			Meta   ManageIntent
			Signer struct{ SoftkeyPubJWK ECDSAPublicKeyJWK }
			Proof  struct{ SoftkeySignature string }
		}
		if err := json.Unmarshal(v.DeliveryAuth, &auth); err != nil {
			t.Fatal(err)
		}
		intent := auth.Meta
		if v.CryptoSuite != "" || fpr != v.ReceiverPubFpr || intent.Version != v.CipherVersion {
			t.Fatal("invalid legacy identity")
		}
		intent.UUID, intent.Op, intent.ReceiverPubFpr = fixture.Envelope.UUID, "update", fpr
		intent.CipherBundle, intent.FileRef = v.CipherBundle, v.FileRef
		if err := intent.Validate(); err != nil {
			t.Fatal(err)
		}
		empty := ""
		challenge, err := computeExpectedCompoundChallengeBytes(intent.UUID, mustIntentHash(t, intent), &store.ActiveChallenge{ChallengeID: &empty, ChallengeSeed: &empty}, intent.Op)
		if err != nil {
			t.Fatal(err)
		}
		if err := verifySoftkeySignature(auth.Signer.SoftkeyPubJWK, challenge, auth.Proof.SoftkeySignature); err != nil {
			t.Fatal(err)
		}
	}
}
