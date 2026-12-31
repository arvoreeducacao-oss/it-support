package signedgrant

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rsa"
	"encoding/json"
	"math/big"
	"strings"
)

const minRSABits = 2048

var (
	canonicalJWKMembers = map[string][]string{"EC": {"crv", "kty", "x", "y"}, "RSA": {"e", "kty", "n"}, "OKP": {"crv", "kty", "x"}}
	jwkCurves           = map[string]string{"EC": "P-256", "OKP": "Ed25519"}
)

type Key struct {
	CredentialID string
	Owner        string
	CanonicalJWK string
	Root         bool
	verify       func(signed, signature []byte) bool
}

func jwkMembers(raw json.RawMessage) (map[string]string, string, error) {
	var members map[string]json.RawMessage
	if !strings.HasPrefix(strings.TrimSpace(string(raw)), "{") || json.Unmarshal(raw, &members) != nil {
		return nil, "", Refusal("the key type is not supported")
	}
	var kty string
	if json.Unmarshal(members["kty"], &kty) != nil {
		return nil, "", Refusal("the key type is not supported")
	}
	names, supported := canonicalJWKMembers[kty]
	if !supported {
		return nil, "", Refusal("the key type is not supported")
	}
	values := map[string]string{"kty": kty}
	if curve, hasCurve := jwkCurves[kty]; hasCurve {
		var crv string
		if json.Unmarshal(members["crv"], &crv) != nil || crv != curve {
			return nil, "", Refusal("the key curve is not supported")
		}
		values["crv"] = crv
	}
	for _, name := range names {
		if name == "kty" || name == "crv" {
			continue
		}
		var value string
		if json.Unmarshal(members[name], &value) != nil || !isB64url(value, maxEncodedLength) {
			return nil, "", Refusal("the key member " + name + " is not base64url")
		}
		values[name] = value
	}
	parts := make([]string, 0, len(names))
	for _, name := range names {
		parts = append(parts, jsString(name)+":"+jsString(values[name]))
	}
	return values, "{" + strings.Join(parts, ",") + "}", nil
}

func CanonicalJWK(raw json.RawMessage) (string, error) {
	_, canonical, err := jwkMembers(raw)
	return canonical, err
}

func JWKHash(raw json.RawMessage) (string, error) {
	canonical, err := CanonicalJWK(raw)
	if err != nil {
		return "", err
	}
	return b64url(sha256Of([]byte(canonical))), nil
}

func publicKeyFrom(raw json.RawMessage) (string, func(signed, signature []byte) bool, error) {
	values, canonical, err := jwkMembers(raw)
	if err != nil {
		return "", nil, err
	}
	invalid := Refusal("the key is not a valid public key")
	decode := func(name string) []byte {
		decoded, decodeErr := decodeB64url(values[name], name)
		if decodeErr != nil {
			return nil
		}
		return decoded
	}
	switch values["kty"] {
	case "EC":
		x, y := decode("x"), decode("y")
		if len(x) != 32 || len(y) != 32 {
			return "", nil, invalid
		}
		point := append(append([]byte{4}, x...), y...)
		publicKey, parseErr := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), point)
		if parseErr != nil {
			return "", nil, invalid
		}
		return canonical, func(signed, signature []byte) bool {
			return ecdsa.VerifyASN1(publicKey, sha256Of(signed), signature)
		}, nil
	case "RSA":
		modulus, exponent := decode("n"), decode("e")
		if len(modulus) == 0 || len(exponent) == 0 || len(exponent) > 4 {
			return "", nil, invalid
		}
		n := new(big.Int).SetBytes(modulus)
		e := new(big.Int).SetBytes(exponent)
		if e.Int64() < 3 || e.Int64()%2 == 0 {
			return "", nil, invalid
		}
		if n.BitLen() < minRSABits {
			return "", nil, Refusal("RSA keys need at least 2048 bits")
		}
		publicKey := &rsa.PublicKey{N: n, E: int(e.Int64())}
		return canonical, func(signed, signature []byte) bool {
			return rsa.VerifyPKCS1v15(publicKey, crypto.SHA256, sha256Of(signed), signature) == nil
		}, nil
	default:
		x := decode("x")
		if len(x) != ed25519.PublicKeySize {
			return "", nil, invalid
		}
		publicKey := ed25519.PublicKey(x)
		return canonical, func(signed, signature []byte) bool {
			return ed25519.Verify(publicKey, signed, signature)
		}, nil
	}
}

type keyEntry struct {
	CredentialID json.RawMessage `json:"credentialId"`
	Owner        json.RawMessage `json:"owner"`
	JWK          json.RawMessage `json:"jwk"`
	Approval     json.RawMessage `json:"approval"`
}

func stringOf(raw json.RawMessage) (string, bool) {
	var value string
	if !strings.HasPrefix(strings.TrimSpace(string(raw)), `"`) || json.Unmarshal(raw, &value) != nil {
		return "", false
	}
	return value, true
}

func readKeyEntry(raw json.RawMessage, what string) (keyEntry, *Key, error) {
	var entry keyEntry
	if !strings.HasPrefix(strings.TrimSpace(string(raw)), "{") || json.Unmarshal(raw, &entry) != nil {
		return entry, nil, Refusal(what + " is not an object")
	}
	credentialID, isString := stringOf(entry.CredentialID)
	if !isString || !isCredentialID(credentialID) {
		return entry, nil, Refusal(what + " has no valid credentialId")
	}
	owner, isString := stringOf(entry.Owner)
	if !isString || !IsOperatorEmail(owner) {
		return entry, nil, Refusal(what + " owner must be a lowercase email")
	}
	canonical, verify, err := publicKeyFrom(entry.JWK)
	if err != nil {
		return entry, nil, err
	}
	return entry, &Key{CredentialID: credentialID, Owner: owner, CanonicalJWK: canonical, verify: verify}, nil
}

func approvalDetail(key *Key) string {
	return "approve:" + key.CredentialID + ":" + b64url(sha256Of([]byte(key.CanonicalJWK))) + ":" + key.Owner
}
