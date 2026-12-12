package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseGlobalArgsNoRelay(t *testing.T) {
	oldRelay, oldReceiver := relayURL, receiverURL
	t.Cleanup(func() { relayURL, receiverURL = oldRelay, oldReceiver })

	relayURL, receiverURL = "", ""
	got := parseGlobalArgs([]string{"beam", "send", "--no-relay", "file.bin"})
	if want := []string{"beam", "send", "file.bin"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("args = %v, want %v", got, want)
	}
	if resolveRelayURL(relayURL) != "" {
		t.Fatalf("--no-relay must disable the relay, got %q", resolveRelayURL(relayURL))
	}

	relayURL = ""
	parseGlobalArgs([]string{"beam", "--relay", "https://r.example/", "--receiver=https://rx.example", "send", "f"})
	if relayURL != "https://r.example/" || receiverURL != "https://rx.example" {
		t.Fatalf("relay=%q receiver=%q", relayURL, receiverURL)
	}
}

func TestResolveRelayURL(t *testing.T) {
	cases := map[string]string{
		"":                    defaultRelayURL,
		"none":                "",
		"disabled":            "",
		"OFF":                 "",
		"https://r.example/":  "https://r.example",
		" http://10.0.0.2:80": "http://10.0.0.2:80",
	}
	for in, want := range cases {
		if got := resolveRelayURL(in); got != want {
			t.Errorf("resolveRelayURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestHelpDocumentsRelayFlagsAndEnv(t *testing.T) {
	out := captureStdout(t, printHelp)
	for _, want := range []string{"--no-relay", "--relay", "--receiver", "--key", "--buffer-size", "BEAM_RELAY_URL", "BEAM_RECEIVER_URL", "BEAM_HOST", "BEAM_DISCOVERY_TIMEOUT", "BEAM_EMBED_SDP_IN_QR", "BEAM_PRINT_QR_URL", defaultRelayURL} {
		if !strings.Contains(out, want) {
			t.Errorf("help does not mention %q", want)
		}
	}
}

func overrideRelayTiming(t *testing.T, budget, attempt, notice time.Duration) {
	t.Helper()
	oldB, oldA, oldN := relayWakeBudget, relayAttemptTimeout, relaySlowNotice
	relayWakeBudget, relayAttemptTimeout, relaySlowNotice = budget, attempt, notice
	t.Cleanup(func() { relayWakeBudget, relayAttemptTimeout, relaySlowNotice = oldB, oldA, oldN })
}

// A relay that is still waking up answers 503 for a while. beam must keep
// trying instead of giving up after the first failure.
func TestStartRelayWaitsForSleepingRelay(t *testing.T) {
	overrideRelayTiming(t, 10*time.Second, 2*time.Second, 50*time.Millisecond)
	var calls int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if atomic.AddInt32(&calls, 1) < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"session":"abc","sender_token":"tok"}`))
	}))
	defer ts.Close()

	var res relayResult
	out := captureStdout(t, func() {
		res = waitForRelay(startRelay(context.Background(), ts.URL, make([]byte, 32)), "relay.test")
	})
	if res.err != nil {
		t.Fatalf("expected relay to register after waking, got %v", res.err)
	}
	if res.sessionID != "abc" || res.client == nil {
		t.Fatalf("unexpected result %+v", res)
	}
	if !strings.Contains(out, "Waking the relay") {
		t.Fatalf("expected a wake-up notice, got %q", out)
	}
}

func TestStartRelayGivesUpAfterBudget(t *testing.T) {
	overrideRelayTiming(t, 600*time.Millisecond, 200*time.Millisecond, 10*time.Millisecond)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}))
	defer ts.Close()

	start := time.Now()
	var res relayResult
	captureStdout(t, func() {
		res = waitForRelay(startRelay(context.Background(), ts.URL, make([]byte, 32)), "relay.test")
	})
	if res.err == nil {
		t.Fatal("expected an error from an unreachable relay")
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("waited %v, longer than the budget", elapsed)
	}
}

func captureStdout(t *testing.T, fn func()) string {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdout
	os.Stdout = w
	done := make(chan string)
	go func() {
		b, _ := io.ReadAll(r)
		done <- string(b)
	}()
	defer func() { os.Stdout = old }()
	fn()
	w.Close()
	os.Stdout = old
	return <-done
}
