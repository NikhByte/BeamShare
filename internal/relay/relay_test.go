package relay

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRelayServerAndClient(t *testing.T) {
	relaySrv := NewServer()
	ts := httptest.NewServer(relaySrv)
	defer ts.Close()

	offerSDP := "v=0\r\no=- 1000 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
	candidates := []map[string]interface{}{
		{"candidate": "candidate:1 1 UDP 2013266431 127.0.0.1 50000 typ host"},
	}
	meta := map[string]interface{}{
		"name": "testfile.txt",
		"size": float64(1024),
	}

	createIsolatedSession := func(t *testing.T) (*Client, string) {
		client := NewClient(ts.URL)
		sessID, err := client.Register(context.Background())
		require.NoError(t, err)
		err = client.PushState(context.Background(), offerSDP, candidates, meta, nil)
		require.NoError(t, err)
		return client, sessID
	}

	// 1. Session registration
	_, sessionID := createIsolatedSession(t)
	assert.NotEmpty(t, sessionID)

	// Query receiver endpoints
	t.Run("Receiver GET /api/meta", func(t *testing.T) {
		_, subSessID := createIsolatedSession(t)
		resp, err := http.Get(ts.URL + "/api/meta?s=" + subSessID)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		var resMeta map[string]interface{}
		err = json.NewDecoder(resp.Body).Decode(&resMeta)
		require.NoError(t, err)
		assert.Equal(t, "testfile.txt", resMeta["name"])
	})

	t.Run("Receiver GET /api/signal/offer", func(t *testing.T) {
		_, subSessID := createIsolatedSession(t)
		resp, err := http.Get(ts.URL + "/api/signal/offer?s=" + subSessID)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		var resOffer map[string]string
		err = json.NewDecoder(resp.Body).Decode(&resOffer)
		require.NoError(t, err)
		assert.Equal(t, offerSDP, resOffer["sdp"])
	})

	t.Run("Receiver GET /api/signal/candidates", func(t *testing.T) {
		_, subSessID := createIsolatedSession(t)
		resp, err := http.Get(ts.URL + "/api/signal/candidates?s=" + subSessID)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		var resCands []map[string]interface{}
		err = json.NewDecoder(resp.Body).Decode(&resCands)
		require.NoError(t, err)
		assert.Len(t, resCands, 1)
	})

	// 3. Long-polling Mechanics
	t.Run("Poll Answer Action", func(t *testing.T) {
		subClient, subSessID := createIsolatedSession(t)
		pollCh := make(chan *PollCommand, 1)
		errCh := make(chan error, 1)

		go func() {
			cmd, err := subClient.Poll(context.Background())
			if err != nil {
				errCh <- err
			} else {
				pollCh <- cmd
			}
		}()

		time.Sleep(50 * time.Millisecond) // Ensure poll is active

		// Receiver posts answer
		answerSDP := "{\"type\":\"answer\",\"sdp\":\"v=0\\r\\n\"}"
		resp, err := http.Post(ts.URL+"/api/signal/answer?s="+subSessID, "application/json", bytes.NewReader([]byte(answerSDP)))
		require.NoError(t, err)
		resp.Body.Close()

		select {
		case cmd := <-pollCh:
			assert.Equal(t, "answer", cmd.Action)
			assert.Equal(t, answerSDP, cmd.Answer)
		case err := <-errCh:
			t.Fatalf("poll failed: %v", err)
		case <-time.After(2 * time.Second):
			t.Fatal("poll timed out waiting for answer")
		}
	})

	t.Run("Poll Context Cancellation", func(t *testing.T) {
		_, subSessID := createIsolatedSession(t)
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/relay/poll?session="+subSessID, nil)
		require.NoError(t, err)

		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			resp.Body.Close()
		}
		// Context cancellation should terminate the poll request without erroring or hanging server
	})

	t.Run("Poll Download Action", func(t *testing.T) {
		subClient, subSessID := createIsolatedSession(t)
		pollCh := make(chan *PollCommand, 1)
		errCh := make(chan error, 1)

		go func() {
			cmd, err := subClient.Poll(context.Background())
			if err != nil {
				errCh <- err
			} else {
				pollCh <- cmd
			}
		}()

		time.Sleep(50 * time.Millisecond)

		// Receiver requests download with a context that cancels after getting the response header
		ctx, cancel := context.WithCancel(context.Background())
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/download?s="+subSessID, nil)
		require.NoError(t, err)

		go func() {
			resp, err := http.DefaultClient.Do(req)
			if err == nil {
				resp.Body.Close()
			}
		}()

		select {
		case cmd := <-pollCh:
			assert.Equal(t, "download", cmd.Action)
			cancel() // cancel download request to unblock handler
		case err := <-errCh:
			t.Fatalf("poll failed: %v", err)
			cancel()
		case <-time.After(2 * time.Second):
			cancel()
			t.Fatal("poll timed out waiting for download")
		}
	})
}

