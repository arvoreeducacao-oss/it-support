package devicekey

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
)

const pemType = "PRIVATE KEY"

func b64url(data []byte) string {
	return base64.RawURLEncoding.EncodeToString(data)
}

func LoadOrCreate(path string) (*ecdsa.PrivateKey, bool, error) {
	key, err := Load(path)
	if err == nil {
		return key, false, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, false, err
	}
	key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, false, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, false, err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), ".device-key-*")
	if err != nil {
		return nil, false, err
	}
	defer os.Remove(temporary.Name())
	if err := temporary.Chmod(0o600); err != nil {
		temporary.Close()
		return nil, false, err
	}
	if err := pem.Encode(temporary, &pem.Block{Type: pemType, Bytes: der}); err != nil {
		temporary.Close()
		return nil, false, err
	}
	if err := temporary.Close(); err != nil {
		return nil, false, err
	}
	if err := os.Rename(temporary.Name(), path); err != nil {
		return nil, false, err
	}
	return key, true, nil
}

func Load(path string) (*ecdsa.PrivateKey, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != pemType {
		return nil, fmt.Errorf("%s is not a PEM private key", path)
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, fmt.Errorf("%s is not a P-256 key", path)
	}
	return key, nil
}

func PublicJWK(key *ecdsa.PublicKey) (string, error) {
	point, err := key.Bytes()
	if err != nil {
		return "", err
	}
	return fmt.Sprintf(`{"crv":"P-256","kty":"EC","x":%q,"y":%q}`, b64url(point[1:33]), b64url(point[33:])), nil
}

func ParsePublicJWK(raw json.RawMessage) (*ecdsa.PublicKey, error) {
	var jwk struct {
		Kty string `json:"kty"`
		Crv string `json:"crv"`
		X   string `json:"x"`
		Y   string `json:"y"`
	}
	if err := json.Unmarshal(raw, &jwk); err != nil || jwk.Kty != "EC" || jwk.Crv != "P-256" {
		return nil, fmt.Errorf("the device key is not a P-256 JWK")
	}
	x, errX := base64.RawURLEncoding.DecodeString(jwk.X)
	y, errY := base64.RawURLEncoding.DecodeString(jwk.Y)
	if errX != nil || errY != nil || len(x) != 32 || len(y) != 32 {
		return nil, fmt.Errorf("the device key coordinates are not valid")
	}
	return ecdsa.ParseUncompressedPublicKey(elliptic.P256(), append(append([]byte{4}, x...), y...))
}

func SigningString(method, path, node string, unixSeconds int64, body []byte) string {
	digest := sha256.Sum256(body)
	return method + "\n" + path + "\n" + node + "\n" + strconv.FormatInt(unixSeconds, 10) + "\n" + b64url(digest[:])
}

func Sign(key *ecdsa.PrivateKey, method, path, node string, unixSeconds int64, body []byte) (string, error) {
	digest := sha256.Sum256([]byte(SigningString(method, path, node, unixSeconds, body)))
	signature, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
	if err != nil {
		return "", err
	}
	return b64url(signature), nil
}

func Verify(key *ecdsa.PublicKey, method, path, node string, unixSeconds int64, body []byte, signature string) bool {
	decoded, err := base64.RawURLEncoding.DecodeString(signature)
	if err != nil {
		return false
	}
	digest := sha256.Sum256([]byte(SigningString(method, path, node, unixSeconds, body)))
	return ecdsa.VerifyASN1(key, digest[:], decoded)
}
