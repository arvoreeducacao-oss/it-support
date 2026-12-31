package guardlog

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestTheLogRotatesAndNeverPassesTwiceItsLimit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "guard.log")
	log, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	log.MaxBytes = 4096
	for index := 0; index < 2000; index++ {
		log.Write("request-refused", Fields{"reason": strings.Repeat("x", 100)})
	}
	current, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	previous, err := os.Stat(path + ".1")
	if err != nil {
		t.Fatal(err)
	}
	if current.Size() > log.MaxBytes || previous.Size() > log.MaxBytes {
		t.Fatalf("log %d bytes, previous %d bytes, limit %d", current.Size(), previous.Size(), log.MaxBytes)
	}
	if runtime.GOOS != "windows" && (current.Mode().Perm() != 0o600 || previous.Mode().Perm() != 0o600) {
		t.Fatalf("modes %v %v", current.Mode(), previous.Mode())
	}
}

func TestEveryFieldIsCutToItsLimit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "guard.log")
	log, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	log.Write("keys-ignored", Fields{
		"credential": strings.Repeat("A", 20000),
		"keys":       []Fields{{"credential": strings.Repeat("B", 20000)}},
		"short":      "é" + strings.Repeat("ç", 400),
	})
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) > 4*MaxFieldBytes {
		t.Fatalf("one line took %d bytes", len(data))
	}
	var entry map[string]any
	if err := json.Unmarshal(data, &entry); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"credential", "keys", "short"} {
		text, ok := entry[name].(string)
		if !ok || !utf8.ValidString(text) || !strings.Contains(text, "bytes)") {
			t.Fatalf("%s was not cut: %v", name, entry[name])
		}
	}
	if entry["event"] != "keys-ignored" {
		t.Fatalf("entry %v", entry)
	}
}