func TestEncryptedRelayDataStreaming(t *testing.T) {
	relaySrv := NewServer()
	ts := httptest.NewServer(relaySrv)
	defer ts.Close()

	// Generate temp file with 150KB random payload (spanning multiple 64KB frames)
	payloadSize := 150 * 1024
	testData := make([]byte, payloadSize)
	_, err := io.ReadFull(rand.Reader, testData)
	require.NoError(t, err)

	tempDir := t.TempDir()
	filePath := filepath.Join(tempDir, "stream_test.dat")
	err = os.WriteFile(filePath, testData, 0644)
	require.NoError(t, err)

	client := NewClient(ts.URL)
	key := make([]byte, 32)
	_, err = io.ReadFull(rand.Reader, key)
	require.NoError(t, err)
	client.Key = key

	sessionID, err := client.Register(context.Background())
	require.NoError(t, err)

	err = client.PushState(context.Background(), "offer", nil, map[string]interface{}{"name": "stream_test.dat", "size": float64(payloadSize)}, nil)
	require.NoError(t, err)

	// Channel for downloaded bytes
	receivedCh := make(chan []byte, 1)
	errCh := make(chan error, 1)

	// Receiver initiates download
	go func() {
		resp, err := http.Get(ts.URL + "/api/download?s=" + sessionID)
		if err != nil {
			errCh <- err
			return
		}
		defer resp.Body.Close()

		decReader, err := NewDecryptingReader(resp.Body, key)
		if err != nil {
			errCh <- err
			return
		}

		downloaded, err := io.ReadAll(decReader)
		if err != nil {
			errCh <- err
			return
		}
		receivedCh <- downloaded
	}()

	// Wait for download request signal on poll
	cmd, err := client.Poll(context.Background())
	require.NoError(t, err)
	assert.Equal(t, "download", cmd.Action)

	// Sender uploads encrypted data
	err = client.UploadData(context.Background(), filePath)
	require.NoError(t, err)

	select {
	case downloaded := <-receivedCh:
		assert.Equal(t, testData, downloaded)
	case err := <-errCh:
		t.Fatalf("decrypted stream read failed: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("encrypted data transfer timed out")
	}
}

func TestEncryptedRelayResumeUsesPlaintextOffsetWithoutTruncatingFrames(t *testing.T) {
	relaySrv := NewServer()
	ts := httptest.NewServer(relaySrv)
	defer ts.Close()
	defer relaySrv.Stop()

	testData := make([]byte, 150*1024)
	_, err := io.ReadFull(rand.Reader, testData)
	require.NoError(t, err)
	filePath := filepath.Join(t.TempDir(), "resume.dat")
	require.NoError(t, os.WriteFile(filePath, testData, 0600))

	key := make([]byte, 32)
	_, err = io.ReadFull(rand.Reader, key)
	require.NoError(t, err)

	for _, offset := range []int{64*1024 - 1, 64 * 1024, 64*1024 + 1} {
		t.Run(fmt.Sprintf("offset_%d", offset), func(t *testing.T) {
			client := NewClient(ts.URL)
			client.Key = key
			sessionID, err := client.Register(context.Background())
			require.NoError(t, err)
			require.NoError(t, client.PushState(context.Background(), "offer", nil, map[string]interface{}{
				"name":            "resume.dat",
				"size":            float64(len(testData)),
				"relay_encrypted": true,
			}, nil))

			receivedCh := make(chan []byte, 1)
			errCh := make(chan error, 1)
			go func() {
				req, reqErr := http.NewRequest(http.MethodGet, ts.URL+"/api/download?s="+sessionID, nil)
				if reqErr != nil {
					errCh <- reqErr
					return
				}
				req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
				resp, doErr := http.DefaultClient.Do(req)
				if doErr != nil {
					errCh <- doErr
					return
				}
				defer resp.Body.Close()
				// The encrypted body is longer than the plaintext range, so the
				// relay answers 200 with the plaintext offset instead of a
				// Content-Range that browsers would hold the body to.
				if resp.StatusCode != http.StatusOK {
					errCh <- fmt.Errorf("unexpected status %d", resp.StatusCode)
					return
				}
				if got := resp.Header.Get("X-Beam-Range-Start"); got != strconv.Itoa(offset) {
					errCh <- fmt.Errorf("X-Beam-Range-Start = %q, want %d", got, offset)
					return
				}
				if resp.Header.Get("Content-Range") != "" || resp.Header.Get("Content-Length") != "" {
					errCh <- fmt.Errorf("encrypted resume declared a plaintext length: Content-Range %q, Content-Length %q", resp.Header.Get("Content-Range"), resp.Header.Get("Content-Length"))
					return
				}
				decReader, decErr := NewDecryptingReader(resp.Body, key)
				if decErr != nil {
					errCh <- decErr
					return
				}
				body, readErr := io.ReadAll(decReader)
				if readErr != nil {
					errCh <- readErr
					return
				}
				receivedCh <- body
			}()

			cmd, err := client.Poll(context.Background())
			require.NoError(t, err)
			require.Equal(t, int64(offset), cmd.Offset)
			require.NoError(t, client.UploadDataAtOffset(context.Background(), filePath, cmd.Offset))

			select {
			case received := <-receivedCh:
				require.Equal(t, testData[offset:], received)
			case err := <-errCh:
				t.Fatal(err)
			case <-time.After(5 * time.Second):
				t.Fatal("encrypted resume timed out")
			}
		})
	}
}

func TestClient_RegistrationAndStateTimeout(t *testing.T) {
	// Slow server that hangs until request context is cancelled
	slowServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(1 * time.Second):
		}
	}))
	defer slowServer.Close()

	client := NewClient(slowServer.URL)

	t.Run("Register timeout", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()

		start := time.Now()
		_, err := client.Register(ctx)
		elapsed := time.Since(start)

		require.Error(t, err)
		assert.Less(t, elapsed, 1*time.Second)
	})

	t.Run("PushState timeout", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()

		start := time.Now()
		err := client.PushState(ctx, "offer", nil, nil, nil)
		elapsed := time.Since(start)

		require.Error(t, err)
		assert.Less(t, elapsed, 1*time.Second)
	})
}

