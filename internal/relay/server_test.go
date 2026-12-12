package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newTestHTTPClient() *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			MaxIdleConns:        100,
			MaxIdleConnsPerHost: 100,
			MaxConnsPerHost:     100,
			DisableKeepAlives:   true,
		},
	}
}

func TestServer_RelayRoutesRejectUnexpectedMethods(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	sess := srv.createSession()

	tests := []struct {
		name  string
		path  string
		allow string
	}{
		{name: "register", path: "/relay/register", allow: http.MethodPost},
		{name: "state", path: "/relay/state?session=" + sess.ID, allow: http.MethodPost},
		{name: "poll", path: "/relay/poll?session=" + sess.ID, allow: http.MethodGet},
		{name: "data", path: "/relay/data?session=" + sess.ID, allow: http.MethodPost},
		{name: "pull", path: "/relay/pull?session=" + sess.ID, allow: http.MethodGet},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			method := http.MethodGet
			if tc.allow == http.MethodGet {
				method = http.MethodPost
			}
			req := httptest.NewRequest(method, tc.path, nil)
			rr := httptest.NewRecorder()

			srv.ServeHTTP(rr, req)

			assert.Equal(t, http.StatusMethodNotAllowed, rr.Code)
			assert.Equal(t, tc.allow, rr.Header().Get("Allow"))
		})
	}
}

func TestServer_SweeperStopRestartIsIdempotent(t *testing.T) {
	srv := NewServerWithConfig(40*time.Millisecond, 5*time.Millisecond)
	defer srv.Stop()

	first := srv.createSession()
	first.mu.Lock()
	first.expiresAt = time.Now().Add(-time.Second)
	first.mu.Unlock()
	require.Eventually(t, func() bool {
		return srv.GetSession(first.ID) == nil
	}, time.Second, 5*time.Millisecond, "initial sweeper did not expire the session")

	srv.Stop()
	srv.Stop()
	srv.startSweeper()

	second := srv.createSession()
	second.mu.Lock()
	second.expiresAt = time.Now().Add(-time.Second)
	second.mu.Unlock()
	require.Eventually(t, func() bool {
		return srv.GetSession(second.ID) == nil
	}, time.Second, 5*time.Millisecond, "restarted sweeper did not expire the session")
}

func TestServer_SenderControlTokenDoesNotLeakIntoReceiverAccess(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	registerResp, err := http.Post(ts.URL+"/relay/register", "application/json", nil)
	require.NoError(t, err)
	defer registerResp.Body.Close()
	require.Equal(t, http.StatusOK, registerResp.StatusCode)
	var registration struct {
		Session     string `json:"session"`
		SenderToken string `json:"sender_token"`
	}
	require.NoError(t, json.NewDecoder(registerResp.Body).Decode(&registration))
	require.NotEmpty(t, registration.Session)
	require.NotEmpty(t, registration.SenderToken)

	stateURL := ts.URL + "/relay/state?session=" + registration.Session
	stateBody := bytes.NewBufferString(`{"offer":"offer","meta":{"name":"file.txt","size":3}}`)
	unauthReq, err := http.NewRequest(http.MethodPost, stateURL, bytes.NewReader(stateBody.Bytes()))
	require.NoError(t, err)
	unauthResp, err := http.DefaultClient.Do(unauthReq)
	require.NoError(t, err)
	unauthResp.Body.Close()
	assert.Equal(t, http.StatusUnauthorized, unauthResp.StatusCode)

	wrongReq, err := http.NewRequest(http.MethodPost, stateURL, bytes.NewBufferString(`{"offer":"offer"}`))
	require.NoError(t, err)
	wrongReq.Header.Set("X-Relay-Sender-Token", "wrong-token")
	wrongResp, err := http.DefaultClient.Do(wrongReq)
	require.NoError(t, err)
	wrongResp.Body.Close()
	assert.Equal(t, http.StatusUnauthorized, wrongResp.StatusCode)

	authReq, err := http.NewRequest(http.MethodPost, stateURL, bytes.NewBufferString(`{"offer":"offer","meta":{"name":"file.txt","size":3}}`))
	require.NoError(t, err)
	authReq.Header.Set("X-Relay-Sender-Token", registration.SenderToken)
	authResp, err := http.DefaultClient.Do(authReq)
	require.NoError(t, err)
	authResp.Body.Close()
	assert.Equal(t, http.StatusOK, authResp.StatusCode)

	metaResp, err := http.Get(ts.URL + "/api/meta?s=" + registration.Session)
	require.NoError(t, err)
	defer metaResp.Body.Close()
	assert.Equal(t, http.StatusOK, metaResp.StatusCode)
}

func TestServer_RelayControlAuthCoversAllRoutesAndIsolatesSessions(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	register := func() (string, string) {
		resp, err := http.Post(ts.URL+"/relay/register", "application/json", nil)
		require.NoError(t, err)
		defer resp.Body.Close()
		require.Equal(t, http.StatusOK, resp.StatusCode)
		var registration struct {
			Session     string `json:"session"`
			SenderToken string `json:"sender_token"`
		}
		require.NoError(t, json.NewDecoder(resp.Body).Decode(&registration))
		return registration.Session, registration.SenderToken
	}

	sessionA, tokenA := register()
	_, tokenB := register()
	routes := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{name: "state", method: http.MethodPost, path: "/relay/state?session=" + sessionA, body: `{"offer":"offer"}`},
		{name: "poll", method: http.MethodGet, path: "/relay/poll?session=" + sessionA},
		{name: "data", method: http.MethodPost, path: "/relay/data?session=" + sessionA, body: "data"},
		{name: "pull", method: http.MethodGet, path: "/relay/pull?session=" + sessionA},
	}

	for _, route := range routes {
		route := route
		t.Run(route.name+" rejects missing token", func(t *testing.T) {
			req, err := http.NewRequest(route.method, ts.URL+route.path, bytes.NewBufferString(route.body))
			require.NoError(t, err)
			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			resp.Body.Close()
			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		})

		t.Run(route.name+" rejects another session token", func(t *testing.T) {
			req, err := http.NewRequest(route.method, ts.URL+route.path, bytes.NewBufferString(route.body))
			require.NoError(t, err)
			req.Header.Set("X-Relay-Sender-Token", tokenB)
			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			resp.Body.Close()
			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		})
	}

	validState, err := http.NewRequest(http.MethodPost, ts.URL+"/relay/state?session="+sessionA, bytes.NewBufferString(`{"offer":"owned-by-a"}`))
	require.NoError(t, err)
	validState.Header.Set("X-Relay-Sender-Token", tokenA)
	validResp, err := http.DefaultClient.Do(validState)
	require.NoError(t, err)
	validResp.Body.Close()
	assert.Equal(t, http.StatusOK, validResp.StatusCode)
	assert.NotEqual(t, tokenA, tokenB)
}

func TestServer_RegisterEndpointRejectsWhenAllSessionSlotsAreBusy(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	srv.MaxSessions = 1
	ts := httptest.NewServer(srv)
	defer ts.Close()

	firstResp, err := http.Post(ts.URL+"/relay/register", "application/json", nil)
	require.NoError(t, err)
	var registration struct {
		Session string `json:"session"`
	}
	require.NoError(t, json.NewDecoder(firstResp.Body).Decode(&registration))
	firstResp.Body.Close()

	sess := srv.GetSession(registration.Session)
	require.NotNil(t, sess)
	pr, pw := io.Pipe()
	sess.SetPipes(pr, pw)
	defer sess.ClosePipes(fmt.Errorf("test cleanup"))

	secondResp, err := http.Post(ts.URL+"/relay/register", "application/json", nil)
	require.NoError(t, err)
	defer secondResp.Body.Close()
	assert.Equal(t, http.StatusServiceUnavailable, secondResp.StatusCode)
	assert.Same(t, sess, srv.GetSession(registration.Session))
}

func TestServer_MaxSessionsEvictsOldestIdleSession(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	srv.MaxSessions = 2

	first := srv.createSession()
	second := srv.createSession()
	first.lastUsed.Store(1)
	second.lastUsed.Store(2)

	third := srv.createSession()
	require.NotNil(t, third)
	assert.Nil(t, srv.GetSession(first.ID))
	assert.NotNil(t, srv.GetSession(second.ID))
	assert.NotNil(t, srv.GetSession(third.ID))
}

func TestServer_MaxSessionsRejectsWhenAllSessionsAreBusy(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	srv.MaxSessions = 1

	sess := srv.createSession()
	pr, pw := io.Pipe()
	sess.SetPipes(pr, pw)
	assert.Nil(t, srv.createSession())
	assert.Same(t, sess, srv.GetSession(sess.ID))

	sess.ClosePipes(nil)
	pr.Close()
	pw.Close()
}

func TestServer_MaxPollersPerSessionReturnsTooManyRequests(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	srv.MaxPollersPerSession = 1
	sess := srv.createSession()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	pollCtx, cancelPoll := context.WithCancel(context.Background())
	defer cancelPoll()
	firstReq, err := http.NewRequestWithContext(pollCtx, http.MethodGet, ts.URL+"/relay/poll?session="+sess.ID, nil)
	require.NoError(t, err)
	firstDoneCh := make(chan struct{}, 1)
	go func() {
		resp, requestErr := http.DefaultClient.Do(firstReq)
		if requestErr == nil && resp != nil {
			resp.Body.Close()
		}
		firstDoneCh <- struct{}{}
	}()
	require.Eventually(t, func() bool { return sess.ActivePollers() == 1 }, time.Second, 10*time.Millisecond)

	secondReq, err := http.NewRequest(http.MethodGet, ts.URL+"/relay/poll?session="+sess.ID, nil)
	require.NoError(t, err)
	secondResp, err := http.DefaultClient.Do(secondReq)
	require.NoError(t, err)
	defer secondResp.Body.Close()
	assert.Equal(t, http.StatusTooManyRequests, secondResp.StatusCode)
	assert.Equal(t, "1", secondResp.Header.Get("Retry-After"))

	cancelPoll()
	select {
	case <-firstDoneCh:
	case <-time.After(time.Second):
		t.Fatal("first poll did not close after cancellation")
	}
	require.Eventually(t, func() bool { return sess.ActivePollers() == 0 }, time.Second, 10*time.Millisecond)
}

func TestServer_ImmediateDownloadPollReleasesPoller(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	sess := srv.createSession()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	require.True(t, sess.EnqueueDownload(DownloadRequest{Offset: 12}))
	req, err := http.NewRequest(http.MethodGet, ts.URL+"/relay/poll?session="+sess.ID, nil)
	require.NoError(t, err)
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusOK, resp.StatusCode)
	require.Eventually(t, func() bool { return sess.ActivePollers() == 0 }, time.Second, 5*time.Millisecond)
}

func TestServer_MaxDataHandlersPerSessionReturnsTooManyRequests(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	srv.MaxDataHandlersPerSession = 1
	sess := srv.createSession()
	pr, pw := io.Pipe()
	sess.SetPipes(pr, pw)

	firstReq := httptest.NewRequest(http.MethodPost, "/relay/data?session="+sess.ID, bytes.NewReader([]byte("first")))
	firstDone := make(chan int, 1)
	go func() {
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, firstReq)
		firstDone <- rr.Code
	}()
	require.Eventually(t, func() bool { return sess.ActiveDataHandlers() == 1 }, time.Second, 10*time.Millisecond)

	secondReq := httptest.NewRequest(http.MethodPost, "/relay/data?session="+sess.ID, bytes.NewReader([]byte("second")))
	secondRR := httptest.NewRecorder()
	srv.ServeHTTP(secondRR, secondReq)
	assert.Equal(t, http.StatusTooManyRequests, secondRR.Code)
	assert.Equal(t, "1", secondRR.Header().Get("Retry-After"))

	sess.ClosePipes(fmt.Errorf("test cleanup"))
	select {
	case <-firstDone:
	case <-time.After(time.Second):
		t.Fatal("first data handler did not exit after pipe closure")
	}
	require.Eventually(t, func() bool { return sess.ActiveDataHandlers() == 0 }, time.Second, 10*time.Millisecond)
}

func TestServer_RepeatedDataCancellationStress(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	for i := 0; i < 25; i++ {
		sess := srv.createSession()
		pr, pw := io.Pipe()
		sess.SetPipes(pr, pw)

		requestCtx, cancel := context.WithCancel(context.Background())
		req := httptest.NewRequest(http.MethodPost, "/relay/data?session="+sess.ID, bytes.NewReader([]byte("blocked")))
		req = req.WithContext(requestCtx)
		response := httptest.NewRecorder()
		done := make(chan struct{})
		go func() {
			srv.ServeHTTP(response, req)
			close(done)
		}()

		require.Eventually(t, func() bool { return sess.ActiveDataHandlers() == 1 }, time.Second, 5*time.Millisecond, "iteration %d did not start data handler", i)
		cancel()

		select {
		case <-done:
		case <-time.After(time.Second):
			t.Fatalf("iteration %d data handler did not stop after cancellation", i)
		}
		require.Eventually(t, func() bool {
			return sess.ActiveDataHandlers() == 0 && sess.DataPipeR == nil && sess.DataPipeW == nil
		}, time.Second, 5*time.Millisecond, "iteration %d left data ownership behind", i)
	}
}

func TestServer_MaxPullersPerSessionReturnsTooManyRequests(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	srv.MaxPullersPerSession = 1
	sess := srv.createSession()
	pr, pw := io.Pipe()
	sess.SetUploadPipes(pr, pw)

	firstReq := httptest.NewRequest(http.MethodGet, "/relay/pull?session="+sess.ID, nil)
	firstDone := make(chan int, 1)
	go func() {
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, firstReq)
		firstDone <- rr.Code
	}()
	require.Eventually(t, func() bool { return sess.ActivePullers() == 1 }, time.Second, 10*time.Millisecond)

	secondReq := httptest.NewRequest(http.MethodGet, "/relay/pull?session="+sess.ID, nil)
	secondRR := httptest.NewRecorder()
	srv.ServeHTTP(secondRR, secondReq)
	assert.Equal(t, http.StatusTooManyRequests, secondRR.Code)
	assert.Equal(t, "1", secondRR.Header().Get("Retry-After"))

	sess.CloseUploadPipes(fmt.Errorf("test cleanup"))
	select {
	case <-firstDone:
	case <-time.After(time.Second):
		t.Fatal("first pull handler did not exit after pipe closure")
	}
	require.Eventually(t, func() bool { return sess.ActivePullers() == 0 }, time.Second, 10*time.Millisecond)
}

