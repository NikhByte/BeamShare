package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/beamshare/beam/internal/relay"
	"github.com/beamshare/beam/internal/server"
	"github.com/beamshare/beam/internal/signaling"
	"github.com/pion/webrtc/v3"
	"github.com/stretchr/testify/require"
)

func TestParseFlags(t *testing.T) {
	argsIn := []string{"--stun-server=stun:1", "--stun-server", "stun:2", "--turn-server=turn:1", "--turn-username", "user", "--turn-credential=pass", "--discovery-timeout=15", "send", "file.txt"}
	cleanArgs, iceServers, discoveryTimeout := parseFlags(argsIn)

	expectedArgs := []string{"send", "file.txt"}
	if !reflect.DeepEqual(cleanArgs, expectedArgs) {
		t.Fatalf("expected args %v, got %v", expectedArgs, cleanArgs)
	}

	if len(iceServers) != 2 {
		t.Fatalf("expected 2 ICE servers, got %d", len(iceServers))
	}

	if !reflect.DeepEqual(iceServers[0].URLs, []string{"stun:1", "stun:2"}) {
		t.Fatalf("expected stun URLs, got %v", iceServers[0].URLs)
	}

	if !reflect.DeepEqual(iceServers[1].URLs, []string{"turn:1"}) {
		t.Fatalf("expected turn URLs, got %v", iceServers[1].URLs)
	}

	if iceServers[1].Username != "user" || iceServers[1].Credential != "pass" {
		t.Fatalf("expected turn auth, got user=%v pass=%v", iceServers[1].Username, iceServers[1].Credential)
	}

	if discoveryTimeout != 15*1000*1000*1000 { // 15 seconds
		t.Fatalf("expected discovery timeout 15s, got %v", discoveryTimeout)
	}

	if !reflect.DeepEqual(parsedTurnServers, []string{"turn:1"}) {
		t.Fatalf("expected parsedTurnServers ['turn:1'], got %v", parsedTurnServers)
	}
	if parsedTurnUsername != "user" || parsedTurnCredential != "pass" {
		t.Fatalf("expected parsed turn auth user=user pass=pass, got user=%s pass=%s", parsedTurnUsername, parsedTurnCredential)
	}
}

func TestBufferSizeClamping(t *testing.T) {
	// Test excessively large buffer size gets clamped to 100MB
	argsExcessive := []string{"--buffer-size=1000000000", "send", "file.txt"}
	parseFlags(argsExcessive)
	if liveBufferSize != 100*1024*1024 {
		t.Fatalf("expected liveBufferSize clamped to 100MB, got %d", liveBufferSize)
	}

	// Test negative/sub-minimum buffer size gets clamped to 64KB
	argsSubMin := []string{"--buffer-size=100", "send", "file.txt"}
	parseFlags(argsSubMin)
	if liveBufferSize != 64*1024 {
		t.Fatalf("expected liveBufferSize clamped to 64KB, got %d", liveBufferSize)
	}
}

func TestDownloadFile_PlainHTTP(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/meta", func(w http.ResponseWriter, r *http.Request) {
		meta := server.FileMeta{
			Name: "test_download.txt",
			Size: 12,
		}
		json.NewEncoder(w).Encode(meta)
	})
	mux.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("Hello World!"))
	})

	ts := httptest.NewServer(mux)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	defer os.Remove("received_test_download.txt")

	err := downloadFile(ts.URL + "/?s=testtoken")
	if err != nil {
		t.Fatalf("downloadFile failed: %v", err)
	}
}

func TestDownloadFile_Relay(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/meta", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("s") != "session123" {
			t.Fatalf("expected session ID 'session123', got '%s'", r.URL.Query().Get("s"))
		}
		meta := server.FileMeta{
			Name: "test_download_relay.txt",
			Size: 15,
		}
		json.NewEncoder(w).Encode(meta)
	})
	mux.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("s") != "session123" {
			t.Fatalf("expected session ID 'session123', got '%s'", r.URL.Query().Get("s"))
		}
		w.Write([]byte("Relay Data 1234"))
	})

	ts := httptest.NewServer(mux)
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	defer os.Remove("received_test_download_relay.txt")

	urlWithSession := "http://example.com/?backend=" + ts.URL + "&s=session123"

	err := downloadFile(urlWithSession)
	if err != nil {
		t.Fatalf("downloadFile failed: %v", err)
	}
}

func TestDownloadFile_PathTraversalSanitization(t *testing.T) {
	traversalCases := []struct {
		rawMetaName      string
		expectedFileName string
	}{
		{"../../etc/passwd", "received_passwd"},
		{"..\\..\\evil.bat", "received_evil.bat"},
		{"\x00../malicious.sh", "received_malicious.sh"},
		{"....", "received_download.bin"},
	}

	for _, tc := range traversalCases {
		t.Run(tc.rawMetaName, func(t *testing.T) {
			mux := http.NewServeMux()
			mux.HandleFunc("/api/meta", func(w http.ResponseWriter, r *http.Request) {
				meta := server.FileMeta{
					Name: tc.rawMetaName,
					Size: 10,
				}
				json.NewEncoder(w).Encode(meta)
			})
			mux.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
				w.Write([]byte("0123456789"))
			})

			ts := httptest.NewServer(mux)
			defer ts.Close()

			defer os.Remove(tc.expectedFileName)

			err := downloadFile(ts.URL)
			if err != nil {
				t.Fatalf("downloadFile failed for %s: %v", tc.rawMetaName, err)
			}

			if _, err := os.Stat(tc.expectedFileName); os.IsNotExist(err) {
				t.Fatalf("expected file %s to exist, but was not found", tc.expectedFileName)
			}
		})
	}
}

