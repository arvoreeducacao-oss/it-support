package signedgrant

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"time"
)

var revokeDetailPattern = regexp.MustCompile(`^revoke:([A-Za-z0-9_-]+)$`)

type Dropped struct {
	CredentialID string
	Reason       string
}

type Verifier struct {
	origin   string
	rpIDHash []byte
	roots    map[string]*Key
	approved map[string]*Key
	revoked  map[string]bool
	Now      func() time.Time
}

func NewVerifier(origin, rpID string, rootKeys []json.RawMessage) (*Verifier, error) {
	verifier := &Verifier{
		origin:   origin,
		rpIDHash: sha256Of([]byte(rpID)),
		roots:    map[string]*Key{},
		approved: map[string]*Key{},
		revoked:  map[string]bool{},
		Now:      time.Now,
	}
	for index, raw := range rootKeys {
		_, key, err := readKeyEntry(raw, fmt.Sprintf("root key %d", index))
		if err != nil {
			return nil, fmt.Errorf("rootKeys: %s", ReasonOf(err))
		}
		if _, duplicate := verifier.roots[key.CredentialID]; duplicate {
			return nil, fmt.Errorf("rootKeys: the credential %s appears twice", key.CredentialID)
		}
		key.Root = true
		verifier.roots[key.CredentialID] = key
	}
	return verifier, nil
}

func (v *Verifier) nowSeconds() int64 {
	return v.Now().Unix()
}

func (v *Verifier) trustedKey(credentialID string) *Key {
	if key, ok := v.roots[credentialID]; ok {
		return key
	}
	if key, ok := v.approved[credentialID]; ok && !v.revoked[credentialID] {
		return key
	}
	return nil
}

func (v *Verifier) signerOf(envelope Envelope, grant Grant) (*Key, error) {
	if envelope.CredentialID != grant.Cred {
		return nil, Refusal("the credential does not match the grant")
	}
	key := v.trustedKey(grant.Cred)
	if key == nil {
		return nil, Refusal("the signing key is not trusted")
	}
	if key.Owner != grant.Op {
		return nil, Refusal("the signing key belongs to someone else")
	}
	return key, nil
}

func (v *Verifier) verifyAssertion(envelope Envelope, key *Key) error {
	clientDataBytes, err := decodeB64url(envelope.ClientDataJSON, "clientDataJSON")
	if err != nil {
		return err
	}
	parsed, err := decodeLoose(bytes.ToValidUTF8(clientDataBytes, []byte("�")))
	if err != nil {
		return Refusal("clientDataJSON is not JSON")
	}
	clientData, isObject := parsed.(map[string]any)
	if !isObject || clientData["type"] != "webauthn.get" {
		return Refusal("the assertion is not a WebAuthn get")
	}
	if clientData["challenge"] != GrantChallenge(envelope.Grant) {
		return Refusal("the assertion challenge does not match the grant")
	}
	if clientData["origin"] != v.origin {
		return Refusal("the assertion comes from another origin")
	}
	authenticatorData, err := decodeB64url(envelope.AuthenticatorData, "authenticatorData")
	if err != nil {
		return err
	}
	if len(authenticatorData) < authenticatorDataMinBytes {
		return Refusal("authenticatorData is too short")
	}
	if !bytes.Equal(authenticatorData[:rpIDHashBytes], v.rpIDHash) {
		return Refusal("the assertion is for another relying party")
	}
	flags := authenticatorData[rpIDHashBytes]
	if flags&userPresent == 0 {
		return Refusal("the authenticator did not see the user present")
	}
	if flags&userVerified == 0 {
		return Refusal("the authenticator did not verify the user")
	}
	signature, err := decodeB64url(envelope.Signature, "signature")
	if err != nil {
		return err
	}
	signed := append(append([]byte{}, authenticatorData...), sha256Of(clientDataBytes)...)
	if !key.verify(signed, signature) {
		return Refusal("the signature does not verify")
	}
	return nil
}

