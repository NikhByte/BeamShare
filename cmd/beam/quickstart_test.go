package main

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestWaitForSignalServesOnceTheOfferExists(t *testing.T) {
	done := make(chan struct{})
	var h atomic.Value
	gate := waitForSignal(done, &h, 5*time.Second)
	go func() {
		time.Sleep(100 * time.Millisecond)
		h.Store(http.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Write([]byte("offer"))
		})))
		close(done)
	}()
	start := time.Now()
	rr := httptest.NewRecorder()
	gate.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/api/signal/offer", nil))
	if rr.Body.String() != "offer" {
		t.Fatalf("got %d %q", rr.Code, rr.Body.String())
	}
	if time.Since(start) < 90*time.Millisecond {
		t.Fatal("did not wait for the offer")
	}
}

func TestWaitForSignalAnswers404WhenWebRTCFailed(t *testing.T) {
	done := make(chan struct{})
	close(done)
	var h atomic.Value
	rr := httptest.NewRecorder()
	waitForSignal(done, &h, time.Second).ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/api/signal/offer", nil))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("status %d", rr.Code)
	}
}

func TestWaitForSignalGivesUpAfterMax(t *testing.T) {
	var h atomic.Value
	start := time.Now()
	rr := httptest.NewRecorder()
	waitForSignal(make(chan struct{}), &h, 50*time.Millisecond).ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/api/signal/offer", nil))
	if rr.Code != http.StatusNotFound || time.Since(start) > time.Second {
		t.Fatalf("status %d after %v", rr.Code, time.Since(start))
	}
}
