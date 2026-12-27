package store

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestRSASunsetPreflight(t *testing.T) {
	db := openTestDatabase(t)
	resetTestTables(t, db)
	ctx := t.Context()
	resetHorizon := func() {
		if _, err := db.pool.Exec(context.Background(), "DELETE FROM service_metadata WHERE metadata_key='rsa_presign_until_ms'"); err != nil {
			t.Error(err)
		}
	}
	resetHorizon()
	t.Cleanup(resetHorizon)
	now := time.Now().UTC().Truncate(time.Millisecond)
	old := now.Add(time.Hour)
	for _, suite := range []string{CryptoSuiteRSA, CryptoSuitePQ1} {
		if err := db.WithChannelTx(ctx, suite, func(ctx context.Context, tx *ChannelTx) error {
			_, err := tx.SaveChannel(ctx, Channel{CryptoSuite: suite, UUID: suite, State: ChannelStateWaiting, SecurityProfile: SecurityProfileQuick, CreatedAt: now, ExpiresAt: old, TTLMS: 3600000})
			if err != nil {
				return err
			}
			_, err = tx.SaveChallenge(ctx, ActiveChallenge{Kind: ChallengeKindLock, IssuedAt: &now, ChallengeID: stringPtrValue("id"), ChallengeValue: stringPtrValue("value"), ExpiresAt: &old})
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	check := func(rsa time.Time) {
		t.Helper()
		for _, suite := range []string{CryptoSuiteRSA, CryptoSuitePQ1} {
			want := old
			if suite == CryptoSuiteRSA {
				want = rsa
			}
			var ch, challenge time.Time
			err := db.pool.QueryRow(ctx, "SELECT c.expires_at, a.expires_at FROM channels c JOIN active_challenges a ON c.uuid=a.channel_id WHERE c.uuid=$1", suite).Scan(&ch, &challenge)
			if err != nil || !ch.Equal(want) || !challenge.Equal(want) {
				t.Fatalf("expiry %s = %v %v want %v: %v", suite, ch, challenge, want, err)
			}
		}
	}
	if err := db.PrepareRSASunset(ctx, now.Add(time.Minute), now); err == nil || !strings.Contains(err.Error(), "RSA_SUNSET_AT") {
		t.Fatalf("accepted unknown legacy grants: %v", err)
	}
	check(old)
	if err := db.PrepareRSASunset(ctx, time.Time{}, now); err != nil {
		t.Fatal(err)
	}
	check(old)
	later := now.Add(16 * time.Minute)
	if err := db.RecordRSAGrant(ctx, later); err != nil {
		t.Fatal(err)
	}
	if err := db.RecordRSAGrant(ctx, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := db.PrepareRSASunset(ctx, later.Add(-time.Millisecond), now); err == nil {
		t.Fatal("shortened deadline with outstanding grants")
	}
	check(old)
	for _, start := range []time.Time{now, later.Add(-time.Second), later.Add(time.Minute)} {
		if err := db.PrepareRSASunset(ctx, later, start); err != nil {
			t.Fatal(err)
		}
		check(later)
	}
	if err := db.PrepareRSASunset(ctx, time.Time{}, later.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	check(later)
	if _, err := db.SweepExpiredChannels(ctx, later); err != nil {
		t.Fatal(err)
	}
	assertNoChannelRow(t, db, CryptoSuiteRSA)
	assertChannelRow(t, db, CryptoSuitePQ1)
}

// An old request could finish signing after the channel was deleted.
func TestLegacyTombstoneSeedsGrantBoundOnce(t *testing.T) {
	db := openTestDatabase(t)
	resetTestTables(t, db)
	ctx := t.Context()
	const clear = "DELETE FROM service_metadata WHERE metadata_key='rsa_presign_until_ms'"
	if _, err := db.pool.Exec(ctx, clear); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := db.pool.Exec(context.Background(), clear); err != nil {
			t.Error(err)
		}
	})
	now := time.Now().UTC().Truncate(time.Millisecond)
	if _, err := db.pool.Exec(ctx, "INSERT INTO terminal_tombstones (channel_id,reason,finalized_at) VALUES ('old','deleted',$1)", now.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := db.PrepareRSASunset(ctx, now, now); err == nil {
		t.Fatal("ignored legacy tombstones")
	}
	if err := db.PrepareRSASunset(ctx, now, now.Add(15*time.Minute)); err != nil {
		t.Fatal(err)
	}
}
