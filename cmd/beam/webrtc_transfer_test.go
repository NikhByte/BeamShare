package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/beamshare/beam/internal/signaling"
	"github.com/pion/webrtc/v3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// setupConnectedDataChannels creates a pair of connected WebRTC PeerConnections
// with an open DataChannel between sender and receiver for testing.
func setupConnectedDataChannels(t *testing.T) (*webrtc.PeerConnection, *webrtc.PeerConnection, *webrtc.DataChannel, *webrtc.DataChannel) {
	t.Helper()

	api := signaling.NewWebRTCAPI()
	senderPC, err := api.NewPeerConnection(webrtc.Configuration{})
	require.NoError(t, err)

	receiverPC, err := api.NewPeerConnection(webrtc.Configuration{})
	require.NoError(t, err)

	var (
		mu                 sync.Mutex
		receiverRemoteSet  bool
		senderRemoteSet    bool
		pendingForReceiver []webrtc.ICECandidateInit
		pendingForSender   []webrtc.ICECandidateInit
	)

	senderPC.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			cand := c.ToJSON()
			mu.Lock()
			if receiverRemoteSet {
				_ = receiverPC.AddICECandidate(cand)
			} else {
				pendingForReceiver = append(pendingForReceiver, cand)
			}
			mu.Unlock()
		}
	})

	receiverPC.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			cand := c.ToJSON()
			mu.Lock()
			if senderRemoteSet {
				_ = senderPC.AddICECandidate(cand)
			} else {
				pendingForSender = append(pendingForSender, cand)
			}
			mu.Unlock()
		}
	})

	rxDCChan := make(chan *webrtc.DataChannel, 1)
	receiverOpen := make(chan struct{})
	var rxOpenOnce sync.Once
	receiverPC.OnDataChannel(func(dc *webrtc.DataChannel) {
		dc.OnOpen(func() {
			rxOpenOnce.Do(func() { close(receiverOpen) })
		})
		if dc.ReadyState() == webrtc.DataChannelStateOpen {
			rxOpenOnce.Do(func() { close(receiverOpen) })
		}
		rxDCChan <- dc
	})

	ordered := true
	senderDC, err := senderPC.CreateDataChannel("beam-test", &webrtc.DataChannelInit{
		Ordered: &ordered,
	})
	require.NoError(t, err)

	senderOpen := make(chan struct{})
	var txOpenOnce sync.Once
	senderDC.OnOpen(func() {
		txOpenOnce.Do(func() { close(senderOpen) })
	})
	if senderDC.ReadyState() == webrtc.DataChannelStateOpen {
		txOpenOnce.Do(func() { close(senderOpen) })
	}

	offer, err := senderPC.CreateOffer(nil)
	require.NoError(t, err)
	gatherSender := webrtc.GatheringCompletePromise(senderPC)
	require.NoError(t, senderPC.SetLocalDescription(offer))
	<-gatherSender

	require.NoError(t, receiverPC.SetRemoteDescription(*senderPC.LocalDescription()))
	mu.Lock()
	receiverRemoteSet = true
	for _, cand := range pendingForReceiver {
		_ = receiverPC.AddICECandidate(cand)
	}
	pendingForReceiver = nil
	mu.Unlock()

	answer, err := receiverPC.CreateAnswer(nil)
	require.NoError(t, err)
	gatherReceiver := webrtc.GatheringCompletePromise(receiverPC)
	require.NoError(t, receiverPC.SetLocalDescription(answer))
	<-gatherReceiver

	require.NoError(t, senderPC.SetRemoteDescription(*receiverPC.LocalDescription()))
	mu.Lock()
	senderRemoteSet = true
	for _, cand := range pendingForSender {
		_ = senderPC.AddICECandidate(cand)
	}
	pendingForSender = nil
	mu.Unlock()

	var receiverDC *webrtc.DataChannel
	select {
	case receiverDC = <-rxDCChan:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for receiver DataChannel")
	}

	select {
	case <-senderOpen:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for sender DataChannel open")
	}

	select {
	case <-receiverOpen:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for receiver DataChannel open")
	}

	return senderPC, receiverPC, senderDC, receiverDC
}