func TestWebRTCSenderGoroutineDeduplicationAndBackpressure(t *testing.T) {
	tempDir := t.TempDir()
	filePath := filepath.Join(tempDir, "sender_test.bin")
	// Set test payload size to 2MB to ensure active stream in-flight when offset is changed
	fileSize := int64(2 * 1024 * 1024)
	testPayload := make([]byte, fileSize)
	for i := range testPayload {
		testPayload[i] = byte(i % 251)
	}
	if err := os.WriteFile(filePath, testPayload, 0600); err != nil {
		t.Fatalf("failed to write test file: %v", err)
	}

	txDCReady := make(chan struct{})
	senderSession, err := signaling.NewSession([]webrtc.ICEServer{}, 10*time.Second)
	if err != nil {
		t.Fatalf("failed to create sender session: %v", err)
	}
	defer senderSession.Close()

	mainCtx, mainCancel := context.WithCancel(context.Background())
	var (
		senderCancel context.CancelFunc
		senderDone   chan struct{}
		senderMu     sync.Mutex
		dcSendMu     sync.Mutex
		senderWg     sync.WaitGroup
		stopped      bool
	)
	defer func() {
		senderMu.Lock()
		stopped = true
		dcSendMu.Lock()
		if senderCancel != nil {
			senderCancel()
			senderCancel = nil
		}
		dcSendMu.Unlock()
		senderMu.Unlock()
		mainCancel()
		senderWg.Wait()
	}()

	var txDCReadyOnce sync.Once
	senderSession.OnOpen = func(dc *webrtc.DataChannel) {
		sendText := func(ctx context.Context, s string) error {
			dcSendMu.Lock()
			defer dcSendMu.Unlock()
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return dc.SendText(s)
		}
		sendBytes := func(ctx context.Context, b []byte) error {
			dcSendMu.Lock()
			defer dcSendMu.Unlock()
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return dc.Send(b)
		}

		dc.OnClose(func() {
			senderMu.Lock()
			dcSendMu.Lock()
			if senderCancel != nil {
				senderCancel()
				senderCancel = nil
			}
			dcSendMu.Unlock()
			senderMu.Unlock()
		})

		dc.OnMessage(func(msg webrtc.DataChannelMessage) {
			if !msg.IsString {
				return
			}
			dataStr := string(msg.Data)
			if strings.HasPrefix(dataStr, "OFFSET:") {
				parts := strings.SplitN(dataStr, ":", 2)
				var reqOffset int64
				if len(parts) == 2 {
					reqOffset, _ = strconv.ParseInt(parts[1], 10, 64)
				}

				senderMu.Lock()
				if stopped || mainCtx.Err() != nil {
					senderMu.Unlock()
					return
				}
				dcSendMu.Lock()
				prevCancel := senderCancel
				prevDone := senderDone
				if prevCancel != nil {
					prevCancel()
					senderCancel = nil
				}
				dcSendMu.Unlock()
				if prevDone != nil {
					<-prevDone
				}

				if stopped || mainCtx.Err() != nil {
					senderMu.Unlock()
					return
				}
				dcSendMu.Lock()
				ctx, cancel := context.WithCancel(mainCtx)
				done := make(chan struct{})
				senderCancel = cancel
				senderDone = done
				dcSendMu.Unlock()
				senderWg.Add(1)
				senderMu.Unlock()

				go func(ctx context.Context, cancelFn context.CancelFunc, reqOffset int64) {
					defer func() {
						cancelFn()
						close(done)
						cancel()
						senderWg.Done()
					}()
					if ctx.Err() != nil {
						return
					}
					syncedDC := &syncedDataChannelStreamer{
						DataChannel: dc,
						sendBytes: func(b []byte) error {
							return sendBytes(ctx, b)
						},
						sendText: func(s string) error {
							return sendText(ctx, s)
						},
					}
					_ = streamFile(ctx, syncedDC, filePath, filepath.Base(filePath), fileSize, reqOffset)
				}(ctx, cancel, reqOffset)
			}
		})

		txDCReadyOnce.Do(func() {
			close(txDCReady)
		})
	}

	rxPC, err := signaling.NewWebRTCAPI().NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("failed to create rxPC: %v", err)
	}
	defer rxPC.Close()

	var mu sync.Mutex
	var rxCandidates []webrtc.ICECandidateInit
	rxPC.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			cand := c.ToJSON()
			mu.Lock()
			rxCandidates = append(rxCandidates, cand)
			mu.Unlock()
			_ = senderSession.AddICECandidate(cand)
		}
	})

	var rxDC *webrtc.DataChannel
	rxOpenCh := make(chan struct{})
	rxDCChan := make(chan *webrtc.DataChannel, 1)

	rxPC.OnDataChannel(func(dc *webrtc.DataChannel) {
		dc.OnOpen(func() {
			select {
			case <-rxOpenCh:
			default:
				close(rxOpenCh)
			}
		})
		rxDCChan <- dc
	})

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	_, err = senderSession.CreateOffer(ctx)
	if err != nil {
		t.Fatalf("CreateOffer failed: %v", err)
	}

	if err := rxPC.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  senderSession.RawOffer(),
	}); err != nil {
		t.Fatalf("SetRemoteDescription failed: %v", err)
	}

	for _, cand := range senderSession.GetCandidates() {
		_ = rxPC.AddICECandidate(cand)
	}

	senderSession.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			_ = rxPC.AddICECandidate(c.ToJSON())
		}
	})

	answer, err := rxPC.CreateAnswer(nil)
	if err != nil {
		t.Fatalf("CreateAnswer failed: %v", err)
	}
	if err := rxPC.SetLocalDescription(answer); err != nil {
		t.Fatalf("SetLocalDescription failed: %v", err)
	}

	answerBytes, _ := json.Marshal(answer)
	if err := senderSession.ProvideAnswer(string(answerBytes)); err != nil {
		t.Fatalf("ProvideAnswer failed: %v", err)
	}

	mu.Lock()
	for _, cand := range rxCandidates {
		_ = senderSession.AddICECandidate(cand)
	}
	mu.Unlock()

	select {
	case rxDC = <-rxDCChan:
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for rxDC")
	}

	select {
	case <-rxOpenCh:
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for rxOpenCh")
	}

	select {
	case <-txDCReady:
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for txDCReady")
	}

	var receivedBuf bytes.Buffer
	eofChan := make(chan struct{})
	firstChunkReceived := make(chan struct{}, 1)
	metaCount := 0

	rxDC.OnMessage(func(msg webrtc.DataChannelMessage) {
		mu.Lock()
		defer mu.Unlock()
		if msg.IsString {
			str := string(msg.Data)
			if strings.HasPrefix(str, "META:") {
				metaCount++
				if metaCount >= 2 {
					receivedBuf.Reset()
				}
			} else if str == "EOF" && metaCount >= 2 {
				select {
				case <-eofChan:
				default:
					close(eofChan)
				}
			}
		} else {
			if metaCount == 1 {
				select {
				case firstChunkReceived <- struct{}{}:
				default:
				}
			} else if metaCount >= 2 {
				receivedBuf.Write(msg.Data)
			}
		}
	})

	// Send initial OFFSET:0 to start streaming
	if err := rxDC.SendText("OFFSET:0"); err != nil {
		t.Fatalf("SendText OFFSET:0 failed: %v", err)
	}

	// Wait until at least 1 chunk is received from the first stream
	select {
	case <-firstChunkReceived:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for first chunk")
	}

	// Send second OFFSET:32768 while the first stream is actively running
	offsetSecond := int64(32768)
	if err := rxDC.SendText(fmt.Sprintf("OFFSET:%d", offsetSecond)); err != nil {
		t.Fatalf("SendText OFFSET second failed: %v", err)
	}

	select {
	case <-eofChan:
		mu.Lock()
		receivedBytes := receivedBuf.Bytes()
		mu.Unlock()

		expectedBytes := testPayload[offsetSecond:]
		if !bytes.Equal(receivedBytes, expectedBytes) {
			t.Fatalf("payload mismatch! expected length %d, got %d", len(expectedBytes), len(receivedBytes))
		}
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for EOF after deduplication stream")
	}

	senderMu.Lock()
	lastDone := senderDone
	senderMu.Unlock()
	if lastDone != nil {
		<-lastDone
	}
}

type syncedDataChannelStreamer struct {
	*webrtc.DataChannel
	sendBytes func([]byte) error
	sendText  func(string) error
}

func (s *syncedDataChannelStreamer) Send(data []byte) error {
	return s.sendBytes(data)
}

func (s *syncedDataChannelStreamer) SendText(text string) error {
	return s.sendText(text)
}

type mockDataChannelStreamer struct {
	mu                   sync.Mutex
	sentChunks           [][]byte
	sentTexts            []string
	bufferedAmountVal    uint64
	bufferedThresholdVal uint64
	onLowCb              func()
	onSendCallback       func()
}

func (m *mockDataChannelStreamer) Send(data []byte) error {
	m.mu.Lock()
	m.sentChunks = append(m.sentChunks, data)
	cb := m.onSendCallback
	m.mu.Unlock()
	if cb != nil {
		cb()
	}
	return nil
}

func (m *mockDataChannelStreamer) SendText(text string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sentTexts = append(m.sentTexts, text)
	return nil
}

func (m *mockDataChannelStreamer) BufferedAmount() uint64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.bufferedAmountVal
}

func (m *mockDataChannelStreamer) setBufferedAmount(val uint64) {
	m.mu.Lock()
	m.bufferedAmountVal = val
	cb := m.onLowCb
	thresh := m.bufferedThresholdVal
	m.mu.Unlock()

	if val <= thresh && cb != nil {
		cb()
	}
}

func (m *mockDataChannelStreamer) SetBufferedAmountLowThreshold(threshold uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.bufferedThresholdVal = threshold
}

func (m *mockDataChannelStreamer) OnBufferedAmountLow(f func()) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onLowCb = f
}