func TestServer_RapidSuccessiveDownloadRequestsQueued(t *testing.T) {
	relayServer := NewServer()
	defer relayServer.Stop()

	ts := httptest.NewServer(relayServer)
	defer ts.Close()

	client := NewClient(ts.URL)
	testCtx, testCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer testCancel()

	sessID, err := client.Register(testCtx)
	require.NoError(t, err)

	err = client.PushState(testCtx, "sdp-offer", nil, map[string]interface{}{
		"name": "testfile.bin",
		"size": float64(10000),
	}, nil)
	require.NoError(t, err)

	ranges := []string{
		"bytes=0-1023",
		"bytes=1024-2047",
		"bytes=2048-3071",
		"bytes=3072-4095",
		"bytes=4096-5119",
	}

	httpClient := newTestHTTPClient()
	cancels := make([]context.CancelFunc, 0, len(ranges))

	sess := relayServer.getSession(sessID)
	require.NotNil(t, sess)

	for _, rng := range ranges {
		reqCtx, reqCancel := context.WithCancel(testCtx)
		cancels = append(cancels, reqCancel)

		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
		require.NoError(t, err)
		req.Header.Set("Range", rng)

		headersReceived := make(chan struct{})
		go func(r *http.Request, ready chan struct{}) {
			resp, errDo := httpClient.Do(r)
			close(ready)
			if errDo == nil {
				resp.Body.Close()
			}
		}(req, headersReceived)

		// Wait for response headers (flushed right after EnqueueDownload) and pendingDownload state to guarantee sequential arrival order
		select {
		case <-headersReceived:
		case <-testCtx.Done():
			t.Fatalf("timed out waiting for download request %s headers", rng)
		}
		require.Eventually(t, func() bool {
			sess.mu.Lock()
			defer sess.mu.Unlock()
			return sess.pendingDownload != nil && sess.pendingDownload.Range == rng
		}, 3*time.Second, 2*time.Millisecond, "Download request for range %s was not queued in time", rng)
	}

	assert.Equal(t, 1, sess.DownloadQueueLen())

	// Poll should yield the latest request in single-slot buffer
	cmd, errPoll := client.Poll(testCtx)
	require.NoError(t, errPoll)
	assert.Equal(t, "download", cmd.Action)
	assert.Equal(t, ranges[len(ranges)-1], cmd.Range)

	for _, cancel := range cancels {
		cancel()
	}
	sess.ClosePipes(nil)

	assert.Equal(t, 0, sess.DownloadQueueLen())
}

func TestServer_ConcurrentDownloadRequestsThreadSafety(t *testing.T) {
	relayServer := NewServer()
	defer relayServer.Stop()

	ts := httptest.NewServer(relayServer)
	defer ts.Close()

	client := NewClient(ts.URL)
	testCtx, testCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer testCancel()

	sessID, err := client.Register(testCtx)
	require.NoError(t, err)

	err = client.PushState(testCtx, "sdp-offer", nil, map[string]interface{}{
		"name": "concurrent.bin",
		"size": float64(100000),
	}, nil)
	require.NoError(t, err)

	numGoroutines := 20
	var wg sync.WaitGroup
	wg.Add(numGoroutines)

	httpClient := newTestHTTPClient()
	cancels := make([]context.CancelFunc, 0, numGoroutines)
	var mu sync.Mutex

	for i := 0; i < numGoroutines; i++ {
		go func(idx int) {
			defer wg.Done()
			reqCtx, reqCancel := context.WithCancel(testCtx)
			mu.Lock()
			cancels = append(cancels, reqCancel)
			mu.Unlock()

			req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, fmt.Sprintf("%s/api/download?s=%s", ts.URL, sessID), nil)
			if err != nil {
				return
			}
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", idx*100))

			resp, errDo := httpClient.Do(req)
			if errDo == nil {
				resp.Body.Close()
			}
		}(i)
	}

	wg.Wait()

	sess := relayServer.getSession(sessID)
	require.NotNil(t, sess)
	assert.Equal(t, 1, sess.DownloadQueueLen())

	// Poll item
	cmd, errPoll := client.Poll(testCtx)
	require.NoError(t, errPoll)
	assert.Equal(t, "download", cmd.Action)

	for _, cancel := range cancels {
		cancel()
	}
	sess.ClosePipes(nil)

	assert.Equal(t, 0, sess.DownloadQueueLen())
}

func TestServer_DownloadQueueCleanupOnSessionExpiration(t *testing.T) {
	srv := NewServerWithConfig(50*time.Millisecond, 10*time.Millisecond)
	defer srv.Stop()

	sess := srv.createSession()
	for i := 0; i < 10; i++ {
		sess.EnqueueDownload(DownloadRequest{Offset: int64(i)})
	}
	assert.Equal(t, 1, sess.DownloadQueueLen())

	// Wait for sweeper to clean up expired session
	assert.Eventually(t, func() bool {
		return srv.GetSession(sess.ID) == nil && sess.DownloadQueueLen() == 0
	}, 2*time.Second, 10*time.Millisecond, "Session did not expire in time")

	assert.Equal(t, 0, sess.DownloadQueueLen())
}

func TestServer_NotFoundHandler(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	req := httptest.NewRequest(http.MethodGet, "/unknown-page", nil)
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusNotFound, rr.Code)
	assert.Equal(t, "text/html; charset=utf-8", rr.Header().Get("Content-Type"))
	assert.Contains(t, rr.Body.String(), "404")
	assert.Contains(t, rr.Body.String(), "Page Not Found")
}

func TestServer_SessionIDEntropyAndUniqueness(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	seen := make(map[string]bool)
	for i := 0; i < 50; i++ {
		sess := srv.createSession()
		require.NotNil(t, sess)
		// 16 bytes = 32 hex characters
		assert.Equal(t, 32, len(sess.ID), "Session ID should be 32 hex characters (128-bit entropy)")
		assert.False(t, seen[sess.ID], "Session IDs must be distinct and non-repeating")
		seen[sess.ID] = true
	}
}

func TestServer_SessionEnumerationRateLimited(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	// Simulate repeated failed session lookups from the same IP
	rateLimited := false
	for i := 0; i < 40; i++ {
		req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/signal/offer?s=nonexistent_%d", i), nil)
		req.RemoteAddr = "198.51.100.1:12345"
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, req)

		if rr.Code == http.StatusTooManyRequests {
			rateLimited = true
			break
		}
	}

	assert.True(t, rateLimited, "Brute force session enumeration should trigger HTTP 429 Too Many Requests")
}

func TestServer_RegistrationRateLimitedPerIP(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	for i := 0; i < 30; i++ {
		req := httptest.NewRequest(http.MethodPost, "/relay/register", nil)
		req.RemoteAddr = "198.51.100.20:12345"
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, req)
		assert.Equal(t, http.StatusOK, rr.Code, "registration %d should be allowed", i+1)
	}

	req := httptest.NewRequest(http.MethodPost, "/relay/register", nil)
	req.RemoteAddr = "198.51.100.20:12345"
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, req)
	assert.Equal(t, http.StatusTooManyRequests, rr.Code)
	assert.Equal(t, "60", rr.Header().Get("Retry-After"))

	otherIPReq := httptest.NewRequest(http.MethodPost, "/relay/register", nil)
	otherIPReq.RemoteAddr = "198.51.100.21:12345"
	otherIPRR := httptest.NewRecorder()
	srv.ServeHTTP(otherIPRR, otherIPReq)
	assert.Equal(t, http.StatusOK, otherIPRR.Code, "registration limit must be per IP")
}

func TestServer_RegistrationRateLimitExpiresAndIsSwept(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	ip := "198.51.100.22"

	for i := 0; i < 30; i++ {
		req := httptest.NewRequest(http.MethodPost, "/relay/register", nil)
		req.RemoteAddr = net.JoinHostPort(ip, "12345")
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, req)
		require.Equal(t, http.StatusOK, rr.Code)
	}

	srv.failedAttemptsMu.Lock()
	srv.registrationAttempts[ip].firstSeen = time.Now().Add(-2 * time.Minute)
	srv.failedAttemptsMu.Unlock()
	srv.SweepExpiredFailedAttempts()

	srv.failedAttemptsMu.Lock()
	_, exists := srv.registrationAttempts[ip]
	srv.failedAttemptsMu.Unlock()
	assert.False(t, exists)

	req := httptest.NewRequest(http.MethodPost, "/relay/register", nil)
	req.RemoteAddr = net.JoinHostPort(ip, "12345")
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, req)
	assert.Equal(t, http.StatusOK, rr.Code, "expired registration window should reset")
}

func TestServer_HandleQR(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	// Missing url parameter
	req := httptest.NewRequest(http.MethodGet, "/api/qr", nil)
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, req)
	assert.Equal(t, http.StatusBadRequest, rr.Code)

	// Valid url parameter
	req = httptest.NewRequest(http.MethodGet, "/api/qr?url=http%3A%2F%2Flocalhost%3A8080%2F%3Fs%3Dtest%23k%3Dsecretkey", nil)
	rr = httptest.NewRecorder()
	srv.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "image/png", rr.Header().Get("Content-Type"))
	assert.True(t, len(rr.Body.Bytes()) > 0, "QR code response should contain PNG image bytes")
}

func TestServer_FailedIPAttemptsSweptOnInterval(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ip := "192.0.2.10"
	// Record a failed attempt
	srv.recordFailedAttempt(ip)

	srv.failedAttemptsMu.Lock()
	fa, exists := srv.failedAttempts[ip]
	require.True(t, exists)
	// Artificially backdate firstSeen to over 1 minute ago
	fa.firstSeen = time.Now().Add(-61 * time.Second)
	srv.failedAttemptsMu.Unlock()

	// Sweep expired entries
	srv.SweepFailedAttempts()

	srv.failedAttemptsMu.Lock()
	_, exists = srv.failedAttempts[ip]
	srv.failedAttemptsMu.Unlock()

	assert.False(t, exists, "Expired failed IP entry should be swept from memory")
}

func TestServer_UploadContextCancellationUnblocksCopy(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()

	reqCtx, cancel := context.WithCancel(context.Background())

	// Create multipart body backed by io.Pipe so it blocks on Write/Read
	bodyPr, bodyPw := io.Pipe()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, bodyPr)
	require.NoError(t, err)

	contentType := "multipart/form-data; boundary=------------------------boundary123"
	req.Header.Set("Content-Type", contentType)

	done := make(chan struct{})
	go func() {
		defer close(done)
		client := newTestHTTPClient()
		resp, errDo := client.Do(req)
		if errDo == nil {
			resp.Body.Close()
		}
	}()

	// Write multipart header to bodyPw
	go func() {
		header := "--------------------------boundary123\r\n" +
			"Content-Disposition: form-data; name=\"file\"; filename=\"test.txt\"\r\n" +
			"Content-Type: text/plain\r\n\r\n"
		bodyPw.Write([]byte(header))
		// Keep pipe open without closing bodyPw to simulate active transfer
	}()

	// Wait for upload handler to process multipart header and allocate pipe
	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil
	}, 2*time.Second, 5*time.Millisecond)

	// Cancel upload context
	cancel()
	bodyPw.CloseWithError(context.Canceled)

	select {
	case <-done:
		// Upload goroutine terminated cleanly
	case <-time.After(1 * time.Second):
		t.Fatal("Upload goroutine did not terminate within 1 second of context cancellation")
	}

	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR == nil && sess.UploadPipeW == nil
	}, 2*time.Second, 5*time.Millisecond)
}

func TestServer_SessionExpirationClosesUploadPipes(t *testing.T) {
	srv := NewServerWithConfig(10*time.Millisecond, 10*time.Millisecond)
	defer srv.Stop()

	sess := srv.createSession()
	pr, pw := io.Pipe()

	sess.mu.Lock()
	sess.UploadPipeR = pr
	sess.UploadPipeW = pw
	sess.mu.Unlock()

	assert.Eventually(t, func() bool {
		return srv.GetSession(sess.ID) == nil
	}, 2*time.Second, 10*time.Millisecond)

	// Verify pipe was closed due to session expiration
	buf := make([]byte, 10)
	_, err := pr.Read(buf)
	assert.Error(t, err, "Pipe reader should return error after session expiration")
}

func TestServer_ReinitiateUploadIsRejectedWithoutClosingOldPipes(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()

	pr1, pw1 := io.Pipe()
	sess.mu.Lock()
	sess.UploadPipeR = pr1
	sess.UploadPipeW = pw1
	sess.mu.Unlock()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	// Perform a second upload request on the same session
	bodyPr, bodyPw := io.Pipe()
	reqCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, bodyPr)
	require.NoError(t, err)
	req.Header.Set("Content-Type", "multipart/form-data; boundary=------------------------boundary456")

	go func() {
		header := "--------------------------boundary456\r\n" +
			"Content-Disposition: form-data; name=\"file\"; filename=\"second.txt\"\r\n" +
			"Content-Type: text/plain\r\n\r\n"
		bodyPw.Write([]byte(header))
		bodyPw.Close()
	}()

	client := newTestHTTPClient()
	resp, err := client.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	assert.Equal(t, http.StatusConflict, resp.StatusCode)

	// The active upload remains intact, so a poller cannot receive one
	// filename while pulling another upload's bytes.
	sess.mu.Lock()
	assert.Equal(t, pr1, sess.UploadPipeR)
	assert.Equal(t, pw1, sess.UploadPipeW)
	sess.mu.Unlock()
	pw1.Close()
	pr1.Close()
}

func TestServer_PullCompletionResetsUploadPipes(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()

	// Start upload in goroutine
	bodyPr, bodyPw := io.Pipe()
	reqCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	uploadReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, bodyPr)
	require.NoError(t, err)
	uploadReq.Header.Set("Content-Type", "multipart/form-data; boundary=------------------------boundary789")

	uploadDone := make(chan struct{})
	go func() {
		defer close(uploadDone)
		client := newTestHTTPClient()
		resp, errDo := client.Do(uploadReq)
		if errDo == nil {
			resp.Body.Close()
		}
	}()

	content := "Hello BeamShare Upload"
	go func() {
		header := "--------------------------boundary789\r\n" +
			"Content-Disposition: form-data; name=\"file\"; filename=\"hello.txt\"\r\n" +
			"Content-Type: text/plain\r\n\r\n"
		footer := "\r\n--------------------------boundary789--\r\n"
		bodyPw.Write([]byte(header))
		bodyPw.Write([]byte(content))
		bodyPw.Write([]byte(footer))
		bodyPw.Close()
	}()

	// Wait for upload handler to set up pipe
	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil
	}, 2*time.Second, 5*time.Millisecond)

	// Perform pull
	pullReq, err := http.NewRequest(http.MethodGet, ts.URL+"/relay/pull?session="+sess.ID, nil)
	require.NoError(t, err)

	client := newTestHTTPClient()
	pullResp, err := client.Do(pullReq)
	require.NoError(t, err)
	data, err := io.ReadAll(pullResp.Body)
	pullResp.Body.Close()
	require.NoError(t, err)
	assert.Equal(t, content, string(data))

	<-uploadDone

	// Confirm session upload pipes were reset to nil
	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()
}

func TestServer_RateLimiterIPEntriesSweptAfterOneMinute(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	// Record failed attempt for IP
	ip := "192.0.2.100"
	srv.recordFailedAttempt(ip)

	srv.failedAttemptsMu.Lock()
	fa, ok := srv.failedAttempts[ip]
	require.True(t, ok)
	// Artificially age the entry past 1 minute
	fa.firstSeen = time.Now().Add(-2 * time.Minute)
	srv.failedAttemptsMu.Unlock()

	// Sweep expired IPs
	srv.SweepExpiredIPs()

	srv.failedAttemptsMu.Lock()
	_, ok = srv.failedAttempts[ip]
	srv.failedAttemptsMu.Unlock()

	assert.False(t, ok, "Stale IP rate-limiter record should be swept")
}

