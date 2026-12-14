package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/beamshare/beam/internal/server"
)

func testPhotos(t *testing.T) (dir string, files map[string][]byte) {
	t.Helper()
	dir = t.TempDir()
	files = map[string][]byte{
		"one.jpg": append([]byte{0xFF, 0xD8, 0xFF, 0xE0}, bytes.Repeat([]byte{1}, 90000)...),
		"two.png": append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}, bytes.Repeat([]byte{2}, 1234)...),
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(dir, name), body, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir, files
}

func TestPhotoBundleSourceRefusesNonPhotos(t *testing.T) {
	dir, _ := testPhotos(t)
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := photoBundleSource([]string{dir}); err == nil {
		t.Fatal("a folder with a text file was accepted")
	}
}

func TestSendAndReceivePhotoBundleOverLAN(t *testing.T) {
	dir, files := testPhotos(t)
	src, err := photoBundleSource([]string{dir})
	if err != nil {
		t.Fatal(err)
	}
	if src.Name != "2 photos" || src.Count != 2 {
		t.Fatalf("source %q count %d", src.Name, src.Count)
	}
	old := sendSource
	sendSource = src
	t.Cleanup(func() { sendSource = old })

	srv, err := server.NewWithSource(src)
	if err != nil {
		t.Fatal(err)
	}
	sum, err := hashFile(context.Background(), src.Key)
	if err != nil {
		t.Fatal(err)
	}
	srv.SetSHA256(src.Key, hex.EncodeToString(sum))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	chdirTemp(t)
	if err := downloadFile(ts.URL + "/?token=" + srv.Token()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat("received_2 photos"); err != nil {
		t.Fatalf("photo folder missing: %v", err)
	}
	for name, body := range files {
		got, err := os.ReadFile(filepath.Join("received_2 photos", name))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if sha256.Sum256(got) != sha256.Sum256(body) {
			t.Fatalf("%s differs", name)
		}
	}
	if entries, _ := os.ReadDir("."); len(entries) != 1 {
		t.Fatalf("bundle file left behind: %v", entries)
	}
}
