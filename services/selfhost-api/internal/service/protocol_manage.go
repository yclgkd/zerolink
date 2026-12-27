package service

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/realtime"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store/filestore"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/webauthn"
)

const (
	lockChallengeIDBytes     = 16
	compoundChallengeIDBytes = 16
	challengeTTLMS           = int64(60_000)
	nonceTTLMS               = int64(600_000)
	timestampSkewMS          = int64(120_000)
	padBlockMax              = int64(65_536)
)

type LockBeginInput struct {
	CryptoSuite      string `json:"cryptoSuite,omitempty"`
	UUID             string `json:"uuid"`
	RateLimitSubject string `json:"-"`
}

type LockBeginOutput struct {
	CryptoSuite        string              `json:"cryptoSuite,omitempty"`
	OK                 bool                `json:"ok"`
	LockChallenge      LockChallenge       `json:"lockChallenge"`
	CommitCookieSignal *CommitCookieSignal `json:"-"`
}

type LockChallenge struct {
	ID        string `json:"id"`
	Challenge string `json:"challenge"`
	ExpiresAt int64  `json:"expiresAt"`
}

type LockCommitInput struct {
	CryptoSuite      string          `json:"cryptoSuite,omitempty"`
	ReceiverPubRaw   string          `json:"receiverPubRaw,omitempty"`
	UUID             string          `json:"uuid"`
	LockChallengeID  string          `json:"lockChallengeId"`
	LockProof        string          `json:"lockProof"`
	ReceiverPubJWK   RSAPublicKeyJWK `json:"receiverPubJwk"`
	ReceiverPubFpr   string          `json:"receiverPubFpr"`
	LockedAt         int64           `json:"lockedAt"`
	RateLimitSubject string          `json:"-"`
	CommitToken      string          `json:"-"`
}

type LockCommitOutput struct {
	CryptoSuite        string              `json:"cryptoSuite,omitempty"`
	OK                 bool                `json:"ok"`
	CommitCookieSignal *CommitCookieSignal `json:"-"`
}

type CompoundBeginInput struct {
	CryptoSuite      string `json:"cryptoSuite,omitempty"`
	UUID             string `json:"uuid"`
	RateLimitSubject string `json:"-"`
}

type CompoundChallenge struct {
	ID        string `json:"id"`
	Seed      string `json:"seed"`
	ExpiresAt int64  `json:"expiresAt"`
}

type PublicKeyCredentialDescriptorJSON struct {
	ID   string `json:"id"`
	Type string `json:"type"`
}

type CompoundBeginOutput struct {
	CryptoSuite        string                              `json:"cryptoSuite,omitempty"`
	ReceiverPubRaw     string                              `json:"receiverPubRaw,omitempty"`
	OK                 bool                                `json:"ok"`
	Challenge          CompoundChallenge                   `json:"challenge"`
	AllowCredentials   []PublicKeyCredentialDescriptorJSON `json:"allowCredentials,omitempty"`
	ReceiverPubFpr     string                              `json:"receiverPubFpr,omitempty"`
	ReceiverPubJWK     *RSAPublicKeyJWK                    `json:"receiverPubJwk,omitempty"`
	CurrentVersion     int64                               `json:"currentVersion"`
	SecurityProfile    string                              `json:"securityProfile"`
	AdminMode          string                              `json:"adminMode"`
	CommitCookieSignal *CommitCookieSignal                 `json:"-"`
}

type AssertionJSON struct {
	ID       string                `json:"id"`
	RawID    string                `json:"rawId"`
	Type     string                `json:"type"`
	Response AssertionResponseJSON `json:"response"`
}

type AssertionResponseJSON struct {
	ClientDataJSON    string  `json:"clientDataJSON"`
	AuthenticatorData string  `json:"authenticatorData"`
	Signature         string  `json:"signature"`
	UserHandle        *string `json:"userHandle,omitempty"`
}

type RSAPublicKeyJWK struct {
	KTY    string   `json:"kty"`
	ALG    string   `json:"alg"`
	N      string   `json:"n"`
	E      string   `json:"e"`
	Ext    bool     `json:"ext"`
	KeyOps []string `json:"key_ops"`
}