func TestServer_UploadPipeTeardownOnSweepExpiredSessions(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()
	pr, pw := io.Pipe()

	sess.mu.Lock()
	sess.UploadPipeR = pr
	sess.UploadPipeW = pw
	sess.expiresAt = time.Now().Add(-10 * time.Second)
	sess.mu.Unlock()

	srv.SweepExpiredSessions()

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()

	// Ensure pipes were closed with error
	buf := make([]byte, 10)
	_, err := pr.Read(buf)
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "expired")
}

func TestServer_UploadHandlerDisconnectUnblocksGoroutine(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()

	bodyR, bodyW := io.Pipe()
	mw := multipart.NewWriter(bodyW)

	reqCtx, reqCancel := context.WithCancel(context.Background())

	req := httptest.NewRequest(http.MethodPost, "/api/upload?s="+sess.ID, bodyR)
	req = req.WithContext(reqCtx)
	req.Header.Set("Content-Type", mw.FormDataContentType())

	rec := httptest.NewRecorder()
	uploadDone := make(chan struct{})

	go func() {
		defer close(uploadDone)
		srv.ServeHTTP(rec, req)
	}()

	// Write field header to start the multipart upload
	fw, err := mw.CreateFormFile("file", "test.txt")
	require.NoError(t, err)
	fw.Write([]byte("initial chunk"))

	// Give handler time to process part and block writing
	time.Sleep(50 * time.Millisecond)

	// Cancel context to simulate client disconnect
	reqCancel()

	select {
	case <-uploadDone:
		// Success: handler unblocked and returned within 2 seconds
	case <-time.After(2 * time.Second):
		t.Fatal("Upload handler did not unblock within 2 seconds after context cancellation")
	}

	bodyW.Close()
	bodyR.Close()
}

func TestServer_PullHandlerDisconnectUnblocksGoroutine(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()

	bodyR, bodyW := io.Pipe()
	mw := multipart.NewWriter(bodyW)

	uploadReq := httptest.NewRequest(http.MethodPost, "/api/upload?s="+sess.ID, bodyR)
	uploadReq.Header.Set("Content-Type", mw.FormDataContentType())
	uploadRec := httptest.NewRecorder()

	uploadDone := make(chan struct{})
	go func() {
		defer close(uploadDone)
		srv.ServeHTTP(uploadRec, uploadReq)
	}()

	// Start multipart upload
	fw, err := mw.CreateFormFile("file", "test.txt")
	require.NoError(t, err)
	fw.Write([]byte("chunk 1"))

	time.Sleep(50 * time.Millisecond)

	// Now connect pull handler with a cancellable context
	pullCtx, pullCancel := context.WithCancel(context.Background())
	pullReq := httptest.NewRequest(http.MethodGet, "/relay/pull?session="+sess.ID, nil)
	pullReq = pullReq.WithContext(pullCtx)
	pullRec := httptest.NewRecorder()

	pullDone := make(chan struct{})
	go func() {
		defer close(pullDone)
		srv.ServeHTTP(pullRec, pullReq)
	}()

	time.Sleep(50 * time.Millisecond)

	// Cancel pull client context
	pullCancel()

	select {
	case <-pullDone:
		// Success
	case <-time.After(2 * time.Second):
		t.Fatal("Pull handler did not unblock within 2 seconds after pull client disconnect")
	}

	bodyW.Close()

	select {
	case <-uploadDone:
		// Success: pull cancellation also tore down upload pipe, unblocking upload handler
	case <-time.After(2 * time.Second):
		t.Fatal("Upload handler did not unblock within 2 seconds after pull client disconnect")
	}

	bodyR.Close()
}

func TestServer_UploadPipeTeardownOnSessionExpiration(t *testing.T) {
	srv := NewServerWithConfig(50*time.Millisecond, 10*time.Millisecond)
	defer srv.Stop()

	sess := srv.createSession()
	pr, pw := io.Pipe()
	sess.mu.Lock()
	sess.UploadPipeR = pr
	sess.UploadPipeW = pw
	sess.mu.Unlock()

	readErrCh := make(chan error, 1)
	go func() {
		buf := make([]byte, 10)
		_, err := pr.Read(buf)
		readErrCh <- err
	}()

	start := time.Now()
	select {
	case err := <-readErrCh:
		elapsed := time.Since(start)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "session expired")
		assert.Less(t, elapsed, 500*time.Millisecond, "Pipe did not close within expected time after expiration")
	case <-time.After(2 * time.Second):
		t.Fatal("Upload pipe read did not unblock on session expiration")
	}

	// Verify pointers reset to nil
	sess.mu.Lock()
	defer sess.mu.Unlock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
}

func TestServer_UploadHandlerContextCancellation(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()

	httpClient := newTestHTTPClient()
	defer httpClient.CloseIdleConnections()

	// Create pipe for multipart request body to simulate an unfinished upload stream
	bodyR, bodyW := io.Pipe()

	ctx, cancel := context.WithCancel(context.Background())

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, bodyR)
	require.NoError(t, err)
	req.Close = true

	boundary := "---------------------------123456789"
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+boundary)

	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		header := fmt.Sprintf("--%s\r\nContent-Disposition: form-data; name=\"file\"; filename=\"test.txt\"\r\nContent-Type: text/plain\r\n\r\n", boundary)
		if _, err := bodyW.Write([]byte(header)); err != nil {
			return
		}
		for i := 0; i < 100; i++ {
			select {
			case <-ctx.Done():
				return
			case <-time.After(10 * time.Millisecond):
			}
			_, err := bodyW.Write([]byte("data chunk\n"))
			if err != nil {
				return
			}
		}
	}()

	uploadErrCh := make(chan error, 1)
	go func() {
		resp, err := httpClient.Do(req)
		if err == nil {
			resp.Body.Close()
		}
		uploadErrCh <- err
	}()

	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil && sess.UploadPipeW != nil
	}, 2*time.Second, 10*time.Millisecond)

	cancel()
	bodyW.Close()
	bodyR.CloseWithError(context.Canceled)

	select {
	case <-uploadErrCh:
		// Upload completed/cancelled
	case <-time.After(2 * time.Second):
		t.Fatal("Upload handler did not terminate on context cancellation")
	}
	<-writerDone

	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR == nil && sess.UploadPipeW == nil
	}, 5*time.Second, 10*time.Millisecond)
}

func TestServer_PullHandlerContextCancellation(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()

	pr, pw := io.Pipe()
	defer pw.Close()

	sess.mu.Lock()
	sess.UploadPipeR = pr
	sess.UploadPipeW = pw
	sess.mu.Unlock()

	httpClient := newTestHTTPClient()
	defer httpClient.CloseIdleConnections()

	pullCtx, pullCancel := context.WithCancel(context.Background())

	req, err := http.NewRequestWithContext(pullCtx, http.MethodGet, ts.URL+"/relay/pull?session="+sess.ID, nil)
	require.NoError(t, err)
	req.Close = true

	pullErrCh := make(chan error, 1)
	go func() {
		resp, err := httpClient.Do(req)
		if err != nil {
			pullErrCh <- err
			return
		}
		defer resp.Body.Close()
		_, errRead := io.ReadAll(resp.Body)
		pullErrCh <- errRead
	}()

	writeReady := make(chan error, 1)
	go func() {
		_, wErr := pw.Write([]byte("chunk"))
		writeReady <- wErr
	}()

	select {
	case wErr := <-writeReady:
		require.NoError(t, wErr)
	case <-time.After(2 * time.Second):
		t.Fatal("Timed out waiting for pull handler to read from upload pipe")
	}

	pullCancel()

	select {
	case <-pullErrCh:
		// Success
	case <-time.After(2 * time.Second):
		t.Fatal("Pull handler did not terminate on context cancellation")
	}

	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR == nil && sess.UploadPipeW == nil
	}, 5*time.Second, 10*time.Millisecond)
}

func TestServer_ReUploadReplacesExistingUploadPipes(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()

	pr1, pw1 := io.Pipe()
	sess.mu.Lock()
	sess.UploadPipeR = pr1
	sess.UploadPipeW = pw1
	sess.mu.Unlock()

	read1Ch := make(chan error, 1)
	go func() {
		buf := make([]byte, 10)
		_, err := pr1.Read(buf)
		read1Ch <- err
	}()

	sess.mu.Lock()
	pr2, pw2 := io.Pipe()
	sess.closePipesIfMatchLocked(sess.UploadPipeR, sess.UploadPipeW, fmt.Errorf("replaced by new upload request"))
	sess.UploadPipeR = pr2
	sess.UploadPipeW = pw2
	sess.mu.Unlock()

	defer pw2.Close()

	select {
	case err := <-read1Ch:
		require.Error(t, err)
		assert.Contains(t, err.Error(), "replaced by new upload request")
	case <-time.After(1 * time.Second):
		t.Fatal("Original upload pipe did not close on re-upload replacement")
	}

	sess.mu.Lock()
	defer sess.mu.Unlock()
	assert.Equal(t, pr2, sess.UploadPipeR)
	assert.Equal(t, pw2, sess.UploadPipeW)
}

func TestSession_ClosePipesIfMatchUploadPipes(t *testing.T) {
	sess := &Session{ID: "pipe-test-sess"}

	pr, pw := io.Pipe()
	sess.UploadPipeR = pr
	sess.UploadPipeW = pw

	expErr := fmt.Errorf("session expired")
	sess.ClosePipes(expErr)

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR, "UploadPipeR must be nil after ClosePipes")
	assert.Nil(t, sess.UploadPipeW, "UploadPipeW must be nil after ClosePipes")
	sess.mu.Unlock()

	buf := make([]byte, 10)
	_, errRead := pr.Read(buf)
	assert.Error(t, errRead)

	_, errWrite := pw.Write([]byte("test"))
	assert.Error(t, errWrite)
}

func TestServer_WebUploadPipeCleanupOnSessionExpiration(t *testing.T) {
	srv := NewServerWithConfig(10*time.Second, 20*time.Millisecond)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer ts.Client().CloseIdleConnections()

	sess := srv.createSession()
	sessID := sess.ID

	// Create a pipe for body that won't complete writing immediately (simulating slow/blocked upload)
	prBody, pwBody := io.Pipe()

	var uploadWg sync.WaitGroup
	uploadWg.Add(1)

	go func() {
		defer uploadWg.Done()
		mw := multipart.NewWriter(pwBody)

		reqErrChan := make(chan error, 1)
		go func() {
			req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sessID, prBody)
			if err != nil {
				reqErrChan <- err
				return
			}
			req.Header.Set("Content-Type", mw.FormDataContentType())

			resp, err := ts.Client().Do(req)
			if err == nil {
				resp.Body.Close()
			}
			reqErrChan <- err
		}()

		// Write multipart part header
		part, err := mw.CreateFormFile("file", "testfile.bin")
		if err != nil {
			pwBody.CloseWithError(err)
			return
		}
		part.Write([]byte("chunk1"))

		<-reqErrChan
		mw.Close()
		pwBody.Close()
	}()

	// Wait for UploadPipeR and UploadPipeW to be attached to session
	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil && sess.UploadPipeW != nil
	}, 1*time.Second, 5*time.Millisecond)

	// Start a web pull handler blocked on reading UploadPipeR
	var pullWg sync.WaitGroup
	pullWg.Add(1)
	go func() {
		defer pullWg.Done()
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/relay/pull?session="+sessID, nil)
		if err != nil {
			return
		}
		resp, err := ts.Client().Do(req)
		if err == nil {
			resp.Body.Close()
		}
	}()

	sess.mu.Lock()
	sess.expiresAt = time.Now().Add(-1 * time.Second)
	sess.mu.Unlock()

	// Wait for session to expire and sweep to run
	assert.Eventually(t, func() bool {
		return srv.GetSession(sessID) == nil
	}, 2*time.Second, 10*time.Millisecond, "Session should be swept after expiration")

	// Verify UploadPipes on session were closed and set to nil
	sess.mu.Lock()
	uploadPipeR := sess.UploadPipeR
	uploadPipeW := sess.UploadPipeW
	sess.mu.Unlock()

	assert.Nil(t, uploadPipeR, "UploadPipeR should be nil after session expiration")
	assert.Nil(t, uploadPipeW, "UploadPipeW should be nil after session expiration")

	// Unblock request body pipe
	pwBody.Close()

	// Both upload and pull goroutines must complete cleanly without hanging
	doneChan := make(chan struct{})
	go func() {
		uploadWg.Wait()
		pullWg.Wait()
		close(doneChan)
	}()

	select {
	case <-doneChan:
		// Success - goroutines unblocked
	case <-time.After(2 * time.Second):
		t.Fatal("Upload and Pull goroutines remained blocked after session expiration")
	}
}
func TestServer_LongPollingUnblockedAndGoroutinesCleanedOnExpiration(t *testing.T) {
	srv := NewServerWithConfig(10*time.Second, 10*time.Millisecond)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	client := NewClient(ts.URL)
	ctx := context.Background()

	sessID, err := client.Register(ctx)
	require.NoError(t, err)

	sess := srv.GetSession(sessID)
	require.NotNil(t, sess)

	// Baseline goroutine count
	baselineGoroutines := runtime.NumGoroutine()

	// Launch multiple long-poll handlers blocking on AnswerReady/UploadReq/downloadNotify
	numPollers := 5
	errChan := make(chan int, numPollers)

	for i := 0; i < numPollers; i++ {
		go func() {
			req, reqErr := http.NewRequest(http.MethodGet, fmt.Sprintf("%s/relay/poll?session=%s", ts.URL, sessID), nil)
			if reqErr != nil {
				errChan <- -1
				return
			}
			req.Header.Set("X-Relay-Sender-Token", sess.SenderToken)
			httpClient := newTestHTTPClient()
			defer httpClient.CloseIdleConnections()

			resp, doErr := httpClient.Do(req)
			if doErr != nil {
				errChan <- -1
				return
			}
			defer resp.Body.Close()
			errChan <- resp.StatusCode
		}()
	}

	// Verify all long-poll handlers are active and blocked on the server
	require.Eventually(t, func() bool {
		return sess.ActivePollers() == numPollers
	}, 3*time.Second, 10*time.Millisecond, "All long-polling HTTP handlers should be active and blocked on server")

	// Trigger session expiration now that pollers are confirmed active and blocked
	sess.mu.Lock()
	sess.expiresAt = time.Now().Add(-1 * time.Second)
	sess.mu.Unlock()
	srv.SweepExpiredSessions()

	// Verify AnswerReady and UploadReq channels are closed upon session expiration
	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.closed
	}, 2*time.Second, 10*time.Millisecond, "Session should be marked closed after expiration sweep")

	// Verify all long-poll requests complete with HTTP 410 StatusGone
	for i := 0; i < numPollers; i++ {
		select {
		case statusCode := <-errChan:
			assert.Equal(t, http.StatusGone, statusCode, "Polling request should terminate with HTTP 410 StatusGone on session expiration")
		case <-time.After(3 * time.Second):
			t.Fatalf("Timeout waiting for long-poll request %d to unblock", i)
		}
	}

	// Verify channels are closed
	_, answerChanOpen := <-sess.AnswerReady
	assert.False(t, answerChanOpen, "AnswerReady channel must be closed on session expiration")

	_, uploadChanOpen := <-sess.UploadReq
	assert.False(t, uploadChanOpen, "UploadReq channel must be closed on session expiration")

	// Verify active pollers and goroutine count return to baseline post-expiration
	ts.CloseClientConnections()
	require.Eventually(t, func() bool {
		return sess.ActivePollers() == 0 && runtime.NumGoroutine() <= baselineGoroutines+1
	}, 3*time.Second, 20*time.Millisecond, "Goroutine count must return to baseline after long-poll handlers unblock on session expiration")
}