func TestServer_CentralTickerSweeper(t *testing.T) {
	// Short TTL (100ms) and cleanup interval (20ms)
	srv := NewServerWithConfig(100*time.Millisecond, 20*time.Millisecond)
	defer srv.Stop()

	// Rapidly create 100 sessions
	initialGoroutines := runtime.NumGoroutine()
	for i := 0; i < 100; i++ {
		srv.createSession()
	}

	// Confirm sessions exist
	srv.mu.Lock()
	countBefore := len(srv.sessions)
	srv.mu.Unlock()
	assert.Equal(t, 100, countBefore)

	// Verify no per-session goroutines were spawned
	// Total goroutines should be bounded (initial + sweeper goroutine)
	goroutinesAfter := runtime.NumGoroutine()
	assert.LessOrEqual(t, goroutinesAfter-initialGoroutines, 20)

	// Wait for sweeper to clean up expired sessions
	assert.Eventually(t, func() bool {
		srv.mu.Lock()
		defer srv.mu.Unlock()
		return len(srv.sessions) == 0
	}, 5*time.Second, 10*time.Millisecond, "Sweeper failed to clean up expired sessions")
}

func TestServer_DisconnectStreamCleanup(t *testing.T) {
	srv := NewServerWithConfig(1*time.Hour, 1*time.Minute)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	client := NewClient(ts.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sessID, err := client.Register(ctx)
	require.NoError(t, err)

	err = client.PushState(ctx, "offer-sdp", nil, map[string]interface{}{"size": 1024 * 1024 * 100}, nil)
	require.NoError(t, err)

	// Receiver starts downloading
	receiverClient := &http.Client{}

	downloadCtx, downloadCancel := context.WithCancel(context.Background())
	defer downloadCancel()

	reqDownload, err := http.NewRequestWithContext(downloadCtx, http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
	require.NoError(t, err)

	downloadErrCh := make(chan error, 1)
	var downloadBytesReceived atomic.Int64

	go func() {
		resp, err := receiverClient.Do(reqDownload)
		if err != nil {
			downloadErrCh <- err
			return
		}
		defer resp.Body.Close()
		buf := make([]byte, 32*1024)
		for {
			n, errRead := resp.Body.Read(buf)
			if n > 0 {
				downloadBytesReceived.Add(int64(n))
			}
			if errRead != nil {
				downloadErrCh <- errRead
				return
			}
		}
	}()

	// Wait until download handler has attached pipes to session
	require.Eventually(t, func() bool {
		sess := srv.getSession(sessID)
		if sess == nil {
			return false
		}
		return sess.IsPipeReady()
	}, 3*time.Second, 10*time.Millisecond, "Download pipe not initialized in time")

	// Sender starts uploading infinite data
	senderClient := &http.Client{}

	uploadCtx, uploadCancel := context.WithCancel(context.Background())
	defer uploadCancel()

	infiniteReader, writer := io.Pipe()

	go func() {
		defer writer.Close()
		buf := make([]byte, 64*1024)
		for {
			_, errWrite := writer.Write(buf)
			if errWrite != nil {
				return
			}
		}
	}()

	reqUpload, err := http.NewRequestWithContext(uploadCtx, http.MethodPost, ts.URL+"/relay/data?session="+sessID, infiniteReader)
	require.NoError(t, err)
	reqUpload.Header.Set("X-Relay-Sender-Token", client.SenderToken)

	uploadErrCh := make(chan error, 1)
	go func() {
		resp, err := senderClient.Do(reqUpload)
		if err != nil {
			uploadErrCh <- err
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			uploadErrCh <- fmt.Errorf("unexpected status %d", resp.StatusCode)
			return
		}
		uploadErrCh <- nil
	}()

	// Wait until download stream has actively received streaming data
	require.Eventually(t, func() bool {
		return downloadBytesReceived.Load() > 0
	}, 5*time.Second, 10*time.Millisecond, "Data streaming did not start in time")

	// Simulate abrupt receiver disconnect by canceling download context
	startDisconnect := time.Now()
	downloadCancel()

	// Sender upload should terminate immediately
	select {
	case err := <-uploadErrCh:
		elapsed := time.Since(startDisconnect)
		t.Logf("Upload terminated after %v on receiver disconnect (err: %v)", elapsed, err)
		assert.Less(t, elapsed, 2*time.Second, "Upload did not terminate within 2 seconds")
	case <-time.After(5 * time.Second):
		t.Fatal("Upload timed out and did not terminate after receiver disconnect")
	}

	infiniteReader.Close()
}

func TestSessionIDGenerationAndCollisionResolution(t *testing.T) {
	srv := NewServer()

	// Verify default session ID has 128-bit hex entropy (32 characters)
	sess1 := srv.createSession()
	assert.Len(t, sess1.ID, 32)
	assert.Regexp(t, "^[0-9a-f]{32}$", sess1.ID)

	sess2 := srv.createSession()
	assert.NotEqual(t, sess1.ID, sess2.ID)

	// Test collision resolution retry loop
	callCount := 0
	srv.SessionIDGenerator = func() string {
		callCount++
		if callCount == 1 {
			return sess1.ID // Force a collision on first attempt
		}
		return "unique-session-id-after-retry"
	}

	sess3 := srv.createSession()
	assert.Equal(t, "unique-session-id-after-retry", sess3.ID)
	assert.Equal(t, 2, callCount)
	// Ensure original session was NOT overwritten
	assert.Equal(t, sess1, srv.GetSession(sess1.ID))
}

func TestRelay_RangeRequestAndOffsetHandling(t *testing.T) {
	relayServer := NewServer()
	ts := httptest.NewServer(relayServer)
	defer ts.Close()

	client := NewClient(ts.URL)
	sessID, err := client.Register(context.Background())
	require.NoError(t, err)

	totalSize := int64(1000)
	err = client.PushState(context.Background(), "dummy-offer", nil, map[string]interface{}{
		"name": "large.dat",
		"size": float64(totalSize),
	}, nil)
	require.NoError(t, err)

	// 1. Partial Range Request (offset 10)
	pollCh := make(chan *PollCommand, 1)
	go func() {
		cmd, errPoll := client.Poll(context.Background())
		if errPoll == nil {
			pollCh <- cmd
		}
	}()

	time.Sleep(50 * time.Millisecond)

	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
	require.NoError(t, err)
	req.Header.Set("Range", "bytes=10-")

	downloadRespCh := make(chan *http.Response, 1)
	go func() {
		resp, _ := http.DefaultClient.Do(req)
		downloadRespCh <- resp
	}()

	select {
	case cmd := <-pollCh:
		assert.Equal(t, "download", cmd.Action)
		assert.Equal(t, int64(10), cmd.Offset)
		assert.Equal(t, "bytes=10-", cmd.Range)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for poll command with offset")
	}

	// 2. Unsatisfiable Range
	reqBad, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
	require.NoError(t, err)
	reqBad.Header.Set("Range", "bytes=5000-")
	respBad, err := http.DefaultClient.Do(reqBad)
	require.NoError(t, err)
	defer respBad.Body.Close()
	assert.Equal(t, http.StatusRequestedRangeNotSatisfiable, respBad.StatusCode)
	assert.Equal(t, fmt.Sprintf("bytes */%d", totalSize), respBad.Header.Get("Content-Range"))

	// 3. Test UploadDataAtOffset
	tempDir := t.TempDir()
	filePath := filepath.Join(tempDir, "offset_test.txt")
	testData := []byte("0123456789abcdefghijklmnopqrstuvwxyz")
	err = os.WriteFile(filePath, testData, 0644)
	require.NoError(t, err)

	var uploadWg sync.WaitGroup
	uploadWg.Add(1)
	// Upload starting at offset 10 ("abcdefghijklmnopqrstuvwxyz")
	go func() {
		defer uploadWg.Done()
		_ = client.UploadDataAtOffset(context.Background(), filePath, 10)
	}()

	select {
	case resp := <-downloadRespCh:
		if resp != nil {
			defer resp.Body.Close()
			assert.Equal(t, http.StatusPartialContent, resp.StatusCode)
			body, _ := io.ReadAll(resp.Body)
			assert.Equal(t, testData[10:], body)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for download response")
	}

	uploadWg.Wait()
}

func TestSeekingReader_ZeroLengthBufferAndContext(t *testing.T) {
	pr, pw := io.Pipe()
	defer pr.Close()
	defer pw.Close()

	sess := &Session{
		RequestedOffset: 10,
		SenderOffset:    0,
	}

	sr := &seekingReader{
		pr:   pr,
		sess: sess,
		ctx:  context.Background(),
	}

	// 1. Zero-length buffer should return instantly with 0, nil
	doneCh := make(chan struct{})
	go func() {
		n, err := sr.Read([]byte{})
		assert.Equal(t, 0, n)
		assert.NoError(t, err)
		close(doneCh)
	}()

	select {
	case <-doneCh:
		// Success
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Read([]byte{}) hung in infinite loop")
	}

	// 2. Cancelled context should return context error instantly
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	srCtx := &seekingReader{
		pr:   pr,
		sess: sess,
		ctx:  ctx,
	}
	n, err := srCtx.Read(make([]byte, 100))
	assert.Equal(t, 0, n)
	assert.ErrorIs(t, err, context.Canceled)
}

func TestSeekingReader_SenderOffsetExceedsRequestedOffset(t *testing.T) {
	pr, pw := io.Pipe()
	defer pr.Close()
	defer pw.Close()

	sess := &Session{
		RequestedOffset: 1000,
		SenderOffset:    2000,
	}

	sr := &seekingReader{
		pr:   pr,
		sess: sess,
		ctx:  context.Background(),
	}

	go func() {
		_, _ = pw.Write([]byte("some data starting at 2000"))
	}()

	buf := make([]byte, 100)
	n, err := sr.Read(buf)
	assert.Equal(t, 0, n)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "relay stream offset mismatch: sender offset 2000 exceeds requested offset 1000")
}

func TestSeekingReader_NegativeSkipCountImmediateValidation(t *testing.T) {
	pr, pw := io.Pipe()
	defer pr.Close()
	defer pw.Close()

	sess := &Session{
		RequestedOffset: 50,
		SenderOffset:    100,
	}

	sr := &seekingReader{
		pr:   pr,
		sess: sess,
		ctx:  context.Background(),
	}

	// Should return error immediately without blocking on pipe read
	buf := make([]byte, 64)
	n, err := sr.Read(buf)
	assert.Equal(t, 0, n)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "relay stream offset mismatch: sender offset 100 exceeds requested offset 50")
}

func TestHandleData_SenderOffsetExceedsRequestedOffset(t *testing.T) {
	srv := NewServer()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	client := NewClient(ts.URL)
	sessID, err := client.Register(context.Background())
	require.NoError(t, err)

	sess := srv.GetSession(sessID)
	require.NotNil(t, sess)

	// Set up session as if receiver requested offset 1000
	pr, pw := io.Pipe()
	sess.SetPipes(pr, pw)
	sess.RequestedOffset = 1000

	// Sender posts data starting at offset 2000
	req, err := http.NewRequest(http.MethodPost, ts.URL+"/relay/data?session="+sessID+"&offset=2000", bytes.NewReader([]byte("data at 2000")))
	require.NoError(t, err)
	req.Header.Set("X-Relay-Sender-Token", client.SenderToken)

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusConflict, resp.StatusCode)
	body, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	assert.Contains(t, string(body), "relay stream offset mismatch: sender offset 2000 exceeds requested offset 1000")
}