type CipherBundle struct {
	CryptoSuite    string `json:"cryptoSuite,omitempty"`
	Ciphertext     string `json:"ciphertext"`
	IV             string `json:"iv"`
	AAD            string `json:"aad"`
	EncContentKey  string `json:"encContentKey,omitempty"`
	KEMCiphertext  string `json:"kemCiphertext,omitempty"`
	KDFSalt        string `json:"kdfSalt,omitempty"`
	CiphertextHash string `json:"ciphertextHash"`
	PadBlock       int64  `json:"padBlock"`
}

type ManageIntent struct {
	CryptoSuite    string                      `json:"cryptoSuite,omitempty"`
	Op             string                      `json:"op"`
	UUID           string                      `json:"uuid"`
	Version        int64                       `json:"version"`
	Timestamp      int64                       `json:"timestamp"`
	Nonce          string                      `json:"nonce"`
	ReceiverPubFpr string                      `json:"receiverPubFpr,omitempty"`
	PayloadKind    string                      `json:"payloadKind,omitempty"`
	CipherBundle   *CipherBundle               `json:"cipherBundle,omitempty"`
	FileRef        *filestore.MultipartFileRef `json:"fileRef,omitempty"`
	ExpireAt       json.RawMessage             `json:"expireAt,omitempty"`
}

type CompoundCommitInput struct {
	CryptoSuite      string         `json:"cryptoSuite,omitempty"`
	AdminMode        string         `json:"adminMode,omitempty"`
	UUID             string         `json:"uuid"`
	Assertion        *AssertionJSON `json:"assertion,omitempty"`
	SoftkeySignature string         `json:"softkeySignature,omitempty"`
	IntentHash       string         `json:"intentHash"`
	Intent           ManageIntent   `json:"intent"`
	RateLimitSubject string         `json:"-"`
	CommitToken      string         `json:"-"`
}

type CompoundCommitOutput struct {
	CryptoSuite        string              `json:"cryptoSuite,omitempty"`
	OK                 bool                `json:"ok"`
	CommitCookieSignal *CommitCookieSignal `json:"-"`
}

type DecryptFetchOutput struct {
	CryptoSuite    string                      `json:"cryptoSuite,omitempty"`
	ExpiresAt      time.Time                   `json:"-"`
	OK             bool                        `json:"ok"`
	CipherBundle   *CipherBundle               `json:"cipherBundle,omitempty"`
	FileRef        *filestore.MultipartFileRef `json:"fileRef,omitempty"`
	ReceiverPubFpr string                      `json:"receiverPubFpr"`
	CipherVersion  int64                       `json:"cipherVersion"`
	DeliveryAuth   json.RawMessage             `json:"deliveryAuth,omitempty"`
	DeliveredAt    int64                       `json:"deliveredAt"`
}