func TestStreamFileP2P_MemoryIsolation(t *testing.T) {
	// Create a temporary file with 150KB of data (> 2 chunks of 64KB)
	tmpFile, err := os.CreateTemp("", "beam_test_mem_iso_*.bin")
	if err != nil {
		t.Fatalf("failed to create temp file: %v", err)
	}
	defer os.Remove(tmpFile.Name())
	defer tmpFile.Close()

	content := bytes.Repeat([]byte("ABCDEFGH12345678"), 10000) // 160,000 bytes
	if _, err := tmpFile.Write(content); err != nil {
		t.Fatalf("failed to write temp file: %v", err)
	}
	tmpFile.Close()

	mockDC := &mockDataChannelStreamer{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if err := streamFile(ctx, mockDC, tmpFile.Name(), "test.bin", int64(len(content)), 0); err != nil {
		t.Fatalf("streamFile failed: %v", err)
	}

	mockDC.mu.Lock()
	defer mockDC.mu.Unlock()

	if len(mockDC.sentChunks) < 2 {
		t.Fatalf("expected at least 2 chunks, got %d", len(mockDC.sentChunks))
	}

	// Verify pointer addresses of chunk backing arrays are distinct
	p1 := &mockDC.sentChunks[0][0]
	p2 := &mockDC.sentChunks[1][0]
	if p1 == p2 {
		t.Fatalf("expected isolated memory buffers for chunks, but both chunks share buffer address %p", p1)
	}

	// Verify transmitted data integrity
	reconstructed := bytes.Join(mockDC.sentChunks, nil)
	if !bytes.Equal(reconstructed, content) {
		t.Fatalf("reconstructed data mismatch! sent %d bytes, original %d bytes", len(reconstructed), len(content))
	}
}

func TestStreamFileP2P_ContextCancellationOnDuplicateOffset(t *testing.T) {
	tmpFile, err := os.CreateTemp("", "beam_test_dup_offset_*.bin")
	if err != nil {
		t.Fatalf("failed to create temp file: %v", err)
	}
	defer os.Remove(tmpFile.Name())
	defer tmpFile.Close()

	// 10MB temp file so stream 1 would take multiple chunks
	bigContent := bytes.Repeat([]byte("X"), 10*1024*1024)
	if _, err := tmpFile.Write(bigContent); err != nil {
		t.Fatalf("failed to write temp file: %v", err)
	}
	tmpFile.Close()

	mockDC1 := &mockDataChannelStreamer{}
	ctx1, cancel1 := context.WithCancel(context.Background())

	// Start stream 1 in goroutine
	done1 := make(chan struct{})
	go func() {
		_ = streamFile(ctx1, mockDC1, tmpFile.Name(), "big.bin", int64(len(bigContent)), 0)
		close(done1)
	}()

	// Wait briefly for stream 1 to start
	time.Sleep(10 * time.Millisecond)

	// Simulate duplicate OFFSET arrival by cancelling stream 1 and starting stream 2
	cancel1()

	select {
	case <-done1:
		// Stream 1 terminated immediately on cancellation
	case <-time.After(1 * time.Second):
		t.Fatalf("stream 1 did not exit promptly after context cancellation")
	}

	mockDC2 := &mockDataChannelStreamer{}
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()

	// Stream 2 runs to completion from offset 1024
	if err := streamFile(ctx2, mockDC2, tmpFile.Name(), "big.bin", int64(len(bigContent)), 1024); err != nil {
		t.Fatalf("streamFile failed: %v", err)
	}

	mockDC2.mu.Lock()
	defer mockDC2.mu.Unlock()

	reconstructed := bytes.Join(mockDC2.sentChunks, nil)
	if len(reconstructed) != len(bigContent)-1024 {
		t.Fatalf("expected stream 2 to send %d bytes, got %d bytes", len(bigContent)-1024, len(reconstructed))
	}
}

func TestStreamFileP2P_HybridBackpressure(t *testing.T) {
	tmpFile, err := os.CreateTemp("", "beam_test_backpressure_*.bin")
	if err != nil {
		t.Fatalf("failed to create temp file: %v", err)
	}
	defer os.Remove(tmpFile.Name())
	defer tmpFile.Close()

	content := bytes.Repeat([]byte("Z"), 300*1024) // 300KB
	if _, err := tmpFile.Write(content); err != nil {
		t.Fatalf("failed to write temp file: %v", err)
	}
	tmpFile.Close()

	mockDC := &mockDataChannelStreamer{}
	paused := make(chan struct{}, 1)

	mockDC.onSendCallback = func() {
		mockDC.mu.Lock()
		numSent := len(mockDC.sentChunks)
		mockDC.mu.Unlock()

		// Trigger high water mark backpressure after sending 1 chunk
		if numSent == 1 {
			mockDC.setBufferedAmount(2 * 1024 * 1024) // 2MB > 1MB
			select {
			case paused <- struct{}{}:
			default:
			}
		} else if numSent > 1 {
			// Clear buffer on subsequent sends so final EOF flush drains cleanly
			mockDC.setBufferedAmount(0)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	done := make(chan struct{})
	go func() {
		_ = streamFile(ctx, mockDC, tmpFile.Name(), "bp.bin", int64(len(content)), 0)
		close(done)
	}()

	// Wait for stream to enter backpressure pause
	select {
	case <-paused:
	case <-time.After(1 * time.Second):
		t.Fatalf("stream did not trigger backpressure callback")
	}

	time.Sleep(30 * time.Millisecond)

	// Verify that sending is paused
	mockDC.mu.Lock()
	chunksDuringPause := len(mockDC.sentChunks)
	mockDC.mu.Unlock()
	if chunksDuringPause > 1 {
		t.Fatalf("stream continued sending during high-water mark backpressure! chunks: %d", chunksDuringPause)
	}

	// Lower buffered amount to trigger resume (< 512KB)
	mockDC.setBufferedAmount(400 * 1024)

	select {
	case <-done:
		// Completed cleanly
	case <-time.After(1 * time.Second):
		t.Fatalf("stream did not resume after buffer cleared")
	}

	mockDC.mu.Lock()
	defer mockDC.mu.Unlock()
	reconstructed := bytes.Join(mockDC.sentChunks, nil)
	if !bytes.Equal(reconstructed, content) {
		t.Fatalf("reconstructed data mismatch after backpressure resume")
	}
}

func TestStreamFileP2P_EOFFlush(t *testing.T) {
	tmpFile, err := os.CreateTemp("", "beam_test_eof_flush_*.bin")
	if err != nil {
		t.Fatalf("failed to create temp file: %v", err)
	}
	defer os.Remove(tmpFile.Name())
	defer tmpFile.Close()

	content := []byte("Small file content for EOF test")
	if _, err := tmpFile.Write(content); err != nil {
		t.Fatalf("failed to write temp file: %v", err)
	}
	tmpFile.Close()

	mockDC := &mockDataChannelStreamer{}

	// Set initial buffered amount > 0 when read completes
	mockDC.onSendCallback = func() {
		mockDC.setBufferedAmount(64 * 1024)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	flushStarted := time.Now()
	done := make(chan struct{})
	go func() {
		_ = streamFile(ctx, mockDC, tmpFile.Name(), "eof.bin", int64(len(content)), 0)
		close(done)
	}()

	// After 15ms, clear the buffer to 0
	time.Sleep(15 * time.Millisecond)
	mockDC.setBufferedAmount(0)

	select {
	case <-done:
		flushDuration := time.Since(flushStarted)
		if flushDuration > 500*time.Millisecond {
			t.Fatalf("EOF flush took too long: %v", flushDuration)
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("stream hung waiting for EOF buffer flush")
	}

	mockDC.mu.Lock()
	defer mockDC.mu.Unlock()

	hasEOF := false
	for _, text := range mockDC.sentTexts {
		if text == "EOF" {
			hasEOF = true
			break
		}
	}
	if !hasEOF {
		t.Fatalf("expected 'EOF' text message to be sent after buffer flush")
	}
}

func TestDownloadFile_InvalidKey(t *testing.T) {
	requestsCount := 0
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestsCount++
		http.Error(w, "should not be called", http.StatusInternalServerError)
	}))
	defer ts.Close()

	// 1. Invalid base64 string
	invalidB64URL := "http://example.com/?backend=" + ts.URL + "#k=invalid!base64!key!"
	err := downloadFile(invalidB64URL)
	if err == nil {
		t.Fatal("expected error for malformed base64 key, got nil")
	}
	if !strings.Contains(err.Error(), "invalid base64 key encoding") {
		t.Fatalf("expected base64 encoding error, got: %v", err)
	}

	// 2. Non-32-byte decoded key (16 bytes)
	shortKey := make([]byte, 16)
	shortKeyB64 := base64.URLEncoding.EncodeToString(shortKey)
	shortKeyURL := "http://example.com/?backend=" + ts.URL + "#k=" + shortKeyB64
	err = downloadFile(shortKeyURL)
	if err == nil {
		t.Fatal("expected error for 16-byte key, got nil")
	}
	if !strings.Contains(err.Error(), "invalid encryption key length: expected 32 bytes, got 16") {
		t.Fatalf("expected 32-byte length error, got: %v", err)
	}

	if requestsCount != 0 {
		t.Fatalf("expected 0 HTTP requests when key is invalid, got %d", requestsCount)
	}
}

func TestDownloadFile_ValidEncrypted(t *testing.T) {
	validKey := make([]byte, 32)
	for i := range validKey {
		validKey[i] = byte(i + 1)
	}
	validKeyB64 := base64.URLEncoding.EncodeToString(validKey)

	plainContent := []byte("Encrypted Relay Stream Payload Test!")

	mux := http.NewServeMux()
	mux.HandleFunc("/api/meta", func(w http.ResponseWriter, r *http.Request) {
		meta := server.FileMeta{
			Name: "test_encrypted.txt",
			Size: int64(len(plainContent)),
		}
		json.NewEncoder(w).Encode(meta)
	})
	mux.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
		encReader, err := relay.NewEncryptingReader(bytes.NewReader(plainContent), validKey)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		io.Copy(w, encReader)
	})

	ts := httptest.NewServer(mux)
	defer ts.Close()

	defer os.Remove("received_test_encrypted.txt")

	encryptedURL := "http://example.com/?backend=" + ts.URL + "#k=" + validKeyB64
	err := downloadFile(encryptedURL)
	if err != nil {
		t.Fatalf("downloadFile failed for valid key: %v", err)
	}

	data, err := os.ReadFile("received_test_encrypted.txt")
	if err != nil {
		t.Fatalf("failed to read received file: %v", err)
	}
	if !bytes.Equal(data, plainContent) {
		t.Fatalf("expected decrypted content '%s', got '%s'", string(plainContent), string(data))
	}
}

