package main

import (
	"crypto/ecdsa"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/devicekey"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/grantsigner"
)

type signers struct {
	Root     *grantsigner.Signer `json:"root"`
	Operator *grantsigner.Signer `json:"operator"`
	Revoked  *grantsigner.Signer `json:"revoked"`
	Stranger *grantsigner.Signer `json:"stranger"`
}

type guardRequest struct {
	Request  json.RawMessage `json:"request"`
	ID       string          `json:"id"`
	Status   string          `json:"status"`
	Decision json.RawMessage `json:"decision,omitempty"`
	Expires  int64           `json:"expiresAt"`
}

type event struct {
	Time   string          `json:"time"`
	What   string          `json:"what"`
	Detail json.RawMessage `json:"detail,omitempty"`
}

type fakePanel struct {
	mu        sync.Mutex
	dir       string
	listen    string
	node      string
	signers   signers
	deviceKey *ecdsa.PublicKey
	requests  []*guardRequest
	events    []event
	keys      []json.RawMessage
	revoked   []json.RawMessage
}

var decisionPath = regexp.MustCompile(`^/guard/v1/requests/([A-Za-z0-9-]{1,64})/decision$`)

func main() {
	listen := flag.String("listen", "127.0.0.1:8787", "address to listen on (loopback only)")
	dir := flag.String("state", "fakepanel-state", "folder for the fake keys, the guard config and the device key")
	node := flag.String("node", "node//guard-proof-mac", "the node id the guard is configured with")
	window := flag.Int64("window", 1800, "windowSeconds written to the guard config")
	flag.Parse()
	if !strings.HasPrefix(*listen, "127.0.0.1:") {
		log.Fatal("the fake panel listens on 127.0.0.1 only")
	}
	panel := &fakePanel{dir: *dir, listen: *listen, node: *node}
	if err := panel.load(*window); err != nil {
		log.Fatal(err)
	}
	log.Printf("fake panel on http://%s, guard config at %s", *listen, filepath.Join(*dir, "config.json"))
	log.Fatal(http.ListenAndServe(*listen, panel))
}

func writeJSON(path string, value any) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o600)
}

func (p *fakePanel) load(window int64) error {
	if err := os.MkdirAll(p.dir, 0o700); err != nil {
		return err
	}
	signersPath := filepath.Join(p.dir, "signers.json")
	data, err := os.ReadFile(signersPath)
	switch {
	case err == nil:
		if err := json.Unmarshal(data, &p.signers); err != nil {
			return err
		}
	case errors.Is(err, os.ErrNotExist):
		for owner, target := range map[string]**grantsigner.Signer{
			"dono.teste@example.com":     &p.signers.Root,
			"suporte.teste@example.com":  &p.signers.Operator,
			"revogado.teste@example.com": &p.signers.Revoked,
			"estranho.teste@example.com": &p.signers.Stranger,
		} {
			if *target, err = grantsigner.New(owner); err != nil {
				return err
			}
		}
		if err := writeJSON(signersPath, p.signers); err != nil {
			return err
		}
	default:
		return err
	}
	if data, err := os.ReadFile(filepath.Join(p.dir, "device-key.json")); err == nil {
		if p.deviceKey, err = devicekey.ParsePublicJWK(data); err != nil {
			return err
		}
	}
	longAgo := time.Now().Add(-24 * time.Hour).Unix()
	operatorApproval, err := p.signers.Root.Approve(p.signers.Operator, longAgo)
	if err != nil {
		return err
	}
	revokedApproval, err := p.signers.Root.Approve(p.signers.Revoked, longAgo)
	if err != nil {
		return err
	}
	revocation, err := p.signers.Root.Revoke(p.signers.Revoked.CredentialID, longAgo)
	if err != nil {
		return err
	}
	p.keys = []json.RawMessage{operatorApproval, revokedApproval}
	p.revoked = []json.RawMessage{revocation}
	return writeJSON(filepath.Join(p.dir, "config.json"), map[string]any{
		"panel":         "http://" + p.listen,
		"node":          p.node,
		"origin":        grantsigner.Origin,
		"rpId":          grantsigner.RPID,
		"rootKeys":      []json.RawMessage{p.signers.Root.PublicEntry()},
		"windowSeconds": window,
	})
}

func (p *fakePanel) record(what string, detail any) {
	data, _ := json.Marshal(detail)
	p.events = append(p.events, event{Time: time.Now().Format(time.RFC3339), What: what, Detail: data})
	log.Printf("%s %s", what, data)
}

func (p *fakePanel) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	defer p.mu.Unlock()
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		http.Error(w, "bad body", http.StatusBadRequest)
		return
	}
	switch {
	case strings.HasPrefix(r.URL.Path, "/guard/v1/"):
		if problem := p.verifyDevice(r, body); problem != "" {
			p.record("device call refused", map[string]string{"path": r.URL.Path, "problem": problem})
			http.Error(w, problem, http.StatusUnauthorized)
			return
		}
		p.serveGuard(w, r, body)
	case r.URL.Path == "/fake/device-key" && r.Method == http.MethodPost:
		p.setDeviceKey(w, body)
	case r.URL.Path == "/fake/requests" && r.Method == http.MethodPost:
		p.createRequest(w, body)
	case r.URL.Path == "/fake/requests" && r.Method == http.MethodGet:
		respond(w, p.requests)
	case r.URL.Path == "/fake/events" && r.Method == http.MethodGet:
		respond(w, p.events)
	default:
		http.NotFound(w, r)
	}
}

