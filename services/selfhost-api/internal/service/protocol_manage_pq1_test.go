package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store/filestore"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/webauthn"
)

type pq1ManageVector struct {
	Intent                                                                              ManageIntent
	ReceiverPubRaw, IntentHash, Challenge, ChallengeID, ChallengeSeed, SoftkeySignature string
	Lock                                                                                struct{ LockKey string }
}

type pq1ManageFixture struct {
	SoftkeyPubJWK        ECDSAPublicKeyJWK
	Text, File, Deletion pq1ManageVector
}

func loadPQ1ManageFixture(t *testing.T) pq1ManageFixture {
	t.Helper()
	raw, err := os.ReadFile("../../../../protocol-fixtures/pq1.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture pq1ManageFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func (v pq1ManageVector) input() CompoundCommitInput {
	return CompoundCommitInput{CryptoSuite: pqSuite, UUID: v.Intent.UUID, Intent: v.Intent,
		IntentHash: v.IntentHash, AdminMode: "password", SoftkeySignature: v.SoftkeySignature}
}

func verifyPQ1Fetch(t *testing.T, input CompoundCommitInput, out DecryptFetchOutput) {
	t.Helper()
	raw, err := json.Marshal(out)
	if err != nil || !out.OK || out.CryptoSuite != pqSuite || out.ExpiresAt.IsZero() ||
		bytes.Contains(raw, []byte(`"encContentKey"`)) || bytes.Contains(raw, []byte(`"expiresAt"`)) {
		t.Fatalf("invalid pq1 response: %v", err)
	}
	var auth struct {
		AdminMode string
		Meta      ManageIntent
		Signer    struct {
			SoftkeyPubJWK           ECDSAPublicKeyJWK
			CredentialID, PublicKey string
		}
		Proof struct {
			SoftkeySignature string
			AssertionResponseJSON
		}
	}
	if err := json.Unmarshal(out.DeliveryAuth, &auth); err != nil {
		t.Fatal(err)
	}
	intent := auth.Meta
	intent.Op, intent.UUID, intent.ReceiverPubFpr = "update", input.UUID, out.ReceiverPubFpr
	intent.CipherBundle, intent.FileRef = out.CipherBundle, out.FileRef
	if intent.Validate() != nil || intent.CryptoSuite != pqSuite || intent.Version != out.CipherVersion ||
		intent.Timestamp != out.DeliveredAt || mustIntentHash(t, intent) != input.IntentHash {
		t.Fatal("fetch cannot reconstruct the original signed intent")
	}
	challenge, err := input.challengeBytes(nil)
	if err != nil {
		t.Fatal(err)
	}
	if input.Assertion == nil {
		if auth.AdminMode != "password" || auth.Proof.SoftkeySignature != input.SoftkeySignature {
			t.Fatal("incorrect detached password proof")
		}
		if err := verifySoftkeySignature(auth.Signer.SoftkeyPubJWK, challenge, auth.Proof.SoftkeySignature); err != nil {
			t.Fatal(err)
		}
		return
	}
	if auth.AdminMode != "webauthn" {
		t.Fatal("missing WebAuthn proof")
	}
	_, err = webauthn.NativeVerifier{}.VerifyAssertion(t.Context(), webauthn.AssertionInput{
		ChannelID: input.UUID, AssertionID: input.Assertion.ID, ExpectedRPID: regressionRPID, ExpectedOrigin: regressionRPOrigin,
		ExpectedChallenge: challenge, StoredCredentialID: auth.Signer.CredentialID, StoredPublicKey: auth.Signer.PublicKey,
		ClientDataJSONB64u: auth.Proof.ClientDataJSON, AuthenticatorDataB64u: auth.Proof.AuthenticatorData,
		SignatureB64u: auth.Proof.Signature, RequireUserVerification: true,
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestPQ1ManagementVectors(t *testing.T) {
	f := loadPQ1ManageFixture(t)
	for _, v := range []pq1ManageVector{f.Text, f.File, f.Deletion} {
		t.Run(strings.TrimSuffix(v.Intent.Op+"_"+v.Intent.PayloadKind, "_"), func(t *testing.T) {
			input := v.input()
			if err := input.Intent.Validate(); err != nil {
				t.Fatal(err)
			}
			if mustIntentHash(t, input.Intent) != v.IntentHash {
				t.Fatal("intent hash mismatch")
			}
			stored := &store.ActiveChallenge{ChallengeID: &v.ChallengeID, ChallengeSeed: &v.ChallengeSeed}
			challenge, err := input.challengeBytes(stored)
			if err != nil || encodeBase64URL(challenge) != v.Challenge {
				t.Fatalf("challenge mismatch: %v", err)
			}
			if v.Intent.Op == "delete" {
				key, signer := generateSoftkeyKeyPair(t)
				input.SoftkeySignature = signSoftkeyPayload(t, key, challenge)
				if input.Validate() != nil || verifySoftkeySignature(*signer, challenge, input.SoftkeySignature) != nil {
					t.Fatal("delete signature mismatch")
				}
				stored.ChallengeSeed = stringPtr(encodeBase64URL(make([]byte, 32)))
				other, err := input.challengeBytes(stored)
				if err != nil || verifySoftkeySignature(*signer, other, input.SoftkeySignature) == nil {
					t.Fatal("delete signature did not bind challenge seed")
				}
				return
			}
			if err := input.Validate(); err != nil {
				t.Fatal(err)
			}
			mode := store.AdminModePassword
			cred, err := buildSoftkeyAdminCredential(CreateFinishInput{SoftkeyPubJWK: &f.SoftkeyPubJWK})
			if err != nil {
				t.Fatal(err)
			}
			proof, err := buildStoredUpdateDeliveryProofJSON(mode, input)
			if err != nil {
				t.Fatal(err)
			}
			channel := store.Channel{
				UUID: input.UUID, State: store.ChannelStateDelivered, CryptoSuite: pqSuite, LockKey: &v.Lock.LockKey,
				AdminMode: &mode, AdminCredential: cred, UpdateDeliveryProof: proof, Version: v.Intent.Version + 1,
				ReceiverPubRaw: &v.ReceiverPubRaw, ReceiverPubFpr: &v.Intent.ReceiverPubFpr,
				DeliveredAt: timePtr(time.UnixMilli(v.Intent.Timestamp)), ExpiresAt: time.UnixMilli(1730003600000),
			}
			if bundle := v.Intent.CipherBundle; bundle != nil {
				if err := validateCipherBundle(*bundle, v.Intent, v.Intent.ReceiverPubFpr); err != nil {
					t.Fatal(err)
				}
				channel.CipherBundle, err = json.Marshal(bundle)
			} else {
				channel.FileRef, err = json.Marshal(v.Intent.FileRef)
			}
			if err != nil {
				t.Fatal(err)
			}
			out, err := buildDecryptFetchOutput(&channel)
			if err != nil {
				t.Fatal(err)
			}
			verifyPQ1Fetch(t, input, out)
			channel.Version++
			if _, err := buildDecryptFetchOutput(&channel); err == nil {
				t.Fatal("accepted stale proof metadata")
			}
			channel.Version--
			channel.UpdateDeliveryProof = nil
			if _, err := buildDecryptFetchOutput(&channel); err == nil {
				t.Fatal("accepted unsigned pq1 delivery")
			}
		})
	}
}

func TestPQ1ManagementRejectsMalformedIntent(t *testing.T) {
	f := loadPQ1ManageFixture(t)
	for name, mutate := range map[string]func(*CompoundCommitInput){
		"uuid mismatch":     func(c *CompoundCommitInput) { c.UUID = f.File.Intent.UUID },
		"outer suite":       func(c *CompoundCommitInput) { c.CryptoSuite = "" },
		"intent suite":      func(c *CompoundCommitInput) { c.Intent.CryptoSuite = "" },
		"bundle suite":      func(c *CompoundCommitInput) { c.Intent.CipherBundle.CryptoSuite = "" },
		"legacy alias":      func(c *CompoundCommitInput) { c.AdminMode = "softkey" },
		"mixed keys":        func(c *CompoundCommitInput) { c.Intent.CipherBundle.EncContentKey = "AA" },
		"signature":         func(c *CompoundCommitInput) { c.SoftkeySignature = "ee" },
		"nonce":             func(c *CompoundCommitInput) { c.Intent.Nonce = strings.Repeat("A", 30) },
		"kind":              func(c *CompoundCommitInput) { c.Intent.PayloadKind = "" },
		"expiry":            func(c *CompoundCommitInput) { c.Intent.ExpireAt = nil },
		"unsafe expiry":     func(c *CompoundCommitInput) { c.Intent.ExpireAt = json.RawMessage("9007199254740992") },
		"short KEM":         func(c *CompoundCommitInput) { c.Intent.CipherBundle.KEMCiphertext = "AA" },
		"noncanonical salt": func(c *CompoundCommitInput) { c.Intent.CipherBundle.KDFSalt = strings.Repeat("A", 42) + "B" },
		"padding":           func(c *CompoundCommitInput) { c.Intent.CipherBundle.PadBlock = 32 },
		"size":              func(c *CompoundCommitInput) { c.Intent.CipherBundle.Ciphertext = "AAAA" },
		"payload on delete": func(c *CompoundCommitInput) { c.Intent.Op = "delete" },
		"file suite": func(c *CompoundCommitInput) {
			c.Intent = f.File.Intent
			c.UUID = c.Intent.UUID
			ref := *c.Intent.FileRef
			ref.CryptoSuite = ""
			c.Intent.FileRef = &ref
		},
	} {
		t.Run(name, func(t *testing.T) {
			input := f.Text.input()
			bundle := *input.Intent.CipherBundle
			input.Intent.CipherBundle = &bundle
			mutate(&input)
			requireProtocolError(t, input.Validate(), "BAD_REQUEST", 400)
		})
	}
	for _, field := range []string{"hash", "salt", "version", "receiver"} {
		intent := f.Text.Intent
		bundle := *intent.CipherBundle
		switch field {
		case "hash":
			bundle.CiphertextHash = strings.Repeat("a", 64)
		case "salt":
			bundle.KDFSalt = strings.Repeat("A", 43)
		case "version":
			intent.Version++
		case "receiver":
			intent.ReceiverPubFpr = f.File.Intent.ReceiverPubFpr
		}
		requireProtocolError(t, validateCipherBundle(bundle, intent, intent.ReceiverPubFpr), "CIPHER_BUNDLE_INVALID", 400)
	}
}

type pq1FileCheck func(context.Context, string, filestore.MultipartFileRef) error

func (check pq1FileCheck) VerifyCompletedFile(ctx context.Context, id string, ref filestore.MultipartFileRef) error {
	return check(ctx, id, ref)
}

func TestPQ1ManagementRequiresVerifiedFile(t *testing.T) {
	input := loadPQ1ManageFixture(t).File.input()
	channel := store.Channel{UUID: input.UUID, CryptoSuite: pqSuite, State: store.ChannelStateLocked, ReceiverPubFpr: &input.Intent.ReceiverPubFpr}
	called := false
	reject := pq1FileCheck(func(_ context.Context, id string, ref filestore.MultipartFileRef) error {
		called = id == input.UUID && ref.CryptoSuite == pqSuite && ref.KDFSalt == input.Intent.FileRef.KDFSalt
		return errors.New("incomplete upload")
	})
	for _, verifier := range []CompletedFileVerifier{nil, reject} {
		s := NewProtocolService(nil, ProtocolConfig{File: FilePolicy{MultipartSupported: true}, CompletedFileVerifier: verifier}).(*ProtocolService)
		_, err := s.validateAndApplyDelivery(t.Context(), nil, &channel, input, time.UnixMilli(input.Intent.Timestamp))
		requireProtocolError(t, err, "CIPHER_BUNDLE_INVALID", 400)
	}
	if !called || channel.State != store.ChannelStateLocked {
		t.Fatal("unverified upload reached delivery")
	}
}
