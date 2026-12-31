package main

import (
	"context"
	"errors"
	"os"
	"os/signal"
	"time"

	"golang.org/x/sys/windows/svc"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/daemon"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/install"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/meshagent"
)

func session() install.Session {
	return install.Session{Layout: config.WindowsLayout(), Agent: meshagent.Windows(), Now: time.Now}
}

func installGuard() error {
	return session().Install(os.Stdout)
}

func uninstallGuard() error {
	return session().Uninstall(os.Stdout)
}

func host() platform {
	layout := config.WindowsLayout()
	return platform{
		layout:  layout,
		agent:   meshagent.Windows(),
		console: daemon.WindowsConsoleSession,
		enroll:  daemon.WindowsEnroller(layout.HelperExecutable),
		bootID:  daemon.WindowsBootID,
		helpers: func(ctx context.Context, log *guardlog.Log) (*daemon.Hub, func(), error) {
			hub, stop := daemon.ServeSessionHelpers(ctx, layout.SocketPath, layout.HelperExecutable, log)
			return hub, stop, nil
		},
	}
}

type service struct{}

func (service) Execute(_ []string, requests <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- serve(ctx, host()) }()
	status <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case err := <-done:
			cancel()
			if err != nil {
				return true, 1
			}
			return false, 0
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				status <- request.CurrentStatus
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				cancel()
				<-done
				return false, 0
			}
		}
	}
}

func run() error {
	inService, err := svc.IsWindowsService()
	if err != nil {
		return err
	}
	if inService {
		return svc.Run(config.WindowsLayout().DaemonLabel, service{})
	}
	if !install.Elevated() {
		return errors.New("run this as SYSTEM or as an administrator")
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	return serve(ctx, host())
}