func TestServer_ActiveUploadPipeTeardownOnSessionExpiration(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	client := NewClient(ts.URL)
	testCtx, testCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer testCancel()

	sessID, err := client.Register(testCtx)
	require.NoError(t, err)

	bodyReader, bodyWriter := io.Pipe()
	mw := multipart.NewWriter(bodyWriter)

	uploadErrCh := make(chan error, 1)

	go func() {
		defer bodyWriter.Close()
		pw, err := mw.CreateFormFile("file", "test.bin")
		if err != nil {
			return
		}
		buf := make([]byte, 1024)
		for {
			select {
			case <-testCtx.Done():
				return
			default:
				_, errWrite := pw.Write(buf)
				if errWrite != nil {
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
		}
	}()

	httpClient := newTestHTTPClient()
	go func() {
		req, err := http.NewRequestWithContext(testCtx, http.MethodPost, ts.URL+"/api/upload?s="+sessID, bodyReader)
		if err != nil {
			uploadErrCh <- err
			return
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())
		req.Close = true
		resp, err := httpClient.Do(req)
		bodyWriter.Close()
		if err != nil {
			uploadErrCh <- err
			return
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			uploadErrCh <- fmt.Errorf("unexpected status %d", resp.StatusCode)
			return
		}
		uploadErrCh <- nil
	}()

	sess := srv.getSession(sessID)
	require.NotNil(t, sess)

	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil && sess.UploadPipeW != nil
	}, 3*time.Second, 10*time.Millisecond, "Upload pipe not set")

	// Expire session and sweep
	sess.mu.Lock()
	sess.expiresAt = time.Now().Add(-1 * time.Hour)
	sess.mu.Unlock()

	srv.SweepExpiredSessions()
	bodyWriter.Close()

	select {
	case err := <-uploadErrCh:
		t.Logf("Upload handler terminated as expected: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("Upload handler did not terminate after session expiration")
	}

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()
}

func TestServer_UploadAndPullContextCancellation(t *testing.T) {
	t.Run("Upload_Context_Cancelled", func(t *testing.T) {
		srv := NewServer()
		defer srv.Stop()

		ts := httptest.NewServer(srv)
		defer ts.Close()

		client := NewClient(ts.URL)
		testCtx, testCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer testCancel()

		sessID, err := client.Register(testCtx)
		require.NoError(t, err)

		bodyReader, bodyWriter := io.Pipe()
		mw := multipart.NewWriter(bodyWriter)

		go func() {
			defer bodyWriter.Close()
			pw, err := mw.CreateFormFile("file", "test.bin")
			if err != nil {
				return
			}
			buf := make([]byte, 1024)
			for {
				_, errWrite := pw.Write(buf)
				if errWrite != nil {
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
		}()

		uploadCtx, uploadCancel := context.WithCancel(testCtx)
		req, err := http.NewRequestWithContext(uploadCtx, http.MethodPost, ts.URL+"/api/upload?s="+sessID, bodyReader)
		require.NoError(t, err)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		req.Close = true

		go func() {
			<-uploadCtx.Done()
			bodyWriter.CloseWithError(uploadCtx.Err())
		}()

		uploadErrCh := make(chan error, 1)
		httpClient := newTestHTTPClient()
		go func() {
			resp, err := httpClient.Do(req)
			if err != nil {
				uploadErrCh <- err
				return
			}
			resp.Body.Close()
			uploadErrCh <- nil
		}()

		sess := srv.getSession(sessID)
		require.NotNil(t, sess)

		require.Eventually(t, func() bool {
			sess.mu.Lock()
			defer sess.mu.Unlock()
			return sess.UploadPipeR != nil && sess.UploadPipeW != nil
		}, 3*time.Second, 10*time.Millisecond)

		uploadCancel()

		select {
		case <-uploadErrCh:
		case <-time.After(3 * time.Second):
			t.Fatal("Upload handler did not exit on context cancellation")
		}

		require.Eventually(t, func() bool {
			sess.mu.Lock()
			defer sess.mu.Unlock()
			return sess.UploadPipeR == nil && sess.UploadPipeW == nil
		}, 3*time.Second, 10*time.Millisecond, "Upload pipes were not cleared after upload context cancellation")
	})

	t.Run("Pull_Context_Cancelled", func(t *testing.T) {
		srv := NewServer()
		defer srv.Stop()

		ts := httptest.NewServer(srv)
		defer ts.Close()

		client := NewClient(ts.URL)
		testCtx, testCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer testCancel()

		sessID, err := client.Register(testCtx)
		require.NoError(t, err)

		bodyReader, bodyWriter := io.Pipe()
		mw := multipart.NewWriter(bodyWriter)

		go func() {
			defer bodyWriter.Close()
			pw, err := mw.CreateFormFile("file", "test.bin")
			if err != nil {
				return
			}
			buf := make([]byte, 1024)
			for {
				_, errWrite := pw.Write(buf)
				if errWrite != nil {
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
		}()

		pullCtx, pullCancel := context.WithCancel(testCtx)

		go func() {
			select {
			case <-pullCtx.Done():
			case <-testCtx.Done():
			}
			bodyWriter.CloseWithError(fmt.Errorf("cancelled"))
		}()

		reqUpload, err := http.NewRequestWithContext(testCtx, http.MethodPost, ts.URL+"/api/upload?s="+sessID, bodyReader)
		require.NoError(t, err)
		reqUpload.Header.Set("Content-Type", mw.FormDataContentType())
		reqUpload.Close = true

		uploadErrCh := make(chan error, 1)
		httpClient := newTestHTTPClient()
		go func() {
			resp, err := httpClient.Do(reqUpload)
			if err != nil {
				uploadErrCh <- err
				return
			}
			resp.Body.Close()
			uploadErrCh <- nil
		}()

		sess := srv.getSession(sessID)
		require.NotNil(t, sess)

		require.Eventually(t, func() bool {
			sess.mu.Lock()
			defer sess.mu.Unlock()
			return sess.UploadPipeR != nil && sess.UploadPipeW != nil
		}, 3*time.Second, 10*time.Millisecond)

		reqPull, err := http.NewRequestWithContext(pullCtx, http.MethodGet, ts.URL+"/relay/pull?session="+sessID, nil)
		require.NoError(t, err)
		reqPull.Header.Set("X-Relay-Sender-Token", srv.getSession(sessID).SenderToken)

		pullErrCh := make(chan error, 1)
		go func() {
			resp, err := httpClient.Do(reqPull)
			if err != nil {
				pullErrCh <- err
				return
			}
			defer resp.Body.Close()
			buf := make([]byte, 1024)
			for {
				_, errRead := resp.Body.Read(buf)
				if errRead != nil {
					pullErrCh <- errRead
					return
				}
			}
		}()

		time.Sleep(50 * time.Millisecond)
		pullCancel()

		select {
		case <-pullErrCh:
		case <-time.After(3 * time.Second):
			t.Fatal("Pull handler did not exit on context cancellation")
		}

		select {
		case <-uploadErrCh:
		case <-time.After(3 * time.Second):
			t.Fatal("Upload handler did not exit after pull context cancellation")
		}

		require.Eventually(t, func() bool {
			sess.mu.Lock()
			defer sess.mu.Unlock()
			return sess.UploadPipeR == nil && sess.UploadPipeW == nil
		}, 3*time.Second, 10*time.Millisecond, "Upload pipes were not cleared after pull context cancellation")
	})
}

func TestServer_ConcurrentUploadRequestIsRejectedWithoutReplacingActivePipe(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	client := NewClient(ts.URL)
	testCtx, testCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer testCancel()

	sessID, err := client.Register(testCtx)
	require.NoError(t, err)

	bodyReader1, bodyWriter1 := io.Pipe()
	mw1 := multipart.NewWriter(bodyWriter1)

	go func() {
		pw, err := mw1.CreateFormFile("file", "file1.bin")
		if err != nil {
			return
		}
		_, _ = pw.Write([]byte("first upload"))
	}()

	uploadCtx1, cancelUpload1 := context.WithCancel(testCtx)
	defer cancelUpload1()
	req1, err := http.NewRequestWithContext(uploadCtx1, http.MethodPost, ts.URL+"/api/upload?s="+sessID, bodyReader1)
	require.NoError(t, err)
	req1.Header.Set("Content-Type", mw1.FormDataContentType())
	req1.Close = true

	httpClient := newTestHTTPClient()
	uploadErrCh1 := make(chan error, 1)
	go func() {
		resp, err := httpClient.Do(req1)
		bodyWriter1.Close()
		if err != nil {
			uploadErrCh1 <- err
			return
		}
		resp.Body.Close()
		uploadErrCh1 <- nil
	}()

	sess := srv.getSession(sessID)
	require.NotNil(t, sess)

	var firstPipeR *io.PipeReader
	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		firstPipeR = sess.UploadPipeR
		return sess.UploadPipeR != nil && sess.UploadPipeW != nil
	}, 3*time.Second, 10*time.Millisecond)

	var body2 bytes.Buffer
	mw2 := multipart.NewWriter(&body2)
	pw2, err := mw2.CreateFormFile("file", "file2.bin")
	require.NoError(t, err)
	_, err = pw2.Write([]byte("second upload"))
	require.NoError(t, err)
	require.NoError(t, mw2.Close())

	req2, err := http.NewRequestWithContext(testCtx, http.MethodPost, ts.URL+"/api/upload?s="+sessID, &body2)
	require.NoError(t, err)
	req2.Header.Set("Content-Type", mw2.FormDataContentType())
	req2.Close = true

	resp2, err := httpClient.Do(req2)
	require.NoError(t, err)
	defer resp2.Body.Close()
	assert.Equal(t, http.StatusConflict, resp2.StatusCode)

	sess.mu.Lock()
	assert.Equal(t, firstPipeR, sess.UploadPipeR, "rejected upload must not replace the active pipe")
	sess.mu.Unlock()

	cancelUpload1()
	bodyWriter1.CloseWithError(context.Canceled)
	select {
	case <-uploadErrCh1:
	case <-time.After(3 * time.Second):
		t.Fatal("First upload did not terminate after cancellation")
	}
}

func TestServer_SeekingReaderCheckSessionContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	sess := &Session{
		ID:     "test-sr-sess",
		ctx:    ctx,
		cancel: cancel,
	}

	pr, pw := io.Pipe()
	defer pr.Close()
	defer pw.Close()

	sr := &seekingReader{
		pr:   pr,
		sess: sess,
		ctx:  context.Background(),
	}

	// Cancel session context
	cancel(fmt.Errorf("session expired"))

	// Read should return session context cancellation error
	buf := make([]byte, 10)
	n, err := sr.Read(buf)
	assert.Equal(t, 0, n)
	assert.ErrorIs(t, err, context.Canceled)
}

func TestServer_CORSPreflightHeaders(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	endpoints := []string{
		"/api/meta?s=test",
		"/api/signal/answer?s=test",
		"/api/upload?s=test",
		"/api/download?s=test",
	}

	for _, path := range endpoints {
		t.Run("OPTIONS "+path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodOptions, path, nil)
			req.Header.Set("Origin", "http://example.com")
			req.Header.Set("Access-Control-Request-Headers", "Content-Type, X-Beam-Token, Authorization")
			rr := httptest.NewRecorder()
			srv.ServeHTTP(rr, req)

			assert.Equal(t, "*", rr.Header().Get("Access-Control-Allow-Origin"))
			allowHeaders := rr.Header().Get("Access-Control-Allow-Headers")
			assert.Contains(t, allowHeaders, "X-Beam-Token")
			assert.Contains(t, allowHeaders, "Authorization")
		})
	}
}

func TestServer_UploadPipeStreamingTeardownOnSessionExpiration(t *testing.T) {
	srv := NewServerWithConfig(10*time.Second, 10*time.Millisecond)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()
	require.NotNil(t, sess)

	bodyPr, bodyPw := io.Pipe()
	writer := multipart.NewWriter(bodyPw)

	uploadErrChan := make(chan error, 1)
	go func() {
		defer bodyPr.Close()
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, bodyPr)
		if err != nil {
			uploadErrChan <- err
			return
		}
		req.Header.Set("Content-Type", writer.FormDataContentType())

		httpClient := newTestHTTPClient()
		defer httpClient.CloseIdleConnections()

		resp, err := httpClient.Do(req)
		if err != nil {
			uploadErrChan <- err
			return
		}
		resp.Body.Close()
		uploadErrChan <- nil
	}()

	go func() {
		defer bodyPw.Close()
		part, err := writer.CreateFormFile("file", "test_upload.bin")
		if err != nil {
			return
		}
		_, _ = part.Write([]byte("initial chunk data"))
		time.Sleep(1 * time.Second)
	}()

	require.Eventually(t, func() bool {
		return sess.IsUploadPipeReady()
	}, 2*time.Second, 10*time.Millisecond, "Upload pipe was not initialized")

	sess.mu.Lock()
	assert.NotNil(t, sess.UploadPipeR)
	assert.NotNil(t, sess.UploadPipeW)
	sess.expiresAt = time.Now().Add(-1 * time.Second)
	sess.mu.Unlock()

	require.Eventually(t, func() bool {
		return srv.GetSession(sess.ID) == nil
	}, 2*time.Second, 10*time.Millisecond, "Session did not expire")

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()

	bodyPw.Close()

	select {
	case err := <-uploadErrChan:
		_ = err
	case <-time.After(2 * time.Second):
		t.Fatal("Upload handler did not unblock after session expiration")
	}
}

func TestServer_UploadWriteTimeout(t *testing.T) {
	srv := NewServerWithConfig(1*time.Hour, 100*time.Millisecond)
	srv.uploadTimeout = 100 * time.Millisecond // Short timeout for testing
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	sess := srv.createSession()

	// Perform multipart file upload without any sender reading from /relay/pull
	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	part, err := writer.CreateFormFile("file", "test.txt")
	require.NoError(t, err)
	_, err = part.Write([]byte("hello world data that will stall because no reader"))
	require.NoError(t, err)
	writer.Close()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, body)
	require.NoError(t, err)
	req.Header.Set("Content-Type", writer.FormDataContentType())

	start := time.Now()
	resp, err := http.DefaultClient.Do(req)
	duration := time.Since(start)

	require.NoError(t, err)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusGatewayTimeout, resp.StatusCode)
	assert.GreaterOrEqual(t, duration, 80*time.Millisecond)
	assert.Less(t, duration, 2*time.Second)
}

