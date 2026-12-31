package daemon

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"strconv"
	"strings"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/request"
)

const (
	approvalChallengeSlack = 30
	AlgorithmSecureEnclave = ""
	AlgorithmWindowsHello  = "RS256"
	minimumRSABits         = 2048
)

type ApprovalKey struct {
	Algorithm string `json:"algorithm,omitempty"`
	PublicKey string `json:"publicKey"`
	Blob      string `json:"blob,omitempty"`
	CreatedAt int64  `json:"createdAt"`
}

type Enroller func(ctx context.Context, person Peer) (ApprovalKey, error)

type SetupNeeded struct {
	Reason string
	Setup  string
}

func (e SetupNeeded) Error() string {
	return e.Reason
}

type enrollment struct {
	account string
	request string
	key     ApprovalKey
	err     error
}

func (k ApprovalKey) publicKey() (crypto.PublicKey, error) {
	encoded, err := base64.RawURLEncoding.DecodeString(k.PublicKey)
	if err != nil {
		return nil, fmt.Errorf("the approval key is not base64url")
	}
	switch k.Algorithm {
	case AlgorithmSecureEnclave:
		if blob, err := base64.RawURLEncoding.DecodeString(k.Blob); err != nil || len(blob) == 0 {
			return nil, fmt.Errorf("the approval key has no Secure Enclave blob")
		}
		return ecdsa.ParseUncompressedPublicKey(elliptic.P256(), encoded)
	case AlgorithmWindowsHello:
		parsed, err := x509.ParsePKIXPublicKey(encoded)
		if err != nil {
			return nil, fmt.Errorf("the approval key is not a public key: %w", err)
		}
		key, ok := parsed.(*rsa.PublicKey)
		if !ok || key.N.BitLen() < minimumRSABits {
			return nil, fmt.Errorf("the approval key is not an RSA key of at least %d bits", minimumRSABits)
		}
		return key, nil
	default:
		return nil, fmt.Errorf("unknown approval key algorithm %q", k.Algorithm)
	}
}

func approvalDeadline(prompt request.Prompt, issued int64) int64 {
	deadline := issued + answerSeconds + approvalChallengeSlack
	if prompt.ExpiresAt < deadline {
		return prompt.ExpiresAt
	}
	return deadline
}

func approvalChallenge(prompt request.Prompt, account string, issued, deadline int64) (string, error) {
	random := make([]byte, 16)
	if _, err := rand.Read(random); err != nil {
		return "", err
	}
	return strings.Join([]string{
		brand.Slug() + "-approval-v2",
		prompt.ID,
		prompt.Kind,
		prompt.Nonce,
		prompt.GrantHash,
		account,
		strconv.FormatInt(issued, 10),
		strconv.FormatInt(deadline, 10),
		base64.RawURLEncoding.EncodeToString(random),
	}, "\n"), nil
}

func approvalIsValid(key ApprovalKey, challenge, signature string) bool {
	if challenge == "" {
		return false
	}
	publicKey, err := key.publicKey()
	if err != nil {
		return false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(signature)
	if err != nil {
		return false
	}
	digest := sha256.Sum256([]byte(challenge))
	switch public := publicKey.(type) {
	case *ecdsa.PublicKey:
		return ecdsa.VerifyASN1(public, digest[:], decoded)
	case *rsa.PublicKey:
		return rsa.VerifyPKCS1v15(public, crypto.SHA256, digest[:], decoded) == nil
	}
	return false
}
