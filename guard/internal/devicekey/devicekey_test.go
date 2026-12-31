package devicekey

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestTheKeyIsCreatedOnceAndKeptPrivate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "device-key.pem")
	first, created, err := LoadOrCreate(path)
	if err != nil || !created {
		t.Fatalf("created=%v err=%v", created, err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", info.Mode())
	}
	second, created, err := LoadOrCreate(path)
	if err != nil || created || !first.Equal(second) {
		t.Fatalf("the key changed on the second install: created=%v err=%v", created, err)
	}
}

func TestTheSignatureVerifiesAgainstThePublishedJWK(t *testing.T) {
	key, _, err := LoadOrCreate(filepath.Join(t.TempDir(), "device-key.pem"))
	if err != nil {
		t.Fatal(err)
	}
	jwk, err := PublicJWK(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	public, err := ParsePublicJWK(json.RawMessage(jwk))
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"open":true,"until":1793363400,"version":"0.1.0"}`)
	signature, err := Sign(key, "POST", "/guard/v1/state", "node//mac-one", 1793361600, body)
	if err != nil {
		t.Fatal(err)
	}
	if !Verify(public, "POST", "/guard/v1/state", "node//mac-one", 1793361600, body, signature) {
		t.Fatal("the signature does not verify")
	}
	if Verify(public, "POST", "/guard/v1/state", "node//mac-one", 1793361601, body, signature) {
		t.Fatal("the signature verified for another time")
	}
	if strings.ContainsAny(signature, "+/=") {
		t.Fatalf("the signature is not base64url without padding: %s", signature)
	}
}

func TestNodeVerifiesTheSignatureTheWayThePanelWill(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	key, _, err := LoadOrCreate(filepath.Join(t.TempDir(), "device-key.pem"))
	if err != nil {
		t.Fatal(err)
	}
	jwk, _ := PublicJWK(&key.PublicKey)
	signature, err := Sign(key, "GET", "/guard/v1/requests", "node//mac-one", 1793361600, nil)
	if err != nil {
		t.Fatal(err)
	}
	script := `
const crypto = require('node:crypto')
const [jwk, signature] = process.argv.slice(1)
const digest = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('base64url')
const signed = ['GET', '/guard/v1/requests', 'node//mac-one', '1793361600', digest].join('\n')
const key = crypto.createPublicKey({ key: JSON.parse(jwk), format: 'jwk' })
process.stdout.write(String(crypto.verify('sha256', Buffer.from(signed), { key, dsaEncoding: 'der' }, Buffer.from(signature, 'base64url'))))
`
	output, err := exec.Command(node, "-e", script, jwk, signature).CombinedOutput()
	if err != nil || string(output) != "true" {
		t.Fatalf("node said %s (%v)", output, err)
	}
}
