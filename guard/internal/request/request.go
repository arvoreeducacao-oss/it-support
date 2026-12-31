package request

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/signedgrant"
)

const (
	maxReasonLength   = 200
	maxTextLength     = 300
	maxNameRunes      = 80
	maxLifetime       = 300
	allowedClockDrift = 60
)

var (
	idPattern    = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)
	scopeForKind = map[string]string{"screen": "screen", "device": "device", "ai": "device"}
)

type Prompt struct {
	ID            string `json:"id"`
	Kind          string `json:"kind"`
	Asker         string `json:"asker"`
	OperatorEmail string `json:"operatorEmail,omitempty"`
	OperatorName  string `json:"operatorName,omitempty"`
	Reason        string `json:"reason,omitempty"`
	SelfText      string `json:"selfText,omitempty"`
	SelfEmail     string `json:"selfEmail,omitempty"`
	CreatedAt     int64  `json:"createdAt"`
	ExpiresAt     int64  `json:"expiresAt"`
	Credential    string `json:"-"`
	Nonce         string `json:"-"`
	GrantExp      int64  `json:"-"`
	GrantHash     string `json:"-"`
}

type wire struct {
	ID        *string         `json:"id"`
	Node      *string         `json:"node"`
	Kind      *string         `json:"kind"`
	Asker     json.RawMessage `json:"asker"`
	Reason    *string         `json:"reason"`
	CreatedAt *int64          `json:"createdAt"`
	ExpiresAt *int64          `json:"expiresAt"`
}

type wireAsker struct {
	Type    *string         `json:"type"`
	Name    *string         `json:"name"`
	Grant   json.RawMessage `json:"grant"`
	Channel *string         `json:"channel"`
	Email   *string         `json:"email"`
	Text    *string         `json:"text"`
}

func AgentMark(id, nonce string) string {
	return "\n\n" + brand.Slug() + ":" + id + ":" + nonce
}

func Key(raw json.RawMessage) (string, bool) {
	var request struct {
		ID *string `json:"id"`
	}
	if json.Unmarshal(raw, &request) == nil && request.ID != nil && idPattern.MatchString(*request.ID) {
		return *request.ID, true
	}
	digest := sha256.Sum256(raw)
	return "sha256:" + base64.RawURLEncoding.EncodeToString(digest[:]), false
}

func jsLength(value string) int {
	return len(utf16.Encode([]rune(value)))
}

func hiddenRune(r rune) bool {
	return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Zl, r) || unicode.Is(unicode.Zp, r)
}

func Clean(value string) string {
	var out strings.Builder
	for _, r := range value {
		if hiddenRune(r) {
			out.WriteRune(' ')
			continue
		}
		out.WriteRune(r)
	}
	return strings.Join(strings.Fields(out.String()), " ")
}

func limitRunes(value string, limit int) string {
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit-1]) + "…"
}

func refuse(reason string) error {
	return signedgrant.Refusal(reason)
}

func Check(raw json.RawMessage, verifier *signedgrant.Verifier, node string, now time.Time) (Prompt, error) {
	var request wire
	if !strings.HasPrefix(strings.TrimSpace(string(raw)), "{") || json.Unmarshal(raw, &request) != nil {
		return Prompt{}, refuse("the request is not valid JSON")
	}
	if request.ID == nil || !idPattern.MatchString(*request.ID) {
		return Prompt{}, refuse("the request has no valid id")
	}
	prompt := Prompt{ID: *request.ID}
	if request.Node == nil || *request.Node != node {
		return prompt, refuse("the request is for another device")
	}
	if request.Kind == nil || scopeForKind[*request.Kind] == "" {
		return prompt, refuse("the request kind is unknown")
	}
	prompt.Kind = *request.Kind
	if request.CreatedAt == nil || request.ExpiresAt == nil {
		return prompt, refuse("the request has no lifetime")
	}
	prompt.CreatedAt, prompt.ExpiresAt = *request.CreatedAt, *request.ExpiresAt
	nowSeconds := now.Unix()
	if prompt.ExpiresAt <= nowSeconds {
		return prompt, refuse("the request has expired")
	}
	if prompt.ExpiresAt-nowSeconds > maxLifetime+allowedClockDrift || prompt.ExpiresAt-prompt.CreatedAt > maxLifetime {
		return prompt, refuse("the request lives longer than five minutes")
	}
	if request.Reason == nil || jsLength(*request.Reason) > maxReasonLength {
		return prompt, refuse("the request reason is missing or too long")
	}
	prompt.Reason = Clean(*request.Reason)
	var asker wireAsker
	if !strings.HasPrefix(strings.TrimSpace(string(request.Asker)), "{") || json.Unmarshal(request.Asker, &asker) != nil || asker.Type == nil {
		return prompt, refuse("the request has no asker")
	}
	switch *asker.Type {
	case "operator":
		prompt.Asker = "operator"
		grant, key, err := verifier.CheckGrant(asker.Grant, node, scopeForKind[prompt.Kind])
		prompt.Credential, prompt.Nonce, prompt.GrantExp = grant.Cred, grant.Nonce, grant.Exp
		grantHash := sha256.Sum256(asker.Grant)
		prompt.GrantHash = base64.RawURLEncoding.EncodeToString(grantHash[:])
		if err != nil {
			prompt.OperatorEmail = grant.Op
			return prompt, err
		}
		prompt.OperatorEmail = key.Owner
		if asker.Name != nil {
			prompt.OperatorName = limitRunes(Clean(*asker.Name), maxNameRunes)
		}
	case "self":
		prompt.Asker = "self"
		if asker.Channel == nil || *asker.Channel != "slack" {
			return prompt, refuse("the request channel is unknown")
		}
		if asker.Text == nil || jsLength(*asker.Text) > maxTextLength || Clean(*asker.Text) == "" {
			return prompt, refuse("the request text is missing or too long")
		}
		prompt.SelfText = Clean(*asker.Text)
		if asker.Email != nil {
			if !signedgrant.IsOperatorEmail(*asker.Email) {
				return prompt, refuse("the request email is not a lowercase email")
			}
			prompt.SelfEmail = *asker.Email
		}
	default:
		return prompt, refuse("the request asker is unknown")
	}
	return prompt, nil
}
