package main

import (
	"fmt"
	"net/http"
	"os"
	"sync/atomic"
	"time"

	"github.com/beamshare/beam/internal/ui"
)

// waitForSignal serves the WebRTC signaling routes once the offer exists.
// A receiver that opened the link before then waits (at most max); if the
// offer could not be made it gets a 404 and the page uses HTTP instead.
func waitForSignal(done <-chan struct{}, h *atomic.Value, max time.Duration) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		timer := time.NewTimer(max)
		defer timer.Stop()
		select {
		case <-done:
		case <-timer.C:
		case <-r.Context().Done():
			return
		}
		if handler, ok := h.Load().(http.Handler); ok {
			handler.ServeHTTP(w, r)
			return
		}
		http.NotFound(w, r)
	})
}

// printQRCode prints a QR code under title, and its URL when
// BEAM_PRINT_QR_URL=1 (used by the end-to-end tests).
func printQRCode(title, content string) {
	ui.PrintQRTitled(title, content)
	if os.Getenv("BEAM_PRINT_QR_URL") == "1" {
		fmt.Printf("    %s    (qr url)\n", content)
	}
}