func (s *ProtocolService) LockBegin(ctx context.Context, input LockBeginInput) (LockBeginOutput, error) {
	if s.db == nil {
		return LockBeginOutput{}, internalError(errProtocolNilDB)
	}
	if !isValidUUID(input.UUID) {
		return LockBeginOutput{}, badRequest("invalid uuid")
	}

	var output LockBeginOutput

	err := s.withActiveChannel(ctx, input.UUID, func(op *channelOperation) error {
		channel, tx, now := op.channel, op.tx, op.now

		if err := requireSuite(channel, input.CryptoSuite); err != nil {
			return err
		}
		if channel.State != store.ChannelStateWaiting {
			return lockForbidden("lock transition requires waiting state")
		}
		if channel.LockKey == nil || *channel.LockKey == "" {
			return lockForbidden("channel is not ready to lock")
		}

		activeChallenge, err := tx.GetChallenge(ctx, store.ChallengeKindLock)
		if err != nil {
			return err
		}
		if activeChallenge != nil &&
			activeChallenge.ConsumedAt == nil &&
			activeChallenge.ExpiresAt != nil &&
			activeChallenge.ExpiresAt.After(now) &&
			activeChallenge.ChallengeID != nil &&
			activeChallenge.ChallengeValue != nil {
			activeChallenge.ExpiresAt = timePtr(op.capChallenge(*activeChallenge.ExpiresAt))
			commitCookieSignal, err := s.buildCommitCookieSignal(
				CommitCookieKindLock,
				input.UUID,
				activeChallenge,
				input.RateLimitSubject,
			)
			if err != nil {
				return err
			}
			output = LockBeginOutput{
				CryptoSuite: input.CryptoSuite,
				OK:          true,
				LockChallenge: LockChallenge{
					ID:        *activeChallenge.ChallengeID,
					Challenge: *activeChallenge.ChallengeValue,
					ExpiresAt: activeChallenge.ExpiresAt.UTC().UnixMilli(),
				},
				CommitCookieSignal: commitCookieSignal,
			}
			return nil
		}

		callerKey, err := s.deriveCallerKey(input.RateLimitSubject)
		if err != nil {
			return err
		}
		if err := s.enforceRateLimit(
			protocolRateLimitLockBegin,
			buildProtocolRateLimitSubject(
				input.UUID,
				callerKey,
				protocolRateLimitScopePublic,
			),
			now,
		); err != nil {
			return err
		}

		challengeID, err := s.randomBase64URL(lockChallengeIDBytes)
		if err != nil {
			return err
		}
		challengeValue, err := s.randomBase64URL(createChallengeBytes)
		if err != nil {
			return err
		}
		expiresAt := op.capChallenge(now.Add(time.Duration(challengeTTLMS) * time.Millisecond))

		var commitTokenMode *store.CommitTokenMode
		if s.shouldEnableCommitCookieBinding(input.RateLimitSubject) {
			mode := store.CommitTokenModeCallerCookieV1
			commitTokenMode = &mode
		}

		if _, err := tx.SaveChallenge(ctx, store.ActiveChallenge{
			Kind:            store.ChallengeKindLock,
			ChallengeID:     stringPtr(challengeID),
			ChallengeValue:  stringPtr(challengeValue),
			IssuedAt:        timePtr(now),
			ExpiresAt:       timePtr(expiresAt),
			CommitTokenMode: commitTokenMode,
		}); err != nil {
			return err
		}

		challengeForSignal := &store.ActiveChallenge{
			Kind:            store.ChallengeKindLock,
			ChallengeID:     stringPtr(challengeID),
			ChallengeValue:  stringPtr(challengeValue),
			IssuedAt:        timePtr(now),
			ExpiresAt:       timePtr(expiresAt),
			CommitTokenMode: commitTokenMode,
		}
		commitCookieSignal, err := s.buildCommitCookieSignal(
			CommitCookieKindLock,
			input.UUID,
			challengeForSignal,
			input.RateLimitSubject,
		)
		if err != nil {
			return err
		}

		output = LockBeginOutput{
			CryptoSuite: input.CryptoSuite,
			OK:          true,
			LockChallenge: LockChallenge{
				ID:        challengeID,
				Challenge: challengeValue,
				ExpiresAt: expiresAt.UnixMilli(),
			},
			CommitCookieSignal: commitCookieSignal,
		}
		return nil
	})
	if err != nil {
		return LockBeginOutput{}, mapProtocolError(err)
	}

	return output, nil
}

func (s *ProtocolService) LockCommit(ctx context.Context, input LockCommitInput) (LockCommitOutput, error) {
	if s.db == nil {
		return LockCommitOutput{}, internalError(errProtocolNilDB)
	}
	if err := input.Validate(); err != nil {
		return LockCommitOutput{}, err
	}

	var publishedState RealtimeStateOutput
	err := s.withActiveChannel(ctx, input.UUID, func(op *channelOperation) error {
		channel, tx, now := op.channel, op.tx, op.now

		if err := requireSuite(channel, input.CryptoSuite); err != nil {
			return err
		}
		if channel.State != store.ChannelStateWaiting {
			return lockForbidden("lock transition requires waiting state")
		}
		if channel.LockKey == nil || *channel.LockKey == "" {
			return lockForbidden("channel is not ready to lock")
		}

		challenge, err := tx.GetChallenge(ctx, store.ChallengeKindLock)
		if err != nil {
			return err
		}
		if challenge == nil || challenge.ChallengeID == nil || challenge.ChallengeValue == nil {
			return challengeInvalid("lock challenge not found")
		}
		if challenge.ExpiresAt == nil || !challenge.ExpiresAt.After(now) {
			if err := tx.DeleteChallenge(ctx, store.ChallengeKindLock); err != nil {
				return err
			}
			return challengeInvalid("lock challenge expired")
		}
		op.challengeExpiry = *challenge.ExpiresAt
		if challenge.ConsumedAt != nil {
			return challengeConsumed("lock challenge already consumed")
		}
		if *challenge.ChallengeID != input.LockChallengeID {
			return challengeInvalid("lock challenge not found")
		}
		rateLimitSubject, err := s.authorizedRateLimitSubject(
			CommitCookieKindLock,
			input.UUID,
			challenge,
			input.RateLimitSubject,
			input.CommitToken,
			now,
		)
		if err != nil {
			return err
		}
		if err := s.enforceRateLimit(
			protocolRateLimitLockCommit,
			rateLimitSubject,
			now,
		); err != nil {
			return err
		}

		if err := input.bindReceiver(channel, *challenge.ChallengeValue); err != nil {
			return err
		}
		channel.State = store.ChannelStateLocked
		lockedAt := unixMilliToTime(input.LockedAt)
		channel.ReceiverPubFpr = stringPtr(input.ReceiverPubFpr)
		channel.LockedAt = &lockedAt
		if _, err := tx.SaveChannel(ctx, *channel); err != nil {
			return err
		}
		if _, err := tx.MarkChallengeConsumed(ctx, store.ChallengeKindLock, now); err != nil {
			return err
		}

		publishedState = buildRealtimeState(*channel)
		return nil
	})
	if err != nil {
		return LockCommitOutput{}, mapProtocolError(err)
	}

	s.publishRealtimeState(ctx, publishedState)
	return LockCommitOutput{
		CryptoSuite: input.CryptoSuite,
		OK:          true,
		CommitCookieSignal: &CommitCookieSignal{
			Action: "clear",
			Kind:   CommitCookieKindLock,
		},
	}, nil
}

