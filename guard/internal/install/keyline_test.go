package install

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"strings"
	"testing"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/devicekey"
)

func TestTheKeyLineCarriesTheCanonicalPublicJWK(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	line, err := KeyLine(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	jwk, found := strings.CutPrefix(line, "GUARD-KEY ")
	if !found || strings.Contains(line, "\n") {
		t.Fatalf("line %q", line)
	}
	parsed, err := devicekey.ParsePublicJWK(json.RawMessage(jwk))
	if err != nil || !parsed.Equal(&key.PublicKey) {
		t.Fatalf("the line does not carry the key: %v", err)
	}
	if !strings.HasPrefix(jwk, `{"crv":"P-256","kty":"EC","x":"`) {
		t.Fatalf("not canonical: %s", jwk)
	}
}