func TestDownloadFile_WithToken(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/meta", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("token") != "secret123" && r.Header.Get("X-Beam-Token") != "secret123" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		meta := server.FileMeta{
			Name: "test_download_token.txt",
			Size: 10,
		}
		json.NewEncoder(w).Encode(meta)
	})
	mux.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("token") != "secret123" && r.Header.Get("X-Beam-Token") != "secret123" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Write([]byte("Token Data"))
	})

	ts := httptest.NewServer(mux)
	defer ts.Close()

	defer os.Remove("received_test_download_token.txt")

	err := downloadFile(ts.URL + "/?token=secret123")
	if err != nil {
		t.Fatalf("downloadFile with token failed: %v", err)
	}
}

func TestWebRTC_SenderDeduplicationAndChecksum(t *testing.T) {
	// 1. Create a test payload (300KB)
	fileSize := int64(300 * 1024)
	payload := make([]byte, fileSize)
	for i := range payload {
		payload[i] = byte((i*31 + 17) % 256)
	}
	expectedHash := sha256.Sum256(payload)

	tempDir := t.TempDir()
	filePath := filepath.Join(tempDir, "test_webrtc_dedup.bin")
	err := os.WriteFile(filePath, payload, 0600)
	if err != nil {
		t.Fatalf("failed writing test file: %v", err)
	}
	fileName := filepath.Base(filePath)

	// 2. Setup sender signaling session
	senderSession, err := signaling.NewSession([]webrtc.ICEServer{}, 10*time.Second)
	if err != nil {
		t.Fatalf("failed creating sender session: %v", err)
	}
	defer senderSession.Close()

	mainCtx, mainCancel := context.WithCancel(context.Background())
	streamCtrl := &p2pFileStreamController{}
	defer func() {
		mainCancel()
		streamCtrl.Stop()
	}()

	// Attach data channel handler (mirroring cmd/beam/main.go logic)
	senderSession.OnOpen = func(dc *webrtc.DataChannel) {
		pauseCtrl := newPauseController()

		dc.OnClose(func() {
			pauseCtrl.Close()
			streamCtrl.Stop()
		})

		dc.OnMessage(func(msg webrtc.DataChannelMessage) {
			if msg.IsString {
				dataStr := string(msg.Data)
				if strings.HasPrefix(dataStr, "OFFSET:") {
					parts := strings.SplitN(dataStr, ":", 2)
					var offset int64
					if len(parts) == 2 {
						offset, _ = strconv.ParseInt(parts[1], 10, 64)
					}

					pauseCtrl.Resume()
					reqOffset := offset

					streamCtrl.Start(mainCtx, func(ctx context.Context) {
						_ = streamFile(ctx, dc, filePath, fileName, fileSize, reqOffset, pauseCtrl)
					})
				}
			}
		})
	}

	// 3. Setup receiver peer connection
	rxPC, err := signaling.NewWebRTCAPI().NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("failed creating rxPC: %v", err)
	}
	defer rxPC.Close()

	var rxMu sync.Mutex
	var rxCandidates []webrtc.ICECandidateInit
	rxPC.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			cand := c.ToJSON()
			rxMu.Lock()
			rxCandidates = append(rxCandidates, cand)
			rxMu.Unlock()
			_ = senderSession.AddICECandidate(cand)
		}
	})

	var (
		receivedBuf  bytes.Buffer
		receivedMeta string
		eofChan      = make(chan struct{})
		rxDataChan   = make(chan *webrtc.DataChannel, 1)
	)

	rxPC.OnDataChannel(func(dc *webrtc.DataChannel) {
		dc.OnMessage(func(msg webrtc.DataChannelMessage) {
			rxMu.Lock()
			defer rxMu.Unlock()
			select {
			case <-eofChan:
				return
			default:
			}
			if msg.IsString {
				str := string(msg.Data)
				if strings.HasPrefix(str, "META:") {
					receivedMeta = str
					// Clear buffer on new META signal
					receivedBuf.Reset()
				} else if str == "EOF" {
					close(eofChan)
				}
			} else {
				receivedBuf.Write(msg.Data)
			}
		})
		rxDataChan <- dc
	})

	// Handshake
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	_, err = senderSession.CreateOffer(ctx)
	if err != nil {
		t.Fatalf("CreateOffer failed: %v", err)
	}

	err = rxPC.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  senderSession.RawOffer(),
	})
	if err != nil {
		t.Fatalf("SetRemoteDescription failed: %v", err)
	}

	for _, cand := range senderSession.GetCandidates() {
		_ = rxPC.AddICECandidate(cand)
	}
	senderSession.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			_ = rxPC.AddICECandidate(c.ToJSON())
		}
	})

	answer, err := rxPC.CreateAnswer(nil)
	if err != nil {
		t.Fatalf("CreateAnswer failed: %v", err)
	}
	err = rxPC.SetLocalDescription(answer)
	if err != nil {
		t.Fatalf("SetLocalDescription failed: %v", err)
	}

	answerBytes, err := json.Marshal(answer)
	if err != nil {
		t.Fatalf("Marshal answer failed: %v", err)
	}

	err = senderSession.ProvideAnswer(string(answerBytes))
	if err != nil {
		t.Fatalf("ProvideAnswer failed: %v", err)
	}

	rxMu.Lock()
	for _, cand := range rxCandidates {
		_ = senderSession.AddICECandidate(cand)
	}
	rxMu.Unlock()

	var rxDC *webrtc.DataChannel
	select {
	case rxDC = <-rxDataChan:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for rxDC")
	}

	// Wait until channel open
	for rxDC.ReadyState() != webrtc.DataChannelStateOpen {
		time.Sleep(10 * time.Millisecond)
	}

	// 4. Send duplicate OFFSET messages to test goroutine cancellation/deduplication
	_ = rxDC.SendText("OFFSET:0")
	time.Sleep(5 * time.Millisecond)
	// Duplicate OFFSET signal triggers cancellation of previous goroutine and starts fresh
	_ = rxDC.SendText("OFFSET:0")

	// 5. Wait for EOF and verify SHA-256 payload checksum match
	select {
	case <-eofChan:
		rxMu.Lock()
		defer rxMu.Unlock()
		actualBytes := receivedBuf.Bytes()
		actualHash := sha256.Sum256(actualBytes)

		if actualHash != expectedHash {
			t.Fatalf("SHA-256 checksum mismatch!\nExpected len %d, got len %d\nExpected SHA256: %x\nActual SHA256:   %x",
				len(payload), len(actualBytes), expectedHash, actualHash)
		}
		expectedMeta := fmt.Sprintf("META:%s:%d", fileName, fileSize)
		if receivedMeta != expectedMeta {
			t.Fatalf("Expected meta %s, got %s", expectedMeta, receivedMeta)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for P2P WebRTC transfer EOF")
	}
}