func TestRelay_ZeroSilentByteCorruptionOnOffsetMismatch(t *testing.T) {
	srv := NewServer()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	client := NewClient(ts.URL)
	sessID, err := client.Register(context.Background())
	require.NoError(t, err)

	err = client.PushState(context.Background(), "offer", nil, map[string]interface{}{"name": "file.bin", "size": float64(5000)}, nil)
	require.NoError(t, err)

	// Receiver requests bytes starting at offset 1000
	downloadRespCh := make(chan *http.Response, 1)
	downloadErrCh := make(chan error, 1)
	go func() {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
		if err != nil {
			downloadErrCh <- err
			return
		}
		req.Header.Set("Range", "bytes=1000-")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			downloadErrCh <- err
			return
		}
		downloadRespCh <- resp
	}()

	// Wait for download request to be registered on poll
	cmd, err := client.Poll(context.Background())
	require.NoError(t, err)
	assert.Equal(t, "download", cmd.Action)
	assert.Equal(t, int64(1000), cmd.Offset)

	// Sender uploads starting at misaligned offset 2000
	reqUpload, err := http.NewRequest(http.MethodPost, ts.URL+"/relay/data?session="+sessID+"&offset=2000", bytes.NewReader([]byte("corrupted byte data")))
	require.NoError(t, err)
	reqUpload.Header.Set("X-Relay-Sender-Token", client.SenderToken)

	respUpload, err := http.DefaultClient.Do(reqUpload)
	require.NoError(t, err)
	defer respUpload.Body.Close()

	assert.Equal(t, http.StatusConflict, respUpload.StatusCode)

	// Confirm receiver got 0 corrupted payload bytes
	select {
	case respDl := <-downloadRespCh:
		defer respDl.Body.Close()
		body, _ := io.ReadAll(respDl.Body)
		assert.Empty(t, body, "receiver must not receive corrupted bytes when sender offset exceeds requested offset")
	case err := <-downloadErrCh:
		t.Fatalf("download failed: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for download response")
	}
}

