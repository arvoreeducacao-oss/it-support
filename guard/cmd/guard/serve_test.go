package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
)

type countingAgent struct {
	closes int
}

func (a *countingAgent) Open() error                 { return nil }
func (a *countingAgent) Close() (bool, error)        { a.closes++; return true, nil }
func (a *countingAgent) Executable() (string, error) { return "/agent", nil }

func stopped() context.Context {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	return ctx
}

func impossiblePath(t *testing.T) string {
	t.Helper()
	blocker := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(blocker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(blocker, "guard.log")
}

func TestTheAgentIsClosedWhenALogCannotOpen(t *testing.T) {
	writable := filepath.Join(t.TempDir(), "guard.log")
	for name, layout := range map[string]config.Layout{
		"guard log":    {LogPath: impossiblePath(t), SecurityLog: writable},
		"security log": {LogPath: writable, SecurityLog: impossiblePath(t)},
	} {
		agent := &countingAgent{}
		if err := serve(stopped(), platform{layout: layout, agent: agent}); err == nil {
			t.Fatalf("%s: the guard started without its log", name)
		}
		if agent.closes != 1 {
			t.Fatalf("%s: the agent stayed on, closes=%d", name, agent.closes)
		}
	}
}

func TestTheAgentIsClosedWhenTheGuardIsNotReady(t *testing.T) {
	dir := t.TempDir()
	agent := &countingAgent{}
	problem := errors.New("not ready")
	host := platform{layout: config.Layout{LogPath: filepath.Join(dir, "guard.log"), SecurityLog: filepath.Join(dir, "security.log")}, agent: agent, ready: func() error { return problem }}
	if err := serve(stopped(), host); !errors.Is(err, problem) || agent.closes != 1 {
		t.Fatalf("err=%v closes=%d", err, agent.closes)
	}
}