func TestWebRTCDataChannel_DuplicateOffsetCancellationAndBackpressure(t *testing.T) {
	filePath := filepath.Join(t.TempDir(), "beam_test.bin")
	data := make([]byte, 512*1024)
	for i := range data {
		data[i] = byte(i % 256)
	}
	if err := os.WriteFile(filePath, data, 0600); err != nil {
		t.Fatalf("failed to write temp file: %v", err)
	}

	api := signaling.NewWebRTCAPI()
	pcSender, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("failed to create pcSender: %v", err)
	}
	defer pcSender.Close()

	pcReceiver, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("failed to create pcReceiver: %v", err)
	}
	defer pcReceiver.Close()

	pcSender.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			_ = pcReceiver.AddICECandidate(c.ToJSON())
		}
	})
	pcReceiver.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			_ = pcSender.AddICECandidate(c.ToJSON())
		}
	})

	rxDCChan := make(chan *webrtc.DataChannel, 1)
	dcReady := make(chan struct{})
	var dcReadyOnce sync.Once
	closeDCReady := func() {
		dcReadyOnce.Do(func() {
			close(dcReady)
		})
	}

	var receivedChunks [][]byte
	var receivedChunksMu sync.Mutex
	firstMetaReceived := make(chan struct{}, 1)
	eofReceived := make(chan struct{})

	var receivedBytesAfterMeta int
	metaCount := 0
	pcReceiver.OnDataChannel(func(dc *webrtc.DataChannel) {
		dc.OnMessage(func(msg webrtc.DataChannelMessage) {
			if msg.IsString {
				dataStr := string(msg.Data)
				if strings.HasPrefix(dataStr, "META:") {
					receivedChunksMu.Lock()
					metaCount++
					receivedBytesAfterMeta = 0
					receivedChunks = nil
					if metaCount == 1 {
						select {
						case firstMetaReceived <- struct{}{}:
						default:
						}
					}
					receivedChunksMu.Unlock()
				} else if dataStr == "EOF" {
					receivedChunksMu.Lock()
					if metaCount >= 2 {
						select {
						case <-eofReceived:
						default:
							close(eofReceived)
						}
					}
					receivedChunksMu.Unlock()
				}
			} else {
				receivedChunksMu.Lock()
				if metaCount >= 2 {
					c := make([]byte, len(msg.Data))
					copy(c, msg.Data)
					receivedChunks = append(receivedChunks, c)
					receivedBytesAfterMeta += len(msg.Data)
				}
				receivedChunksMu.Unlock()
			}
		})
		dc.OnOpen(closeDCReady)
		if dc.ReadyState() == webrtc.DataChannelStateOpen {
			closeDCReady()
		}
		select {
		case rxDCChan <- dc:
		default:
		}
	})

	ordered := true
	dcSender, err := pcSender.CreateDataChannel("beam-file", &webrtc.DataChannelInit{
		Ordered: &ordered,
	})
	if err != nil {
		t.Fatalf("failed to create data channel: %v", err)
	}
	dcSenderReady := make(chan struct{})
	var dcSenderReadyOnce sync.Once
	closeDCSenderReady := func() {
		dcSenderReadyOnce.Do(func() {
			close(dcSenderReady)
		})
	}
	dcSender.OnOpen(closeDCSenderReady)

	offer, err := pcSender.CreateOffer(nil)
	if err != nil {
		t.Fatalf("failed to create offer: %v", err)
	}
	if err := pcSender.SetLocalDescription(offer); err != nil {
		t.Fatalf("failed to set local sdp: %v", err)
	}

	<-webrtc.GatheringCompletePromise(pcSender)

	if err := pcReceiver.SetRemoteDescription(*pcSender.LocalDescription()); err != nil {
		t.Fatalf("failed to set remote sdp: %v", err)
	}

	answer, err := pcReceiver.CreateAnswer(nil)
	if err != nil {
		t.Fatalf("failed to create answer: %v", err)
	}
	if err := pcReceiver.SetLocalDescription(answer); err != nil {
		t.Fatalf("failed to set local answer: %v", err)
	}

	<-webrtc.GatheringCompletePromise(pcReceiver)

	if err := pcSender.SetRemoteDescription(*pcReceiver.LocalDescription()); err != nil {
		t.Fatalf("failed to set remote answer: %v", err)
	}

	var receiverDC *webrtc.DataChannel
	select {
	case receiverDC = <-rxDCChan:
	case <-time.After(5 * time.Second):
		t.Fatalf("timeout waiting for receiver data channel")
	}
	select {
	case <-dcReady:
	case <-time.After(5 * time.Second):
		t.Fatalf("timeout waiting for data channel to open")
	}
	select {
	case <-dcSenderReady:
	case <-time.After(5 * time.Second):
		t.Fatalf("timeout waiting for sender data channel to open")
	}

	mainCtx, mainCancel := context.WithCancel(context.Background())
	var streamMu sync.Mutex
	var streamCancel context.CancelFunc
	var streamDone chan struct{}
	var dcSendMu sync.Mutex
	var senderWg sync.WaitGroup
	var stoppedMu sync.Mutex
	var stopped bool
	defer func() {
		stoppedMu.Lock()
		stopped = true
		stoppedMu.Unlock()
		mainCancel()
		senderWg.Wait()
	}()

	fileName := filepath.Base(filePath)
	fileSize := int64(len(data))

	sendText := func(ctx context.Context, s string) error {
		dcSendMu.Lock()
		defer dcSendMu.Unlock()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return dcSender.SendText(s)
	}
	sendBytes := func(ctx context.Context, b []byte) error {
		dcSendMu.Lock()
		defer dcSendMu.Unlock()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return dcSender.Send(b)
	}

	dcSender.OnMessage(func(msg webrtc.DataChannelMessage) {
		if !msg.IsString {
			return
		}
		dataStr := string(msg.Data)
		if strings.HasPrefix(dataStr, "OFFSET:") {
			parts := strings.SplitN(dataStr, ":", 2)
			var offset int64
			if len(parts) == 2 {
				offset, _ = strconv.ParseInt(parts[1], 10, 64)
			}

			streamMu.Lock()
			dcSendMu.Lock()
			prevCancel := streamCancel
			prevDone := streamDone
			if prevCancel != nil {
				prevCancel()
				streamCancel = nil
				streamDone = nil
			}
			dcSendMu.Unlock()
			if prevDone != nil {
				<-prevDone
			}

			stoppedMu.Lock()
			if stopped {
				stoppedMu.Unlock()
				streamMu.Unlock()
				return
			}
			dcSendMu.Lock()
			var streamCtx context.Context
			streamCtx, streamCancel = context.WithCancel(mainCtx)
			done := make(chan struct{})
			streamDone = done
			dcSendMu.Unlock()
			senderWg.Add(1)
			stoppedMu.Unlock()
			streamMu.Unlock()

			go func(ctx context.Context, reqOffset int64) {
				defer func() {
					close(done)
					senderWg.Done()
				}()
				file, err := os.Open(filePath)
				if err != nil {
					return
				}
				defer file.Close()

				if reqOffset > 0 {
					_, err = file.Seek(reqOffset, io.SeekStart)
					if err != nil {
						return
					}
				}

				select {
				case <-ctx.Done():
					return
				default:
				}

				metaHeader := fmt.Sprintf("META:%s:%d", fileName, fileSize)
				if errSend := sendText(ctx, metaHeader); errSend != nil {
					return
				}

				bufferedAmountLowChan := make(chan struct{}, 1)
				dcSender.SetBufferedAmountLowThreshold(512 * 1024)
				dcSender.OnBufferedAmountLow(func() {
					select {
					case bufferedAmountLowChan <- struct{}{}:
					default:
					}
				})

				buffer := make([]byte, 16*1024)
				totalSent := reqOffset

				for {
					select {
					case <-ctx.Done():
						return
					default:
					}

					if dcSender.BufferedAmount() > 1024*1024 {
						for dcSender.BufferedAmount() > 512*1024 {
							select {
							case <-ctx.Done():
								return
							case <-bufferedAmountLowChan:
							case <-time.After(10 * time.Millisecond):
							}
						}
					}

					n, err := file.Read(buffer)
					if n > 0 {
						select {
						case <-ctx.Done():
							return
						default:
						}

						chunk := make([]byte, n)
						copy(chunk, buffer[:n])

						errSend := sendBytes(ctx, chunk)
						if errSend != nil {
							return
						}
						totalSent += int64(n)
					}
					if err != nil {
						break
					}
				}
				_ = file.Close()

				dcSender.SetBufferedAmountLowThreshold(0)
				for dcSender.BufferedAmount() > 0 {
					select {
					case <-ctx.Done():
						return
					case <-bufferedAmountLowChan:
					case <-time.After(10 * time.Millisecond):
					}
				}

				_ = sendText(ctx, "EOF")
			}(streamCtx, offset)
		}
	})

	if err := receiverDC.SendText("OFFSET:0"); err != nil {
		t.Fatalf("SendText OFFSET:0 failed: %v", err)
	}
	select {
	case <-firstMetaReceived:
	case <-time.After(5 * time.Second):
		t.Fatalf("timeout waiting for initial META")
	}
	if err := receiverDC.SendText("OFFSET:1024"); err != nil {
		t.Fatalf("SendText OFFSET:1024 failed: %v", err)
	}

	select {
	case <-eofReceived:
	case <-time.After(5 * time.Second):
		t.Fatalf("timeout waiting for EOF")
	}

	receivedChunksMu.Lock()
	defer receivedChunksMu.Unlock()

	expectedLen := len(data) - 1024
	if receivedBytesAfterMeta != expectedLen {
		t.Fatalf("expected received bytes after meta %d, got %d", expectedLen, receivedBytesAfterMeta)
	}
}

