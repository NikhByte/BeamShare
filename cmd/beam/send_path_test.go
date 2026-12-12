package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestValidateSendPath(t *testing.T) {
	dir := t.TempDir()

	t.Run("directory", func(t *testing.T) {
		sub := filepath.Join(dir, "photos")
		if err := os.Mkdir(sub, 0o755); err != nil {
			t.Fatal(err)
		}
		_, _, err := validateSendPath(sub)
		if err == nil || !strings.Contains(err.Error(), "is a directory") || !strings.Contains(err.Error(), "zip -r photos.zip") {
			t.Fatalf("expected directory error with zip hint, got %v", err)
		}
	})

	t.Run("missing", func(t *testing.T) {
		_, _, err := validateSendPath(filepath.Join(dir, "nope.bin"))
		if err == nil || !strings.Contains(err.Error(), "file not found") {
			t.Fatalf("expected file not found, got %v", err)
		}
	})

	t.Run("unreadable", func(t *testing.T) {
		if runtime.GOOS == "windows" || os.Geteuid() == 0 {
			t.Skip("file permissions are not enforced here")
		}
		p := filepath.Join(dir, "secret.bin")
		if err := os.WriteFile(p, []byte("x"), 0o000); err != nil {
			t.Fatal(err)
		}
		_, _, err := validateSendPath(p)
		if err == nil || !strings.Contains(err.Error(), "cannot read") {
			t.Fatalf("expected cannot read error, got %v", err)
		}
	})

	t.Run("zero-byte file is accepted", func(t *testing.T) {
		p := filepath.Join(dir, "empty.txt")
		if err := os.WriteFile(p, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		abs, info, err := validateSendPath(p)
		if err != nil || info.Size() != 0 || !filepath.IsAbs(abs) {
			t.Fatalf("abs=%q info=%v err=%v", abs, info, err)
		}
	})

	t.Run("regular file", func(t *testing.T) {
		p := filepath.Join(dir, "a.txt")
		if err := os.WriteFile(p, []byte("hello"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, info, err := validateSendPath(p); err != nil || info.Size() != 5 {
			t.Fatalf("info=%v err=%v", info, err)
		}
	})
}