func (s *ProtocolService) CompoundBegin(ctx context.Context, input CompoundBeginInput) (CompoundBeginOutput, error) {
	if s.db == nil {
		return CompoundBeginOutput{}, internalError(errProtocolNilDB)
	}
	if !isValidUUID(input.UUID) {
		return CompoundBeginOutput{}, badRequest("invalid uuid")
	}

	var output CompoundBeginOutput

	err := s.withActiveChannel(ctx, input.UUID, func(op *channelOperation) error {
		channel, tx, now := op.channel, op.tx, op.now

		if err := requireSuite(channel, input.CryptoSuite); err != nil {
			return err
		}

		activeChallenge, err := tx.GetChallenge(ctx, store.ChallengeKindCompound)
		if err != nil {
			return err
		}
		if activeChallenge == nil ||
			activeChallenge.ConsumedAt != nil ||
			activeChallenge.ExpiresAt == nil ||
			!activeChallenge.ExpiresAt.After(now) ||
			activeChallenge.ChallengeID == nil ||
			activeChallenge.ChallengeSeed == nil {
			callerKey, err := s.deriveCallerKey(input.RateLimitSubject)
			if err != nil {
				return err
			}
			if err := s.enforceRateLimit(
				protocolRateLimitCompoundBegin,
				buildProtocolRateLimitSubject(
					input.UUID,
					callerKey,
					protocolRateLimitScopePublic,
				),
				now,
			); err != nil {
				return err
			}
			challengeID, err := s.randomBase64URL(compoundChallengeIDBytes)
			if err != nil {
				return err
			}
			challengeSeed, err := s.randomBase64URL(createChallengeBytes)
			if err != nil {
				return err
			}
			expiresAt := op.capChallenge(now.Add(time.Duration(challengeTTLMS) * time.Millisecond))

			var commitTokenMode *store.CommitTokenMode
			if s.shouldEnableCommitCookieBinding(input.RateLimitSubject) {
				mode := store.CommitTokenModeCallerCookieV1
				commitTokenMode = &mode
			}

			activeChallenge, err = tx.SaveChallenge(ctx, store.ActiveChallenge{
				Kind:            store.ChallengeKindCompound,
				ChallengeID:     stringPtr(challengeID),
				ChallengeSeed:   stringPtr(challengeSeed),
				IssuedAt:        timePtr(now),
				ExpiresAt:       timePtr(expiresAt),
				CommitTokenMode: commitTokenMode,
			})
			if err != nil {
				return err
			}
		}

		activeChallenge.ExpiresAt = timePtr(op.capChallenge(*activeChallenge.ExpiresAt))
		adminMode := resolveChannelAdminMode(channel)
		output = CompoundBeginOutput{
			CryptoSuite: suiteForWire(channel),
			OK:          true,
			Challenge: CompoundChallenge{
				ID:        *activeChallenge.ChallengeID,
				Seed:      *activeChallenge.ChallengeSeed,
				ExpiresAt: activeChallenge.ExpiresAt.UTC().UnixMilli(),
			},
			CurrentVersion:  channel.Version,
			SecurityProfile: string(channel.SecurityProfile),
			AdminMode:       string(adminMode),
		}

		if adminMode == store.AdminModeWebAuthn {
			credential, err := decodeStoredWebAuthnCredential(channel.AdminCredential)
			if err != nil {
				return err
			}
			if credential.CredentialID != "" {
				output.AllowCredentials = []PublicKeyCredentialDescriptorJSON{
					{ID: credential.CredentialID, Type: "public-key"},
				}
			}
		}

		if channel.ReceiverPubFpr != nil {
			output.ReceiverPubFpr = *channel.ReceiverPubFpr
		}
		if channel.CryptoSuite == pqSuite {
			if channel.State != store.ChannelStateWaiting {
				if channel.ReceiverPubRaw == nil || channel.ReceiverPubFpr == nil {
					return fmt.Errorf("missing pq1 receiver identity")
				}
				output.ReceiverPubRaw = *channel.ReceiverPubRaw
			}
		} else if len(channel.ReceiverPubJWK) > 0 {
			var receiverPubJWK RSAPublicKeyJWK
			if err := json.Unmarshal(channel.ReceiverPubJWK, &receiverPubJWK); err != nil {
				return err
			}
			output.ReceiverPubJWK = &receiverPubJWK
		}

		commitCookieSignal, err := s.buildCommitCookieSignal(
			CommitCookieKindCompound,
			input.UUID,
			activeChallenge,
			input.RateLimitSubject,
		)
		if err != nil {
			return err
		}
		output.CommitCookieSignal = commitCookieSignal

		return nil
	})
	if err != nil {
		return CompoundBeginOutput{}, mapProtocolError(err)
	}

	return output, nil
}