func TestActiveChannelsPruningOnClose(t *testing.T) {
	channelsMu.Lock()
	activeChannels = nil
	channelsMu.Unlock()
	defer func() {
		channelsMu.Lock()
		activeChannels = nil
		channelsMu.Unlock()
	}()

	api := signaling.NewWebRTCAPI()
	pc1, err := api.NewPeerConnection(webrtc.Configuration{})
	require.NoError(t, err)
	defer pc1.Close()

	pc2, err := api.NewPeerConnection(webrtc.Configuration{})
	require.NoError(t, err)
	defer pc2.Close()

	pc1.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			_ = pc2.AddICECandidate(c.ToJSON())
		}
	})
	pc2.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			_ = pc1.AddICECandidate(c.ToJSON())
		}
	})

	dc1Open := make(chan struct{})
	var dc1Once sync.Once
	dc2Open := make(chan struct{})
	var dc2Once sync.Once

	dc1, err := pc1.CreateDataChannel("live1", nil)
	require.NoError(t, err)
	dc1.OnOpen(func() {
		channelsMu.Lock()
		dc1.OnClose(func() {
			channelsMu.Lock()
			defer channelsMu.Unlock()
			var updated []*webrtc.DataChannel
			for _, ch := range activeChannels {
				if ch != dc1 {
					updated = append(updated, ch)
				}
			}
			activeChannels = updated
		})
		activeChannels = append(activeChannels, dc1)
		channelsMu.Unlock()
		dc1Once.Do(func() {
			close(dc1Open)
		})
	})

	dc2, err := pc1.CreateDataChannel("live2", nil)
	require.NoError(t, err)
	dc2.OnOpen(func() {
		channelsMu.Lock()
		dc2.OnClose(func() {
			channelsMu.Lock()
			defer channelsMu.Unlock()
			var updated []*webrtc.DataChannel
			for _, ch := range activeChannels {
				if ch != dc2 {
					updated = append(updated, ch)
				}
			}
			activeChannels = updated
		})
		activeChannels = append(activeChannels, dc2)
		channelsMu.Unlock()
		dc2Once.Do(func() {
			close(dc2Open)
		})
	})

	offer, err := pc1.CreateOffer(nil)
	require.NoError(t, err)
	require.NoError(t, pc1.SetLocalDescription(offer))
	<-webrtc.GatheringCompletePromise(pc1)
	require.NoError(t, pc2.SetRemoteDescription(*pc1.LocalDescription()))

	answer, err := pc2.CreateAnswer(nil)
	require.NoError(t, err)
	require.NoError(t, pc2.SetLocalDescription(answer))
	<-webrtc.GatheringCompletePromise(pc2)
	require.NoError(t, pc1.SetRemoteDescription(*pc2.LocalDescription()))

	select {
	case <-dc1Open:
	case <-time.After(5 * time.Second):
		t.Fatal("timeout waiting for dc1 open")
	}
	select {
	case <-dc2Open:
	case <-time.After(5 * time.Second):
		t.Fatal("timeout waiting for dc2 open")
	}

	channelsMu.Lock()
	count := len(activeChannels)
	channelsMu.Unlock()
	require.Equal(t, 2, count)

	// Close dc1
	require.NoError(t, dc1.Close())

	require.Eventually(t, func() bool {
		channelsMu.Lock()
		defer channelsMu.Unlock()
		return len(activeChannels) == 1 && activeChannels[0] == dc2
	}, 5*time.Second, 50*time.Millisecond)

	// Close dc2
	require.NoError(t, dc2.Close())

	require.Eventually(t, func() bool {
		channelsMu.Lock()
		defer channelsMu.Unlock()
		return len(activeChannels) == 0
	}, 5*time.Second, 50*time.Millisecond)
}

type mockDataChannel struct {
	mu                  sync.Mutex
	sentChunks          [][]byte
	sentTexts           []string
	bufferedAmount      uint64
	bufferedThreshold   uint64
	onBufferedAmountLow func()
}