// setupSenderDataChannelHandler simulates the session.OnOpen logic from main.go
// and returns a cleanup function that cancels and waits for any active sender goroutine.
func setupSenderDataChannelHandler(dc *webrtc.DataChannel, filePath string, fileName string, fileSize int64, activeSendersCount *int32) func() {
	var senderMu sync.Mutex
	var activeCancel context.CancelFunc
	var activeDone chan struct{}
	var senderWg sync.WaitGroup
	var stopped bool

	var dcSendMu sync.Mutex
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

	cancelActive := func(markStopped bool) {
		senderMu.Lock()
		if markStopped {
			stopped = true
		}
		dcSendMu.Lock()
		if activeCancel != nil {
			activeCancel()
			activeCancel = nil
		}
		dcSendMu.Unlock()
		senderMu.Unlock()
	}

	stopSender := func() {
		cancelActive(true)
		senderWg.Wait()
	}

	dc.OnClose(func() {
		cancelActive(false)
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
			if stopped {
				senderMu.Unlock()
				return
			}
			dcSendMu.Lock()
			prevCancel := activeCancel
			prevDone := activeDone
			if prevCancel != nil {
				prevCancel()
				activeCancel = nil
			}
			dcSendMu.Unlock()
			if prevDone != nil {
				<-prevDone
			}

			if stopped {
				senderMu.Unlock()
				return
			}

			transferCtx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			dcSendMu.Lock()
			activeCancel = cancel
			activeDone = done
			dcSendMu.Unlock()
			senderWg.Add(1)
			senderMu.Unlock()

			go func(ctx context.Context, cancelFn context.CancelFunc, reqOffset int64) {
				defer func() {
					cancelFn()
					close(done)
					senderWg.Done()
				}()

				if ctx.Err() != nil {
					return
				}
				if activeSendersCount != nil {
					atomic.AddInt32(activeSendersCount, 1)
					defer atomic.AddInt32(activeSendersCount, -1)
				}

				file, err := os.Open(filePath)
				if err != nil {
					return
				}
				var closeOnce sync.Once
				closeFile := func() {
					closeOnce.Do(func() {
						_ = file.Close()
					})
				}
				defer closeFile()

				if reqOffset > 0 {
					_, err = file.Seek(reqOffset, io.SeekStart)
					if err != nil {
						return
					}
				}

				if ctx.Err() != nil {
					return
				}

				metaHeader := fmt.Sprintf("META:%s:%d", fileName, fileSize)
				if errSend := sendText(ctx, metaHeader); errSend != nil {
					return
				}

				bufferedAmountLowChan := make(chan struct{}, 1)
				dc.SetBufferedAmountLowThreshold(512 * 1024)
				dc.OnBufferedAmountLow(func() {
					select {
					case bufferedAmountLowChan <- struct{}{}:
					default:
					}
				})

				buffer := make([]byte, 64*1000) // 64KB chunk size
				totalSent := reqOffset

				for {
					select {
					case <-ctx.Done():
						return
					default:
					}

					if dc.BufferedAmount() > 512*1024 {
						for dc.BufferedAmount() > 512*1024 {
							select {
							case <-ctx.Done():
								return
							case <-bufferedAmountLowChan:
							case <-time.After(10 * time.Millisecond):
							}
						}
					}

					select {
					case <-ctx.Done():
						return
					default:
					}

					n, errRead := file.Read(buffer)
					if n > 0 {
						if ctx.Err() != nil {
							return
						}
						chunkCopy := make([]byte, n)
						copy(chunkCopy, buffer[:n])
						errSend := sendBytes(ctx, chunkCopy)
						if errSend != nil {
							return
						}
						totalSent += int64(n)
					}
					if errRead != nil {
						break
					}
				}
				closeFile()

				dc.SetBufferedAmountLowThreshold(0)
				for dc.BufferedAmount() > 0 {
					select {
					case <-ctx.Done():
						return
					case <-bufferedAmountLowChan:
					case <-time.After(10 * time.Millisecond):
					}
				}

				_ = sendText(ctx, "EOF")
			}(transferCtx, cancel, reqOffset)
		}
	})

	return stopSender
}

