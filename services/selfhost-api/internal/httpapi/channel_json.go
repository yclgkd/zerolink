package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"reflect"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store/filestore"
)

var errChannelJSON = errors.New("invalid channel JSON")

// decodeChannelJSON checks raw tokens before decoding into the destination.
// encoding/json alone accepts repeated names, case aliases and null scalars.
// The route and stored channel must still agree with the decoded suite.
func decodeChannelJSON(data []byte, dst any) error {
	t := reflect.TypeOf(dst)
	if t == nil || t.Kind() != reflect.Pointer || t.Elem().Kind() != reflect.Struct || !utf8.Valid(data) {
		return errChannelJSON
	}
	// Read only the discriminator here. This also rejects trailing JSON.
	var header struct {
		Suite string `json:"cryptoSuite"`
	}
	if json.Unmarshal(data, &header) != nil || (header.Suite != "" && header.Suite != filestore.CryptoSuitePQ1) {
		return errChannelJSON
	}
	r := channelJSONReader{json.NewDecoder(bytes.NewReader(data)), header.Suite == filestore.CryptoSuitePQ1}
	r.UseNumber()
	if token, err := r.Token(); err != nil || token != json.Delim('{') || !r.object(t.Elem()) {
		return errChannelJSON
	}
	return json.Unmarshal(data, dst)
}

type channelJSONReader struct {
	*json.Decoder
	pq1 bool
}

// Use the actual request tags as the allowlist, including nested WebAuthn
// and file objects. Unknown RSA extensions are still scanned recursively.
func channelFields(t reflect.Type) map[string]reflect.Type {
	if t == nil || t.Kind() != reflect.Struct {
		return nil
	}
	fields := make(map[string]reflect.Type, t.NumField())
	for i := 0; i < t.NumField(); i++ {
		field := t.Field(i)
		name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
		if field.IsExported() && name != "-" && name != "" {
			fields[name] = field.Type
		}
	}
	return fields
}

func (r channelJSONReader) object(t reflect.Type) bool {
	fields := channelFields(t)
	seen := make(map[string]json.Token)
	for r.More() {
		token, err := r.Token()
		name, ok := token.(string)
		if err != nil || !ok {
			return false
		}
		key := name
		if !r.pq1 {
			key = strings.ToLower(name)
		}
		if _, duplicate := seen[key]; duplicate || !r.allowed(name, fields) {
			return false
		}
		value, ok := r.value(name, fields[name])
		if !ok {
			return false
		}
		seen[key] = value
	}
	end, err := r.Token()
	return err == nil && end == json.Delim('}') && (!r.pq1 || pq1FieldsPresent(fields, seen))
}

func (r channelJSONReader) allowed(name string, fields map[string]reflect.Type) bool {
	switch strings.ToLower(name) {
	case "__proto__":
		return false
	case "cryptosuite", "receiverpubraw", "pubraw", "kemciphertext", "kdfsalt", "wrappedseed", "encryptedseed":
		if !r.pq1 {
			return false
		}
	case "receiverpubjwk", "pubjwk", "enccontentkey", "wrappedprivatekey":
		if r.pq1 {
			return false
		}
	}
	if _, known := fields[name]; known {
		return true
	}
	if r.pq1 {
		return false
	}
	for tag := range fields {
		if strings.EqualFold(tag, name) {
			return false
		}
	}
	return true
}

func (r channelJSONReader) value(name string, t reflect.Type) (json.Token, bool) {
	token, err := r.Token()
	if err != nil {
		return nil, false
	}
	if token == nil {
		return nil, name == "expireAt" || name == "userHandle"
	}
	if t != nil && t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if r.pq1 {
		switch name {
		case "cryptoSuite":
			if token != filestore.CryptoSuitePQ1 {
				return nil, false
			}
		case "adminMode":
			if token != "password" && token != "webauthn" {
				return nil, false
			}
		case "op":
			if token != "update" && token != "delete" {
				return nil, false
			}
		case "payloadKind":
			if token != "text" && token != "file" {
				return nil, false
			}
		case "type":
			if token != "subscribe" && token != "public-key" {
				return nil, false
			}
		}
		n, number := token.(json.Number)
		if name == "expireAt" && !number {
			return nil, false
		}
		if number {
			// ParseUint rejects signs (including -0), exponents and fractions.
			if _, err := strconv.ParseUint(n.String(), 10, 53); err != nil {
				return nil, false
			}
		}
	}
	switch token {
	case json.Delim('{'):
		return token, r.object(t)
	case json.Delim('['):
		var element reflect.Type
		if t != nil && (t.Kind() == reflect.Slice || t.Kind() == reflect.Array) {
			element = t.Elem()
		}
		for r.More() {
			if _, ok := r.value("", element); !ok {
				return nil, false
			}
		}
		end, err := r.Token()
		return token, err == nil && end == json.Delim(']')
	}
	return token, true
}

// The same Go structs represent multiple wire variants. omitempty is an
// encoding choice, not a declaration that a pq1 input field may be absent.
func pq1FieldsPresent(fields map[string]reflect.Type, seen map[string]json.Token) bool {
	_, assertion := seen["assertion"]
	for name := range fields {
		_, present := seen[name]
		required := true
		switch name {
		case "userHandle", "transports":
			continue
		case "receiverPubJwk", "encContentKey":
			required = false
		case "adminMode", "softkeySignature":
			required = !assertion
		case "assertion":
			required = seen["adminMode"] != "password"
		case "attestation":
			required = seen["adminMode"] == "webauthn"
		case "softkeyPubJwk":
			required = seen["adminMode"] == "password"
		case "receiverPubFpr", "expireAt", "payloadKind":
			required = seen["op"] != "delete"
		case "cipherBundle":
			required = seen["payloadKind"] == "text"
		case "fileRef":
			required = seen["payloadKind"] == "file"
		}
		if required != present {
			return false
		}
	}
	return true
}