func TestServer_UploadWriteSuccess(t *testing.T) {
	srv := NewServerWithConfig(1*time.Hour, 100*time.Millisecond)
	srv.uploadTimeout = 2 * time.Second
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	sess := srv.createSession()

	uploadData := []byte("upload data content to be read by pull endpoint")

	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	part, err := writer.CreateFormFile("file", "upload.txt")
	require.NoError(t, err)
	_, err = part.Write(uploadData)
	require.NoError(t, err)
	writer.Close()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, body)
	require.NoError(t, err)
	req.Header.Set("Content-Type", writer.FormDataContentType())

	// Concurrently pull data from /relay/pull
	pullDone := make(chan []byte, 1)
	go func() {
		// Small sleep to ensure pipe is set up by /api/upload
		time.Sleep(50 * time.Millisecond)
		pullResp, errPull := http.Get(ts.URL + "/relay/pull?session=" + sess.ID)
		if errPull != nil {
			pullDone <- nil
			return
		}
		defer pullResp.Body.Close()
		data, _ := io.ReadAll(pullResp.Body)
		pullDone <- data
	}()

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusOK, resp.StatusCode)

	select {
	case pulled := <-pullDone:
		assert.Equal(t, uploadData, pulled)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for pull")
	}
}

func TestServer_UploadPipeTransferTimeout(t *testing.T) {
	srv := NewServer()
	srv.UploadTimeout = 50 * time.Millisecond
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	client := NewClient(ts.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sessID, err := client.Register(ctx)
	require.NoError(t, err)

	bodyPr, bodyPw := io.Pipe()
	writer := multipart.NewWriter(bodyPw)

	go func() {
		defer bodyPw.Close()
		part, err := writer.CreateFormFile("file", "timeout.txt")
		if err != nil {
			return
		}
		// Write initial chunk
		_, _ = part.Write([]byte("initial chunk"))
		// Do not close writer or send more data - simulate network stall / receiver no-read
		select {
		case <-ctx.Done():
		case <-time.After(500 * time.Millisecond):
		}
	}()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/api/upload?s="+sessID, bodyPr)
	require.NoError(t, err)
	req.Header.Set("Content-Type", writer.FormDataContentType())

	start := time.Now()
	resp, errDo := http.DefaultClient.Do(req)
	elapsed := time.Since(start)

	require.NoError(t, errDo)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusGatewayTimeout, resp.StatusCode)
	assert.Less(t, elapsed, 1*time.Second, "Upload write timeout should occur promptly")
}

func TestServer_RateLimiterBackgroundSweeper(t *testing.T) {
	srv := NewServerWithConfig(1*time.Hour, 20*time.Millisecond)
	srv.SetRateLimitWindow(50 * time.Millisecond)
	defer srv.Stop()

	// Record failed attempts from multiple IPs
	srv.recordFailedAttempt("192.0.2.1")
	srv.recordFailedAttempt("192.0.2.2")

	srv.failedAttemptsMu.Lock()
	assert.Len(t, srv.failedAttempts, 2)
	srv.failedAttemptsMu.Unlock()

	// Wait for rate limiter background sweeper worker to evict entries older than rateLimitWindow
	assert.Eventually(t, func() bool {
		srv.failedAttemptsMu.Lock()
		defer srv.failedAttemptsMu.Unlock()
		return len(srv.failedAttempts) == 0
	}, 2*time.Second, 10*time.Millisecond, "Rate limiter sweeper should evict stale IP entries")
}

func TestServer_SweepExpiredIPs(t *testing.T) {
	srv := NewServerWithConfig(1*time.Hour, 20*time.Millisecond)
	defer srv.Stop()

	// Record failed attempts for two IPs
	srv.recordFailedAttempt("192.0.2.1")
	srv.recordFailedAttempt("192.0.2.2")

	srv.failedAttemptsMu.Lock()
	// Manually age 192.0.2.1 past 1 minute
	if fa, ok := srv.failedAttempts["192.0.2.1"]; ok {
		fa.firstSeen = time.Now().Add(-2 * time.Minute)
	}
	srv.failedAttemptsMu.Unlock()

	// Direct call test
	srv.SweepExpiredIPs()

	srv.failedAttemptsMu.Lock()
	_, existsStale := srv.failedAttempts["192.0.2.1"]
	_, existsFresh := srv.failedAttempts["192.0.2.2"]
	srv.failedAttemptsMu.Unlock()

	assert.False(t, existsStale, "Stale IP should be evicted by SweepExpiredIPs")
	assert.True(t, existsFresh, "Fresh IP should remain in rate limiter map")

	// Test automatic sweeper tick
	srv.failedAttemptsMu.Lock()
	if fa, ok := srv.failedAttempts["192.0.2.2"]; ok {
		fa.firstSeen = time.Now().Add(-2 * time.Minute)
	}
	srv.failedAttemptsMu.Unlock()

	assert.Eventually(t, func() bool {
		srv.failedAttemptsMu.Lock()
		defer srv.failedAttemptsMu.Unlock()
		return len(srv.failedAttempts) == 0
	}, 2*time.Second, 10*time.Millisecond, "Background ticker sweeper should purge stale rate limit records")
}

func TestSession_CloseUploadPipes(t *testing.T) {
	pr, pw := io.Pipe()
	sess := &Session{
		ID:          "test-sess-close-upload",
		UploadPipeR: pr,
		UploadPipeW: pw,
	}

	testErr := fmt.Errorf("custom upload pipe error")
	sess.CloseUploadPipes(testErr)

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()

	buf := make([]byte, 10)
	_, err := pr.Read(buf)
	require.Error(t, err)

	_, err = pw.Write([]byte("test"))
	require.Error(t, err)
}

func TestSession_CloseUploadPipesIfMatch(t *testing.T) {
	pr1, pw1 := io.Pipe()
	pr2, pw2 := io.Pipe()

	sess := &Session{
		ID:          "test-sess-close-upload-if-match",
		UploadPipeR: pr1,
		UploadPipeW: pw1,
	}

	// Passing non-matching pipe reader/writer should close pr2/pw2 without clearing session fields
	sess.CloseUploadPipesIfMatch(pr2, pw2, fmt.Errorf("mismatch err"))

	sess.mu.Lock()
	assert.Equal(t, pr1, sess.UploadPipeR)
	assert.Equal(t, pw1, sess.UploadPipeW)
	sess.mu.Unlock()

	buf := make([]byte, 10)
	_, err := pr2.Read(buf)
	require.Error(t, err)

	// Passing matching pipe reader should clear session fields and close pr1/pw1
	sess.CloseUploadPipesIfMatch(pr1, pw1, fmt.Errorf("match err"))

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()

	_, err = pr1.Read(buf)
	require.Error(t, err)
}

func TestServer_SweepExpiredSessions_ClosesUploadAndDataPipes(t *testing.T) {
	srv := NewServerWithConfig(30*time.Millisecond, 10*time.Millisecond)
	defer srv.Stop()

	sess := srv.createSession()

	uploadPR, uploadPW := io.Pipe()
	dataPR, dataPW := io.Pipe()

	sess.mu.Lock()
	sess.UploadPipeR = uploadPR
	sess.UploadPipeW = uploadPW
	sess.DataPipeR = dataPR
	sess.DataPipeW = dataPW
	sess.mu.Unlock()

	var wg sync.WaitGroup
	wg.Add(2)

	var uploadErr, dataErr error
	go func() {
		defer wg.Done()
		buf := make([]byte, 10)
		_, uploadErr = uploadPR.Read(buf)
	}()

	go func() {
		defer wg.Done()
		buf := make([]byte, 10)
		_, dataErr = dataPR.Read(buf)
	}()

	// Wait for sweeper to clean up expired session
	assert.Eventually(t, func() bool {
		return srv.GetSession(sess.ID) == nil
	}, 2*time.Second, 10*time.Millisecond, "Session did not expire")

	wg.Wait()

	require.Error(t, uploadErr)
	require.Error(t, dataErr)

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	assert.Nil(t, sess.DataPipeR)
	assert.Nil(t, sess.DataPipeW)
	sess.mu.Unlock()
}

func TestServer_HandleUpload_RejectsWhenPreviousPipeIsActive(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	sess := srv.createSession()

	prOld, pwOld := io.Pipe()
	sess.mu.Lock()
	sess.UploadPipeR = prOld
	sess.UploadPipeW = pwOld
	sess.mu.Unlock()

	// Perform new upload request
	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	part, err := writer.CreateFormFile("file", "newfile.txt")
	require.NoError(t, err)
	_, err = part.Write([]byte("hello world"))
	require.NoError(t, err)
	writer.Close()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, body)
	require.NoError(t, err)
	req.Header.Set("Content-Type", writer.FormDataContentType())

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusConflict, resp.StatusCode)

	// The old request stays authoritative; otherwise a poll could receive the
	// old filename while /relay/pull reads the new request's bytes.
	sess.mu.Lock()
	assert.Equal(t, prOld, sess.UploadPipeR)
	assert.Equal(t, pwOld, sess.UploadPipeW)
	sess.mu.Unlock()
	require.NoError(t, pwOld.Close())
	require.NoError(t, prOld.Close())
}

func TestServer_HandleUpload_SessionExpirationMidTransfer(t *testing.T) {
	srv := NewServerWithConfig(10*time.Second, 10*time.Millisecond)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	sess := srv.createSession()

	prBody, pwBody := io.Pipe()
	mpWriter := multipart.NewWriter(pwBody)
	contentType := mpWriter.FormDataContentType()

	go func() {
		defer pwBody.Close()
		defer mpWriter.Close()
		part, err := mpWriter.CreateFormFile("file", "large.bin")
		if err != nil {
			return
		}
		buf := make([]byte, 1024)
		for i := 0; i < 100; i++ {
			if _, err := part.Write(buf); err != nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()

	// Expire session as soon as upload pipe is active mid-transfer so sweeper evicts it
	go func() {
		for i := 0; i < 400; i++ {
			if sess.IsUploadPipeReady() {
				sess.mu.Lock()
				sess.expiresAt = time.Now().Add(-1 * time.Second)
				sess.mu.Unlock()
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, prBody)
	require.NoError(t, err)
	req.Header.Set("Content-Type", contentType)

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusInternalServerError, resp.StatusCode)
	respBody, _ := io.ReadAll(resp.Body)
	assert.NotEmpty(t, string(respBody))

	pwBody.Close()
}

func TestServer_HandleUpload_ClientDisconnectContextCleanup(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()

	ctx, cancel := context.WithCancel(context.Background())

	prBody, pwBody := io.Pipe()
	mpWriter := multipart.NewWriter(pwBody)
	contentType := mpWriter.FormDataContentType()

	pullCtx, pullCancel := context.WithCancel(context.Background())
	defer pullCancel()

	go func() {
		part, err := mpWriter.CreateFormFile("file", "cancel.bin")
		if err == nil {
			buf := make([]byte, 1024)
			for {
				if _, err := part.Write(buf); err != nil {
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
		}
	}()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, prBody)
	require.NoError(t, err)
	req.Header.Set("Content-Type", contentType)

	httpClient := newTestHTTPClient()
	defer httpClient.CloseIdleConnections()
	clientErrCh := make(chan error, 1)
	go func() {
		resp, err := httpClient.Do(req)
		if err != nil {
			clientErrCh <- err
			return
		}
		resp.Body.Close()
		clientErrCh <- nil
	}()

	// Wait for pipe to be assigned to session
	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil
	}, 2*time.Second, 10*time.Millisecond)

	reqPull, err := http.NewRequestWithContext(pullCtx, http.MethodGet, ts.URL+"/relay/pull?session="+sess.ID, nil)
	require.NoError(t, err)
	go func() {
		resp, err := httpClient.Do(reqPull)
		if err == nil {
			io.ReadAll(resp.Body)
			resp.Body.Close()
		}
	}()

	time.Sleep(50 * time.Millisecond)

	// Cancel context to simulate client disconnect during transfer
	cancel()
	pwBody.CloseWithError(context.Canceled)

	select {
	case err := <-clientErrCh:
		require.Error(t, err)
	case <-time.After(3 * time.Second):
		t.Fatal("Request did not terminate on context cancellation")
	}

	// Verify upload pipes were cleaned up in session
	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR == nil && sess.UploadPipeW == nil
	}, 2*time.Second, 10*time.Millisecond)
}

func TestServer_HandlePull_ClientDisconnectContextCleanup(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()
	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	sess := srv.createSession()

	pr, pw := io.Pipe()
	defer pw.Close()
	sess.mu.Lock()
	sess.UploadPipeR = pr
	sess.UploadPipeW = pw
	sess.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/relay/pull?session="+sess.ID, nil)
	require.NoError(t, err)

	pullErrCh := make(chan error, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			pullErrCh <- err
			return
		}
		_, errRead := io.ReadAll(resp.Body)
		resp.Body.Close()
		pullErrCh <- errRead
	}()

	writeReady := make(chan error, 1)
	go func() {
		_, wErr := pw.Write([]byte("chunk"))
		writeReady <- wErr
	}()

	select {
	case wErr := <-writeReady:
		require.NoError(t, wErr)
	case <-time.After(2 * time.Second):
		t.Fatal("Timed out waiting for pull handler to read from upload pipe")
	}

	// Cancel pull request context
	cancel()

	select {
	case <-pullErrCh:
		// Success
	case <-time.After(3 * time.Second):
		t.Fatal("Pull request did not terminate on context cancellation")
	}

	// Verify pipes were closed and cleared
	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR == nil && sess.UploadPipeW == nil
	}, 2*time.Second, 10*time.Millisecond)
}

func TestSession_ClosePipes_ClosesUploadPipesAndSetsNil(t *testing.T) {
	pr, pw := io.Pipe()
	sess := &Session{ID: "test-close-pipes"}
	sess.SetUploadPipes(pr, pw)

	require.NotNil(t, sess.UploadPipeR)
	require.NotNil(t, sess.UploadPipeW)

	sess.ClosePipes(fmt.Errorf("session expired"))

	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)

	_, err := pw.Write([]byte("test"))
	require.Error(t, err)
}

func TestSession_ClosePipesClosesUploadPipes(t *testing.T) {
	sess := &Session{
		ID: "test-pipes-sess",
	}

	uPr, uPw := io.Pipe()
	dPr, dPw := io.Pipe()

	sess.UploadPipeR = uPr
	sess.UploadPipeW = uPw
	sess.DataPipeR = dPr
	sess.DataPipeW = dPw

	testErr := fmt.Errorf("session expired")
	sess.ClosePipes(testErr)

	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	assert.Nil(t, sess.DataPipeR)
	assert.Nil(t, sess.DataPipeW)

	// Verify pipes were closed
	_, err := uPw.Write([]byte("data"))
	require.Error(t, err)

	_, err = dPw.Write([]byte("data"))
	require.Error(t, err)
}

func TestSession_ClosePipesIfMatchWithUploadPipes(t *testing.T) {
	sess := &Session{
		ID: "test-pipes-match-sess",
	}

	uPr, uPw := io.Pipe()
	dPr, dPw := io.Pipe()

	sess.UploadPipeR = uPr
	sess.UploadPipeW = uPw
	sess.DataPipeR = dPr
	sess.DataPipeW = dPw

	testErr := fmt.Errorf("upload error")
	sess.ClosePipesIfMatch(uPr, uPw, testErr)

	// Upload pipes should be nil and closed, Data pipes should remain intact
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	assert.NotNil(t, sess.DataPipeR)
	assert.NotNil(t, sess.DataPipeW)

	_, err := uPw.Write([]byte("data"))
	require.Error(t, err)

	// Cleanup data pipes
	sess.ClosePipes(nil)
}