func (v *Verifier) verifyApprovedKey(raw json.RawMessage) (*Key, error) {
	entry, key, err := readKeyEntry(raw, "the stored key")
	if err != nil {
		return nil, err
	}
	if _, isRoot := v.roots[key.CredentialID]; isRoot {
		return nil, Refusal("the stored key is already a root key")
	}
	envelope, grant, err := readEnvelope(entry.Approval)
	if err != nil {
		return nil, err
	}
	signer, err := v.signerOf(envelope, grant)
	if err != nil {
		return nil, err
	}
	if !signer.Root {
		return nil, Refusal("the approval was not signed by a root key")
	}
	if grant.Scope != "key" || grant.Detail != approvalDetail(key) {
		return nil, Refusal("the approval is for another key")
	}
	if err := v.verifyAssertion(envelope, signer); err != nil {
		return nil, err
	}
	return key, nil
}

func (v *Verifier) verifyRevocation(raw json.RawMessage) (string, error) {
	envelope, grant, err := readEnvelope(raw)
	if err != nil {
		return "", err
	}
	signer, err := v.signerOf(envelope, grant)
	if err != nil {
		return "", err
	}
	if !signer.Root {
		return "", Refusal("only a root key can approve or revoke keys")
	}
	if grant.Scope != "key" {
		return "", Refusal("the grant is not a key grant")
	}
	match := revokeDetailPattern.FindStringSubmatch(grant.Detail)
	if match == nil || !isCredentialID(match[1]) {
		return "", Refusal("the grant is not a revocation")
	}
	if err := v.verifyAssertion(envelope, signer); err != nil {
		return "", err
	}
	if _, isRoot := v.roots[match[1]]; isRoot {
		return match[1], Refusal("root keys change only through config.json")
	}
	return match[1], nil
}

func credentialIDOf(raw json.RawMessage) string {
	var entry struct {
		CredentialID json.RawMessage `json:"credentialId"`
	}
	if json.Unmarshal(raw, &entry) != nil {
		return ""
	}
	credentialID, _ := stringOf(entry.CredentialID)
	return credentialID
}

func (v *Verifier) RememberRevoked(credentialIDs []string) {
	for _, credentialID := range credentialIDs {
		if isCredentialID(credentialID) {
			v.revoked[credentialID] = true
		}
	}
}

func (v *Verifier) Revoked() []string {
	revoked := make([]string, 0, len(v.revoked))
	for credentialID := range v.revoked {
		revoked = append(revoked, credentialID)
	}
	sort.Strings(revoked)
	return revoked
}

func (v *Verifier) Trust(keys, revocations []json.RawMessage) []Dropped {
	var dropped []Dropped
	v.approved = map[string]*Key{}
	for _, raw := range keys {
		key, err := v.verifyApprovedKey(raw)
		if err != nil {
			dropped = append(dropped, Dropped{CredentialID: credentialIDOf(raw), Reason: ReasonOf(err)})
			continue
		}
		v.approved[key.CredentialID] = key
	}
	for _, raw := range revocations {
		credentialID, err := v.verifyRevocation(raw)
		if err != nil {
			dropped = append(dropped, Dropped{CredentialID: credentialID, Reason: "revocation ignored: " + ReasonOf(err)})
			continue
		}
		v.revoked[credentialID] = true
	}
	return dropped
}

func (v *Verifier) CheckGrant(raw json.RawMessage, node, scope string) (Grant, *Key, error) {
	envelope, grant, err := readEnvelope(raw)
	if err != nil {
		return grant, nil, err
	}
	now := v.nowSeconds()
	if grant.Exp <= now {
		return grant, nil, Refusal("the grant has expired")
	}
	if grant.Exp-now > scopeLifetimeSeconds[grant.Scope] {
		return grant, nil, Refusal("the grant lives longer than its scope allows")
	}
	signer, err := v.signerOf(envelope, grant)
	if err != nil {
		return grant, nil, err
	}
	if err := v.verifyAssertion(envelope, signer); err != nil {
		return grant, nil, err
	}
	if grant.Scope != scope {
		return grant, nil, Refusal("the grant scope does not cover this action")
	}
	if grant.Node == nil || *grant.Node != node {
		return grant, nil, Refusal("the grant is for another device")
	}
	return grant, signer, nil
}
