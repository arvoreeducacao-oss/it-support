package signedgrant

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
)

const (
	userPresent               = 0x01
	userVerified              = 0x04
	rpIDHashBytes             = 32
	authenticatorDataMinBytes = 37
	nonceBytes                = 16
	maxDetailLength           = 300
	maxGrantLength            = 4096
	maxEncodedLength          = 16384
	maxCredentialIDLength     = 1400
	maxEmailLength            = 254
	maxNodeIDLength           = 256
)

var (
	scopeLifetimeSeconds = map[string]int64{"device": 15 * 60, "screen": 2 * 60, "key": 5 * 60}
	envelopeFields       = []string{"grant", "credentialId", "authenticatorData", "clientDataJSON", "signature"}
	grantFields          = []string{"v", "op", "cred", "node", "scope", "detail", "exp", "nonce"}
	b64urlPattern        = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	operatorEmailPattern = regexp.MustCompile(`^[a-z0-9._%+-]+@[a-z0-9._%+-]+$`)
	nodeIDPattern        = regexp.MustCompile(`^node/[^/]*/[^/]+$`)
)

type Refusal string

func (r Refusal) Error() string {
	return string(r)
}

func ReasonOf(err error) string {
	var refusal Refusal
	if errors.As(err, &refusal) {
		return string(refusal)
	}
	return "the guard failed while checking the grant"
}

type Envelope struct {
	Grant             string `json:"grant"`
	CredentialID      string `json:"credentialId"`
	AuthenticatorData string `json:"authenticatorData"`
	ClientDataJSON    string `json:"clientDataJSON"`
	Signature         string `json:"signature"`
}

type Grant struct {
	Op     string
	Cred   string
	Node   *string
	Scope  string
	Detail string
	Exp    int64
	Nonce  string
}

func sha256Of(data []byte) []byte {
	sum := sha256.Sum256(data)
	return sum[:]
}

func b64url(data []byte) string {
	return base64.RawURLEncoding.EncodeToString(data)
}

func isB64url(value string, maxLength int) bool {
	return len(value) <= maxLength && b64urlPattern.MatchString(value)
}

func decodeB64url(value, what string) ([]byte, error) {
	if !isB64url(value, maxEncodedLength) {
		return nil, Refusal(what + " is not base64url")
	}
	if len(value)%4 == 1 {
		value = value[:len(value)-1]
	}
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return nil, Refusal(what + " is not base64url")
	}
	return decoded, nil
}

func IsOperatorEmail(value string) bool {
	return jsLength(value) <= maxEmailLength && operatorEmailPattern.MatchString(value)
}

func IsNodeID(value string) bool {
	return jsLength(value) <= maxNodeIDLength && nodeIDPattern.MatchString(value)
}

func isCredentialID(value string) bool {
	return isB64url(value, maxCredentialIDLength)
}

func GrantChallenge(grantText string) string {
	return b64url(sha256Of([]byte(grantText)))
}

func canonicalGrant(fields map[string]any) (string, bool) {
	parts := make([]string, 0, len(grantFields))
	for _, name := range grantFields {
		value, present := fields[name]
		if !present {
			continue
		}
		text, ok := jsScalar(value)
		if !ok {
			return "", false
		}
		parts = append(parts, jsString(name)+":"+text)
	}
	return "{" + strings.Join(parts, ",") + "}", true
}