func TestSession_ClosePipesClosesUploadAndDataPipes(t *testing.T) {
	prUpload, pwUpload := io.Pipe()
	prData, pwData := io.Pipe()

	sess := &Session{
		ID:          "test-pipes-sess",
		UploadPipeR: prUpload,
		UploadPipeW: pwUpload,
		DataPipeR:   prData,
		DataPipeW:   pwData,
	}

	expErr := fmt.Errorf("session expired")
	sess.ClosePipes(expErr)

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	assert.Nil(t, sess.DataPipeR)
	assert.Nil(t, sess.DataPipeW)
	sess.mu.Unlock()

	// Verify reader and writer operations return expected error states
	buf := make([]byte, 10)
	_, errRead := prUpload.Read(buf)
	assert.Error(t, errRead)

	_, errWrite := pwUpload.Write([]byte("data"))
	assert.Error(t, errWrite)

	_, errReadData := prData.Read(buf)
	assert.Error(t, errReadData)

	_, errWriteData := pwData.Write([]byte("data"))
	assert.Error(t, errWriteData)
}

func TestSweepExpiredSessions_ClosesUploadAndDataPipes(t *testing.T) {
	srv := NewServerWithConfig(100*time.Millisecond, 10*time.Millisecond)
	defer srv.Stop()

	sess := srv.createSession()
	upr, upw := io.Pipe()
	dpr, dpw := io.Pipe()

	sess.mu.Lock()
	sess.UploadPipeR = upr
	sess.UploadPipeW = upw
	sess.DataPipeR = dpr
	sess.DataPipeW = dpw
	sess.expiresAt = time.Now().Add(-1 * time.Second)
	sess.mu.Unlock()

	srv.SweepExpiredSessions()

	assert.Nil(t, srv.GetSession(sess.ID))

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	assert.Nil(t, sess.DataPipeR)
	assert.Nil(t, sess.DataPipeW)
	sess.mu.Unlock()

	_, err := upw.Write([]byte("data"))
	assert.Error(t, err)

	_, err = dpw.Write([]byte("data"))
	assert.Error(t, err)
}

func TestServer_ClosePipesIfMatch_ClearsBothUploadAndDownloadPipes(t *testing.T) {
	dlR, dlW := io.Pipe()
	ulR, ulW := io.Pipe()

	sess := &Session{
		DataPipeR:   dlR,
		DataPipeW:   dlW,
		UploadPipeR: ulR,
		UploadPipeW: ulW,
	}

	// Calling ClosePipesIfMatch with specific upload pipe handles should close only upload pipes
	sess.ClosePipesIfMatch(ulR, ulW, fmt.Errorf("upload done"))
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	assert.NotNil(t, sess.DataPipeR)
	assert.NotNil(t, sess.DataPipeW)

	// Calling ClosePipes (nil pipe reader) should close both upload and download pipes
	sess.ClosePipes(fmt.Errorf("session closed"))
	assert.Nil(t, sess.DataPipeR)
	assert.Nil(t, sess.DataPipeW)
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
}

func TestServer_SessionExpirationUnblocksBlockedUpload(t *testing.T) {
	srv := NewServerWithConfig(10*time.Second, 10*time.Millisecond)
	defer srv.Stop()

	sess := srv.createSession()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	reqR, reqW := io.Pipe()
	mw := multipart.NewWriter(reqW)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	go func() {
		part, err := mw.CreateFormFile("file", "test.bin")
		if err != nil {
			reqW.CloseWithError(err)
			return
		}
		part.Write([]byte("initial chunk"))
	}()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, reqR)
	require.NoError(t, err)
	req.Header.Set("Content-Type", mw.FormDataContentType())

	client := newTestHTTPClient()
	defer client.CloseIdleConnections()
	respChan := make(chan *http.Response, 1)
	errChan := make(chan error, 1)

	go func() {
		resp, errDo := client.Do(req)
		if errDo != nil {
			errChan <- errDo
		} else {
			respChan <- resp
		}
	}()

	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil && sess.UploadPipeW != nil
	}, 2*time.Second, 10*time.Millisecond, "handleUpload did not set upload pipes")

	sess.mu.Lock()
	sess.expiresAt = time.Now().Add(-1 * time.Second)
	sess.mu.Unlock()

	srv.SweepExpiredSessions()
	defer reqW.CloseWithError(fmt.Errorf("client cleanup"))

	select {
	case resp := <-respChan:
		defer resp.Body.Close()
		assert.Equal(t, http.StatusInternalServerError, resp.StatusCode)
	case errDo := <-errChan:
		t.Logf("Client received error: %v", errDo)
	case <-ctx.Done():
		t.Fatal("Test timed out waiting for upload request to be unblocked by session expiration")
	}
}

func TestServer_UploadPipeCleanupOnTTLExpiration(t *testing.T) {
	// Relay server with deterministic post-ready expiration and fast cleanup interval (10ms)
	srv := NewServerWithConfig(10*time.Second, 10*time.Millisecond)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()
	sessID := sess.ID

	bodyPr, bodyPw := io.Pipe()
	defer bodyPw.Close()

	respStatusCh := make(chan int, 1)

	// Start uploading in goroutine
	go func() {
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sessID, bodyPr)
		if err != nil {
			respStatusCh <- -1
			return
		}

		writer := multipart.NewWriter(bodyPw)
		req.Header.Set("Content-Type", writer.FormDataContentType())

		go func() {
			part, err := writer.CreateFormFile("file", "test.txt")
			if err != nil {
				bodyPw.CloseWithError(err)
				return
			}
			// Write chunk so handler initializes UploadPipe and blocks on io.Copy
			part.Write([]byte("initial chunk data"))
		}()

		httpClient := newTestHTTPClient()
		defer httpClient.CloseIdleConnections()
		resp, err := httpClient.Do(req)
		if err != nil {
			respStatusCh <- -1
			return
		}
		resp.Body.Close()
		respStatusCh <- resp.StatusCode
	}()

	require.Eventually(t, func() bool {
		return sess.IsUploadPipeReady()
	}, 2*time.Second, 5*time.Millisecond, "Upload pipe should be initialized before session expiration")

	sess.mu.Lock()
	sess.expiresAt = time.Now().Add(-1 * time.Second)
	sess.mu.Unlock()

	// Wait for session to expire and sweeper to sweep it
	assert.Eventually(t, func() bool {
		return srv.GetSession(sessID) == nil
	}, 2*time.Second, 10*time.Millisecond, "Session should expire and be swept")

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()

	// Upload writer should unblock with HTTP 500 error due to session expiration
	select {
	case status := <-respStatusCh:
		assert.Equal(t, http.StatusInternalServerError, status, "Blocked upload request should unblock with HTTP 500 InternalServerError on session expiration")
	case <-time.After(3 * time.Second):
		t.Fatal("Upload writer goroutine blocked indefinitely and leaked!")
	}
}

func TestSession_SetUploadPipes_ClosesPreviousUploadPipes(t *testing.T) {
	pr1, pw1 := io.Pipe()
	pr2, pw2 := io.Pipe()
	sess := &Session{ID: "test-set-upload-pipes"}

	sess.SetUploadPipes(pr1, pw1)
	assert.Equal(t, pr1, sess.UploadPipeR)
	assert.Equal(t, pw1, sess.UploadPipeW)

	sess.SetUploadPipes(pr2, pw2)
	assert.Equal(t, pr2, sess.UploadPipeR)
	assert.Equal(t, pw2, sess.UploadPipeW)

	_, err := pw1.Write([]byte("test"))
	require.Error(t, err)
}

func TestServer_SweepExpiredSessionsUnblocksUploadAndPullHandlers(t *testing.T) {
	srv := NewServerWithConfig(10*time.Hour, 0) // cleanup disabled, manual sweep
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()

	// Prepare a multipart request body using a pipe so it blocks on upload
	bodyPr, bodyPw := io.Pipe()
	t.Cleanup(func() { bodyPw.Close() })
	mw := multipart.NewWriter(bodyPw)

	uploadErrCh := make(chan error, 1)
	uploadRespCh := make(chan *http.Response, 1)

	go func() {
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, bodyPr)
		if err != nil {
			uploadErrCh <- err
			return
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			uploadErrCh <- err
			return
		}
		uploadRespCh <- resp
	}()

	// Write multipart header and field in a separate goroutine
	go func() {
		fw, err := mw.CreateFormFile("file", "large.bin")
		if err != nil {
			return
		}
		// Write some initial chunk
		_, _ = fw.Write([]byte("start of file..."))
		// Do not close mw or bodyPw so io.Copy blocks waiting for more data
	}()

	// Wait until handleUpload sets UploadPipeR on the session
	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil
	}, 2*time.Second, 10*time.Millisecond, "Upload pipe was not initialized")

	// Now start handlePull
	pullRespCh := make(chan *http.Response, 1)
	pullErrCh := make(chan error, 1)

	go func() {
		resp, err := http.Get(ts.URL + "/relay/pull?session=" + sess.ID)
		if err != nil {
			pullErrCh <- err
			return
		}
		pullRespCh <- resp
	}()

	time.Sleep(50 * time.Millisecond)

	initialGoroutines := runtime.NumGoroutine()

	// Expire the session manually and sweep
	sess.mu.Lock()
	sess.expiresAt = time.Now().Add(-1 * time.Second)
	sess.mu.Unlock()

	srv.SweepExpiredSessions()

	// Verify handleUpload receives error / terminates
	select {
	case resp := <-uploadRespCh:
		defer resp.Body.Close()
		assert.Equal(t, http.StatusInternalServerError, resp.StatusCode)
		body, _ := io.ReadAll(resp.Body)
		assert.Contains(t, string(body), "upload error")
	case err := <-uploadErrCh:
		t.Fatalf("upload request failed with transport error: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("handleUpload did not unblock and terminate upon session expiration")
	}

	// Verify handlePull terminates
	select {
	case resp := <-pullRespCh:
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		t.Logf("Pull response status: %d, body: %s", resp.StatusCode, string(body))
	case err := <-pullErrCh:
		t.Logf("Pull failed with transport error: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("handlePull did not unblock and terminate upon session expiration")
	}

	bodyPw.Close()

	// Verify goroutines terminated
	assert.Eventually(t, func() bool {
		return runtime.NumGoroutine() <= initialGoroutines
	}, 2*time.Second, 50*time.Millisecond, "Goroutines leaked after session expiration sweep")
}

func TestServer_UploadPipeMutexProtectionAndReassignment(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()
	pr1, pw1 := io.Pipe()

	sess.SetUploadPipes(pr1, pw1)
	assert.True(t, sess.IsUploadPipeReady())

	pr2, pw2 := io.Pipe()
	sess.mu.Lock()
	sess.closeUploadPipesIfMatchLocked(nil, nil, fmt.Errorf("replaced by test"))
	sess.UploadPipeR = pr2
	sess.UploadPipeW = pw2
	sess.mu.Unlock()

	buf := make([]byte, 10)
	_, err := pr1.Read(buf)
	assert.Error(t, err)

	assert.True(t, sess.IsUploadPipeReady())

	sess.CloseUploadPipes(fmt.Errorf("test cleanup"))

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()

	assert.False(t, sess.IsUploadPipeReady())
}

func TestServer_UploadPipeCleanupOnSessionExpiration_ManualContextCancel(t *testing.T) {
	srv := NewServerWithConfig(10*time.Minute, 1*time.Minute)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	sess := srv.createSession()

	bodyR, bodyW := io.Pipe()
	mw := multipart.NewWriter(bodyW)

	reqCtx, reqCancel := context.WithCancel(context.Background())
	defer reqCancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, fmt.Sprintf("%s/api/upload?s=%s", ts.URL, sess.ID), bodyR)
	require.NoError(t, err)
	req.Header.Set("Content-Type", mw.FormDataContentType())

	httpClient := newTestHTTPClient()
	uploadDone := make(chan struct{})
	go func() {
		defer close(uploadDone)
		defer httpClient.CloseIdleConnections()
		resp, errDo := httpClient.Do(req)
		if errDo == nil {
			resp.Body.Close()
		}
	}()

	go func() {
		pw, errCreate := mw.CreateFormFile("file", "test.txt")
		if errCreate == nil {
			buf := make([]byte, 64*1024)
			for {
				if _, werr := pw.Write(buf); werr != nil {
					break
				}
			}
		}
		mw.Close()
		bodyW.Close()
	}()

	require.Eventually(t, func() bool {
		return sess.IsUploadPipeReady()
	}, 2*time.Second, 10*time.Millisecond, "Upload pipe was not initialized on session")

	sess.mu.Lock()
	sess.expiresAt = time.Now().Add(-1 * time.Second)
	sess.mu.Unlock()

	srv.SweepExpiredSessions()

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()

	bodyW.CloseWithError(fmt.Errorf("test completed"))
	reqCancel()

	select {
	case <-uploadDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Upload client did not terminate after session expiration")
	}
}

func TestServer_SessionSweeperUnblocksUploads(t *testing.T) {
	srv := NewServerWithConfig(50*time.Millisecond, 10*time.Millisecond)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	sess := srv.createSession()

	uploadCtx, uploadCancel := context.WithCancel(context.Background())
	defer uploadCancel()

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)

	go func() {
		defer pw.Close()
		defer mw.Close()
		part, err := mw.CreateFormFile("file", "testfile.txt")
		if err != nil {
			return
		}
		part.Write([]byte("hello world long content that blocks when pipe fills"))
		bigBuf := make([]byte, 128*1024)
		part.Write(bigBuf)
	}()

	req, err := http.NewRequestWithContext(uploadCtx, http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, pr)
	require.NoError(t, err)
	req.Header.Set("Content-Type", mw.FormDataContentType())

	errChan := make(chan error, 1)
	go func() {
		resp, errDo := http.DefaultClient.Do(req)
		if errDo != nil {
			errChan <- errDo
			return
		}
		resp.Body.Close()
		errChan <- nil
	}()

	assert.Eventually(t, func() bool {
		return srv.GetSession(sess.ID) == nil
	}, 2*time.Second, 10*time.Millisecond, "Session should expire and be swept")

	select {
	case err := <-errChan:
		_ = err
	case <-time.After(2 * time.Second):
		t.Fatal("Upload request did not unblock on session sweep")
	}
}

