package main

import (
	"net/http"
	"testing"
	"time"
)

func TestNewRelayHTTPServerConfiguresLifecycleTimeouts(t *testing.T) {
	server := newRelayHTTPServer(":0", http.NewServeMux())

	if server.ReadHeaderTimeout != 10*time.Second {
		t.Fatalf("ReadHeaderTimeout = %s, want 10s", server.ReadHeaderTimeout)
	}
	if server.IdleTimeout != 2*time.Minute {
		t.Fatalf("IdleTimeout = %s, want 2m", server.IdleTimeout)
	}
}
