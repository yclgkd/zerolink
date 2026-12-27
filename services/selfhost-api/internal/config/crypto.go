package config

import "fmt"

type CryptoPolicy struct {
	CreatePolicy string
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
	return CryptoPolicy{CreatePolicy: mode}, nil
}
