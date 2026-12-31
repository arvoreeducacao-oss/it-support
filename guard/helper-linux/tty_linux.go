//go:build linux

package main

import (
	"bufio"
	"errors"
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

func ownedBy(info os.FileInfo, uid int) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == uid
}

func stdinMode() (*unix.Termios, error) {
	return unix.IoctlGetTermios(int(os.Stdin.Fd()), unix.TCGETS)
}

func keepTerminal() func() {
	saved, err := stdinMode()
	if err != nil {
		return func() {}
	}
	return func() { unix.IoctlSetTermios(int(os.Stdin.Fd()), unix.TCSETS, saved) }
}

func withMode(change func(*unix.Termios), read func() (string, error)) (string, error) {
	current, err := stdinMode()
	if err != nil {
		return "", err
	}
	saved := *current
	change(current)
	if err := unix.IoctlSetTermios(int(os.Stdin.Fd()), unix.TCSETS, current); err != nil {
		return "", err
	}
	defer unix.IoctlSetTermios(int(os.Stdin.Fd()), unix.TCSETS, &saved)
	return read()
}

func readKey(input *bufio.Reader) (rune, error) {
	var key rune
	_, err := withMode(func(mode *unix.Termios) {
		mode.Lflag &^= unix.ICANON | unix.ECHO | unix.ISIG
		mode.Cc[unix.VMIN], mode.Cc[unix.VTIME] = 1, 0
	}, func() (string, error) {
		read, _, err := input.ReadRune()
		key = read
		return "", err
	})
	return key, err
}

func readHidden(input *bufio.Reader) (string, error) {
	return withMode(func(mode *unix.Termios) {
		mode.Lflag &^= unix.ECHO
		mode.Lflag |= unix.ICANON | unix.ISIG
	}, func() (string, error) {
		line, err := input.ReadString('\n')
		if err != nil {
			return "", errors.New("no answer")
		}
		return strings.TrimRight(line, "\r\n"), nil
	})
}
