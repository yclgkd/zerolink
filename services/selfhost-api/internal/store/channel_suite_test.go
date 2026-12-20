package store

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestChannelSuitePersistence(t *testing.T) {
	db := openTestDatabase(t)
	resetTestTables(t, db)
	ctx := context.Background()
	for _, suite := range []string{CryptoSuiteRSA, CryptoSuitePQ1} {
		now := time.Now().UTC()
		ch := Channel{UUID: suite, State: ChannelStateWaiting, CreatedAt: now, ExpiresAt: now.Add(time.Hour), TTLMS: 3600000, SecurityProfile: SecurityProfileQuick}
		if suite == CryptoSuitePQ1 {
			ch.CryptoSuite = suite
		}
		save := func() error {
			return db.WithChannelTx(ctx, ch.UUID, func(ctx context.Context, tx *ChannelTx) error {
				_, err := tx.SaveChannel(ctx, ch)
				return err
			})
		}
		if err := save(); err != nil {
			t.Fatal(err)
		}
		ch.CryptoSuite = CryptoSuitePQ1
		if suite == CryptoSuitePQ1 {
			ch.CryptoSuite = CryptoSuiteRSA
		}
		if err := save(); err == nil {
			t.Fatal("suite switch accepted")
		}
		ch.CryptoSuite = suite
		ch.State = ChannelStateLocked
		ch.ReceiverPubFpr = stringPtrValue("fingerprint")
		ch.LockedAt = &now
		ch.ReceiverPubRaw = stringPtrValue(strings.Repeat("A", 1622))
		ch.ReceiverPubJWK = []byte(`{"kty":"RSA"}`)
		if err := save(); err == nil {
			t.Fatal("mixed identity accepted")
		}
		if suite == CryptoSuitePQ1 {
			ch.ReceiverPubJWK = nil
		} else {
			ch.ReceiverPubRaw = nil
		}
		if err := save(); err != nil {
			t.Fatal(err)
		}
		if err := db.WithChannelTx(ctx, ch.UUID, func(ctx context.Context, tx *ChannelTx) error {
			loaded, err := tx.GetChannel(ctx)
			if err != nil {
				return err
			}
			if loaded == nil || loaded.CryptoSuite != suite || (loaded.ReceiverPubRaw != nil) != (suite == CryptoSuitePQ1) || (loaded.ReceiverPubJWK != nil) != (suite == CryptoSuiteRSA) {
				t.Fatal("receiver failed to round trip")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	if result, err := RunMigrations(ctx, db); err != nil || len(result.Applied) != 0 {
		t.Fatalf("repeated migration: %v %v", result, err)
	}
}

// Recreate the released schema inside a rolled-back namespace, including an
// already delivered legacy record whose signed JSON must survive the upgrade.
func TestLegacyChannelUpgrade(t *testing.T) {
	db := openTestDatabase(t)
	ctx := context.Background()
	tx, err := db.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	run := func(query string) {
		t.Helper()
		if _, err := tx.Exec(ctx, query); err != nil {
			t.Fatal(err)
		}
	}
	run("CREATE SCHEMA fixture_v08; SET LOCAL search_path TO fixture_v08")
	files, err := loadMigrationFiles()
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		if file.Version == "000006" {
			run(`INSERT INTO channels (uuid, state, created_at, expires_at, ttl_ms, security_profile,
        receiver_pub_jwk, receiver_pub_fpr, locked_at, cipher_bundle, delivered_at, version)
       VALUES ('legacy', 'delivered', now(), now()+interval '1 hour', 3600000, 'quick',
        '{"kty":"RSA"}', 'fpr', now(), '{"ciphertext":"original"}', now(), 1)`)
			run(file.SQL)
			break
		}
		run(file.SQL)
	}
	var intact bool
	err = tx.QueryRow(ctx, `SELECT crypto_suite='RSA-OAEP-256' AND receiver_pub_raw IS NULL
    AND receiver_pub_jwk->>'kty'='RSA' AND cipher_bundle->>'ciphertext'='original'
    FROM channels WHERE uuid='legacy'`).Scan(&intact)
	if err != nil || !intact {
		t.Fatalf("legacy upgrade: intact=%v err=%v", intact, err)
	}
}