func TestServer_ReallocatingUploadPipesRejectsPreviousActivePipe(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	sess := srv.createSession()

	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()

	pr1, pw1 := io.Pipe()
	mw1 := multipart.NewWriter(pw1)
	go func() {
		defer pw1.Close()
		defer mw1.Close()
		part, err := mw1.CreateFormFile("file", "first.txt")
		if err != nil {
			return
		}
		part.Write(make([]byte, 128*1024))
	}()
	go func() {
		<-ctx1.Done()
		pw1.CloseWithError(ctx1.Err())
	}()

	req1, _ := http.NewRequestWithContext(ctx1, http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, pr1)
	req1.Header.Set("Content-Type", mw1.FormDataContentType())

	upload1Done := make(chan struct{})
	go func() {
		resp, err := http.DefaultClient.Do(req1)
		if err == nil {
			resp.Body.Close()
		}
		close(upload1Done)
	}()

	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil
	}, 1*time.Second, 10*time.Millisecond)

	sess.mu.Lock()
	oldPipeR := sess.UploadPipeR
	sess.mu.Unlock()

	pr2, pw2 := io.Pipe()
	mw2 := multipart.NewWriter(pw2)
	go func() {
		defer pw2.Close()
		defer mw2.Close()
		part, err := mw2.CreateFormFile("file", "second.txt")
		if err != nil {
			return
		}
		part.Write([]byte("second file data"))
	}()

	req2, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, pr2)
	req2.Header.Set("Content-Type", mw2.FormDataContentType())

	upload2Done := make(chan int, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req2)
		if err == nil {
			resp.Body.Close()
			upload2Done <- resp.StatusCode
		}
	}()

	select {
	case status := <-upload2Done:
		assert.Equal(t, http.StatusConflict, status)
	case <-time.After(2 * time.Second):
		t.Fatal("Second upload request was not rejected")
	}

	sess.mu.Lock()
	assert.Equal(t, oldPipeR, sess.UploadPipeR)
	sess.mu.Unlock()
	cancel1()
	select {
	case <-upload1Done:
	case <-time.After(2 * time.Second):
		t.Fatal("First upload request did not terminate after cancellation")
	}
}

func TestServer_UploadClientDisconnect_ClosesUploadPipe(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()

	bodyPr, bodyPw := io.Pipe()
	writer := multipart.NewWriter(bodyPw)

	go func() {
		part, err := writer.CreateFormFile("file", "test.bin")
		if err == nil {
			buf := make([]byte, 1024)
			for {
				if _, writeErr := part.Write(buf); writeErr != nil {
					break
				}
			}
		}
		_ = writer.Close()
		_ = bodyPw.Close()
	}()

	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, bodyPr)
	require.NoError(t, err)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Close = true

	httpClient := newTestHTTPClient()
	defer httpClient.CloseIdleConnections()

	uploadErrCh := make(chan error, 1)
	go func() {
		resp, errDo := httpClient.Do(req)
		if errDo == nil {
			resp.Body.Close()
		}
		uploadErrCh <- errDo
	}()

	require.Eventually(t, func() bool {
		return sess.IsUploadPipeReady()
	}, 2*time.Second, 10*time.Millisecond)

	cancel()
	_ = bodyPr.CloseWithError(context.Canceled)
	ts.CloseClientConnections()

	select {
	case <-uploadErrCh:
	case <-time.After(2 * time.Second):
		t.Fatal("Upload did not terminate within 2 seconds of client disconnect")
	}

	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR == nil && sess.UploadPipeW == nil
	}, 2*time.Second, 10*time.Millisecond)
}

func TestServer_PullReceiverDisconnect_ClosesUploadPipe(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()

	pr, pw := io.Pipe()
	sess.SetUploadPipes(pr, pw)

	pullCtx, pullCancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(pullCtx, http.MethodGet, ts.URL+"/relay/pull?session="+sess.ID, nil)
	require.NoError(t, err)
	req.Close = true

	httpClient := newTestHTTPClient()
	defer httpClient.CloseIdleConnections()

	pullErrCh := make(chan error, 1)
	go func() {
		resp, errDo := httpClient.Do(req)
		if errDo == nil {
			_, _ = io.ReadAll(resp.Body)
			resp.Body.Close()
		}
		pullErrCh <- errDo
	}()

	time.Sleep(50 * time.Millisecond)

	start := time.Now()
	pullCancel()

	select {
	case <-pullErrCh:
		elapsed := time.Since(start)
		assert.Less(t, elapsed, 2*time.Second, "Pull did not terminate within 2 seconds")
	case <-time.After(2 * time.Second):
		t.Fatal("Pull timed out on receiver disconnect")
	}

	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR == nil && sess.UploadPipeW == nil
	}, 2*time.Second, 10*time.Millisecond)
}

func TestServer_SweepExpiredSessions_UnblocksUploadAndPullGoroutines(t *testing.T) {
	srv := NewServerWithConfig(50*time.Millisecond, 10*time.Millisecond)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()
	sessID := sess.ID

	bodyPr, bodyPw := io.Pipe()
	writer := multipart.NewWriter(bodyPw)

	uploadCtx, uploadCancel := context.WithCancel(context.Background())
	defer uploadCancel()

	go func() {
		defer bodyPw.Close()
		defer writer.Close()
		part, err := writer.CreateFormFile("file", "infinite.dat")
		if err != nil {
			return
		}
		buf := make([]byte, 1024)
		for {
			if _, writeErr := part.Write(buf); writeErr != nil {
				return
			}
		}
	}()

	reqUpload, err := http.NewRequestWithContext(uploadCtx, http.MethodPost, ts.URL+"/api/upload?s="+sessID, bodyPr)
	require.NoError(t, err)
	reqUpload.Header.Set("Content-Type", writer.FormDataContentType())
	reqUpload.Close = true

	httpClientUpload := newTestHTTPClient()
	defer httpClientUpload.CloseIdleConnections()

	uploadErrCh := make(chan error, 1)
	go func() {
		resp, errDo := httpClientUpload.Do(reqUpload)
		if errDo == nil {
			resp.Body.Close()
		}
		uploadErrCh <- errDo
	}()

	require.Eventually(t, func() bool {
		return sess.IsUploadPipeReady()
	}, 2*time.Second, 10*time.Millisecond)

	pullCtx, pullCancel := context.WithCancel(context.Background())
	defer pullCancel()

	reqPull, err := http.NewRequestWithContext(pullCtx, http.MethodGet, ts.URL+"/relay/pull?session="+sessID, nil)
	require.NoError(t, err)
	reqPull.Close = true

	httpClientPull := newTestHTTPClient()
	defer httpClientPull.CloseIdleConnections()

	pullErrCh := make(chan error, 1)
	go func() {
		resp, errDo := httpClientPull.Do(reqPull)
		if errDo == nil {
			_, _ = io.ReadAll(resp.Body)
			resp.Body.Close()
		}
		pullErrCh <- errDo
	}()

	assert.Eventually(t, func() bool {
		return srv.GetSession(sessID) == nil
	}, 2*time.Second, 10*time.Millisecond, "Session did not expire")

	// Cancel client contexts so client test transport unblocks
	uploadCancel()
	pullCancel()
	_ = bodyPr.CloseWithError(context.Canceled)

	select {
	case <-uploadErrCh:
	case <-time.After(2 * time.Second):
		t.Fatal("Upload goroutine blocked on session expiration")
	}

	select {
	case <-pullErrCh:
	case <-time.After(2 * time.Second):
		t.Fatal("Pull goroutine blocked on session expiration")
	}
}

func TestServer_ReassignUploadPipesKeepsPreviousPipe(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()

	pr1, pw1 := io.Pipe()
	sess.mu.Lock()
	sess.UploadPipeR = pr1
	sess.UploadPipeW = pw1
	sess.mu.Unlock()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	reqR, reqW := io.Pipe()
	mw := multipart.NewWriter(reqW)
	go func() {
		defer reqW.Close()
		defer mw.Close()
		part, _ := mw.CreateFormFile("file", "second.bin")
		part.Write([]byte("hello"))
	}()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, reqR)
	require.NoError(t, err)
	req.Header.Set("Content-Type", mw.FormDataContentType())

	client := newTestHTTPClient()
	defer client.CloseIdleConnections()
	defer http.DefaultClient.CloseIdleConnections()
	resp, err := client.Do(req)
	require.NoError(t, err)
	resp.Body.Close()

	assert.Equal(t, http.StatusConflict, resp.StatusCode)
	sess.mu.Lock()
	assert.Equal(t, pr1, sess.UploadPipeR, "Previous UploadPipeR should remain authoritative")
	assert.Equal(t, pw1, sess.UploadPipeW, "Previous UploadPipeW should remain authoritative")
	sess.mu.Unlock()
	pw1.Close()
	pr1.Close()
}

func TestServer_HandleUploadRejectsActiveUploadPipes(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	sess := srv.createSession()

	// Start first upload request
	bodyPr1, bodyPw1 := io.Pipe()
	t.Cleanup(func() { bodyPw1.Close() })
	mw1 := multipart.NewWriter(bodyPw1)

	respCh1 := make(chan *http.Response, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, bodyPr1)
		req.Header.Set("Content-Type", mw1.FormDataContentType())
		resp, _ := http.DefaultClient.Do(req)
		respCh1 <- resp
	}()

	go func() {
		fw, _ := mw1.CreateFormFile("file", "first.bin")
		_, _ = fw.Write([]byte("first file chunk"))
	}()

	// Wait until first upload pipe is ready
	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil
	}, 2*time.Second, 10*time.Millisecond)

	// Start a second upload request while the first is active.
	respCh2 := make(chan *http.Response, 1)
	go func() {
		var body2 bytes.Buffer
		mw2 := multipart.NewWriter(&body2)
		fw2, err := mw2.CreateFormFile("file", "second.bin")
		if err != nil {
			return
		}
		_, _ = fw2.Write([]byte("second file content"))
		mw2.Close()

		req2, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sess.ID, &body2)
		if err != nil {
			return
		}
		req2.Header.Set("Content-Type", mw2.FormDataContentType())

		resp2, err := http.DefaultClient.Do(req2)
		if err == nil {
			respCh2 <- resp2
		}
	}()

	// The second request is rejected, so the first request remains authoritative.
	select {
	case resp2 := <-respCh2:
		require.NotNil(t, resp2)
		defer resp2.Body.Close()
		assert.Equal(t, http.StatusConflict, resp2.StatusCode)
	case <-time.After(2 * time.Second):
		t.Fatal("second upload handler did not reject the active upload")
	}

	sess.mu.Lock()
	assert.NotNil(t, sess.UploadPipeR)
	assert.NotNil(t, sess.UploadPipeW)
	sess.mu.Unlock()
	bodyPw1.CloseWithError(context.Canceled)

	select {
	case resp1 := <-respCh1:
		if resp1 != nil {
			defer resp1.Body.Close()
			assert.NotEqual(t, http.StatusOK, resp1.StatusCode)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("first upload handler did not terminate after cancellation")
	}
}

func TestSession_UploadRequestKeepsFilenameAndPipeIdentity(t *testing.T) {
	sess := &Session{UploadReq: make(chan *uploadRequest, 1)}
	firstR, firstW := io.Pipe()
	first := &uploadRequest{filename: "first.bin", reader: firstR, writer: firstW}

	sess.mu.Lock()
	sess.UploadPipeR = firstR
	sess.UploadPipeW = firstW
	sess.activeUpload = first
	require.True(t, sess.notifyUploadLocked(first))
	sess.mu.Unlock()

	queued := <-sess.UploadReq
	assert.Same(t, first, queued)
	assert.Equal(t, "first.bin", queued.filename)
	assert.Same(t, firstR, queued.reader)
	assert.Same(t, firstW, queued.writer)

	// A queued notification must not outlive its pipe pair. Otherwise a later
	// upload could be announced with the old filename while /relay/pull reads
	// the new upload's bytes.
	sess.mu.Lock()
	sess.activeUpload = first
	require.True(t, sess.notifyUploadLocked(first))
	sess.mu.Unlock()
	sess.CloseUploadPipes(fmt.Errorf("first upload cancelled"))

	select {
	case stale := <-sess.UploadReq:
		t.Fatalf("stale upload notification remained queued: %#v", stale)
	default:
	}
	assert.Nil(t, sess.activeUpload)
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)

	secondR, secondW := io.Pipe()
	second := &uploadRequest{filename: "second.bin", reader: secondR, writer: secondW}
	sess.mu.Lock()
	sess.UploadPipeR = secondR
	sess.UploadPipeW = secondW
	sess.activeUpload = second
	require.True(t, sess.notifyUploadLocked(second))
	sess.mu.Unlock()

	assert.Same(t, second, <-sess.UploadReq)
	sess.CloseUploadPipes(fmt.Errorf("test cleanup"))
}

func TestServer_AuthenticatedDataTransferRefreshesSessionExpiry(t *testing.T) {
	srv := NewServerWithConfig(40*time.Millisecond, 5*time.Millisecond)
	defer srv.Stop()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()
	sess.mu.Lock()
	sess.SenderToken = "test-sender-token"
	sess.mu.Unlock()
	dataR, dataW := io.Pipe()
	sess.SetPipes(dataR, dataW)
	bodyR, bodyW := io.Pipe()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/relay/data?session="+sess.ID, bodyR)
	require.NoError(t, err)
	req.Header.Set("X-Relay-Sender-Token", sess.SenderToken)
	respCh := make(chan *http.Response, 1)
	errCh := make(chan error, 1)
	initialLastUsed := sess.lastUsed.Load()
	go func() {
		resp, doErr := ts.Client().Do(req)
		if doErr != nil {
			errCh <- doErr
			return
		}
		respCh <- resp
	}()

	require.Eventually(t, func() bool {
		return sess.lastUsed.Load() > initialLastUsed
	}, time.Second, time.Millisecond, "authenticated data handler did not start")

	// The lease heartbeat must keep an authenticated but temporarily idle
	// transfer alive past the 40ms session TTL.
	time.Sleep(100 * time.Millisecond)
	assert.NotNil(t, srv.GetSession(sess.ID), "active authenticated transfer should renew its session")

	require.NoError(t, bodyW.Close())
	select {
	case err := <-errCh:
		require.NoError(t, err)
	case resp := <-respCh:
		resp.Body.Close()
		assert.Equal(t, http.StatusOK, resp.StatusCode)
	case <-time.After(2 * time.Second):
		t.Fatal("authenticated data handler did not finish after request EOF")
	}
	dataR.Close()
}

func TestServer_GoroutineLeakPrevention(t *testing.T) {
	srv := NewServerWithConfig(50*time.Millisecond, 10*time.Millisecond)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	initialGoroutines := runtime.NumGoroutine()

	// Spawn 10 concurrent long-polling requests across 10 sessions
	numSessions := 10
	var wg sync.WaitGroup
	wg.Add(numSessions)

	for i := 0; i < numSessions; i++ {
		sess := srv.createSession()
		go func(id string) {
			defer wg.Done()
			client := newTestHTTPClient()
			defer client.CloseIdleConnections()
			resp, err := client.Get(ts.URL + "/relay/poll?session=" + id)
			if err == nil {
				resp.Body.Close()
			}
		}(sess.ID)
	}

	// Wait for all poll goroutines to complete after session expiration
	wg.Wait()

	// Ensure all sessions are purged
	assert.Eventually(t, func() bool {
		srv.mu.Lock()
		defer srv.mu.Unlock()
		return len(srv.sessions) == 0
	}, 2*time.Second, 10*time.Millisecond)

	// Verify goroutine count returns to baseline
	assert.Eventually(t, func() bool {
		return runtime.NumGoroutine() <= initialGoroutines+2
	}, 2*time.Second, 10*time.Millisecond, "Goroutine count did not return to baseline")
}

