package panel

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/devicekey"
)

const maxResponseBytes = 4 << 20

type Poll struct {
	Requests []json.RawMessage `json:"requests"`
	Keys     []json.RawMessage `json:"keys"`
	Revoked  []json.RawMessage `json:"revoked"`
	Ended    []Ended           `json:"ended"`
}

type Ended struct {
	ID string `json:"id"`
	By string `json:"by"`
}

type Decision struct {
	Decision string  `json:"decision"`
	Until    *int64  `json:"until"`
	User     *string `json:"user"`
}

type State struct {
	Open    bool   `json:"open"`
	Until   *int64 `json:"until"`
	Version string `json:"version"`
}

type StatusError struct {
	Method string
	Path   string
	Status int
}

func (e StatusError) Error() string {
	return fmt.Sprintf("%s %s answered %d", e.Method, e.Path, e.Status)
}

func (e StatusError) Final() bool {
	return e.Status == http.StatusNotFound || e.Status == http.StatusConflict
}

type Client struct {
	base *url.URL
	node string
	key  *ecdsa.PrivateKey
	http *http.Client
	Now  func() time.Time
}

func New(panelURL, node string, key *ecdsa.PrivateKey) (*Client, error) {
	base, err := url.Parse(panelURL)
	if err != nil {
		return nil, err
	}
	return &Client{
		base: base,
		node: node,
		key:  key,
		http: &http.Client{
			Timeout:       20 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		Now: time.Now,
	}, nil
}

func (c *Client) do(ctx context.Context, method, path string, body any, out any) error {
	var payload []byte
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload = encoded
	}
	target := c.base.ResolveReference(&url.URL{Path: path})
	now := c.Now().Unix()
	signature, err := devicekey.Sign(c.key, method, target.EscapedPath(), c.node, now, payload)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, method, target.String(), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	request.Header.Set("x-guard-node", c.node)
	request.Header.Set("x-guard-time", strconv.FormatInt(now, 10))
	request.Header.Set("x-guard-signature", signature)
	if body != nil {
		request.Header.Set("content-type", "application/json")
	}
	response, err := c.http.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
	if err != nil {
		return err
	}
	if response.StatusCode < 200 || response.StatusCode > 299 {
		return StatusError{Method: method, Path: path, Status: response.StatusCode}
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(data, out)
}

func (c *Client) Requests(ctx context.Context) (Poll, error) {
	var poll Poll
	err := c.do(ctx, http.MethodGet, "/guard/v1/requests", nil, &poll)
	return poll, err
}

func (c *Client) Decide(ctx context.Context, id string, decision Decision) error {
	return c.do(ctx, http.MethodPost, "/guard/v1/requests/"+url.PathEscape(id)+"/decision", decision, nil)
}

func (c *Client) State(ctx context.Context, state State) error {
	return c.do(ctx, http.MethodPost, "/guard/v1/state", state, nil)
}
