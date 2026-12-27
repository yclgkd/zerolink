package service

import (
	"context"
	"errors"
	"time"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store"
)

type channelOperation struct {
	tx              *store.ChannelTx
	channel         *store.Channel
	now             time.Time
	challengeExpiry time.Time
}

func (op *channelOperation) capChallenge(expiry time.Time) time.Time {
	if expiry.After(op.channel.ExpiresAt) {
		expiry = op.channel.ExpiresAt
	}
	expiry = expiry.Truncate(time.Millisecond)
	op.challengeExpiry = expiry
	return expiry
}

// Take time after acquiring the channel lock. Recheck both the previous
// expiry and any newly signed expiry before allowing the transaction to
// commit, including after external file verification or authentication.
func (s *ProtocolService) withActiveChannel(ctx context.Context, id string, run func(*channelOperation) error) error {
	missing := false
	err := s.db.WithChannelTx(ctx, id, func(ctx context.Context, tx *store.ChannelTx) error {
		now := s.now().UTC()
		channel, err := tx.LoadActiveChannel(ctx, now)
		if errors.Is(err, store.ErrChannelNotFound) {
			// Allow a lazy expiry tombstone and its cleanup to commit.
			missing = true
			return nil
		}
		if err != nil {
			return err
		}
		original := channel.ExpiresAt
		op := channelOperation{tx: tx, channel: channel, now: now}
		err = run(&op)
		finish := s.now().UTC()
		if !finish.Before(original) {
			return store.ErrChannelNotFound
		}
		if err != nil {
			return err
		}
		if channel.Expired(finish) {
			return timestampOutOfRange("effective expiry must be in the future")
		}
		if !op.challengeExpiry.IsZero() && finish.UnixMilli() >= op.challengeExpiry.UnixMilli() {
			return challengeInvalid("challenge expired")
		}
		return nil
	})
	if err == nil && missing {
		return store.ErrChannelNotFound
	}
	return err
}