func (s *ProtocolService) CompoundCommit(ctx context.Context, input CompoundCommitInput) (CompoundCommitOutput, error) {
	if s.db == nil {
		return CompoundCommitOutput{}, internalError(errProtocolNilDB)
	}
	if s.verifier == nil {
		return CompoundCommitOutput{}, internalError(errProtocolNilVerifier)
	}
	if err := input.Validate(); err != nil {
		return CompoundCommitOutput{}, err
	}

	var publishedState RealtimeStateOutput
	var closedReason *realtime.CloseReason
	err := s.withActiveChannel(ctx, input.UUID, func(op *channelOperation) error {
		channel, tx, now := op.channel, op.tx, op.now

		if err := requireSuite(channel, input.CryptoSuite); err != nil {
			return err
		}

		if input.Intent.UUID != channel.UUID {
			return lockForbidden("intent uuid mismatch")
		}
		if input.Intent.Version != channel.Version {
			return versionMismatch(
				fmt.Sprintf("expected version %d, got %d", channel.Version, input.Intent.Version),
			)
		}
		if absInt64(input.Intent.Timestamp-now.UnixMilli()) > timestampSkewMS {
			return timestampOutOfRange(fmt.Sprintf("timestamp skew exceeds %dms", timestampSkewMS))
		}
		intentHash, err := input.Intent.ComputeHash()
		if err != nil {
			return badRequest("invalid intent")
		}
		if !constantTimeEqualString(intentHash, input.IntentHash) {
			return intentHashMismatch("intent hash does not match")
		}

		challenge, err := tx.GetChallenge(ctx, store.ChallengeKindCompound)
		if err != nil {
			return err
		}
		if challenge == nil || challenge.ChallengeID == nil || challenge.ChallengeSeed == nil {
			return challengeInvalid("compound challenge not found")
		}
		if challenge.ExpiresAt == nil || !challenge.ExpiresAt.After(now) {
			if err := tx.DeleteChallenge(ctx, store.ChallengeKindCompound); err != nil {
				return err
			}
			return challengeInvalid("compound challenge expired")
		}
		op.challengeExpiry = *challenge.ExpiresAt
		if challenge.ConsumedAt != nil {
			return challengeConsumed("compound challenge already consumed")
		}

		adminMode := resolveChannelAdminMode(channel)
		expectedChallengeBytes, err := input.challengeBytes(challenge)
		if err != nil {
			return err
		}
		rateLimitSubject, err := s.authorizedRateLimitSubject(
			CommitCookieKindCompound,
			input.UUID,
			challenge,
			input.RateLimitSubject,
			input.CommitToken,
			now,
		)
		if err != nil {
			return err
		}
		if err := s.enforceRateLimit(
			protocolRateLimitCompoundCommit,
			rateLimitSubject,
			now,
		); err != nil {
			return err
		}

		if adminMode == store.AdminModeWebAuthn {
			credential, err := decodeStoredWebAuthnCredential(channel.AdminCredential)
			if err != nil {
				return err
			}
			if input.Assertion == nil || input.AdminMode == string(store.AdminModePassword) || input.AdminMode == string(store.AdminModeSoftkey) {
				return assertionInvalid("webauthn commit payload required for webauthn channel")
			}

			assertionResult, err := s.verifier.VerifyAssertion(ctx, webauthn.AssertionInput{
				ChannelID:               channel.UUID,
				AssertionID:             input.Assertion.ID,
				ClientDataJSONB64u:      input.Assertion.Response.ClientDataJSON,
				AuthenticatorDataB64u:   input.Assertion.Response.AuthenticatorData,
				SignatureB64u:           input.Assertion.Response.Signature,
				ExpectedRPID:            s.rpID,
				ExpectedOrigin:          s.rpOrigin,
				ExpectedChallenge:       expectedChallengeBytes,
				StoredCredentialID:      credential.CredentialID,
				StoredPublicKey:         credential.PublicKey,
				StoredSignCount:         credential.SignCount,
				RequireUserVerification: true,
			})
			if err != nil {
				return assertionInvalid(err.Error())
			}

			credential.SignCount = assertionResult.NewSignCount
			channel.AdminCredential, err = json.Marshal(credential)
			if err != nil {
				return err
			}
		} else {
			softkeyCredential, err := decodeStoredSoftkeyCredential(channel.AdminCredential)
			if err != nil {
				return err
			}
			if input.AdminMode != string(store.AdminModePassword) && input.AdminMode != string(store.AdminModeSoftkey) {
				return assertionInvalid("password commit payload required for password/softkey channel")
			}
			if err := verifySoftkeySignature(softkeyCredential.SoftkeyPubJWK, expectedChallengeBytes, input.SoftkeySignature); err != nil {
				return assertionInvalid(err.Error())
			}
		}

		// Register inside the transaction so a rejected delivery cannot consume a nonce.
		if input.Intent.Op == "update" || input.CryptoSuite == pqSuite {
			if err := tx.RegisterNonce(ctx, input.Intent.Nonce, now, now.Add(time.Duration(nonceTTLMS)*time.Millisecond)); err != nil {
				return err
			}
		}
		if input.Intent.Op == "delete" {
			_, err := tx.FinalizeTerminalState(ctx, store.TerminalReasonDeleted, now)
			if err == nil {
				reason := realtime.CloseReasonDeleted
				closedReason = &reason
			}
			return err
		}

		state, err := s.validateAndApplyDelivery(ctx, tx, channel, input, now)
		if err != nil {
			return err
		}
		publishedState = state
		return nil
	})
	if err != nil {
		return CompoundCommitOutput{}, mapProtocolError(err)
	}

	if closedReason != nil {
		s.publishRealtimeClosed(ctx, input.UUID, *closedReason)
	} else {
		s.publishRealtimeState(ctx, publishedState)
	}

	return CompoundCommitOutput{
		CryptoSuite: input.CryptoSuite,
		OK:          true,
		CommitCookieSignal: &CommitCookieSignal{
			Action: "clear",
			Kind:   CommitCookieKindCompound,
		},
	}, nil
}