func respond(w http.ResponseWriter, value any) {
	w.Header().Set("content-type", "application/json")
	json.NewEncoder(w).Encode(value)
}

func (p *fakePanel) verifyDevice(r *http.Request, body []byte) string {
	if p.deviceKey == nil {
		return "no device key stored for any node"
	}
	if r.Header.Get("x-guard-node") != p.node {
		return "unknown node"
	}
	sent, err := strconv.ParseInt(r.Header.Get("x-guard-time"), 10, 64)
	if err != nil || sent < time.Now().Unix()-60 || sent > time.Now().Unix()+60 {
		return "the time is more than 60 seconds off"
	}
	if !devicekey.Verify(p.deviceKey, r.Method, r.URL.EscapedPath(), p.node, sent, body, r.Header.Get("x-guard-signature")) {
		return "the device signature does not verify"
	}
	return ""
}

func (p *fakePanel) serveGuard(w http.ResponseWriter, r *http.Request, body []byte) {
	now := time.Now().Unix()
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/guard/v1/requests":
		pending := []json.RawMessage{}
		for _, request := range p.requests {
			if request.Status == "pending" && request.Expires <= now {
				request.Status = "expired on the panel"
			}
			if request.Status == "pending" {
				pending = append(pending, request.Request)
			}
		}
		respond(w, map[string]any{"requests": pending, "keys": p.keys, "revoked": p.revoked})
	case r.Method == http.MethodPost && r.URL.Path == "/guard/v1/state":
		p.record("state", json.RawMessage(body))
		respond(w, map[string]bool{"ok": true})
	case r.Method == http.MethodPost && decisionPath.MatchString(r.URL.Path):
		id := decisionPath.FindStringSubmatch(r.URL.Path)[1]
		var decision struct {
			Decision string `json:"decision"`
		}
		json.Unmarshal(body, &decision)
		for _, request := range p.requests {
			if request.ID == id {
				request.Status = decision.Decision
				request.Decision = body
			}
		}
		p.record("decision "+id, json.RawMessage(body))
		respond(w, map[string]bool{"ok": true})
	default:
		http.NotFound(w, r)
	}
}

func (p *fakePanel) setDeviceKey(w http.ResponseWriter, body []byte) {
	text := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(string(body)), "GUARD-KEY"))
	key, err := devicekey.ParsePublicJWK(json.RawMessage(text))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := os.WriteFile(filepath.Join(p.dir, "device-key.json"), []byte(text), 0o600); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	p.deviceKey = key
	p.record("device key stored", json.RawMessage(text))
	respond(w, map[string]bool{"ok": true})
}

type requestOrder struct {
	Kind   string `json:"kind"`
	Asker  string `json:"asker"`
	Signer string `json:"signer"`
	Tamper string `json:"tamper"`
	Name   string `json:"name"`
	Reason string `json:"reason"`
	Text   string `json:"text"`
}

func uuid() string {
	b := make([]byte, 16)
	rand.Read(b)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func (p *fakePanel) createRequest(w http.ResponseWriter, body []byte) {
	order := requestOrder{Kind: "screen", Asker: "operator", Signer: "operator", Name: "Pessoa do Suporte (teste)", Reason: "teste do porteiro"}
	if err := json.Unmarshal(body, &order); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	now := time.Now().Unix()
	id := uuid()
	request := map[string]any{"id": id, "node": p.node, "kind": order.Kind, "reason": order.Reason, "createdAt": now, "expiresAt": now + 300}
	if order.Asker == "self" {
		request["asker"] = map[string]any{"type": "self", "channel": "slack", "email": "pessoa.teste@example.com", "text": order.Text}
	} else {
		signer := map[string]*grantsigner.Signer{"operator": p.signers.Operator, "root": p.signers.Root, "revoked": p.signers.Revoked, "stranger": p.signers.Stranger}[order.Signer]
		if signer == nil {
			http.Error(w, "unknown signer", http.StatusBadRequest)
			return
		}
		scope, exp, node := "device", now+15*60, p.node
		if order.Kind == "screen" {
			scope, exp = "screen", now+120
		}
		tamper := grantsigner.Tamper{Signature: order.Tamper == "signature"}
		if order.Tamper == "origin" {
			tamper.Origin = "https://evil.example"
		}
		if order.Tamper == "node" {
			node = "node//another-computer"
		}
		grant, err := signer.Sign(grantsigner.Grant{Node: node, Scope: scope, Detail: order.Kind + ": " + order.Reason, Exp: exp}, tamper)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		request["asker"] = map[string]any{"type": "operator", "name": order.Name, "grant": json.RawMessage(grant)}
	}
	raw, _ := json.Marshal(request)
	p.requests = append(p.requests, &guardRequest{Request: raw, ID: id, Status: "pending", Expires: now + 300})
	p.record("request created", map[string]string{"id": id, "kind": order.Kind, "asker": order.Asker, "signer": order.Signer, "tamper": order.Tamper})
	respond(w, map[string]string{"id": id})
}
