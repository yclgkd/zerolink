package service

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/webauthn"
)

type lockVector struct {
	ReceiverPubRaw string
	Lock           struct{ UUID, ReceiverPubFpr, LockChallengeID, LockChallenge, LockKey, LockProof string }
}

func TestPQ1LockVectors(t *testing.T) {
	data, err := os.ReadFile("../../../../protocol-fixtures/pq1.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures struct{ Text, File lockVector }
	if err := json.Unmarshal(data, &fixtures); err != nil {
		t.Fatal(err)
	}
	for _, v := range []lockVector{fixtures.Text, fixtures.File} {
		l := v.Lock
		input := LockCommitInput{UUID: l.UUID, CryptoSuite: pqSuite, ReceiverPubRaw: v.ReceiverPubRaw, ReceiverPubFpr: l.ReceiverPubFpr, LockChallengeID: l.LockChallengeID, LockProof: l.LockProof}
		if err := input.Validate(); err != nil {
			t.Fatal(err)
		}
		if err := input.verifyPQ1Lock(l.LockChallenge, l.LockKey); err != nil {
			t.Fatal(err)
		}
		input.ReceiverPubFpr = strings.Repeat("0", 64)
		requireProtocolError(t, input.verifyPQ1Lock(l.LockChallenge, l.LockKey), "LOCK_FORBIDDEN", 403)
		input.ReceiverPubFpr = l.ReceiverPubFpr
		input.UUID = strings.Repeat("x", 21)
		requireProtocolError(t, input.verifyPQ1Lock(l.LockChallenge, l.LockKey), "LOCK_FORBIDDEN", 403)
	}
}

func TestPQ1LockChallengeRetry(t *testing.T) {
	db := openTestDatabase(t)
	resetTestTables(t, db)
	ctx := context.Background()
	svc := NewProtocolService(db, ProtocolConfig{RPID: "localhost", Verifier: webauthn.NoopVerifier{}})
	id := strings.Repeat("q", 21)
	now, ttl := time.Now().UnixMilli(), channelTTLOneHourMS
	if _, err := svc.CreateBegin(ctx, CreateBeginInput{CryptoSuite: pqSuite, UUID: id, Timestamp: &now, SecurityProfile: "quick", TTL: &ttl}); err != nil {
		t.Fatal(err)
	}
	_, jwk := generateSoftkeyKeyPair(t)
	if _, err := svc.CreateFinish(ctx, CreateFinishInput{CryptoSuite: pqSuite, UUID: id, Timestamp: &now, AdminMode: "password", SoftkeyPubJWK: jwk, LockKeyB64u: encodeBase64URL(make([]byte, 32))}); err != nil {
		t.Fatal(err)
	}
	in := LockBeginInput{UUID: id, CryptoSuite: pqSuite}
	first, err := svc.LockBegin(ctx, in)
	if err != nil || first.CryptoSuite != pqSuite {
		t.Fatalf("begin: %v", err)
	}
	_, err = svc.LockBegin(ctx, LockBeginInput{UUID: id})
	requireProtocolError(t, err, "CRYPTO_SUITE_MISMATCH", 409)
	_, err = svc.LockCommit(ctx, LockCommitInput{UUID: id, CryptoSuite: pqSuite, LockedAt: now, LockChallengeID: first.LockChallenge.ID, LockProof: strings.Repeat("a", 64), ReceiverPubFpr: strings.Repeat("a", 64), ReceiverPubRaw: encodeBase64URL(make([]byte, 1216))})
	requireProtocolError(t, err, "LOCK_FORBIDDEN", 403)
	retry, err := svc.LockBegin(ctx, in)
	if err != nil || first.LockChallenge != retry.LockChallenge {
		t.Fatalf("failed lock consumed challenge: %v", err)
	}
}