func TestWebRTCTransfer_DuplicateOffsetCancellation(t *testing.T) {
	tempDir := t.TempDir()
	testFile := filepath.Join(tempDir, "large_test.bin")
	fileData := make([]byte, 2*1024*1024) // 2MB test data (> 512KB backpressure threshold)
	for i := range fileData {
		fileData[i] = byte(i % 256)
	}
	require.NoError(t, os.WriteFile(testFile, fileData, 0600))

	senderPC, receiverPC, senderDC, receiverDC := setupConnectedDataChannels(t)

	var activeSenders int32
	stopSender := setupSenderDataChannelHandler(senderDC, testFile, "large_test.bin", int64(len(fileData)), &activeSenders)
	defer func() {
		receiverPC.Close()
		senderPC.Close()
		stopSender()
	}()

	var rxMu sync.Mutex
	var receivedBytes bytes.Buffer
	eofCh := make(chan struct{}, 1)
	firstChunkCh := make(chan struct{}, 1)
	metaCount := 0

	receiverDC.OnMessage(func(msg webrtc.DataChannelMessage) {
		rxMu.Lock()
		defer rxMu.Unlock()
		if msg.IsString {
			dataStr := string(msg.Data)
			if strings.HasPrefix(dataStr, "META:") {
				metaCount++
				if metaCount >= 2 {
					receivedBytes.Reset()
				}
			} else if dataStr == "EOF" && metaCount >= 2 {
				select {
				case eofCh <- struct{}{}:
				default:
				}
			}
		} else {
			if metaCount >= 2 {
				receivedBytes.Write(msg.Data)
			}
			select {
			case firstChunkCh <- struct{}{}:
			default:
			}
		}
	})

	// Send initial OFFSET:0
	require.NoError(t, receiverDC.SendText("OFFSET:0"))

	// Wait until initial stream has begun delivering data
	select {
	case <-firstChunkCh:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for first chunk of initial stream")
	}

	const offset int64 = 102400
	require.NoError(t, receiverDC.SendText(fmt.Sprintf("OFFSET:%d", offset)))

	select {
	case <-eofCh:
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for EOF after duplicate OFFSET")
	}

	// Verify replacement sender completed and active senders count returns to 0
	assert.Eventually(t, func() bool {
		return atomic.LoadInt32(&activeSenders) == 0
	}, 2*time.Second, 20*time.Millisecond)

	rxMu.Lock()
	gotBytes := receivedBytes.Bytes()
	rxMu.Unlock()

	expectedData := fileData[offset:]
	assert.Equal(t, len(expectedData), len(gotBytes), "received byte count mismatch")
	assert.Equal(t, expectedData, gotBytes, "received bytes corrupted or duplicated")
}

func TestWebRTCTransfer_BufferCloningAndIntegrity(t *testing.T) {
	tempDir := t.TempDir()
	testFile := filepath.Join(tempDir, "integrity_test.bin")

	// 1MB file size with non-repeating sequence
	fileSize := 1024 * 1024
	fileData := make([]byte, fileSize)
	for i := range fileData {
		fileData[i] = byte((i*17 + 31) % 256)
	}
	require.NoError(t, os.WriteFile(testFile, fileData, 0600))

	senderPC, receiverPC, senderDC, receiverDC := setupConnectedDataChannels(t)
	stopSender := setupSenderDataChannelHandler(senderDC, testFile, "integrity_test.bin", int64(fileSize), nil)
	defer func() {
		receiverPC.Close()
		senderPC.Close()
		stopSender()
	}()

	var rxMu sync.Mutex
	var receivedBytes bytes.Buffer
	eofCh := make(chan struct{})

	receiverDC.OnMessage(func(msg webrtc.DataChannelMessage) {
		rxMu.Lock()
		defer rxMu.Unlock()
		if msg.IsString {
			if string(msg.Data) == "EOF" {
				close(eofCh)
			}
		} else {
			receivedBytes.Write(msg.Data)
		}
	})

	require.NoError(t, receiverDC.SendText("OFFSET:0"))

	select {
	case <-eofCh:
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for EOF")
	}

	rxMu.Lock()
	gotBytes := receivedBytes.Bytes()
	rxMu.Unlock()

	require.Equal(t, len(fileData), len(gotBytes), "received data size should match original file")
	assert.Equal(t, fileData, gotBytes, "received data payload must match original file exactly without chunk corruption")
}

func TestWebRTCTransfer_BackpressureAndEOFDrain(t *testing.T) {
	tempDir := t.TempDir()
	testFile := filepath.Join(tempDir, "backpressure_test.bin")
	fileData := make([]byte, 200*1024) // 200KB
	for i := range fileData {
		fileData[i] = byte(i % 256)
	}
	require.NoError(t, os.WriteFile(testFile, fileData, 0600))

	senderPC, receiverPC, senderDC, receiverDC := setupConnectedDataChannels(t)
	stopSender := setupSenderDataChannelHandler(senderDC, testFile, "backpressure_test.bin", int64(len(fileData)), nil)
	defer func() {
		receiverPC.Close()
		senderPC.Close()
		stopSender()
	}()

	eofCh := make(chan struct{})
	var rxBytes int64

	receiverDC.OnMessage(func(msg webrtc.DataChannelMessage) {
		if msg.IsString {
			if string(msg.Data) == "EOF" {
				close(eofCh)
			}
		} else {
			atomic.AddInt64(&rxBytes, int64(len(msg.Data)))
		}
	})

	require.NoError(t, receiverDC.SendText("OFFSET:0"))

	select {
	case <-eofCh:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for EOF signal during backpressure drain test")
	}

	assert.Equal(t, int64(len(fileData)), atomic.LoadInt64(&rxBytes))
}