func TestRelayServer_HTTPRangeHeaderParsingAnd206Responses(t *testing.T) {
	srv := NewServer()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	client := NewClient(ts.URL)

	fullData := bytes.Repeat([]byte("0123456789"), 100) // 1000 bytes
	totalSize := int64(len(fullData))

	registerAndStartUpload := func(t *testing.T) (string, <-chan error) {
		sessID, err := client.Register(context.Background())
		require.NoError(t, err)

		err = client.PushState(context.Background(), "offer", nil, map[string]interface{}{
			"name": "sample.bin",
			"size": float64(totalSize),
		}, nil)
		require.NoError(t, err)

		uploadErrCh := make(chan error, 1)
		go func() {
			cmd, errPoll := client.Poll(context.Background())
			if errPoll != nil {
				uploadErrCh <- errPoll
				return
			}
			if cmd.Action != "download" {
				uploadErrCh <- fmt.Errorf("expected download action, got %s", cmd.Action)
				return
			}

			offset := cmd.Offset
			uploadReq, errReq := http.NewRequest(http.MethodPost, fmt.Sprintf("%s/relay/data?session=%s&offset=%d", ts.URL, sessID, offset), bytes.NewReader(fullData[offset:]))
			if errReq != nil {
				uploadErrCh <- errReq
				return
			}
			uploadReq.Header.Set("Content-Type", "application/octet-stream")
			uploadReq.Header.Set("X-Relay-Sender-Token", client.SenderToken)

			resp, errDo := http.DefaultClient.Do(uploadReq)
			if errDo != nil {
				uploadErrCh <- errDo
				return
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				uploadErrCh <- fmt.Errorf("upload status %d", resp.StatusCode)
				return
			}
			uploadErrCh <- nil
		}()

		return sessID, uploadErrCh
	}

	t.Run("Range bytes=0- (start 0 open end)", func(t *testing.T) {
		sessID, uploadErrCh := registerAndStartUpload(t)
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
		require.NoError(t, err)
		req.Header.Set("Range", "bytes=0-")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusPartialContent, resp.StatusCode)
		assert.Equal(t, "bytes 0-999/1000", resp.Header.Get("Content-Range"))
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		assert.Equal(t, fullData, body)

		require.NoError(t, <-uploadErrCh)
	})

	t.Run("Range bytes=250-749 (bounded chunk)", func(t *testing.T) {
		sessID, uploadErrCh := registerAndStartUpload(t)
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
		require.NoError(t, err)
		req.Header.Set("Range", "bytes=250-749")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusPartialContent, resp.StatusCode)
		assert.Equal(t, "bytes 250-749/1000", resp.Header.Get("Content-Range"))
		assert.Equal(t, "500", resp.Header.Get("Content-Length"))
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		assert.Equal(t, fullData[250:750], body)

		require.NoError(t, <-uploadErrCh)
	})

	t.Run("Range bytes=-100 (suffix range)", func(t *testing.T) {
		sessID, uploadErrCh := registerAndStartUpload(t)
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
		require.NoError(t, err)
		req.Header.Set("Range", "bytes=-100")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusPartialContent, resp.StatusCode)
		assert.Equal(t, "bytes 900-999/1000", resp.Header.Get("Content-Range"))
		assert.Equal(t, "100", resp.Header.Get("Content-Length"))
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		assert.Equal(t, fullData[900:], body)

		require.NoError(t, <-uploadErrCh)
	})

	t.Run("Unsatisfiable Range bytes=1000-", func(t *testing.T) {
		sessID, err := client.Register(context.Background())
		require.NoError(t, err)

		totalSize := int64(1000)
		err = client.PushState(context.Background(), "offer", nil, map[string]interface{}{
			"name": "sample.bin",
			"size": float64(totalSize),
		}, nil)
		require.NoError(t, err)

		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
		require.NoError(t, err)
		req.Header.Set("Range", "bytes=1000-")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusRequestedRangeNotSatisfiable, resp.StatusCode)
		assert.Equal(t, "bytes */1000", resp.Header.Get("Content-Range"))
	})

	t.Run("Invalid Range bytes=500-200", func(t *testing.T) {
		sessID, err := client.Register(context.Background())
		require.NoError(t, err)

		totalSize := int64(1000)
		err = client.PushState(context.Background(), "offer", nil, map[string]interface{}{
			"name": "sample.bin",
			"size": float64(totalSize),
		}, nil)
		require.NoError(t, err)

		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
		require.NoError(t, err)
		req.Header.Set("Range", "bytes=500-200")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusRequestedRangeNotSatisfiable, resp.StatusCode)
		assert.Equal(t, "bytes */1000", resp.Header.Get("Content-Range"))
	})
}

