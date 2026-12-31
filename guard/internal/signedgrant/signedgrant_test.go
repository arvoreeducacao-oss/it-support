package signedgrant

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

type vectorFile struct {
	Origin   string            `json:"origin"`
	RPID     string            `json:"rpId"`
	Now      int64             `json:"now"`
	Node     string            `json:"node"`
	RootKeys []json.RawMessage `json:"rootKeys"`
	Cases    []struct {
		Name     string            `json:"name"`
		Scope    string            `json:"scope"`
		Envelope json.RawMessage   `json:"envelope"`
		Keys     []json.RawMessage `json:"keys"`
		Expect   *string           `json:"expect"`
		Dropped  []struct {
			CredentialID string `json:"credentialId"`
			Reason       string `json:"reason"`
		} `json:"dropped"`
	} `json:"cases"`
}

func loadVectors(t *testing.T) vectorFile {
	t.Helper()
	data, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors vectorFile
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	return vectors
}

func TestTheGuardAgreesWithTheServerGateOnEveryVector(t *testing.T) {
	vectors := loadVectors(t)
	if len(vectors.Cases) < 40 {
		t.Fatalf("expected the full vector set, found %d cases", len(vectors.Cases))
	}
	for _, vector := range vectors.Cases {
		t.Run(vector.Name, func(t *testing.T) {
			verifier, err := NewVerifier(vectors.Origin, vectors.RPID, vectors.RootKeys)
			if err != nil {
				t.Fatal(err)
			}
			verifier.Now = func() time.Time { return time.Unix(vectors.Now, 0) }
			var droppedReasons, expectedDropped []string
			for _, dropped := range verifier.Trust(vector.Keys, nil) {
				droppedReasons = append(droppedReasons, dropped.CredentialID+" "+dropped.Reason)
			}
			for _, dropped := range vector.Dropped {
				expectedDropped = append(expectedDropped, dropped.CredentialID+" "+dropped.Reason)
			}
			if !reflect.DeepEqual(droppedReasons, expectedDropped) {
				t.Fatalf("dropped keys %v, the server gate dropped %v", droppedReasons, expectedDropped)
			}
			_, _, err = verifier.CheckGrant(vector.Envelope, vectors.Node, vector.Scope)
			got := "allowed"
			if err != nil {
				got = ReasonOf(err)
			}
			want := "allowed"
			if vector.Expect != nil {
				want = *vector.Expect
			}
			if got != want {
				t.Fatalf("got %q, the server gate said %q", got, want)
			}
		})
	}
}

const (
	testOrigin = "https://it.example.com"
	testRPID   = "it.example.com"
	testNode   = "node//pc-one"
)

var testNow = time.Date(2026, 10, 30, 12, 0, 0, 0, time.UTC)

type testKey struct {
	credentialID string
	owner        string
	private      *ecdsa.PrivateKey
}

func newTestKey(t *testing.T, owner string) testKey {
	t.Helper()
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	id := make([]byte, 16)
	rand.Read(id)
	return testKey{credentialID: b64url(id), owner: owner, private: private}
}

func (k testKey) jwk() json.RawMessage {
	point, _ := k.private.PublicKey.Bytes()
	return json.RawMessage(fmt.Sprintf(`{"crv":"P-256","kty":"EC","x":%q,"y":%q}`, b64url(point[1:33]), b64url(point[33:])))
}

