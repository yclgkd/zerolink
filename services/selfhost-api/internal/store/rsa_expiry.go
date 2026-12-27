package store

import (
	"context"
	"fmt"
	"time"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store/sqlcgen"
)

// RecordRSAGrant saves one upper bound per batch before any direct URLs
// leave the server. A shorter download cannot replace a longer upload.
func (d *Database) RecordRSAGrant(ctx context.Context, until time.Time) error {
	n, err := sqlcgen.New(d.pool).RecordRSAGrant(ctx, until.UnixMilli())
	if err != nil {
		return err
	}
	if n != 1 {
		return fmt.Errorf("missing RSA grant horizon")
	}
	return nil
}

// PrepareRSASunset runs before the single-node API accepts traffic. Keep
// the initial legacy bound across failed starts so retries do not move it.
func (d *Database) PrepareRSASunset(ctx context.Context, deadline, now time.Time) error {
	legacyUntil := now.Add(15 * time.Minute)
	if err := sqlcgen.New(d.pool).InitRSAGrantHorizon(ctx, legacyUntil.UnixMilli()); err != nil {
		return err
	}
	if deadline.IsZero() {
		return nil
	}

	tx, err := d.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	q := sqlcgen.New(tx)
	until, err := q.RSAGrantHorizon(ctx)
	if err != nil {
		return err
	}
	if until > now.UnixMilli() && until > deadline.UnixMilli() {
		return fmt.Errorf("RSA_SUNSET_AT precedes existing S3 grants: choose a deadline at or after %s or wait until then before starting", time.UnixMilli(until).UTC().Format(time.RFC3339Nano))
	}
	if err := q.CapRSAChannelExpiry(ctx, requiredTimestamp(deadline)); err != nil {
		return err
	}
	if err := q.CapRSAChallengeExpiry(ctx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
