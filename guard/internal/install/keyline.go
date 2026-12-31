package install

import (
	"crypto/ecdsa"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/devicekey"
)

func KeyLine(key *ecdsa.PublicKey) (string, error) {
	jwk, err := devicekey.PublicJWK(key)
	if err != nil {
		return "", err
	}
	return "GUARD-KEY " + jwk, nil
}