func TestRelayServer_TransferStreamSeekingOnUnseekedUpload(t *testing.T) {
	srv := NewServer()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	client := NewClient(ts.URL)
	sessID, err := client.Register(context.Background())
	require.NoError(t, err)

	fullData := []byte("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")
	totalSize := int64(len(fullData))

	err = client.PushState(context.Background(), "offer", nil, map[string]interface{}{
		"name": "stream_seek.txt",
		"size": float64(totalSize),
	}, nil)
	require.NoError(t, err)

	// Receiver requests range starting at offset 10 (bytes=10-)
	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?s="+sessID, nil)
	require.NoError(t, err)
	req.Header.Set("Range", "bytes=10-")

	downloadRespCh := make(chan *http.Response, 1)
	errCh := make(chan error, 1)

	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			errCh <- err
			return
		}
		downloadRespCh <- resp
	}()

	// Poll download request
	cmd, err := client.Poll(context.Background())
	require.NoError(t, err)
	assert.Equal(t, "download", cmd.Action)
	assert.Equal(t, int64(10), cmd.Offset)

	// Sender uploads starting from byte 0 (unseeked upload, offset=0)
	uploadReq, err := http.NewRequest(http.MethodPost, ts.URL+"/relay/data?session="+sessID+"&offset=0", bytes.NewReader(fullData))
	require.NoError(t, err)
	uploadReq.Header.Set("Content-Type", "application/octet-stream")
	uploadReq.Header.Set("X-Relay-Sender-Token", client.SenderToken)

	uploadResp, err := http.DefaultClient.Do(uploadReq)
	require.NoError(t, err)
	uploadResp.Body.Close()
	assert.Equal(t, http.StatusOK, uploadResp.StatusCode)

	select {
	case resp := <-downloadRespCh:
		defer resp.Body.Close()
		assert.Equal(t, http.StatusPartialContent, resp.StatusCode)
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		// The server should have seeked/discarded first 10 bytes and returned fullData[10:]
		assert.Equal(t, fullData[10:], body)
	case err := <-errCh:
		t.Fatalf("Download request failed: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("Timed out waiting for download response")
	}
}

