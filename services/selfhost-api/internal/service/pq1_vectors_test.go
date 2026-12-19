package service

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

// Keep this independent of the TS implementation. No KEM or private key is needed on the server.
func TestProtocolServiceProtocolRegressionSuitePQ1Vectors(t *testing.T) {
	type object = map[string]any
	type vector struct {
		ReceiverPubRaw, MaterialHash, SeedAAD, Info, IntentHash, Challenge, SoftkeySignature string
		Lock                                                                                 struct{ LockSecret, LockKey, LockChallengeID, LockChallenge, LockProof string }
		Intent                                                                               object
		Objects                                                                              []struct{ AAD, IV, Ciphertext string }
	}
	var fixture struct {
		SoftkeyPubJWK ECDSAPublicKeyJWK
		Text, File    vector
		Deletion      struct {
			Intent                                            object
			IntentHash, ChallengeID, ChallengeSeed, Challenge string
		}
	}
	raw, err := os.ReadFile("../../../../protocol-fixtures/pq1.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	const prefix = "ZeroLink/pq1/MLKEM768-X25519/"
	tag := func(purpose string) []byte { return []byte(prefix + purpose + "\x00") }
	decode := func(s string) []byte {
		b, err := base64.RawURLEncoding.Strict().DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	canonical := func(v object) []byte {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	hash := func(parts ...[]byte) []byte {
		h := sha256.New()
		for _, p := range parts {
			h.Write(p)
		}
		return h.Sum(nil)
	}
	check := func(label, actual, expected string) {
		t.Helper()
		if actual != expected {
			t.Fatalf("pq1 mismatch in %s", label)
		}
	}
	for _, v := range []vector{fixture.Text, fixture.File} {
		intent := v.Intent
		uuid := intent["uuid"].(string)
		kind := intent["payloadKind"].(string)
		check("suite", intent["cryptoSuite"].(string), "MLKEM768-X25519")
		fpr := hex.EncodeToString(hash(tag("receiver"), decode(v.ReceiverPubRaw)))
		check("fingerprint", fpr, intent["receiverPubFpr"].(string))
		lockKey := hash(tag("lock-key"), []byte(uuid), decode(v.Lock.LockSecret))
		check("lock key", encodeBase64URL(lockKey), v.Lock.LockKey)
		mac := hmac.New(sha256.New, lockKey)
		mac.Write(tag("lock-proof"))
		mac.Write(canonical(object{"uuid": uuid, "receiverPubFpr": fpr, "lockChallengeId": v.Lock.LockChallengeID, "lockChallenge": v.Lock.LockChallenge}))
		check("lock proof", hex.EncodeToString(mac.Sum(nil)), v.Lock.LockProof)
		seed := object{"uuid": uuid, "receiverPubFpr": fpr, "format": "raw-seed-v1"}
		check("seed AAD", encodeBase64URL(append(tag("seed"), canonical(seed)...)), v.SeedAAD)
		field := "cipherBundle"
		if kind == "file" {
			field = "fileRef"
		}
		body := intent[field].(object)
		material := hash(tag("material"), decode(body["kemCiphertext"].(string)), decode(body["kdfSalt"].(string)))
		check("material", hex.EncodeToString(material), v.MaterialHash)
		ctx := object{"uuid": uuid, "version": intent["version"], "payloadKind": kind, "receiverPubFpr": fpr, "materialHash": v.MaterialHash}
		pack := func(purpose string) string { return encodeBase64URL(append(tag(purpose), canonical(ctx)...)) }
		check("HKDF info", pack("content-key"), v.Info)
		if kind == "text" {
			check("text AAD", pack("text"), body["aad"].(string))
			check("text hash", hex.EncodeToString(hash(decode(body["ciphertext"].(string)))), body["ciphertextHash"].(string))
		} else {
			for _, key := range []string{"chunkCount", "chunkSizeBytes", "totalPlaintextBytes"} {
				ctx[key] = body[key]
			}
			chunks := body["chunks"].([]any)
			if len(v.Objects) != len(chunks) || len(chunks) < 2 {
				t.Fatal("missing sample chunks")
			}
			for i, part := range v.Objects {
				ctx["index"] = i
				check("chunk AAD", pack("chunk"), part.AAD)
				iv := decode(body["baseIv"].(string))
				binary.BigEndian.PutUint32(iv[8:], binary.BigEndian.Uint32(iv[8:])^uint32(i))
				check("chunk IV", encodeBase64URL(iv), part.IV)
				check("chunk hash", hex.EncodeToString(hash(decode(part.Ciphertext))), chunks[i].(object)["ciphertextHash"].(string))
			}
		}
		check("update intent", hex.EncodeToString(hash(canonical(intent))), v.IntentHash)
		challenge := hash(tag("update"), []byte(uuid), []byte(v.IntentHash))
		check("update challenge", encodeBase64URL(challenge), v.Challenge)
		if err := verifySoftkeySignature(fixture.SoftkeyPubJWK, challenge, v.SoftkeySignature); err != nil {
			t.Fatal(err)
		}
	}
	d := fixture.Deletion
	check("delete intent", hex.EncodeToString(hash(canonical(d.Intent))), d.IntentHash)
	check("delete challenge", encodeBase64URL(hash(tag("delete"), []byte(d.Intent["uuid"].(string)), decode(d.ChallengeID), []byte(d.IntentHash), decode(d.ChallengeSeed))), d.Challenge)
}
