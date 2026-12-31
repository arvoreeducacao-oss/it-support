package guardlog

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
	"unicode/utf8"
)

type Fields map[string]any

const (
	DefaultMaxBytes = 5 << 20
	MaxFieldBytes   = 256
)

type Log struct {
	mu       sync.Mutex
	path     string
	file     *os.File
	size     int64
	Now      func() time.Time
	MaxBytes int64
}

func openFile(path string) (*os.File, int64, error) {
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, 0, err
	}
	if err := file.Chmod(0o600); err != nil {
		file.Close()
		return nil, 0, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, 0, err
	}
	return file, info.Size(), nil
}

func Open(path string) (*Log, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	file, size, err := openFile(path)
	if err != nil {
		return nil, err
	}
	return &Log{path: path, file: file, size: size, Now: time.Now, MaxBytes: DefaultMaxBytes}, nil
}

func clip(text string) string {
	if len(text) <= MaxFieldBytes {
		return text
	}
	cut := MaxFieldBytes
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return fmt.Sprintf("%s… (%d bytes)", text[:cut], len(text))
}

func bounded(value any) any {
	if text, ok := value.(string); ok {
		return clip(text)
	}
	encoded, err := json.Marshal(value)
	if err != nil || len(encoded) <= MaxFieldBytes {
		return value
	}
	return clip(string(encoded))
}

func (l *Log) Write(event string, fields Fields) {
	entry := map[string]any{}
	for name, value := range fields {
		entry[name] = bounded(value)
	}
	entry["time"] = l.Now().UTC().Format(time.RFC3339)
	entry["event"] = event
	line, err := json.Marshal(entry)
	if err != nil {
		return
	}
	line = append(line, '\n')
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.size+int64(len(line)) > l.MaxBytes {
		l.rotate()
	}
	written, _ := l.file.Write(line)
	l.size += int64(written)
}

func (l *Log) rotate() {
	l.file.Close()
	os.Rename(l.path, l.path+".1")
	if file, size, err := openFile(l.path); err == nil {
		l.file, l.size = file, size
	}
}

func (l *Log) Close() error {
	return l.file.Close()
}