func TestRelayClient_ExponentialBackoffCalculation(t *testing.T) {
	cfg := DefaultBackoffConfig()
	assert.Equal(t, 1*time.Second, cfg.BaseDelay)
	assert.Equal(t, 30*time.Second, cfg.MaxDelay)
	assert.Equal(t, 2.0, cfg.Factor)

	// Attempt 0 -> BaseDelay (1s)
	assert.Equal(t, 1*time.Second, cfg.CalculateBackoff(0))
	assert.Equal(t, 1*time.Second, cfg.CalculateBackoff(-1))

	// Attempt 1 -> 2s
	assert.Equal(t, 2*time.Second, cfg.CalculateBackoff(1))

	// Attempt 2 -> 4s
	assert.Equal(t, 4*time.Second, cfg.CalculateBackoff(2))

	// Attempt 3 -> 8s
	assert.Equal(t, 8*time.Second, cfg.CalculateBackoff(3))

	// Attempt 4 -> 16s
	assert.Equal(t, 16*time.Second, cfg.CalculateBackoff(4))

	// Attempt 5 -> 30s (capped at MaxDelay)
	assert.Equal(t, 30*time.Second, cfg.CalculateBackoff(5))

	// High attempt -> capped at MaxDelay
	assert.Equal(t, 30*time.Second, cfg.CalculateBackoff(10))
	assert.Equal(t, 30*time.Second, cfg.CalculateBackoff(100))
}

func TestRelayClient_ExponentialBackoffCustomConfig(t *testing.T) {
	custom := BackoffConfig{
		BaseDelay: 500 * time.Millisecond,
		MaxDelay:  5 * time.Second,
		Factor:    1.5,
	}

	assert.Equal(t, 500*time.Millisecond, custom.CalculateBackoff(0))
	assert.Equal(t, 750*time.Millisecond, custom.CalculateBackoff(1))
	assert.Equal(t, 1125*time.Millisecond, custom.CalculateBackoff(2))

	// Ensure it respects max delay cap
	assert.Equal(t, 5*time.Second, custom.CalculateBackoff(20))
}