func (s *ProtocolService) applyDelivery(
	ctx context.Context,
	tx *store.ChannelTx,
	channel *store.Channel,
	input CompoundCommitInput,
	now time.Time,
	expireAt *int64,
) error {
	expiresAt := channel.CreatedAt.Add(time.Duration(channel.TTLMS) * time.Millisecond)
	if expireAt != nil {
		expiresAt = unixMilliToTime(*expireAt)
	}
	// Keep the signed intent intact. Only the stored access deadline is capped.
	if sunset := s.cryptoPolicy.RSASunsetAt; channel.CryptoSuite == store.CryptoSuiteRSA && !sunset.IsZero() && sunset.Before(expiresAt) {
		expiresAt = sunset
	}
	if !expiresAt.After(now) {
		return timestampOutOfRange("effective expiry must be in the future")
	}
	previousFileRef := bytes.Clone(channel.FileRef)

	updateProof, err := buildStoredUpdateDeliveryProofJSON(resolveChannelAdminMode(channel), input)
	if err != nil {
		return err
	}

	channel.State = store.ChannelStateDelivered
	if input.Intent.CipherBundle != nil {
		cipherBundle, err := json.Marshal(input.Intent.CipherBundle)
		if err != nil {
			return err
		}
		channel.CipherBundle = cipherBundle
		channel.FileRef = nil
	}
	if input.Intent.FileRef != nil {
		fileRef, err := json.Marshal(input.Intent.FileRef)
		if err != nil {
			return err
		}
		channel.FileRef = fileRef
		channel.CipherBundle = nil
	}
	channel.UpdateDeliveryProof = updateProof
	deliveredAt := unixMilliToTime(input.Intent.Timestamp)
	channel.DeliveredAt = &deliveredAt
	channel.ExpiresAt = expiresAt
	channel.Version++

	if _, err := tx.SaveChannel(ctx, *channel); err != nil {
		return err
	}
	if err := s.deleteSupersededMultipartUpload(ctx, tx, previousFileRef, channel.FileRef); err != nil {
		return err
	}
	if _, err := tx.MarkChallengeConsumed(ctx, store.ChallengeKindCompound, now); err != nil {
		return err
	}

	return nil
}