func parseGrant(text string) (Grant, error) {
	if jsLength(text) > maxGrantLength {
		return Grant{}, Refusal("the grant is missing or too long")
	}
	parsed, err := decodeLoose([]byte(text))
	if err != nil {
		return Grant{}, Refusal("the grant is not JSON")
	}
	fields, isObject := parsed.(map[string]any)
	if !isObject {
		return Grant{}, Refusal("the grant is not canonical")
	}
	if canonical, ok := canonicalGrant(fields); !ok || canonical != text {
		return Grant{}, Refusal("the grant is not canonical")
	}
	if version, ok := safeInteger(fields["v"]); !ok || version != 1 {
		return Grant{}, Refusal("the grant version is not supported")
	}
	var grant Grant
	var isString bool
	if grant.Op, isString = fields["op"].(string); !isString || !IsOperatorEmail(grant.Op) {
		return Grant{}, Refusal("the grant operator must be a lowercase email")
	}
	if grant.Cred, isString = fields["cred"].(string); !isString || !isCredentialID(grant.Cred) {
		return Grant{}, Refusal("the grant credential is not base64url")
	}
	grant.Scope, isString = fields["scope"].(string)
	if _, known := scopeLifetimeSeconds[grant.Scope]; !isString || !known {
		return Grant{}, Refusal("the grant scope is unknown")
	}
	node, nodeIsString := fields["node"].(string)
	if grant.Scope == "key" {
		if value, present := fields["node"]; !present || value != nil {
			return Grant{}, Refusal("the grant node is not valid for its scope")
		}
	} else {
		if !nodeIsString || !IsNodeID(node) {
			return Grant{}, Refusal("the grant node is not valid for its scope")
		}
		grant.Node = &node
	}
	if grant.Detail, isString = fields["detail"].(string); !isString || jsLength(grant.Detail) > maxDetailLength {
		return Grant{}, Refusal("the grant detail is missing or too long")
	}
	var isInteger bool
	if grant.Exp, isInteger = safeInteger(fields["exp"]); !isInteger {
		return Grant{}, Refusal("the grant expiry is not a whole number of seconds")
	}
	grant.Nonce, isString = fields["nonce"].(string)
	if !isString || !isB64url(grant.Nonce, maxEncodedLength) {
		return Grant{}, Refusal("the grant nonce is not 16 bytes")
	}
	if nonce, err := decodeB64url(grant.Nonce, "the nonce"); err != nil || len(nonce) != nonceBytes {
		return Grant{}, Refusal("the grant nonce is not 16 bytes")
	}
	return grant, nil
}

func hexValue(digits []byte) (int, bool) {
	value, err := strconv.ParseUint(string(digits), 16, 32)
	return int(value), err == nil
}

func hasLoneSurrogate(raw []byte) bool {
	pendingHigh := false
	for index := 0; index < len(raw); index++ {
		if raw[index] != '\\' || index+1 >= len(raw) {
			if pendingHigh {
				return true
			}
			continue
		}
		if raw[index+1] != 'u' || index+6 > len(raw) {
			if pendingHigh {
				return true
			}
			index++
			continue
		}
		unit, ok := hexValue(raw[index+2 : index+6])
		index += 5
		switch {
		case !ok:
			return true
		case unit >= 0xD800 && unit <= 0xDBFF:
			if pendingHigh {
				return true
			}
			pendingHigh = true
		case unit >= 0xDC00 && unit <= 0xDFFF:
			if !pendingHigh {
				return true
			}
			pendingHigh = false
		default:
			if pendingHigh {
				return true
			}
		}
	}
	return pendingHigh
}

func readEnvelope(raw json.RawMessage) (Envelope, Grant, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return Envelope{}, Grant{}, Refusal("no grant")
	}
	var members map[string]json.RawMessage
	if !strings.HasPrefix(trimmed, "{") || json.Unmarshal(raw, &members) != nil {
		return Envelope{}, Grant{}, Refusal("the grant is not an object")
	}
	if hasLoneSurrogate(members["grant"]) {
		return Envelope{}, Grant{}, Refusal("the grant is not canonical")
	}
	values := map[string]string{}
	for _, field := range envelopeFields {
		var value string
		member, present := members[field]
		if !present || !strings.HasPrefix(strings.TrimSpace(string(member)), `"`) || json.Unmarshal(member, &value) != nil {
			return Envelope{}, Grant{}, Refusal("the grant has no " + field)
		}
		values[field] = value
	}
	envelope := Envelope{
		Grant:             values["grant"],
		CredentialID:      values["credentialId"],
		AuthenticatorData: values["authenticatorData"],
		ClientDataJSON:    values["clientDataJSON"],
		Signature:         values["signature"],
	}
	grant, err := parseGrant(envelope.Grant)
	return envelope, grant, err
}
