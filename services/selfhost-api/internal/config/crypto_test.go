package config

import "testing"

func TestCryptoPolicy(t *testing.T) {
	for _, mode := range []string{"dual", "rsa-only", "pq-only", "unknown", ""} {
		got, err := loadCryptoPolicy(func(key string) (string, bool) { return mode, key == "CRYPTO_CREATE_POLICY" })
		if mode == "" || mode == "unknown" {
			if err == nil {
				t.Fatalf("accepted mode %q", mode)
			}
		} else if err != nil || got.Mode() != mode {
			t.Fatalf("mode %q: %v", mode, err)
		}
	}
	got, err := loadCryptoPolicy(func(string) (string, bool) { return "", false })
	if err != nil || got.Mode() != "dual" {
		t.Fatal("self-host policy must default to dual")
	}
}

func TestRSASunsetConfig(t *testing.T) {
	for _, mode := range []string{"dual", "rsa-only", "pq-only"} {
		for _, raw := range []string{
			"2030-02-28T00:00:00Z", "2030-02-28T00:00:00.123Z", "",
			"2030-02-29T00:00:00Z", "2030-02-28T00:00:00+00:00", "2030-02-28T00:00:00.1Z",
			"2030-02-28T00:00:00,123Z", "2030-02-28T00:00:00.1234Z", "2030-02-28T00:00:00Z ",
		} {
			values := map[string]string{"CRYPTO_CREATE_POLICY": mode, "RSA_SUNSET_AT": raw}
			p, err := loadCryptoPolicy(func(key string) (string, bool) { v, ok := values[key]; return v, ok })
			want := mode == "pq-only" && (raw == "2030-02-28T00:00:00Z" || raw == "2030-02-28T00:00:00.123Z")
			if (err == nil) != want || (want && p.RSASunsetAt.IsZero()) {
				t.Fatalf("%q %q: %+v %v", mode, raw, p, err)
			}
		}
	}
}
