//go:build !linux

package main

import (
	"bufio"
	"errors"
	"os"
)

func ownedBy(os.FileInfo, int) bool {
	return false
}

func keepTerminal() func() {
	return func() {}
}

func readKey(*bufio.Reader) (rune, error) {
	return 0, errors.New("no terminal on this system")
}

func readHidden(*bufio.Reader) (string, error) {
	return "", errors.New("no terminal on this system")
}
