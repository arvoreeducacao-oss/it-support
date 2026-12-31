package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/daemon"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/install"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/meshagent"
)

func linuxAgent(layout config.Layout) *meshagent.Systemd {
	return meshagent.Linux(layout.AgentBinary, layout.DaemonLabel)
}

func session() install.Session {
	layout := config.LinuxLayout()
	agent := linuxAgent(layout)
	return install.Session{Layout: layout, Agent: agent, Run: agent.Run, UserRun: meshagent.RunWithin(install.UserManagerLimit), SessionUIDs: daemon.LinuxSessionUIDs, Now: time.Now}
}

func installGuard() error {
	return session().Install(os.Stdout)
}

func uninstallGuard() error {
	return session().Uninstall()
}

func run() error {
	if os.Geteuid() != 0 {
		return fmt.Errorf("run this as root")
	}
	layout := config.LinuxLayout()
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	return serve(ctx, platform{
		layout:   layout,
		agent:    linuxAgent(layout),
		console:  daemon.LinuxConsoleUID,
		approver: daemon.PolkitApprover,
		display:  daemon.LinuxDisplay,
		bootID:   daemon.LinuxBootID,
		helpers: func(context.Context, *guardlog.Log) (*daemon.Hub, func(), error) {
			hub, err := daemon.ListenHelpers(layout.SocketPath, daemon.LinuxPeerVerifier(layout.HelperExecutable))
			if err != nil {
				return nil, nil, err
			}
			return hub, func() { hub.Close() }, nil
		},
	})
}