func TestServer_UploadAndPullPipeCleanupOnSessionExpiration(t *testing.T) {
	srv := NewServerWithConfig(10*time.Second, 20*time.Millisecond)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	httpClient := newTestHTTPClient()
	defer httpClient.CloseIdleConnections()

	sess := srv.createSession()
	sessID := sess.ID

	// Create a pipe for streaming multipart body in background upload
	pr, pw := io.Pipe()
	defer pw.Close()
	mw := multipart.NewWriter(pw)

	uploadErrCh := make(chan error, 1)
	go func() {
		defer pr.Close()
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?s="+sessID, pr)
		if err != nil {
			uploadErrCh <- err
			return
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())
		resp, err := httpClient.Do(req)
		if err != nil {
			uploadErrCh <- err
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			uploadErrCh <- fmt.Errorf("upload failed with status %d", resp.StatusCode)
			return
		}
		uploadErrCh <- nil
	}()

	// Write multipart header and start streaming file bytes
	go func() {
		part, err := mw.CreateFormFile("file", "test_upload.bin")
		if err != nil {
			pw.CloseWithError(err)
			return
		}
		buf := make([]byte, 1024)
		for {
			_, err := part.Write(buf)
			if err != nil {
				pw.CloseWithError(err)
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()

	// Wait for upload pipes to be set on the session
	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil && sess.UploadPipeW != nil
	}, 2*time.Second, 10*time.Millisecond, "Upload pipes were not set")

	// Start a pull request in background
	pullErrCh := make(chan error, 1)
	go func() {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/relay/pull?session="+sessID, nil)
		if err != nil {
			pullErrCh <- err
			return
		}
		resp, err := httpClient.Do(req)
		if err != nil {
			pullErrCh <- err
			return
		}
		defer resp.Body.Close()
		_, err = io.ReadAll(resp.Body)
		pullErrCh <- err
	}()

	// Expire session shortly after pull starts so background sweeper tears down active upload/pull pipes
	sess.mu.Lock()
	sess.expiresAt = time.Now().Add(50 * time.Millisecond)
	sess.mu.Unlock()

	// Wait for session to expire via background sweeper
	require.Eventually(t, func() bool {
		return srv.GetSession(sessID) == nil
	}, 3*time.Second, 10*time.Millisecond, "Session did not expire")

	// Verify session pipe handles were closed and reset to nil
	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()

	// Verify both upload and pull goroutines unblocked and exited promptly
	select {
	case err := <-uploadErrCh:
		require.Error(t, err, "Upload goroutine should fail on session expiration")
	case <-time.After(2 * time.Second):
		t.Fatal("Upload goroutine blocked indefinitely after session expiration")
	}

	select {
	case <-pullErrCh:
		// Pull goroutine completed/unblocked on pipe close
	case <-time.After(2 * time.Second):
		t.Fatal("Pull goroutine blocked indefinitely after session expiration")
	}
}

func TestServer_PullOnExpiredSession(t *testing.T) {
	srv := NewServerWithConfig(10*time.Millisecond, 5*time.Millisecond)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()
	sessID := sess.ID

	// Wait for session to be swept
	require.Eventually(t, func() bool {
		return srv.GetSession(sessID) == nil
	}, 2*time.Second, 10*time.Millisecond)

	// Attempt pull request on expired session
	resp, err := http.Get(ts.URL + "/relay/pull?session=" + sessID)
	require.NoError(t, err)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestServer_UploadPipeCleanupWhenNil(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()
	// Call ClosePipes when UploadPipes and DataPipes are nil
	assert.NotPanics(t, func() {
		sess.ClosePipes(fmt.Errorf("session expired"))
	})

	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	assert.Nil(t, sess.DataPipeR)
	assert.Nil(t, sess.DataPipeW)
}

func TestSanitizeFilename(t *testing.T) {
	testCases := []struct {
		input    string
		expected string
	}{
		{"../../evil.sh", "evil.sh"},
		{"..\\..\\evil.bat", "evil.bat"},
		{"/etc/passwd", "passwd"},
		{"nested/dir/sub/data.dat", "data.dat"},
		{"nested\\dir\\sub\\data.dat", "data.dat"},
		{"....", "upload.bin"},
		{"././.", "upload.bin"},
		{"\\\\", "upload.bin"},
		{"", "upload.bin"},
		{"\x00", "upload.bin"},
		{"evil\x00.sh", "evil.sh"},
		{"valid_file.txt", "valid_file.txt"},
	}

	for _, tc := range testCases {
		t.Run(tc.input, func(t *testing.T) {
			result := SanitizeFilename(tc.input)
			assert.Equal(t, tc.expected, result)
		})
	}
}

func TestServer_HandleUploadFilenameSanitization(t *testing.T) {
	relayServer := NewServer()
	defer relayServer.Stop()

	ts := httptest.NewServer(relayServer)
	defer ts.Close()

	client := NewClient(ts.URL)
	testCtx, testCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer testCancel()

	sessID, err := client.Register(testCtx)
	require.NoError(t, err)

	testCases := []struct {
		inputFilename    string
		expectedFilename string
	}{
		{"../../evil.sh", "evil.sh"},
		{"..\\..\\evil.bat", "evil.bat"},
		{"/etc/passwd", "passwd"},
		{"....", "upload.bin"},
		{"", "upload.bin"},
	}

	httpClient := newTestHTTPClient()
	defer httpClient.CloseIdleConnections()

	for _, tc := range testCases {
		t.Run(tc.inputFilename, func(t *testing.T) {
			bodyBuf := new(bytes.Buffer)
			mw := multipart.NewWriter(bodyBuf)
			part, errPart := mw.CreateFormFile("file", tc.inputFilename)
			require.NoError(t, errPart)
			_, errWrite := part.Write([]byte("dummy content"))
			require.NoError(t, errWrite)
			require.NoError(t, mw.Close())

			req, errReq := http.NewRequestWithContext(testCtx, http.MethodPost, ts.URL+"/api/upload?s="+sessID, bodyBuf)
			require.NoError(t, errReq)
			req.Header.Set("Content-Type", mw.FormDataContentType())

			type uploadResult struct {
				resp *http.Response
				err  error
			}
			uploadCh := make(chan uploadResult, 1)

			go func() {
				resp, errDo := httpClient.Do(req)
				uploadCh <- uploadResult{resp: resp, err: errDo}
			}()

			// Verify that long-polling gets the sanitized filename
			cmd, errPoll := client.Poll(testCtx)
			require.NoError(t, errPoll)
			assert.Equal(t, "upload", cmd.Action)
			assert.Equal(t, tc.expectedFilename, cmd.Filename)

			// Pull data to unblock upload streaming
			rc, errDl := client.DownloadData()
			require.NoError(t, errDl)
			downloaded, errCopy := io.ReadAll(rc)
			rc.Close()
			require.NoError(t, errCopy)
			assert.Equal(t, "dummy content", string(downloaded))

			select {
			case res := <-uploadCh:
				require.NoError(t, res.err)
				defer res.resp.Body.Close()
				assert.Equal(t, http.StatusOK, res.resp.StatusCode)

				var respBody map[string]interface{}
				errJSON := json.NewDecoder(res.resp.Body).Decode(&respBody)
				require.NoError(t, errJSON)
				assert.Equal(t, "ok", respBody["status"])
				assert.Equal(t, tc.expectedFilename, respBody["filename"])
			case <-time.After(3 * time.Second):
				t.Fatal("upload request timed out waiting for response")
			}
		})
	}
}

func TestServer_UploadPipeCleanupOnContextCancellation(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	sess := srv.createSession()

	bodyR, bodyW := io.Pipe()
	mw := multipart.NewWriter(bodyW)

	reqCtx, reqCancel := context.WithCancel(context.Background())
	defer reqCancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, fmt.Sprintf("%s/api/upload?s=%s", ts.URL, sess.ID), bodyR)
	require.NoError(t, err)
	req.Header.Set("Content-Type", mw.FormDataContentType())

	client := newTestHTTPClient()
	defer client.CloseIdleConnections()

	uploadDone := make(chan struct{})
	go func() {
		defer close(uploadDone)
		resp, errDo := client.Do(req)
		if errDo == nil {
			resp.Body.Close()
		}
	}()

	go func() {
		pw, errCreate := mw.CreateFormFile("file", "test.txt")
		if errCreate == nil {
			buf := make([]byte, 64*1024)
			for {
				if _, werr := pw.Write(buf); werr != nil {
					break
				}
			}
		}
		mw.Close()
		bodyW.Close()
	}()

	var pr *io.PipeReader
	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		pr = sess.UploadPipeR
		return pr != nil
	}, 2*time.Second, 10*time.Millisecond, "Upload pipe was not initialized on session")

	// Simulate pull reader draining UploadPipeR so handleUpload reads client disconnect
	go func(r *io.PipeReader) {
		io.Copy(io.Discard, r)
	}(pr)

	reqCancel()
	bodyW.CloseWithError(context.Canceled)

	select {
	case <-uploadDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Upload handler did not terminate upon context cancellation")
	}

	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR == nil && sess.UploadPipeW == nil
	}, 2*time.Second, 10*time.Millisecond, "Upload pipes were not cleared upon context cancellation")
}

func TestServer_UploadContextCancellationClosesPipes(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()

	uploadCtx, uploadCancel := context.WithCancel(context.Background())

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	go func() {
		defer pw.Close()
		defer mw.Close()
		part, err := mw.CreateFormFile("file", "cancel.txt")
		if err != nil {
			return
		}
		buf := make([]byte, 32*1024)
		for {
			select {
			case <-uploadCtx.Done():
				return
			default:
				_, err := part.Write(buf)
				if err != nil {
					return
				}
			}
		}
	}()

	req := httptest.NewRequest(http.MethodPost, "/api/upload?s="+sess.ID, pr)
	req = req.WithContext(uploadCtx)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rr := httptest.NewRecorder()

	uploadDone := make(chan struct{})
	go func() {
		srv.ServeHTTP(rr, req)
		close(uploadDone)
	}()

	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil
	}, 1*time.Second, 10*time.Millisecond)

	sess.mu.Lock()
	activePipeR := sess.UploadPipeR
	sess.mu.Unlock()

	uploadCancel()

	select {
	case <-uploadDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Upload handler did not exit after context cancellation")
	}

	buf := make([]byte, 10)
	_, readErr := activePipeR.Read(buf)
	require.Error(t, readErr)
}

func TestServer_PullContextCancellationClosesPipes(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()

	uploadCtx, uploadCancel := context.WithCancel(context.Background())
	defer uploadCancel()

	prUpload, pwUpload := io.Pipe()
	mw := multipart.NewWriter(pwUpload)
	go func() {
		defer pwUpload.Close()
		defer mw.Close()
		part, err := mw.CreateFormFile("file", "pullcancel.txt")
		if err != nil {
			return
		}
		buf := make([]byte, 32*1024)
		for {
			select {
			case <-uploadCtx.Done():
				return
			default:
				_, err := part.Write(buf)
				if err != nil {
					return
				}
			}
		}
	}()

	reqUpload := httptest.NewRequest(http.MethodPost, "/api/upload?s="+sess.ID, prUpload)
	reqUpload = reqUpload.WithContext(uploadCtx)
	reqUpload.Header.Set("Content-Type", mw.FormDataContentType())
	rrUpload := httptest.NewRecorder()

	uploadDone := make(chan struct{})
	go func() {
		srv.ServeHTTP(rrUpload, reqUpload)
		close(uploadDone)
	}()

	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil
	}, 1*time.Second, 10*time.Millisecond)

	pullCtx, pullCancel := context.WithCancel(context.Background())
	reqPull := httptest.NewRequest(http.MethodGet, "/relay/pull?session="+sess.ID, nil)
	reqPull = reqPull.WithContext(pullCtx)
	rrPull := httptest.NewRecorder()

	pullDone := make(chan struct{})
	go func() {
		srv.ServeHTTP(rrPull, reqPull)
		close(pullDone)
	}()

	time.Sleep(50 * time.Millisecond)

	pullCancel()

	select {
	case <-pullDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Pull handler did not exit on context cancellation")
	}

	uploadCancel()

	select {
	case <-uploadDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Upload handler did not exit after pull context cancellation")
	}
}

func TestHandleUpload_ClientDisconnect(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()

	pr, pw := io.Pipe()
	defer pr.Close()
	reqCtx, reqCancel := context.WithCancel(context.Background())

	req := httptest.NewRequest(http.MethodPost, "/api/upload?s="+sess.ID, pr).WithContext(reqCtx)
	writer := multipart.NewWriter(pw)
	req.Header.Set("Content-Type", writer.FormDataContentType())

	rr := httptest.NewRecorder()

	done := make(chan struct{})
	go func() {
		srv.ServeHTTP(rr, req)
		close(done)
	}()

	// Write part header into pipe
	go func() {
		part, err := writer.CreateFormFile("file", "test.bin")
		if err == nil {
			part.Write([]byte("chunk1"))
		}
		writer.Close()
	}()

	// Wait briefly for handleUpload to process part header and set pipes
	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil
	}, 1*time.Second, 10*time.Millisecond)

	// Cancel client context
	reqCancel()

	// handleUpload should unblock and exit
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("handleUpload did not unblock on client context cancellation")
	}

	assert.Equal(t, http.StatusInternalServerError, rr.Code)
}

func TestHandleUpload_SessionExpirationMidTransfer(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()

	pr, pw := io.Pipe()
	defer pr.Close()
	req := httptest.NewRequest(http.MethodPost, "/api/upload?s="+sess.ID, pr)
	writer := multipart.NewWriter(pw)
	req.Header.Set("Content-Type", writer.FormDataContentType())

	rr := httptest.NewRecorder()

	done := make(chan struct{})
	go func() {
		srv.ServeHTTP(rr, req)
		close(done)
	}()

	// Write part header into pipe
	go func() {
		part, err := writer.CreateFormFile("file", "test.bin")
		if err == nil {
			part.Write([]byte("chunk1"))
		}
		writer.Close()
	}()

	// Wait for handleUpload to process part header and set pipes
	assert.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil
	}, 1*time.Second, 10*time.Millisecond)

	// Expire session manually and run SweepExpiredSessions
	sess.mu.Lock()
	sess.expiresAt = time.Now().Add(-1 * time.Second)
	sess.mu.Unlock()

	srv.SweepExpiredSessions()

	// handleUpload should unblock and return HTTP error response
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("handleUpload did not unblock on session expiration")
	}

	assert.Equal(t, http.StatusInternalServerError, rr.Code)
}

func TestHandlePull_ClientDisconnect(t *testing.T) {
	srv := NewServer()
	defer srv.Stop()

	sess := srv.createSession()

	upr, upw := io.Pipe()
	sess.mu.Lock()
	sess.UploadPipeR = upr
	sess.UploadPipeW = upw
	sess.mu.Unlock()

	reqCtx, reqCancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodGet, "/relay/pull?session="+sess.ID, nil).WithContext(reqCtx)
	rr := httptest.NewRecorder()

	done := make(chan struct{})
	go func() {
		srv.ServeHTTP(rr, req)
		close(done)
	}()

	time.Sleep(20 * time.Millisecond)

	// Cancel pull client context
	reqCancel()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("handlePull did not unblock on client context cancellation")
	}

	// Writer upw should see error on write
	_, err := upw.Write([]byte("data"))
	assert.Error(t, err)
}
