package httpapi

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store/filestore"
)

type testChannelBegin struct {
	Suite string `json:"cryptoSuite,omitempty"`
	UUID  string `json:"uuid"`
	TTL   *int64 `json:"ttl,omitempty"`
}

func TestChannelJSONChecksRawNames(t *testing.T) {
	for _, raw := range []string{
		`null`, `[]`, `{}{}`, `{"uuid":"a"} trailing`,
		`{"uuid":"a","uuid":"a"}`,
		`{"uuid":"a","uu\u0069d":"b"}`,
		`{"UUID":"a"}`,
		`{"uuid":"a","nested":[{"x":0,"\u0078":1}]}`,
		`{"uuid":"a","nested":[{"x":0,"X":1}]}`,
		`{"uuid":"a","nested":{"__proto__":{}}}`,
		`{"uuid":"a","cryptoSuite":null}`,
		`{"uuid":"a","cryptoSuite":""}`,
		`{"uuid":"a","cryptoSuite":"RSA-OAEP-256"}`,
		`{"uuid":"a","cryptoSuite":"other"}`,
		`{"uuid":"a","cryptoSuite":"MLKEM768-X25519","ttl":0,"cryptoSuite":""}`,
		`{"uuid":"a","CryptoSuite":"MLKEM768-X25519","ttl":0}`,
		`{"uuid":"a","cryptoSuite":"MLKEM768-X25519"}`,
		`{"uuid":"a","cryptoSuite":"MLKEM768-X25519","ttl":null}`,
		`{"uuid":"a","cryptoSuite":"MLKEM768-X25519","ttl":0,"extra":1}`,
	} {
		if err := decodeChannelJSON([]byte(raw), &testChannelBegin{}); err == nil {
			t.Errorf("accepted malformed message %s", raw)
		}
	}
	for _, field := range []string{"cryptoSuite", "receiverPubRaw", "PubRaw", "kemCiphertext", "kdfSalt", "wrappedSeed", "encryptedSeed"} {
		raw := `{"uuid":"a","nested":[{"` + field + `":"x"}]}`
		if err := decodeChannelJSON([]byte(raw), &testChannelBegin{}); err == nil {
			t.Errorf("accepted legacy message with %s", field)
		}
	}
	var legacy testChannelBegin
	if err := decodeChannelJSON([]byte(`{"uuid":"a","nested":[{"x":1.25},{"x":-2e3}]}`), &legacy); err != nil || legacy.UUID != "a" || legacy.TTL != nil {
		t.Fatalf("legacy extension failed: %v", err)
	}
}

type testChannelCommit struct {
	Suite            string `json:"cryptoSuite,omitempty"`
	AdminMode        string `json:"adminMode,omitempty"`
	SoftkeySignature string `json:"softkeySignature,omitempty"`
	Assertion        *struct {
		Response struct {
			UserHandle *string `json:"userHandle,omitempty"`
		} `json:"response"`
	} `json:"assertion,omitempty"`
	Intent struct {
		Suite          string          `json:"cryptoSuite,omitempty"`
		Op             string          `json:"op"`
		Version        int64           `json:"version"`
		PayloadKind    string          `json:"payloadKind,omitempty"`
		ExpireAt       json.RawMessage `json:"expireAt,omitempty"`
		ReceiverPubFpr string          `json:"receiverPubFpr,omitempty"`
		CipherBundle   *struct {
			Suite         string `json:"cryptoSuite,omitempty"`
			EncContentKey string `json:"encContentKey,omitempty"`
			KDFSalt       string `json:"kdfSalt,omitempty"`
		} `json:"cipherBundle,omitempty"`
		FileRef *filestore.MultipartFileRef `json:"fileRef,omitempty"`
	} `json:"intent"`
}

func TestChannelJSONChecksPQ1Intent(t *testing.T) {
	const suite = `"cryptoSuite":"MLKEM768-X25519",`
	const password = `"adminMode":"password","softkeySignature":"x",`
	const assertion = `"assertion":{"response":{"userHandle":null}},`
	const common = suite + `"version":0,`
	const bundle = `"cipherBundle":{` + suite + `"kdfSalt":"x"}`
	const update = `"op":"update","payloadKind":"text","expireAt":null,"receiverPubFpr":"x",` + bundle
	const valid = `{` + suite + password + `"intent":{` + common + update + `}}`
	const deletion = `{` + suite + assertion + `"intent":{` + common + `"op":"delete"}}`
	for _, raw := range []string{valid, deletion, strings.Replace(valid, password, assertion, 1), strings.Replace(valid, `"version":0`, `"version":9007199254740991`, 1)} {
		var req testChannelCommit
		if err := decodeChannelJSON([]byte(raw), &req); err != nil {
			t.Fatalf("rejected %s: %v", raw, err)
		}
		if req.Intent.Op == "update" && string(req.Intent.ExpireAt) != "null" {
			t.Fatal("lost explicit expireAt null")
		}
	}
	for _, change := range [][2]string{
		{password, password + assertion},
		{password, `"adminMode":"softkey","softkeySignature":"x",`},
		{common, `"version":0,`},
		{common, suite},
		{common, suite + `"version":null,`},
		{common, suite + `"version":0,"Version":1,`},
		{common, suite + `"version":0,"\u0076ersion":1,`},
		{common, suite + `"version":0,"extra":42,`},
		{common, suite + `"version":0,"receiverPubJwk":{},`},
		{update, `"op":"delete","expireAt":null`},
		{`"expireAt":null,`, ""},
		{`"expireAt":null`, `"expireAt":"0"`},
		{`"payloadKind":"text",`, ""},
		{`"payloadKind":"text"`, `"payloadKind":"file"`},
		{bundle, `"cipherBundle":{"kdfSalt":"x"}`},
		{bundle, `"cipherBundle":{` + suite + `"encContentKey":"x","kdfSalt":"x"}`},
		{bundle, `"cipherBundle":null`},
	} {
		raw := strings.Replace(valid, change[0], change[1], 1)
		if err := decodeChannelJSON([]byte(raw), &testChannelCommit{}); err == nil {
			t.Errorf("accepted modified message %s", raw)
		}
	}
	for _, n := range []string{"-0", "-1", "1.0", "1e0", "1E+1", "9007199254740992"} {
		raw := strings.Replace(valid, `"expireAt":null`, `"expireAt":`+n, 1)
		if err := decodeChannelJSON([]byte(raw), &testChannelCommit{}); err == nil {
			t.Errorf("accepted unsafe number %s", n)
		}
	}
}

func TestChannelJSONRequiresExplicitFileFields(t *testing.T) {
	const raw = `{"cryptoSuite":"MLKEM768-X25519","channelUuid":"a","uploadId":"x","chunkCount":1,"baseIv":"x","kemCiphertext":"x","kdfSalt":"x","chunkSizeBytes":1,"totalPlaintextBytes":1,"totalCiphertextBytes":17,"chunks":[{"index":0,"etag":"x","ciphertextBytes":17,"ciphertextHash":"x"}]}`
	var req filestore.FileUploadCompleteRequest
	if err := decodeChannelJSON([]byte(raw), &req); err != nil || len(req.Chunks) != 1 || req.Chunks[0].Index != 0 {
		t.Fatalf("file message failed: %v", err)
	}
	for _, field := range []string{`"index":0,`, `"chunkCount":1,`, `"kemCiphertext":"x",`, `"channelUuid":"a",`} {
		if err := decodeChannelJSON([]byte(strings.Replace(raw, field, "", 1)), &filestore.FileUploadCompleteRequest{}); err == nil {
			t.Errorf("accepted message without %s", field)
		}
	}
}
