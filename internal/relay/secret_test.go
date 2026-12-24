package relay

import (
	"bytes"
	"crypto/rand"
	"strings"
	"testing"
)

func TestSealSecretRoundTrip(t *testing.T) {
	key := make([]byte, 32)
	rand.Read(key)
	in := []byte("http://192.168.1.20:41234/?token=abc")
	sealed, err := SealSecret(key, "local", in)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(sealed, "192.168") || strings.Contains(sealed, "token") {
		t.Fatalf("sealed value leaks plaintext: %s", sealed)
	}
	out, err := OpenSecret(key, "local", sealed)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(in, out) {
		t.Fatalf("got %q, want %q", out, in)
	}
}

func TestOpenSecretRejectsWrongLabelKeyOrData(t *testing.T) {
	key := make([]byte, 32)
	rand.Read(key)
	sealed, _ := SealSecret(key, "local", []byte("x"))
	if _, err := OpenSecret(key, "ice", sealed); err == nil {
		t.Fatal("opened with the wrong label")
	}
	other := make([]byte, 32)
	rand.Read(other)
	if _, err := OpenSecret(other, "local", sealed); err == nil {
		t.Fatal("opened with the wrong key")
	}
	if _, err := OpenSecret(key, "local", "AAAA"); err == nil {
		t.Fatal("opened a short value")
	}
	if _, err := OpenSecret(key, "local", "!!not base64!!"); err == nil {
		t.Fatal("opened invalid base64")
	}
	if _, err := SealSecret([]byte("short"), "local", []byte("x")); err == nil {
		t.Fatal("sealed with a short key")
	}
}
