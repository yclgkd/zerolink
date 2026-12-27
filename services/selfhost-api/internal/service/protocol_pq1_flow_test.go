package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/fxamacker/cbor/v2"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store/filestore"
)

func TestProtocolServicePQ1Flow(t *testing.T) {
	db := openTestDatabase(t)
	resetTestTables(t, db)
	fixtures := loadPQ1ManageFixture(t)
	for _, profile := range []string{"quick", "secure"} {
		t.Run(profile, func(t *testing.T) {
			ctx := t.Context()
			v := fixtures.Text
			if profile == "secure" {
				v = fixtures.File
			}
			id := v.Intent.UUID
			fileReady := false
			var afterVerify func()
			svc := NewProtocolService(db, ProtocolConfig{
				RPID: regressionRPID, RPOrigin: regressionRPOrigin,
				File: FilePolicy{MultipartSupported: true},
				CompletedFileVerifier: pq1FileCheck(func(_ context.Context, uuid string, ref filestore.MultipartFileRef) error {
					if !fileReady || uuid != id || ref.KDFSalt != v.Intent.FileRef.KDFSalt {
						return errors.New("unverified file")
					}
					if afterVerify != nil {
						afterVerify()
					}
					return nil
				}),
			})
			now, ttl := time.Now().UnixMilli(), channelTTLOneHourMS
			create, err := svc.CreateBegin(ctx, CreateBeginInput{UUID: id, CryptoSuite: pqSuite, Timestamp: &now, TTL: &ttl, SecurityProfile: profile})
			if err != nil {
				t.Fatal(err)
			}
			finish := CreateFinishInput{UUID: id, CryptoSuite: pqSuite, Timestamp: &now, LockKeyB64u: v.Lock.LockKey}
			var credential regressionCredential
			if profile == "quick" {
				finish.AdminMode = "password"
				credential.privateKey, finish.SoftkeyPubJWK = generateSoftkeyKeyPair(t)
			} else {
				finish.AdminMode = "webauthn"
				credential = generateRegressionCredential(t)
				finish.Attestation = pq1PackedAttestation(t, credential, create.CreationOptions["challenge"].(string))
			}
			if _, err = svc.CreateFinish(ctx, finish); err != nil {
				t.Fatal(err)
			}
			request := CompoundBeginInput{CryptoSuite: pqSuite, UUID: id}
			waiting, err := svc.CompoundBegin(ctx, request)
			if err != nil || waiting.ReceiverPubRaw != "" || waiting.ReceiverPubFpr != "" {
				t.Fatalf("waiting management: %v", err)
			}
			lockPQ1Receiver(t, svc, v)
			_, err = svc.CompoundBegin(ctx, CompoundBeginInput{UUID: id})
			requireProtocolError(t, err, "CRYPTO_SUITE_MISMATCH", 409)
			begin, err := svc.CompoundBegin(ctx, request)
			if err != nil || begin.CryptoSuite != pqSuite || begin.CurrentVersion != 0 ||
				begin.ReceiverPubRaw != v.ReceiverPubRaw || begin.ReceiverPubFpr != v.Intent.ReceiverPubFpr || begin.ReceiverPubJWK != nil ||
				begin.AdminMode != finish.AdminMode || begin.Challenge != waiting.Challenge {
				t.Fatalf("locked management: %v", err)
			}
			if profile == "secure" && (len(begin.AllowCredentials) != 1 || begin.AllowCredentials[0].ID != credential.credentialID) {
				t.Fatal("secure management did not return the registered credential")
			}
			intent := v.Intent
			intent.Timestamp, intent.Version = now, begin.CurrentVersion
			if intent.CipherBundle != nil {
				intent.CipherBundle.AAD, err = pq1TextAAD(*intent.CipherBundle, intent, intent.ReceiverPubFpr)
				if err != nil {
					t.Fatal(err)
				}
			} else {
				intent.ExpireAt = json.RawMessage(strconv.FormatInt(now+ttl, 10))
			}
			update := signedPQ1Commit(t, credential, begin.Challenge, intent, 2)
			_, err = svc.CompoundCommit(ctx, validSoftkeyCompoundCommitInput(id))
			requireProtocolError(t, err, "CRYPTO_SUITE_MISMATCH", 409)
			if profile == "quick" {
				invalid := update
				invalid.SoftkeySignature = strings.Repeat("0", 128)
				_, err = svc.CompoundCommit(ctx, invalid)
				requireProtocolError(t, err, "ASSERTION_INVALID", 403)
			} else {
				_, err = svc.CompoundCommit(ctx, update)
				requireProtocolError(t, err, "CIPHER_BUNDLE_INVALID", 400)
				fileReady = true
				originalClock := svc.(*ProtocolService).now
				afterVerify = func() {
					svc.(*ProtocolService).now = func() time.Time { return time.UnixMilli(begin.Challenge.ExpiresAt) }
				}
				_, err = svc.CompoundCommit(ctx, update)
				requireProtocolError(t, err, "CHALLENGE_INVALID", 401)
				svc.(*ProtocolService).now = originalClock
				afterVerify = nil
			}
			committed, err := svc.CompoundCommit(ctx, update)
			if err != nil || committed.CryptoSuite != pqSuite {
				t.Fatalf("delivery after rejected commit: %v", err)
			}
			_, err = svc.CompoundCommit(ctx, update)
			requireProtocolError(t, err, "VERSION_MISMATCH", 409)
			fetched, err := svc.DecryptFetch(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			verifyPQ1Fetch(t, update, fetched)
			next, err := svc.CompoundBegin(ctx, request)
			if err != nil || next.CurrentVersion != intent.Version+1 || next.Challenge.ID == begin.Challenge.ID {
				t.Fatalf("missing fresh management challenge: %v", err)
			}
			deletion := ManageIntent{CryptoSuite: pqSuite, UUID: id, Op: "delete", Version: next.CurrentVersion, Timestamp: now, Nonce: intent.Nonce}
			_, err = svc.CompoundCommit(ctx, signedPQ1Commit(t, credential, next.Challenge, deletion, 3))
			requireProtocolError(t, err, "NONCE_REPLAY", 409)
			deletion.Nonce = fixtures.Deletion.Intent.Nonce
			if profile == "secure" {
				// The signed file expiry outlives the channel's original TTL.
				if _, err := db.Pool().Exec(ctx, "UPDATE channels SET created_at = created_at - interval '2 hours' WHERE uuid = $1", id); err != nil {
					t.Fatal(err)
				}
				reset := intent
				reset.Nonce, reset.Version, reset.ExpireAt = deletion.Nonce, next.CurrentVersion, json.RawMessage("null")
				_, err = svc.CompoundCommit(ctx, signedPQ1Commit(t, credential, next.Challenge, reset, 3))
				requireProtocolError(t, err, "TIMESTAMP_OUT_OF_RANGE", 400)
				unchanged, err := svc.DecryptFetch(ctx, id)
				if err != nil {
					t.Fatal(err)
				}
				verifyPQ1Fetch(t, update, unchanged)
			}
			_, err = svc.CompoundCommit(ctx, signedPQ1Commit(t, credential, begin.Challenge, deletion, 3))
			requireProtocolError(t, err, "ASSERTION_INVALID", 403)
			deleted, err := svc.CompoundCommit(ctx, signedPQ1Commit(t, credential, next.Challenge, deletion, 3))
			if err != nil || deleted.CryptoSuite != pqSuite {
				t.Fatalf("authenticated delete: %v", err)
			}
			_, err = svc.DecryptFetch(ctx, id)
			requireProtocolError(t, err, "NOT_FOUND", 404)
			_, err = svc.CompoundCommit(ctx, update)
			requireProtocolError(t, err, "NOT_FOUND", 404)
		})
	}
}

func lockPQ1Receiver(t *testing.T, svc Protocol, v pq1ManageVector) {
	t.Helper()
	begin, err := svc.LockBegin(t.Context(), LockBeginInput{UUID: v.Intent.UUID, CryptoSuite: pqSuite})
	if err != nil {
		t.Fatal(err)
	}
	fields, err := json.Marshal(map[string]string{"uuid": v.Intent.UUID, "lockChallengeId": begin.LockChallenge.ID,
		"lockChallenge": begin.LockChallenge.Challenge, "receiverPubFpr": v.Intent.ReceiverPubFpr})
	if err != nil {
		t.Fatal(err)
	}
	mac := hmac.New(sha256.New, mustDecodeBase64URL(t, v.Lock.LockKey))
	mac.Write(pq1Domain("lock-proof"))
	mac.Write(fields)
	_, err = svc.LockCommit(t.Context(), LockCommitInput{
		UUID: v.Intent.UUID, CryptoSuite: pqSuite, LockChallengeID: begin.LockChallenge.ID, LockProof: hex.EncodeToString(mac.Sum(nil)),
		ReceiverPubRaw: v.ReceiverPubRaw, ReceiverPubFpr: v.Intent.ReceiverPubFpr, LockedAt: time.Now().UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
}

func signedPQ1Commit(t *testing.T, credential regressionCredential, c CompoundChallenge, intent ManageIntent, count uint32) CompoundCommitInput {
	t.Helper()
	input := CompoundCommitInput{UUID: intent.UUID, CryptoSuite: pqSuite, Intent: intent, IntentHash: mustIntentHash(t, intent)}
	challenge, err := input.challengeBytes(&store.ActiveChallenge{ChallengeID: &c.ID, ChallengeSeed: &c.Seed})
	if err != nil {
		t.Fatal(err)
	}
	if credential.credentialID == "" {
		input.AdminMode = "password"
		input.SoftkeySignature = signSoftkeyPayload(t, credential.privateKey, challenge)
		return input
	}
	client := mustRegressionClientData(t, encodeBase64URL(challenge))
	auth := buildRegressionAuthenticatorData(regressionRPID, count)
	sig := signRegressionAssertion(t, credential.privateKey, auth, mustDecodeBase64URL(t, client))
	input.Assertion = &AssertionJSON{ID: credential.credentialID, RawID: credential.credentialID, Type: "public-key",
		Response: AssertionResponseJSON{ClientDataJSON: client, AuthenticatorData: encodeBase64URL(auth), Signature: encodeBase64URL(sig)}}
	return input
}

func pq1PackedAttestation(t *testing.T, credential regressionCredential, challenge string) *AttestationJSON {
	t.Helper()
	client, err := json.Marshal(map[string]string{"type": "webauthn.create", "origin": regressionRPOrigin, "challenge": challenge})
	if err != nil {
		t.Fatal(err)
	}
	id := mustDecodeBase64URL(t, credential.credentialID)
	auth := buildRegressionAuthenticatorData(regressionRPID, 1)
	auth[32] |= 0x40 // Attested credential data follows the normal assertion fields.
	auth = append(auth, make([]byte, 16)...)
	auth = binary.BigEndian.AppendUint16(auth, uint16(len(id)))
	auth = append(auth, id...)
	auth = append(auth, mustDecodeBase64URL(t, credential.publicKey)...)
	sig := signRegressionAssertion(t, credential.privateKey, auth, client)
	obj, err := cbor.Marshal(map[string]any{"fmt": "packed", "authData": auth, "attStmt": map[string]any{"alg": -7, "sig": sig}})
	if err != nil {
		t.Fatal(err)
	}
	return &AttestationJSON{ID: credential.credentialID, RawID: credential.credentialID, Type: "public-key",
		Response: AttestationResponseJSON{ClientDataJSON: encodeBase64URL(client), AttestationObject: encodeBase64URL(obj)}}
}
