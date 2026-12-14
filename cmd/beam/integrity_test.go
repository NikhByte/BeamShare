package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/beamshare/beam/internal/relay"
	"github.com/beamshare/beam/internal/server"
)

func writeTempFile(t *testing.T, content []byte) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "src.bin")
	if err := os.WriteFile(p, content, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestHashFileInBackground(t *testing.T) {
	content := bytes.Repeat([]byte("0123456789"), 300000) // 3 MB, several reads
	want := sha256.Sum256(content)
	var reported []byte
	d := hashFileInBackground(context.Background(), writeTempFile(t, content), func(sum []byte) { reported = sum })
	sum, err := d.Wait()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(sum, want[:]) || !bytes.Equal(reported, want[:]) {
		t.Fatal("wrong digest")
	}
	if d.Hex() != hex.EncodeToString(want[:]) {
		t.Fatalf("Hex() = %q", d.Hex())
	}

	missing := hashFileInBackground(context.Background(), filepath.Join(t.TempDir(), "nope"), nil)
	if _, err := missing.Wait(); err == nil || missing.Hex() != "" {
		t.Fatal("missing file hashed")
	}
}

func TestStreamFileSendsDigestBeforeEOF(t *testing.T) {
	content := bytes.Repeat([]byte("abc"), 50000)
	path := writeTempFile(t, content)
	want := sha256.Sum256(content)
	dc := &mockDataChannelStreamer{}
	d := hashFileInBackground(context.Background(), path, nil)
	if err := streamFileWithDigest(context.Background(), dc, path, "src.bin", int64(len(content)), 0, d); err != nil {
		t.Fatal(err)
	}
	dc.mu.Lock()
	defer dc.mu.Unlock()
	n := len(dc.sentTexts)
	if n < 3 || dc.sentTexts[n-1] != "EOF" || dc.sentTexts[n-2] != "SHA256:"+hex.EncodeToString(want[:]) {
		t.Fatalf("texts = %q", dc.sentTexts)
	}

	// Without a digest the stream is unchanged: META then EOF.
	plain := &mockDataChannelStreamer{}
	if err := streamFile(context.Background(), plain, path, "src.bin", int64(len(content)), 0); err != nil {
		t.Fatal(err)
	}
	for _, text := range plain.sentTexts {
		if strings.HasPrefix(text, "SHA256:") {
			t.Fatal("digest sent without one")
		}
	}
}

// chdirTemp runs the test in a fresh directory, since beam receive writes
// received_<name> into the working directory.
func chdirTemp(t *testing.T) {
	t.Helper()
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })
}

func TestReceiveChecksLANDigest(t *testing.T) {
	chdirTemp(t)
	content := []byte("lan payload checked end to end")
	path := writeTempFile(t, content)
	srv, err := server.New(path, 1024)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	code := ts.URL + "/?token=" + srv.Token()

	sum := sha256.Sum256(content)
	srv.SetSHA256(path, hex.EncodeToString(sum[:]))
	if err := downloadFile(code); err != nil {
		t.Fatalf("matching digest: %v", err)
	}

	bad := sha256.Sum256([]byte("something else"))
	srv.SetSHA256(path, hex.EncodeToString(bad[:]))
	err = downloadFile(code)
	if err == nil || !strings.Contains(err.Error(), "SHA-256 mismatch") {
		t.Fatalf("mismatch not reported: %v", err)
	}
}

func boundRelayStub(t *testing.T, key, plain []byte, frames int, mangle func([]byte) []byte) *httptest.Server {
	t.Helper()
	sum := sha256.Sum256(plain)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/meta", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]interface{}{"name": "bound.bin", "size": len(plain), "frames": frames})
	})
	mux.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
		enc, err := relay.NewBoundEncryptingReader(bytes.NewReader(plain), key, 0, func() ([]byte, error) { return sum[:], nil })
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		stream, _ := io.ReadAll(enc)
		if mangle != nil {
			stream = mangle(stream)
		}
		w.Write(stream)
	})
	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return ts
}

func TestReceiveChecksRelayClosingFrame(t *testing.T) {
	chdirTemp(t)
	key := bytes.Repeat([]byte{7}, 32)
	plain := bytes.Repeat([]byte("relay"), 30000) // 150 KB, three frames
	k := base64.URLEncoding.EncodeToString(key)

	ts := boundRelayStub(t, key, plain, relay.FrameFormatBound, nil)
	if err := downloadFile("http://x/?backend="+ts.URL, k); err != nil {
		t.Fatalf("bound relay download: %v", err)
	}
	got, err := os.ReadFile("received_bound.bin")
	if err != nil || !bytes.Equal(got, plain) {
		t.Fatalf("saved file differs: %v", err)
	}

	// The relay cuts the stream after the first frame: the receiver must not
	// report success for the partial file.
	cut := boundRelayStub(t, key, plain, relay.FrameFormatBound, func(b []byte) []byte {
		return b[:4+28+65536]
	})
	if err := downloadFile("http://x/?backend="+cut.URL, k); err == nil {
		t.Fatal("truncated relay stream accepted")
	}

	// A relay that drops "frames":2 from the metadata cannot downgrade the
	// check: format 2 frames do not open as format 1.
	downgraded := boundRelayStub(t, key, plain, 0, nil)
	if err := downloadFile("http://x/?backend="+downgraded.URL, k); err == nil {
		t.Fatal("downgraded metadata accepted")
	}
}
