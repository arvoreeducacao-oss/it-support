package daemon

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"testing"
)

func helloKey(t *testing.T, bits int) (*rsa.PrivateKey, ApprovalKey) {
	t.Helper()
	private, err := rsa.GenerateKey(rand.Reader, bits)
	if err != nil {
		t.Fatal(err)
	}
	public, err := x509.MarshalPKIXPublicKey(&private.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return private, ApprovalKey{Algorithm: AlgorithmWindowsHello, PublicKey: base64.RawURLEncoding.EncodeToString(public)}
}

func helloSign(t *testing.T, private *rsa.PrivateKey, challenge string) string {
	t.Helper()
	digest := sha256.Sum256([]byte(challenge))
	signature, err := rsa.SignPKCS1v15(rand.Reader, private, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(signature)
}

func TestAWindowsHelloSignatureOverTheChallengeIsAccepted(t *testing.T) {
	private, key := helloKey(t, 2048)
	challenge := "it-support-guard-approval-v2\nreq-1\nscreen\nnonce\ngrant\nS-1-5-21-1-2-3-1001\n1\n2\nrandom"
	if !approvalIsValid(key, challenge, helloSign(t, private, challenge)) {
		t.Fatal("a valid Windows Hello signature was refused")
	}
	if approvalIsValid(key, challenge+"x", helloSign(t, private, challenge)) {
		t.Fatal("a signature over another challenge was accepted")
	}
	other, _ := helloKey(t, 2048)
	if approvalIsValid(key, challenge, helloSign(t, other, challenge)) {
		t.Fatal("a signature by another key was accepted")
	}
	if approvalIsValid(key, "", helloSign(t, private, "")) {
		t.Fatal("an empty challenge was accepted")
	}
	if approvalIsValid(ApprovalKey{}, challenge, helloSign(t, private, challenge)) {
		t.Fatal("a signature was accepted for an account with no approval key")
	}
}

func TestAWeakOrUnknownApprovalKeyIsRefused(t *testing.T) {
	_, weak := helloKey(t, 1024)
	if _, err := weak.publicKey(); err == nil {
		t.Fatal("a 1024-bit key was accepted")
	}
	_, strong := helloKey(t, 2048)
	strong.Algorithm = "HS256"
	if _, err := strong.publicKey(); err == nil {
		t.Fatal("an unknown algorithm was accepted")
	}
}