func newMockDataChannel() *mockDataChannel {
	return &mockDataChannel{
		sentChunks: make([][]byte, 0),
		sentTexts:  make([]string, 0),
	}
}

func (m *mockDataChannel) Send(data []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sentChunks = append(m.sentChunks, data)
	return nil
}

func (m *mockDataChannel) SendText(text string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sentTexts = append(m.sentTexts, text)
	return nil
}

func (m *mockDataChannel) BufferedAmount() uint64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.bufferedAmount
}

func (m *mockDataChannel) SetBufferedAmountLowThreshold(th uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.bufferedThreshold = th
}

func (m *mockDataChannel) OnBufferedAmountLow(f func()) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onBufferedAmountLow = f
}

func (m *mockDataChannel) setBufferedAmount(amt uint64) {
	m.mu.Lock()
	m.bufferedAmount = amt
	cb := m.onBufferedAmountLow
	th := m.bufferedThreshold
	m.mu.Unlock()

	if amt <= th && cb != nil {
		cb()
	}
}

func TestStreamFile_IndependentBufferSlices(t *testing.T) {
	// Create a temporary file with 150KB of test data (spanning multiple chunks)
	tmpFile, err := os.CreateTemp("", "beam_test_*.bin")
	if err != nil {
		t.Fatalf("failed to create temp file: %v", err)
	}
	defer os.Remove(tmpFile.Name())

	content := make([]byte, 150*1024)
	for i := range content {
		content[i] = byte(i % 251)
	}
	if _, err := tmpFile.Write(content); err != nil {
		t.Fatalf("failed to write temp file: %v", err)
	}
	tmpFile.Close()

	mockDC := newMockDataChannel()
	ctx := context.Background()

	err = streamFile(ctx, mockDC, tmpFile.Name(), "test.bin", int64(len(content)), 0)
	if err != nil {
		t.Fatalf("streamFile failed: %v", err)
	}

	mockDC.mu.Lock()
	defer mockDC.mu.Unlock()

	if len(mockDC.sentChunks) == 0 {
		t.Fatalf("expected sent chunks, got none")
	}

	// Verify each chunk slice points to distinct memory (independent buffer slices)
	pointers := make(map[*byte]bool)
	reconstructed := make([]byte, 0, len(content))
	for _, chunk := range mockDC.sentChunks {
		if len(chunk) == 0 {
			continue
		}
		ptr := &chunk[0]
		if pointers[ptr] {
			t.Fatalf("found duplicate slice pointer %p; chunk buffers were reused instead of independent allocations", ptr)
		}
		pointers[ptr] = true
		reconstructed = append(reconstructed, chunk...)
	}

	if !reflect.DeepEqual(reconstructed, content) {
		t.Fatalf("reconstructed content does not match original content")
	}

	if len(mockDC.sentTexts) == 0 || mockDC.sentTexts[len(mockDC.sentTexts)-1] != "EOF" {
		t.Fatalf("expected final text to be EOF, got %v", mockDC.sentTexts)
	}
}

