package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/texts"
)

const (
	terminalFlag    = "--terminal"
	terminalTimeout = 10 * time.Second
	kindAsk         = "ask"
	kindSecret      = "secret"
	kindInform      = "inform"
	kindStay        = "stay"
)

type terminalRequest struct {
	Kind   string   `json:"kind"`
	Lines  []string `json:"lines"`
	Prompt string   `json:"prompt,omitempty"`
}

type terminalReply struct {
	Answer string `json:"answer"`
	Secret string `json:"secret,omitempty"`
}

var terminalForms = []struct {
	name string
	run  []string
}{
	{"i3-sensible-terminal", []string{"-e"}},
	{"x-terminal-emulator", []string{"-e"}},
	{"foot", nil},
	{"alacritty", []string{"-e"}},
	{"kitty", nil},
	{"wezterm", []string{"start", "--"}},
	{"ghostty", []string{"-e"}},
	{"gnome-terminal", []string{"--"}},
	{"ptyxis", []string{"--"}},
	{"konsole", []string{"-e"}},
	{"xfce4-terminal", []string{"-x"}},
	{"terminator", []string{"-x"}},
	{"urxvt", []string{"-e"}},
	{"st", []string{"-e"}},
	{"xterm", []string{"-e"}},
}

func chooseTerminal(preferred string, present func(string) bool) []string {
	if name := filepath.Base(preferred); preferred != "" && present(name) {
		for _, form := range terminalForms {
			if form.name == name {
				return append([]string{name}, form.run...)
			}
		}
		return []string{name, "-e"}
	}
	for _, form := range terminalForms {
		if present(form.name) {
			return append([]string{form.name}, form.run...)
		}
	}
	return nil
}

func runtimeFolder() string {
	if folder := os.Getenv("XDG_RUNTIME_DIR"); folder != "" {
		return folder
	}
	return filepath.Join("/run/user", strconv.Itoa(os.Getuid()))
}

func socketName() string {
	random := make([]byte, 8)
	rand.Read(random)
	return filepath.Join(runtimeFolder(), brand.Slug()+"-"+hex.EncodeToString(random)+".sock")
}

func inTerminal(ctx context.Context, s surface, request terminalRequest) (terminalReply, error) {
	self, err := os.Executable()
	if err != nil {
		return terminalReply{}, err
	}
	name := socketName()
	listener, err := net.Listen("unix", name)
	if err != nil {
		return terminalReply{}, err
	}
	defer listener.Close()
	window, stop := context.WithCancel(ctx)
	defer stop()
	args := append(append([]string{}, s.terminal...), self, terminalFlag, name)
	command := s.command(window, args)
	if err := command.Start(); err != nil {
		return terminalReply{}, err
	}
	go command.Wait()
	accepted := make(chan net.Conn, 1)
	go func() {
		if conn, err := listener.Accept(); err == nil {
			accepted <- conn
		}
	}()
	var conn net.Conn
	select {
	case conn = <-accepted:
	case <-time.After(terminalTimeout):
		return terminalReply{}, errors.New("the terminal did not open")
	case <-ctx.Done():
		return terminalReply{}, ctx.Err()
	}
	defer conn.Close()
	go func() {
		<-window.Done()
		conn.Close()
	}()
	if err := json.NewEncoder(conn).Encode(request); err != nil {
		return terminalReply{}, err
	}
	var reply terminalReply
	if json.NewDecoder(conn).Decode(&reply) != nil {
		return terminalReply{Answer: "closed"}, nil
	}
	return reply, nil
}

func printRequest(request terminalRequest) {
	fmt.Printf("\033]0;%s\007\033[2J\033[H", texts.AppName)
	fmt.Println(texts.AppName)
	fmt.Println(strings.Repeat("=", len([]rune(texts.AppName))))
	fmt.Println()
	for _, line := range request.Lines {
		fmt.Println(wrapped(line, lineWidth))
		fmt.Println()
	}
}

func answerRequest(request terminalRequest, input *bufio.Reader) terminalReply {
	switch request.Kind {
	case kindAsk:
		fmt.Println(texts.KeysAsk)
		for {
			key, err := readKey(input)
			if err != nil {
				return terminalReply{Answer: "refused"}
			}
			switch key {
			case 'p', 'P':
				return terminalReply{Answer: "approved"}
			case 'r', 'R', 3, 27:
				return terminalReply{Answer: "refused"}
			}
		}
	case kindSecret:
		fmt.Print(request.Prompt + ": ")
		secret, err := readHidden(input)
		fmt.Println()
		if err != nil {
			return terminalReply{Answer: "cancelled"}
		}
		return terminalReply{Answer: "given", Secret: secret}
	case kindInform:
		fmt.Println(texts.KeysClose)
		input.ReadString('\n')
		return terminalReply{Answer: "closed"}
	default:
		fmt.Println(texts.KeysEnd)
		if _, err := input.ReadString('\n'); err != nil {
			return terminalReply{Answer: "closed"}
		}
		return terminalReply{Answer: "end"}
	}
}

func terminalMain(socket string) {
	conn, err := net.Dial("unix", socket)
	if err != nil {
		os.Exit(1)
	}
	decoder := json.NewDecoder(conn)
	var request terminalRequest
	if err := decoder.Decode(&request); err != nil {
		os.Exit(1)
	}
	restore := keepTerminal()
	go func() {
		var unused terminalReply
		decoder.Decode(&unused)
		restore()
		os.Exit(0)
	}()
	printRequest(request)
	reply := answerRequest(request, bufio.NewReader(os.Stdin))
	restore()
	json.NewEncoder(conn).Encode(reply)
}
