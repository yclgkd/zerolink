package config

import (
	"fmt"
	"time"
)

type CryptoPolicy struct {
	CreatePolicy string
	RSASunsetAt  time.Time
}

func (p CryptoPolicy) Mode() string {
	if p.CreatePolicy == "" {
		return "dual"
	}
	return p.CreatePolicy
}

func loadCryptoPolicy(lookup func(string) (string, bool)) (CryptoPolicy, error) {
	mode, ok := lookup("CRYPTO_CREATE_POLICY")
	if !ok {
		mode = "dual"
	}
	switch mode {
	case "dual", "pq-only", "rsa-only":
	default:
		return CryptoPolicy{}, fmt.Errorf("CRYPTO_CREATE_POLICY must be dual, pq-only or rsa-only")
	}
	p := CryptoPolicy{CreatePolicy: mode}
	raw, ok := lookup("RSA_SUNSET_AT")
	if !ok {
		return p, nil
	}
	if mode != "pq-only" {
		return CryptoPolicy{}, fmt.Errorf("RSA_SUNSET_AT requires CRYPTO_CREATE_POLICY=pq-only")
	}
	for _, layout := range []string{"2006-01-02T15:04:05Z", "2006-01-02T15:04:05.000Z"} {
		if at, err := time.Parse(layout, raw); err == nil && at.UnixMilli() >= 0 && at.Format(layout) == raw {
			p.RSASunsetAt = at
			return p, nil
		}
	}
	return CryptoPolicy{}, fmt.Errorf("RSA_SUNSET_AT must be UTC YYYY-MM-DDTHH:mm:ss[.SSS]Z")
}