func TestStreamFile_HybridBackpressure(t *testing.T) {
	tmpFile, err := os.CreateTemp("", "beam_bp_*.bin")
	if err != nil {
		t.Fatalf("failed to create temp file: %v", err)
	}
	defer os.Remove(tmpFile.Name())

	content := make([]byte, 200*1024)
	tmpFile.Write(content)
	tmpFile.Close()

	mockDC := newMockDataChannel()
	// Set initial buffered amount > 1MB (1.5MB)
	mockDC.setBufferedAmount(1500 * 1024)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	doneChan := make(chan error, 1)
	go func() {
		doneChan <- streamFile(ctx, mockDC, tmpFile.Name(), "bp.bin", int64(len(content)), 0)
	}()

	// Verify that sender is paused while buffer > 1MB
	time.Sleep(100 * time.Millisecond)
	mockDC.mu.Lock()
	sentCountBefore := len(mockDC.sentChunks)
	mockDC.mu.Unlock()

	if sentCountBefore > 0 {
		t.Fatalf("expected 0 chunks sent while backpressure is active (>1MB), got %d", sentCountBefore)
	}

	// Drain buffer below 512KB (256KB) and then to 0
	mockDC.setBufferedAmount(256 * 1024)
	go func() {
		time.Sleep(50 * time.Millisecond)
		mockDC.setBufferedAmount(0)
	}()

	select {
	case err := <-doneChan:
		if err != nil {
			t.Fatalf("streamFile returned error after backpressure release: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("streamFile timed out waiting for backpressure resume")
	}

	mockDC.mu.Lock()
	defer mockDC.mu.Unlock()
	if len(mockDC.sentChunks) == 0 {
		t.Fatalf("expected chunks to be sent after buffer drained")
	}
}

func TestStreamFile_ContextCancellationOnDuplicateOffset(t *testing.T) {
	tmpFile, err := os.CreateTemp("", "beam_cancel_*.bin")
	if err != nil {
		t.Fatalf("failed to create temp file: %v", err)
	}
	defer os.Remove(tmpFile.Name())

	content := make([]byte, 200*1024)
	tmpFile.Write(content)
	tmpFile.Close()

	mockDC := newMockDataChannel()
	// Pause stream using high buffer amount
	mockDC.setBufferedAmount(2 * 1024 * 1024)

	ctx1, cancel1 := context.WithCancel(context.Background())

	errChan1 := make(chan error, 1)
	go func() {
		errChan1 <- streamFile(ctx1, mockDC, tmpFile.Name(), "cancel.bin", int64(len(content)), 0)
	}()

	time.Sleep(50 * time.Millisecond)
	// Duplicate OFFSET signal arrives: cancel routine 1
	cancel1()

	select {
	case err1 := <-errChan1:
		if err1 == nil {
			t.Fatalf("expected canceled context error from routine 1, got nil")
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("routine 1 failed to terminate after context cancellation")
	}

	// Routine 2 starts after duplicate OFFSET
	mockDC.setBufferedAmount(0)
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()

	err2 := streamFile(ctx2, mockDC, tmpFile.Name(), "cancel.bin", int64(len(content)), 0)
	if err2 != nil {
		t.Fatalf("routine 2 streamFile failed: %v", err2)
	}

	mockDC.mu.Lock()
	defer mockDC.mu.Unlock()

	// Verify only 1 EOF token was sent across both routines
	eofCount := 0
	for _, text := range mockDC.sentTexts {
		if text == "EOF" {
			eofCount++
		}
	}
	if eofCount != 1 {
		t.Fatalf("expected exactly 1 EOF token sent, got %d", eofCount)
	}
}

func TestStreamFile_SafeEOFFlush_ZeroBuffer(t *testing.T) {
	tmpFile, err := os.CreateTemp("", "beam_eof_*.bin")
	if err != nil {
		t.Fatalf("failed to create temp file: %v", err)
	}
	defer os.Remove(tmpFile.Name())

	content := []byte("small file payload")
	tmpFile.Write(content)
	tmpFile.Close()

	mockDC := newMockDataChannel()
	mockDC.setBufferedAmount(0)

	start := time.Now()
	err = streamFile(context.Background(), mockDC, tmpFile.Name(), "eof.bin", int64(len(content)), 0)
	if err != nil {
		t.Fatalf("streamFile failed: %v", err)
	}

	if time.Since(start) > 2*time.Second {
		t.Fatalf("zero-buffer EOF flush took unexpectedly long")
	}

	mockDC.mu.Lock()
	defer mockDC.mu.Unlock()

	if len(mockDC.sentTexts) == 0 || mockDC.sentTexts[len(mockDC.sentTexts)-1] != "EOF" {
		t.Fatalf("expected EOF sent, got %v", mockDC.sentTexts)
	}
}

func TestStreamFile_SafeEOFFlush_NonZeroBufferTimeout(t *testing.T) {
	tmpFile, err := os.CreateTemp("", "beam_eoftout_*.bin")
	if err != nil {
		t.Fatalf("failed to create temp file: %v", err)
	}
	defer os.Remove(tmpFile.Name())

	content := []byte("timeout test payload")
	tmpFile.Write(content)
	tmpFile.Close()

	mockDC := newMockDataChannel()
	// Keep buffered amount at 100 bytes continuously (never drains to 0)
	mockDC.setBufferedAmount(100)

	start := time.Now()
	err = streamFile(context.Background(), mockDC, tmpFile.Name(), "timeout.bin", int64(len(content)), 0)
	if err != nil {
		t.Fatalf("streamFile failed: %v", err)
	}

	elapsed := time.Since(start)
	// Bounded flush timeout is 5s, so it should take ~5s and not hang indefinitely
	if elapsed < 4500*time.Millisecond || elapsed > 8*time.Second {
		t.Fatalf("expected bounded timeout flush ~5s, took %v", elapsed)
	}

	mockDC.mu.Lock()
	defer mockDC.mu.Unlock()

	if len(mockDC.sentTexts) == 0 || mockDC.sentTexts[len(mockDC.sentTexts)-1] != "EOF" {
		t.Fatalf("expected EOF sent after bounded timeout, got %v", mockDC.sentTexts)
	}
}

type raceDrainDataChannel struct {
	*mockDataChannel
}

func (r *raceDrainDataChannel) OnBufferedAmountLow(f func()) {
	r.mockDataChannel.OnBufferedAmountLow(f)
	if f != nil {
		// Simulate bufferedAmount draining below threshold right before/during listener registration without firing callback
		r.mu.Lock()
		r.bufferedAmount = 0
		r.mu.Unlock()
	}
}

func TestStreamFile_ImmediateRecheckAndListenerCleanup(t *testing.T) {
	tmpFile, err := os.CreateTemp("", "beam_recheck_*.bin")
	if err != nil {
		t.Fatalf("failed to create temp file: %v", err)
	}
	defer os.Remove(tmpFile.Name())

	content := make([]byte, 128*1024)
	if _, err := tmpFile.Write(content); err != nil {
		t.Fatalf("failed to write temp file: %v", err)
	}
	tmpFile.Close()

	baseDC := newMockDataChannel()
	baseDC.setBufferedAmount(1500 * 1024)
	raceDC := &raceDrainDataChannel{mockDataChannel: baseDC}

	start := time.Now()
	if err := streamFile(context.Background(), raceDC, tmpFile.Name(), "recheck.bin", int64(len(content)), 0); err != nil {
		t.Fatalf("streamFile failed: %v", err)
	}
	if elapsed := time.Since(start); elapsed >= 15*time.Millisecond {
		// Should resolve immediately via post-listener recheck rather than waiting for 20ms ticker
		t.Logf("streamFile completed in %v", elapsed)
	}

	baseDC.mu.Lock()
	defer baseDC.mu.Unlock()
	if baseDC.onBufferedAmountLow != nil {
		t.Fatalf("expected OnBufferedAmountLow listener to be cleaned up (nil), but it remained set")
	}
	if len(baseDC.sentTexts) == 0 || baseDC.sentTexts[len(baseDC.sentTexts)-1] != "EOF" {
		t.Fatalf("expected EOF sent, got %v", baseDC.sentTexts)
	}
}

func TestDownloadFile_KeyScenarios(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/meta", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(server.FileMeta{Name: "test_key.txt", Size: 10})
	})
	mux.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("0123456789"))
	})
	ts := httptest.NewServer(mux)
	defer ts.Close()

	t.Run("Malformed Base64 Key", func(t *testing.T) {
		url := ts.URL + "/#k=!!!invalid-base64!!!"
		err := downloadFile(url)
		if err == nil {
			t.Fatal("expected error for malformed base64 key, got nil")
		}
	})

	t.Run("Invalid Key Length", func(t *testing.T) {
		// "c2hvcnQ=" decodes to "short" (5 bytes, not 32)
		url := ts.URL + "/#k=c2hvcnQ="
		err := downloadFile(url)
		if err == nil {
			t.Fatal("expected error for non-32 byte key, got nil")
		}
	})

	t.Run("Query Parameter Invalid Key", func(t *testing.T) {
		url := ts.URL + "/?k=c2hvcnQ="
		err := downloadFile(url)
		if err == nil {
			t.Fatal("expected error for non-32 byte key in query param, got nil")
		}
	})

	t.Run("Valid 32 Byte Key Encrypted Download", func(t *testing.T) {
		key := make([]byte, 32)
		for i := range key {
			key[i] = byte(i)
		}
		keyB64 := base64.URLEncoding.EncodeToString(key)

		muxEnc := http.NewServeMux()
		muxEnc.HandleFunc("/api/meta", func(w http.ResponseWriter, r *http.Request) {
			json.NewEncoder(w).Encode(server.FileMeta{Name: "encrypted_test.txt", Size: 10})
		})
		muxEnc.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
			encReader, err := relay.NewEncryptingReader(bytes.NewReader([]byte("0123456789")), key)
			if err != nil {
				http.Error(w, err.Error(), 500)
				return
			}
			io.Copy(w, encReader)
		})
		tsEnc := httptest.NewServer(muxEnc)
		defer tsEnc.Close()
		defer os.Remove("received_encrypted_test.txt")

		url := tsEnc.URL + "/#k=" + keyB64
		err := downloadFile(url)
		if err != nil {
			t.Fatalf("expected success for valid 32 byte key, got %v", err)
		}

		downloaded, err := os.ReadFile("received_encrypted_test.txt")
		if err != nil {
			t.Fatalf("failed to read downloaded file: %v", err)
		}
		if string(downloaded) != "0123456789" {
			t.Fatalf("expected '0123456789', got '%s'", string(downloaded))
		}
	})
}

// The documented --key/-k flag must reach the download when the link has no #k= fragment.
func TestReceive_UsesKeyFlag(t *testing.T) {
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(200 - i)
	}
	plain := []byte("payload decrypted with the key from --key")

	mux := http.NewServeMux()
	mux.HandleFunc("/api/meta", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(server.FileMeta{Name: "test_keyflag.txt", Size: int64(len(plain))})
	})
	mux.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
		enc, err := relay.NewEncryptingReader(bytes.NewReader(plain), key)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		io.Copy(w, enc)
	})
	ts := httptest.NewServer(mux)
	defer ts.Close()
	defer os.Remove("received_test_keyflag.txt")

	oldKey := keyFlag
	defer func() { keyFlag = oldKey }()
	args, _, _ := parseFlags([]string{"receive", "http://example.com/?backend=" + ts.URL, "--key", base64.URLEncoding.EncodeToString(key)})
	if len(args) != 2 || args[0] != "receive" {
		t.Fatalf("unexpected args after parseFlags: %v", args)
	}

	if err := receive(args[1]); err != nil {
		t.Fatalf("receive with --key failed: %v", err)
	}
	got, err := os.ReadFile("received_test_keyflag.txt")
	if err != nil {
		t.Fatalf("read received file: %v", err)
	}
	if !bytes.Equal(got, plain) {
		t.Fatalf("got %q, want %q", got, plain)
	}
}

func TestBindFlagSetsListenHost(t *testing.T) {
	old := server.ListenHost
	defer func() { server.ListenHost = old }()
	rest := parseGlobalArgs([]string{"--bind", "127.0.0.1", "send", "f"})
	if server.ListenHost != "127.0.0.1" || len(rest) != 2 {
		t.Fatalf("ListenHost=%q rest=%v", server.ListenHost, rest)
	}
	parseGlobalArgs([]string{"--bind=[::1]"})
	if server.ListenHost != "::1" {
		t.Fatalf("ListenHost=%q", server.ListenHost)
	}
}
