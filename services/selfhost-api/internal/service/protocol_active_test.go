package service

import (
	"strings"
	"testing"
	"time"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store"
)

func TestActiveChannelCapsChallengesAndRejectsLateCommit(t *testing.T) {
	db := openTestDatabase(t)
	resetTestTables(t, db)
	ctx := t.Context()
	svc := NewProtocolService(db, ProtocolConfig{RPID: "localhost", CommitTokenSecret: strings.Repeat("s", 64)}).(*ProtocolService)
	now := time.Now().UTC().Truncate(time.Millisecond)
	svc.now = func() time.Time { return now }
	id := strings.Repeat("r", 21)
	_, key := generateSoftkeyKeyPair(t)
	createPasswordChannel(t, svc, id, now.UnixMilli(), key)
	expiry := now.Add(12 * time.Second)
	if _, err := db.Pool().Exec(ctx, "UPDATE channels SET expires_at=$1 WHERE uuid=$2", expiry, id); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		lock, err := svc.LockBegin(ctx, LockBeginInput{UUID: id, RateLimitSubject: "test"})
		if err != nil || lock.LockChallenge.ExpiresAt != expiry.UnixMilli() || lock.CommitCookieSignal == nil || lock.CommitCookieSignal.Exp != expiry.UnixMilli() {
			t.Fatalf("lock deadline: %v %v", lock.LockChallenge.ExpiresAt, err)
		}
		compound, err := svc.CompoundBegin(ctx, CompoundBeginInput{UUID: id, RateLimitSubject: "test"})
		if err != nil || compound.Challenge.ExpiresAt != expiry.UnixMilli() || compound.CommitCookieSignal == nil || compound.CommitCookieSignal.Exp != expiry.UnixMilli() {
			t.Fatalf("compound deadline: %v %v", compound.Challenge.ExpiresAt, err)
		}
	}
	// A slow delivery cannot extend a channel past its current expiry.
	err := svc.withActiveChannel(ctx, id, func(op *channelOperation) error {
		op.channel.ExpiresAt = expiry.Add(time.Hour)
		if _, err := op.tx.SaveChannel(ctx, *op.channel); err != nil {
			return err
		}
		now = expiry
		return nil
	})
	requireProtocolError(t, mapProtocolError(err), "NOT_FOUND", 404)
	_, err = svc.RealtimeState(ctx, id)
	requireProtocolError(t, err, "NOT_FOUND", 404)
	var reason string
	if err := db.Pool().QueryRow(ctx, "SELECT reason FROM terminal_tombstones WHERE channel_id=$1", id).Scan(&reason); err != nil || reason != string(store.TerminalReasonExpired) {
		t.Fatalf("missing terminal record: %v %v", reason, err)
	}
}
