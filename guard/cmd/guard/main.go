package main

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/daemon"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/devicekey"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/panel"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/signedgrant"
)

const startRetryAfter = time.Minute

var (
	version           = "dev"
	helperRequirement = ""
)

type platform struct {
	layout          config.Layout
	agent           daemon.Agent
	console         func() (uint32, bool)
	enroll          daemon.Enroller
	enrollOnConnect bool
	approver        daemon.Approver
	display         func() string
	bootID          func() string
	ready           func() error
	helpers         func(ctx context.Context, log *guardlog.Log) (*daemon.Hub, func(), error)
}

func main() {
	if len(os.Args) == 3 && os.Args[1] == "identity" {
		fail(printIdentity(os.Stdout, os.Args[2]))
		return
	}
	if len(os.Args) != 2 {
		fail(fmt.Errorf("usage: guard run | install | uninstall | version | identity <mac|windows|linux>"))
	}
	switch os.Args[1] {
	case "run":
		fail(run())
	case "install":
		fail(installGuard())
	case "uninstall":
		fail(uninstallGuard())
	case "version":
		fmt.Println(version)
		fmt.Println(helperRequirement)
	default:
		fail(fmt.Errorf("unknown command %q", os.Args[1]))
	}
}

func fail(err error) {
	if err == nil {
		return
	}
	fmt.Fprintln(os.Stderr, "guard:", err)
	os.Exit(1)
}

func toStderr(event string, fields guardlog.Fields) {
	fmt.Fprintln(os.Stderr, "guard:", event, fields)
}

func closeAgentAndWait(ctx context.Context, agent daemon.Agent, note func(string, guardlog.Fields), err error) error {
	note("start-failed", guardlog.Fields{"error": err.Error()})
	if _, closeErr := agent.Close(); closeErr != nil {
		note("agent-close-failed", guardlog.Fields{"error": closeErr.Error()})
	}
	select {
	case <-time.After(startRetryAfter):
	case <-ctx.Done():
	}
	return err
}

func serve(ctx context.Context, host platform) error {
	layout := host.layout
	log, err := guardlog.Open(layout.LogPath)
	if err != nil {
		return closeAgentAndWait(ctx, host.agent, toStderr, err)
	}
	defer log.Close()
	stop := func(err error) error {
		return closeAgentAndWait(ctx, host.agent, log.Write, err)
	}
	security, err := guardlog.Open(layout.SecurityLog)
	if err != nil {
		return stop(err)
	}
	defer security.Close()
	if host.ready != nil {
		if err := host.ready(); err != nil {
			return stop(err)
		}
	}
	if err := config.RequireRootOwned(layout.ConfigPath); err != nil {
		return stop(err)
	}
	cfg, err := config.Load(layout.ConfigPath)
	if err != nil {
		return stop(err)
	}
	if err := config.RequireRootOwned(layout.DeviceKeyPath); err != nil {
		return stop(err)
	}
	key, err := devicekey.Load(layout.DeviceKeyPath)
	if err != nil {
		return stop(err)
	}
	verifier, err := signedgrant.NewVerifier(cfg.Origin, cfg.RPID, cfg.RootKeys)
	if err != nil {
		return stop(err)
	}
	client, err := panel.New(cfg.Panel, cfg.Node, key)
	if err != nil {
		return stop(err)
	}
	hub, closeHelpers, err := host.helpers(ctx, log)
	if err != nil {
		return stop(err)
	}
	defer closeHelpers()
	daemon.New(daemon.Options{
		Config:          cfg,
		Layout:          layout,
		Verifier:        verifier,
		Panel:           client,
		Agent:           host.agent,
		Log:             log,
		Security:        security,
		Hub:             hub,
		Version:         version,
		ConsoleSession:  host.console,
		Enroll:          host.enroll,
		EnrollOnConnect: host.enrollOnConnect,
		Approver:        host.approver,
		Display:         host.display,
		BootID:          host.bootID,
	}).Run(ctx)
	return nil
}
