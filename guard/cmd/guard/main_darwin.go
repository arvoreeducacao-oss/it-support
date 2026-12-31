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

func macAgent() meshagent.Switch {
	agent := meshagent.Mac()
	agent.SessionUIDs = daemon.MacSessionUIDs
	agent.Processes = daemon.MacProcesses
	return agent
}

func session() install.Session {
	agent := macAgent()
	return install.Session{Layout: config.MacLayout(), Agent: agent, Run: agent.Run, SessionUIDs: daemon.MacSessionUIDs, Now: time.Now, Requirement: helperRequirement, CheckCode: daemon.CheckCodeRequirement}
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
	layout := config.MacLayout()
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	return serve(ctx, platform{
		layout:          layout,
		agent:           macAgent(),
		console:         daemon.MacConsoleUID,
		enroll:          daemon.MacEnroller(layout.HelperExecutable),
		enrollOnConnect: true,
		bootID:          daemon.MacBootID,
		ready: func() error {
			if helperRequirement == "" {
				return fmt.Errorf("this guard was built without the helper's code requirement; build it with scripts/build-macos.sh")
			}
			return nil
		},
		helpers: func(context.Context, *guardlog.Log) (*daemon.Hub, func(), error) {
			hub, err := daemon.ListenHelpers(layout.SocketPath, daemon.MacPeerVerifier(layout.HelperBundle, helperRequirement))
			if err != nil {
				return nil, nil, err
			}
			return hub, func() { hub.Close() }, nil
		},
	})
}