func (k testKey) entry() json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"credentialId":%q,"owner":%q,"jwk":%s}`, k.credentialID, k.owner, k.jwk()))
}

func (k testKey) sign(t *testing.T, node any, scope, detail string, exp int64) json.RawMessage {
	t.Helper()
	nonce := make([]byte, 16)
	rand.Read(nonce)
	nodeJSON, _ := json.Marshal(node)
	grant := fmt.Sprintf(`{"v":1,"op":%s,"cred":%q,"node":%s,"scope":%q,"detail":%s,"exp":%d,"nonce":%q}`,
		jsString(k.owner), k.credentialID, nodeJSON, scope, jsString(detail), exp, b64url(nonce))
	clientData := fmt.Sprintf(`{"type":"webauthn.get","challenge":%q,"origin":%q,"crossOrigin":false}`, GrantChallenge(grant), testOrigin)
	authenticatorData := append(sha256Of([]byte(testRPID)), 0x05, 0, 0, 0, 7)
	signed := append(append([]byte{}, authenticatorData...), sha256Of([]byte(clientData))...)
	signature, err := ecdsa.SignASN1(rand.Reader, k.private, sha256Of(signed))
	if err != nil {
		t.Fatal(err)
	}
	envelope, _ := json.Marshal(Envelope{
		Grant:             grant,
		CredentialID:      k.credentialID,
		AuthenticatorData: b64url(authenticatorData),
		ClientDataJSON:    b64url([]byte(clientData)),
		Signature:         b64url(signature),
	})
	return envelope
}

func (k testKey) approve(t *testing.T, key testKey, exp int64) json.RawMessage {
	t.Helper()
	hash, err := JWKHash(key.jwk())
	if err != nil {
		t.Fatal(err)
	}
	approval := k.sign(t, nil, "key", fmt.Sprintf("approve:%s:%s:%s", key.credentialID, hash, key.owner), exp)
	return json.RawMessage(fmt.Sprintf(`{"credentialId":%q,"owner":%q,"jwk":%s,"approval":%s}`, key.credentialID, key.owner, key.jwk(), approval))
}

func (k testKey) revoke(t *testing.T, credentialID string, exp int64) json.RawMessage {
	t.Helper()
	return k.sign(t, nil, "key", "revoke:"+credentialID, exp)
}

func newTestVerifier(t *testing.T, roots ...testKey) *Verifier {
	t.Helper()
	var rootKeys []json.RawMessage
	for _, root := range roots {
		rootKeys = append(rootKeys, root.entry())
	}
	verifier, err := NewVerifier(testOrigin, testRPID, rootKeys)
	if err != nil {
		t.Fatal(err)
	}
	verifier.Now = func() time.Time { return testNow }
	return verifier
}

func reasonFor(verifier *Verifier, envelope json.RawMessage) string {
	if _, _, err := verifier.CheckGrant(envelope, testNode, "device"); err != nil {
		return ReasonOf(err)
	}
	return "allowed"
}

func TestARootSignedRevocationRemovesAnApprovedKeyEvenAfterItsExpiry(t *testing.T) {
	root := newTestKey(t, "rosa@example.com")
	operator := newTestKey(t, "operator@example.com")
	verifier := newTestVerifier(t, root)
	now := testNow.Unix()
	approval := root.approve(t, operator, now+120)
	grant := operator.sign(t, testNode, "device", "diagnose", now+60)
	if dropped := verifier.Trust([]json.RawMessage{approval}, nil); len(dropped) != 0 {
		t.Fatalf("unexpected drops %v", dropped)
	}
	if got := reasonFor(verifier, grant); got != "allowed" {
		t.Fatalf("approved key refused: %s", got)
	}
	revocation := root.revoke(t, operator.credentialID, now-86400)
	if dropped := verifier.Trust([]json.RawMessage{approval}, []json.RawMessage{revocation}); len(dropped) != 0 {
		t.Fatalf("unexpected drops %v", dropped)
	}
	if got := reasonFor(verifier, grant); got != "the signing key is not trusted" {
		t.Fatalf("revoked key accepted: %s", got)
	}
}

func TestARevocationNotSignedByARootKeyIsIgnored(t *testing.T) {
	root := newTestKey(t, "rosa@example.com")
	operator := newTestKey(t, "operator@example.com")
	other := newTestKey(t, "other@example.com")
	verifier := newTestVerifier(t, root)
	now := testNow.Unix()
	keys := []json.RawMessage{root.approve(t, operator, now+120), root.approve(t, other, now+120)}
	dropped := verifier.Trust(keys, []json.RawMessage{other.revoke(t, operator.credentialID, now+120), other.revoke(t, other.credentialID, now+120)})
	if len(dropped) != 2 || dropped[0].Reason != "revocation ignored: only a root key can approve or revoke keys" {
		t.Fatalf("unexpected drops %v", dropped)
	}
	if got := reasonFor(verifier, operator.sign(t, testNode, "device", "diagnose", now+60)); got != "allowed" {
		t.Fatalf("key revoked by a non-root key: %s", got)
	}
}

func TestARootKeyCannotBeRevokedByThePanel(t *testing.T) {
	root := newTestKey(t, "rosa@example.com")
	verifier := newTestVerifier(t, root)
	now := testNow.Unix()
	dropped := verifier.Trust(nil, []json.RawMessage{root.revoke(t, root.credentialID, now+120)})
	if len(dropped) != 1 || dropped[0].Reason != "revocation ignored: root keys change only through config.json" || dropped[0].CredentialID != root.credentialID {
		t.Fatalf("unexpected drops %v", dropped)
	}
	if got := reasonFor(verifier, root.sign(t, testNode, "device", "diagnose", now+60)); got != "allowed" {
		t.Fatalf("root key stopped working: %s", got)
	}
}

func TestATamperedOrMisdirectedRevocationIsIgnored(t *testing.T) {
	root := newTestKey(t, "rosa@example.com")
	operator := newTestKey(t, "operator@example.com")
	verifier := newTestVerifier(t, root)
	now := testNow.Unix()
	approval := root.approve(t, operator, now+120)
	tampered := strings.Replace(string(root.revoke(t, operator.credentialID, now+120)), `"signature":"`, `"signature":"AAAA`, 1)
	notRevocation := root.sign(t, nil, "key", "approve:"+operator.credentialID, now+120)
	deviceScope := root.sign(t, testNode, "device", "revoke:"+operator.credentialID, now+60)
	dropped := verifier.Trust([]json.RawMessage{approval}, []json.RawMessage{json.RawMessage(tampered), notRevocation, deviceScope})
	var reasons []string
	for _, d := range dropped {
		reasons = append(reasons, d.Reason)
	}
	want := []string{
		"revocation ignored: the signature does not verify",
		"revocation ignored: the grant is not a revocation",
		"revocation ignored: the grant is not a key grant",
	}
	if !reflect.DeepEqual(reasons, want) {
		t.Fatalf("got %v", reasons)
	}
	if got := reasonFor(verifier, operator.sign(t, testNode, "device", "diagnose", now+60)); got != "allowed" {
		t.Fatalf("key revoked by an invalid revocation: %s", got)
	}
}

func TestAKeyListFromThePanelReplacesThePreviousOne(t *testing.T) {
	root := newTestKey(t, "rosa@example.com")
	operator := newTestKey(t, "operator@example.com")
	verifier := newTestVerifier(t, root)
	now := testNow.Unix()
	grant := operator.sign(t, testNode, "device", "diagnose", now+60)
	verifier.Trust([]json.RawMessage{root.approve(t, operator, now+120)}, nil)
	if got := reasonFor(verifier, grant); got != "allowed" {
		t.Fatalf("approved key refused: %s", got)
	}
	verifier.Trust(nil, nil)
	if got := reasonFor(verifier, grant); got != "the signing key is not trusted" {
		t.Fatalf("key kept after the panel stopped sending it: %s", got)
	}
}

func TestRootKeyMistakesStopTheGuard(t *testing.T) {
	root := newTestKey(t, "rosa@example.com")
	weak, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatal(err)
	}
	weakJWK := fmt.Sprintf(`{"e":"AQAB","kty":"RSA","n":%q}`, b64url(weak.N.Bytes()))
	cases := map[string][]json.RawMessage{
		"twice":                  {root.entry(), root.entry()},
		"lowercase email":        {json.RawMessage(strings.Replace(string(root.entry()), "rosa@", "Rosa@", 1))},
		"at least 2048 bits":     {json.RawMessage(fmt.Sprintf(`{"credentialId":"abc","owner":"rosa@example.com","jwk":%s}`, weakJWK))},
		"key type is not":        {json.RawMessage(`{"credentialId":"abc","owner":"rosa@example.com","jwk":{"kty":"oct","k":"abc"}}`)},
		"not a valid public key": {json.RawMessage(`{"credentialId":"abc","owner":"rosa@example.com","jwk":{"crv":"P-256","kty":"EC","x":"AAAA","y":"AAAA"}}`)},
	}
	for want, rootKeys := range cases {
		if _, err := NewVerifier(testOrigin, testRPID, rootKeys); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: got %v", want, err)
		}
	}
}

func TestOnlyPlainEmailsAreAccepted(t *testing.T) {
	for _, email := range []string{"ana@example.com", "ana.lima+ti@example.com"} {
		if !IsOperatorEmail(email) {
			t.Errorf("%q was refused", email)
		}
	}
	for _, email := range []string{"Ana@example.com", "ana\u202e@example.com", "ana\u200b@example.com", "<b>ana</b>@example.com", "ánã@example.com", "$(ana)@example.com", "ana", "a@b@c", "ana @example.com"} {
		if IsOperatorEmail(email) {
			t.Errorf("%q was accepted", email)
		}
	}
}

func TestJSStringMatchesJSONStringify(t *testing.T) {
	cases := map[string]string{
		"plain":      `"plain"`,
		"a\"b\\c":    `"a\"b\\c"`,
		"\b\f\n\r\t": `"\b\f\n\r\t"`,
		"\x01\x1f":   `"\u0001\u001f"`,
		"<b>& ção":   "\"<b>& ção\"",
	}
	for input, want := range cases {
		if got := jsString(input); got != want {
			t.Errorf("jsString(%q) = %s, want %s", input, got, want)
		}
	}
	numbers := map[string]string{"1": "1", "1793361630.5": "1793361630.5", "1e21": "1e+21", "1.5e-7": "1.5e-7", "-0": "0", "100": "100"}
	for input, want := range numbers {
		if got, _ := jsNumber(json.Number(input)); got != want {
			t.Errorf("jsNumber(%s) = %s, want %s", input, got, want)
		}
	}
}

func TestARevocationOutlivesThePollThatCarriedIt(t *testing.T) {
	root := newTestKey(t, "rosa@example.com")
	operator := newTestKey(t, "operator@example.com")
	verifier := newTestVerifier(t, root)
	now := testNow.Unix()
	approval := root.approve(t, operator, now-365*86400)
	grant := operator.sign(t, testNode, "device", "diagnose", now+60)
	verifier.Trust([]json.RawMessage{approval}, []json.RawMessage{root.revoke(t, operator.credentialID, now-86400)})
	verifier.Trust([]json.RawMessage{approval}, nil)
	if got := reasonFor(verifier, grant); got != "the signing key is not trusted" {
		t.Fatalf("the panel brought a revoked key back by leaving the revocation out: %s", got)
	}
	if revoked := verifier.Revoked(); len(revoked) != 1 || revoked[0] != operator.credentialID {
		t.Fatalf("revoked %v", revoked)
	}
	restarted := newTestVerifier(t, root)
	restarted.RememberRevoked(verifier.Revoked())
	restarted.Trust([]json.RawMessage{approval}, nil)
	if got := reasonFor(restarted, grant); got != "the signing key is not trusted" {
		t.Fatalf("a restart brought a revoked key back: %s", got)
	}
}

func TestAGrantWithALoneSurrogateIsNotCanonical(t *testing.T) {
	root := newTestKey(t, "rosa@example.com")
	verifier := newTestVerifier(t, root)
	envelope := root.sign(t, testNode, "device", "x�y", testNow.Unix()+60)
	tampered := strings.Replace(string(envelope), "�", `\ud800`, 1)
	if tampered == string(envelope) {
		t.Fatal("the envelope did not carry the replacement character")
	}
	if got := reasonFor(verifier, json.RawMessage(tampered)); got != "the grant is not canonical" {
		t.Fatalf("got %q", got)
	}
	if !hasLoneSurrogate([]byte(`"a\ud800b"`)) || !hasLoneSurrogate([]byte(`"\udc00"`)) || hasLoneSurrogate([]byte(`"😀"`)) || hasLoneSurrogate([]byte(`"\\ud800"`)) {
		t.Fatal("lone surrogate detection is wrong")
	}
}