func (s *ProtocolService) deleteSupersededMultipartUpload(
	ctx context.Context,
	tx *store.ChannelTx,
	previousFileRefJSON []byte,
	nextFileRefJSON []byte,
) error {
	if tx == nil || len(previousFileRefJSON) == 0 {
		return nil
	}
	if len(nextFileRefJSON) > 0 && bytes.Equal(previousFileRefJSON, nextFileRefJSON) {
		return nil
	}

	var previousFileRef filestore.MultipartFileRef
	if err := json.Unmarshal(previousFileRefJSON, &previousFileRef); err != nil {
		return fmt.Errorf("decode superseded multipart fileRef: %w", err)
	}
	// PostgreSQL JSONB can reorder keys. A completed pq1 upload has immutable chunk keys.
	if previousFileRef.CryptoSuite == pqSuite && len(previousFileRef.Chunks) != 0 && len(nextFileRefJSON) != 0 {
		var next filestore.MultipartFileRef
		if err := json.Unmarshal(nextFileRefJSON, &next); err != nil {
			return err
		}
		if len(next.Chunks) > 0 && previousFileRef.Chunks[0].StorageKey == next.Chunks[0].StorageKey {
			return nil
		}
	}
	if err := tx.DeleteMultipartUpload(ctx, previousFileRef); err != nil {
		return fmt.Errorf("delete superseded multipart upload: %w", err)
	}
	return nil
}

func (s *ProtocolService) validateAndApplyDelivery(
	ctx context.Context,
	tx *store.ChannelTx,
	channel *store.Channel,
	input CompoundCommitInput,
	now time.Time,
) (RealtimeStateOutput, error) {
	if err := validateDeliveryChannel(channel, input.Intent.ReceiverPubFpr); err != nil {
		return RealtimeStateOutput{}, err
	}

	expireAt, err := parseFutureExpireAt(input.Intent, now)
	if err != nil {
		return RealtimeStateOutput{}, err
	}
	if input.Intent.CipherBundle != nil {
		if err := validateCipherBundle(
			*input.Intent.CipherBundle,
			input.Intent,
			*channel.ReceiverPubFpr,
		); err != nil {
			return RealtimeStateOutput{}, err
		}
	}
	if input.Intent.FileRef != nil {
		if !s.filePolicy.MultipartSupported {
			return RealtimeStateOutput{}, badRequest("multipart files are not supported")
		}
		if err := validateMultipartFileRef(*input.Intent.FileRef); err != nil {
			return RealtimeStateOutput{}, err
		}
		if input.CryptoSuite == pqSuite {
			if s.completedFileVerifier == nil || s.completedFileVerifier.VerifyCompletedFile(ctx, channel.UUID, *input.Intent.FileRef) != nil {
				return RealtimeStateOutput{}, cipherBundleInvalid("unverified multipart upload")
			}
		}
	}
	if err := s.applyDelivery(ctx, tx, channel, input, now, expireAt); err != nil {
		return RealtimeStateOutput{}, err
	}
	return buildRealtimeState(*channel), nil
}

