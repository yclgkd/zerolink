package config

import "testing"

func TestCryptoPolicy(t *testing.T) {
	for _, mode := range []string{"dual", "rsa-only", "pq-only", "unknown", ""} {
		got, err := loadCryptoPolicy(func(string) (string, bool) { return mode, true })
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