func TestSession_ClosePipes_UploadPipeCleanup(t *testing.T) {
	sess := &Session{ID: "test-pipes-sess"}

	pr, pw := io.Pipe()
	sess.UploadPipeR = pr
	sess.UploadPipeW = pw

	expectedErr := fmt.Errorf("session expired")

	writeErrCh := make(chan error, 1)
	go func() {
		_, err := pw.Write([]byte("hello world"))
		writeErrCh <- err
	}()

	time.Sleep(10 * time.Millisecond) // Ensure write is blocked

	sess.ClosePipes(expectedErr)

	select {
	case err := <-writeErrCh:
		require.Error(t, err)
		t.Logf("Write returned error: %v", err)
	case <-time.After(1 * time.Second):
		t.Fatal("pw.Write did not unblock after ClosePipes")
	}

	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()
}

func TestServer_UploadPipeCleanupOnSessionExpiry(t *testing.T) {
	srv := NewServerWithConfig(10*time.Minute, 1*time.Minute)
	defer srv.Stop()

	ts := httptest.NewServer(srv)
	defer ts.Close()

	client := NewClient(ts.URL)
	ctx := context.Background()

	sessID, err := client.Register(ctx)
	require.NoError(t, err)

	sess := srv.getSession(sessID)
	require.NotNil(t, sess)

	// Create a pipe for streaming multipart body to simulate an active, ongoing file upload
	bodyPr, bodyPw := io.Pipe()
	defer bodyPw.Close()

	uploadDone := make(chan error, 1)

	go func() {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/api/upload?s="+sessID, bodyPr)
		if err != nil {
			uploadDone <- err
			return
		}
		// Use a custom multipart boundary
		boundary := "----WebKitFormBoundary7MA4YWxkTrZu0gW"
		req.Header.Set("Content-Type", "multipart/form-data; boundary="+boundary)

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			uploadDone <- err
			return
		}
		resp.Body.Close()
		uploadDone <- nil
	}()

	// Write opening boundary and part headers, but keep data streaming open
	boundary := "----WebKitFormBoundary7MA4YWxkTrZu0gW"
	header := fmt.Sprintf("--%s\r\nContent-Disposition: form-data; name=\"file\"; filename=\"testupload.txt\"\r\nContent-Type: text/plain\r\n\r\nSome initial chunk of data...", boundary)
	_, err = bodyPw.Write([]byte(header))
	require.NoError(t, err)

	// Wait until session has set UploadPipeR and UploadPipeW
	require.Eventually(t, func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.UploadPipeR != nil && sess.UploadPipeW != nil
	}, 2*time.Second, 10*time.Millisecond, "Upload pipes were not set in time")

	// Expire session and trigger cleanup
	sess.mu.Lock()
	sess.expiresAt = time.Now().Add(-1 * time.Second)
	sess.mu.Unlock()

	srv.SweepExpiredSessions()
	bodyPw.CloseWithError(fmt.Errorf("client closed on session expiry"))

	// Confirm that the upload handler unblocks and finishes cleanly
	select {
	case err := <-uploadDone:
		t.Logf("Upload handler unblocked on session expiry with: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("Upload handler did not unblock on session expiration")
	}

	// Verify upload pipe pointers were set to nil under mutex
	sess.mu.Lock()
	assert.Nil(t, sess.UploadPipeR)
	assert.Nil(t, sess.UploadPipeW)
	sess.mu.Unlock()
}

func TestRelayServer_HandleQR(t *testing.T) {
	srv := NewServer()
	ts := httptest.NewServer(srv)
	defer ts.Close()

	// 1. OPTIONS preflight
	reqOptions, err := http.NewRequest(http.MethodOptions, ts.URL+"/api/qr", nil)
	require.NoError(t, err)
	respOptions, err := http.DefaultClient.Do(reqOptions)
	require.NoError(t, err)
	defer respOptions.Body.Close()
	assert.Equal(t, http.StatusNoContent, respOptions.StatusCode)
	assert.Equal(t, "*", respOptions.Header.Get("Access-Control-Allow-Origin"))

	// 2. GET missing url parameter
	respNoUrl, err := http.Get(ts.URL + "/api/qr")
	require.NoError(t, err)
	defer respNoUrl.Body.Close()
	assert.Equal(t, http.StatusBadRequest, respNoUrl.StatusCode)

	// 3. GET with valid url parameter
	testShareURL := "http://localhost:8080/#k=testkey123"
	respQR, err := http.Get(ts.URL + "/api/qr?url=" + url.QueryEscape(testShareURL))
	require.NoError(t, err)
	defer respQR.Body.Close()
	assert.Equal(t, http.StatusOK, respQR.StatusCode)
	assert.Equal(t, "image/png", respQR.Header.Get("Content-Type"))

	pngData, err := io.ReadAll(respQR.Body)
	require.NoError(t, err)
	assert.True(t, len(pngData) > 0)
	// PNG magic header check
	require.True(t, len(pngData) >= 8)
	assert.Equal(t, []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A}, pngData[:8])
}