func (s *ProtocolService) DecryptFetch(ctx context.Context, uuid string) (DecryptFetchOutput, error) {
	if s.db == nil {
		return DecryptFetchOutput{}, internalError(errProtocolNilDB)
	}
	if !isValidUUID(uuid) {
		return DecryptFetchOutput{}, badRequest("invalid uuid")
	}

	var output DecryptFetchOutput

	err := s.withActiveChannel(ctx, uuid, func(op *channelOperation) error {
		var err error
		output, err = buildDecryptFetchOutput(op.channel)
		return err
	})
	if err != nil {
		return DecryptFetchOutput{}, mapProtocolError(err)
	}

	return output, nil
}

func buildDecryptFetchOutput(channel *store.Channel) (DecryptFetchOutput, error) {
	suite := suiteForWire(channel)
	if err := requireSuite(channel, suite); err != nil {
		return DecryptFetchOutput{}, err
	}
	if channel.State != store.ChannelStateDelivered || (len(channel.CipherBundle) == 0) == (len(channel.FileRef) == 0) ||
		channel.DeliveredAt == nil || channel.ReceiverPubFpr == nil {
		return DecryptFetchOutput{}, channelNotDelivered("ciphertext is not available yet")
	}
	output := DecryptFetchOutput{
		CryptoSuite:    suite,
		ExpiresAt:      channel.ExpiresAt,
		OK:             true,
		ReceiverPubFpr: *channel.ReceiverPubFpr,
		CipherVersion:  channel.Version - 1,
		DeliveredAt:    channel.DeliveredAt.UTC().UnixMilli(),
	}
	if len(channel.FileRef) > 0 {
		var fileRef filestore.MultipartFileRef
		if err := json.Unmarshal(channel.FileRef, &fileRef); err != nil {
			return DecryptFetchOutput{}, err
		}
		if fileRef.CryptoSuite != suite || (suite == "" && (fileRef.KEMCiphertext != "" || fileRef.KDFSalt != "")) ||
			(suite == pqSuite && validateMultipartFileRef(fileRef) != nil) {
			return DecryptFetchOutput{}, fmt.Errorf("invalid stored file reference")
		}
		output.FileRef = &fileRef
	} else {
		var cipherBundle CipherBundle
		if err := json.Unmarshal(channel.CipherBundle, &cipherBundle); err != nil {
			return DecryptFetchOutput{}, err
		}
		if cipherBundle.CryptoSuite != suite || (suite == "" && (cipherBundle.KEMCiphertext != "" || cipherBundle.KDFSalt != "")) ||
			(suite == pqSuite && !cipherBundle.Valid()) {
			return DecryptFetchOutput{}, fmt.Errorf("invalid stored cipher bundle")
		}
		output.CipherBundle = &cipherBundle
	}
	if len(channel.UpdateDeliveryProof) == 0 && suite == "" {
		return output, nil
	}
	deliveryAuth, err := buildDecryptFetchDeliveryAuthJSON(channel)
	if err != nil {
		return DecryptFetchOutput{}, err
	}
	output.DeliveryAuth = deliveryAuth
	return output, nil
}

func (s *ProtocolService) publishRealtimeState(ctx context.Context, state RealtimeStateOutput) {
	if s.publisher == nil || state.ChannelID == "" {
		return
	}

	_ = s.publisher.PublishState(ctx, realtime.StateSnapshot{
		CryptoSuite:     state.CryptoSuite,
		ChannelID:       state.ChannelID,
		State:           state.State,
		Version:         state.Version,
		AdminMode:       state.AdminMode,
		SecurityProfile: state.SecurityProfile,
		ReceiverPubFpr:  state.ReceiverPubFpr,
		ExpiresAt:       state.ExpiresAt,
	})
}

func (s *ProtocolService) publishRealtimeClosed(ctx context.Context, channelID string, reason realtime.CloseReason) {
	if s.publisher == nil || channelID == "" {
		return
	}

	_ = s.publisher.PublishClosed(ctx, channelID, reason)
}
