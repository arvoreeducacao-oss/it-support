package grantsigner

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
)

const (
	Origin = "https://it.example.com"
	RPID   = "it.example.com"
)

type Signer struct {
	CredentialID string
	Owner        string
	Private      *ecdsa.PrivateKey
}

type Grant struct {
	Node   any
	Scope  string
	Detail string
	Exp    int64
	Op     string
}

type Tamper struct {
	Origin    string
	RPID      string
	Flags     byte
	Signature bool
}

type stored struct {
	CredentialID string `json:"credentialId"`
	Owner        string `json:"owner"`
	PKCS8        string `json:"pkcs8"`
}

func b64url(data []byte) string {
	return base64.RawURLEncoding.EncodeToString(data)
}

func digest(data []byte) []byte {
	sum := sha256.Sum256(data)
	return sum[:]
}

func New(owner string) (*Signer, error) {
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		return nil, err
	}
	return &Signer{CredentialID: b64url(id), Owner: owner, Private: private}, nil
}

func (s *Signer) MarshalJSON() ([]byte, error) {
	der, err := x509.MarshalPKCS8PrivateKey(s.Private)
	if err != nil {
		return nil, err
	}
	return json.Marshal(stored{CredentialID: s.CredentialID, Owner: s.Owner, PKCS8: b64url(der)})
}

func (s *Signer) UnmarshalJSON(data []byte) error {
	var value stored
	if err := json.Unmarshal(data, &value); err != nil {
		return err
	}
	der, err := base64.RawURLEncoding.DecodeString(value.PKCS8)
	if err != nil {
		return err
	}
	parsed, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return err
	}
	private, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return fmt.Errorf("not an ECDSA key")
	}
	s.CredentialID, s.Owner, s.Private = value.CredentialID, value.Owner, private
	return nil
}

func (s *Signer) JWK() json.RawMessage {
	point, _ := s.Private.PublicKey.Bytes()
	return json.RawMessage(fmt.Sprintf(`{"crv":"P-256","kty":"EC","x":%q,"y":%q}`, b64url(point[1:33]), b64url(point[33:])))
}

func (s *Signer) JWKHash() string {
	return b64url(digest(s.JWK()))
}

func (s *Signer) PublicEntry() json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"credentialId":%q,"owner":%q,"jwk":%s}`, s.CredentialID, s.Owner, s.JWK()))
}

func canonical(grant Grant, signer *Signer) (string, error) {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	op := grant.Op
	if op == "" {
		op = signer.Owner
	}
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(struct {
		V      int    `json:"v"`
		Op     string `json:"op"`
		Cred   string `json:"cred"`
		Node   any    `json:"node"`
		Scope  string `json:"scope"`
		Detail string `json:"detail"`
		Exp    int64  `json:"exp"`
		Nonce  string `json:"nonce"`
	}{1, op, signer.CredentialID, grant.Node, grant.Scope, grant.Detail, grant.Exp, b64url(nonce)})
	return string(bytes.TrimRight(out.Bytes(), "\n")), err
}

func (s *Signer) Sign(grant Grant, tamper Tamper) (json.RawMessage, error) {
	text, err := canonical(grant, s)
	if err != nil {
		return nil, err
	}
	origin, rpID, flags := Origin, RPID, byte(0x05)
	if tamper.Origin != "" {
		origin = tamper.Origin
	}
	if tamper.RPID != "" {
		rpID = tamper.RPID
	}
	if tamper.Flags != 0 {
		flags = tamper.Flags
	}
	clientData, err := json.Marshal(map[string]any{"type": "webauthn.get", "challenge": b64url(digest([]byte(text))), "origin": origin, "crossOrigin": false})
	if err != nil {
		return nil, err
	}
	authenticatorData := append(digest([]byte(rpID)), flags, 0, 0, 0, 7)
	signed := append(append([]byte{}, authenticatorData...), digest(clientData)...)
	signature, err := ecdsa.SignASN1(rand.Reader, s.Private, digest(signed))
	if err != nil {
		return nil, err
	}
	if tamper.Signature {
		signature[len(signature)-1] ^= 0xff
	}
	return json.Marshal(map[string]string{
		"grant":             text,
		"credentialId":      s.CredentialID,
		"authenticatorData": b64url(authenticatorData),
		"clientDataJSON":    b64url(clientData),
		"signature":         b64url(signature),
	})
}

func (s *Signer) Approve(key *Signer, exp int64) (json.RawMessage, error) {
	approval, err := s.Sign(Grant{Node: nil, Scope: "key", Detail: fmt.Sprintf("approve:%s:%s:%s", key.CredentialID, key.JWKHash(), key.Owner), Exp: exp}, Tamper{})
	if err != nil {
		return nil, err
	}
	return json.RawMessage(fmt.Sprintf(`{"credentialId":%q,"owner":%q,"jwk":%s,"approval":%s}`, key.CredentialID, key.Owner, key.JWK(), approval)), nil
}

func (s *Signer) Revoke(credentialID string, exp int64) (json.RawMessage, error) {
	return s.Sign(Grant{Node: nil, Scope: "key", Detail: "revoke:" + credentialID, Exp: exp}, Tamper{})
}
