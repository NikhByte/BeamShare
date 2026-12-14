package relay

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNextChunkSize(t *testing.T) {
	assert.Equal(t, ChunkMinBytes, NextChunkSize(1024, 10*time.Second, 1))
	assert.Equal(t, ChunkMaxBytes, NextChunkSize(8<<20, 100*time.Millisecond, 1))
	assert.Equal(t, ChunkMaxPipelinedBytes, NextChunkSize(8<<20, 100*time.Millisecond, 2))
	assert.Equal(t, 2<<20, NextChunkSize(1<<20, time.Second, 1))
}

func TestWindow_GrowsWhileThroughputRises(t *testing.T) {
	now := time.Unix(0, 0)
	w := NewWindow(4, now)
	// Each level delivers proportionally more per second.
	for level := 1; level <= 4; level++ {
		require.Equal(t, level, w.Size())
		for i := 0; i < windowGrowAfterSuccess; i++ {
			now = now.Add(time.Second)
			w.Success(level*1000, now)
		}
	}
	assert.Equal(t, 4, w.Size())
}

func TestWindow_UndoesStepThatDoesNotHelp(t *testing.T) {
	now := time.Unix(0, 0)
	w := NewWindow(4, now)
	// The same throughput at every level: a slow link where the per-request
	// cost does not matter.
	for i := 0; i < 20; i++ {
		now = now.Add(time.Second)
		w.Success(1000, now)
	}
	assert.Equal(t, 1, w.Size(), "window must not stay open when it does not raise throughput")
}

func TestWindow_FailureDropsToOne(t *testing.T) {
	now := time.Unix(0, 0)
	w := NewWindow(4, now)
	for level := 1; level <= 2; level++ {
		for i := 0; i < windowGrowAfterSuccess; i++ {
			now = now.Add(time.Second)
			w.Success(level*1000, now)
		}
	}
	require.Equal(t, 3, w.Size())
	w.Failure(now)
	assert.Equal(t, 1, w.Size())
}

// relayHarness runs a relay with an optional wrapper in front of /relay/data
// and a receiver reading the download.
type relayHarness struct {
	ts       *httptest.Server
	client   *Client
	received chan []byte
	digest   []byte // closing-frame digest (bound frames only), set before received
}

func newRelayHarness(t *testing.T, wrap func(next http.Handler) http.Handler, key []byte) *relayHarness {
	t.Helper()
	return newRelayHarnessFrames(t, wrap, key, false)
}

func newRelayHarnessFrames(t *testing.T, wrap func(next http.Handler) http.Handler, key []byte, bound bool) *relayHarness {
	t.Helper()
	hr := &relayHarness{}
	srv := NewServer()
	var h http.Handler = srv
	if wrap != nil {
		inner := h
		h = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/relay/data" {
				wrap(inner).ServeHTTP(w, r)
				return
			}
			inner.ServeHTTP(w, r)
		})
	}
	ts := httptest.NewServer(h)
	t.Cleanup(ts.Close)
	client := NewClient(ts.URL)
	client.Key = key
	_, err := client.Register(context.Background())
	require.NoError(t, err)
	require.True(t, client.DataChunks)
	require.Equal(t, DefaultMaxPipelinedChunks, client.DataPipeline)
	require.NoError(t, client.PushState(context.Background(), "offer", nil, map[string]interface{}{"name": "f", "size": float64(1)}, nil))

	received := make(chan []byte, 1)
	rctx, rcancel := context.WithCancel(context.Background())
	t.Cleanup(rcancel) // runs before ts.Close, so a receiver left waiting lets the server close
	go func() {
		req, _ := http.NewRequestWithContext(rctx, http.MethodGet, ts.URL+"/api/download?s="+client.SessionID, nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			received <- nil
			return
		}
		defer resp.Body.Close()
		var r io.Reader = resp.Body
		var dr *DecryptingReader
		if key != nil {
			if bound {
				dr, err = NewBoundDecryptingReader(resp.Body, key, 0)
			} else {
				dr, err = NewDecryptingReader(resp.Body, key)
			}
			if err != nil {
				received <- nil
				return
			}
			r = dr
		}
		b, errRead := io.ReadAll(r)
		if errRead != nil {
			received <- nil
			return
		}
		if dr != nil {
			hr.digest = dr.Digest()
		}
		received <- b
	}()
	cmd, err := client.Poll(context.Background())
	require.NoError(t, err)
	require.Equal(t, "download", cmd.Action)
	hr.ts, hr.client, hr.received = ts, client, received
	return hr
}

func (h *relayHarness) wait(t *testing.T) []byte {
	t.Helper()
	select {
	case b := <-h.received:
		return b
	case <-time.After(30 * time.Second):
		t.Fatal("receiver did not finish")
		return nil
	}
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}

func TestUploadChunked_DeliversExactBytes(t *testing.T) {
	for _, tc := range []struct {
		name string
		key  []byte
		size int
	}{
		{"plain", nil, 3*ChunkMinBytes + 17},
		{"encrypted", randomBytes(32), 3*ChunkMinBytes + 17},
		{"empty", nil, 0},
		{"one byte", randomBytes(32), 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newRelayHarness(t, nil, tc.key)
			data := randomBytes(tc.size)
			stats, err := h.client.UploadChunkedAtOffset(context.Background(), bytes.NewReader(data), 0, nil)
			require.NoError(t, err)
			got := h.wait(t)
			assert.Equal(t, sha256.Sum256(data), sha256.Sum256(got))
			assert.Equal(t, 0, stats.Resends)
		})
	}
}

// With position-bound frames the receiver gets the bytes and the sender's
// digest from the closing frame, also when a chunk had to be sent again.
func TestUploadChunked_BoundFramesCarryDigest(t *testing.T) {
	var n atomic.Int32
	failSecond := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if n.Add(1) == 2 {
				io.Copy(io.Discard, r.Body)
				http.Error(w, "edge hiccup", http.StatusBadGateway)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
	h := newRelayHarnessFrames(t, failSecond, randomBytes(32), true)
	data := randomBytes(6*ChunkMinBytes + 5)
	sum := sha256.Sum256(data)
	h.client.Digest = func() ([]byte, error) { return sum[:], nil }
	_, err := h.client.UploadChunkedAtOffset(context.Background(), bytes.NewReader(data), 0, nil)
	require.NoError(t, err)
	got := h.wait(t)
	require.NotNil(t, got)
	assert.Equal(t, sum, sha256.Sum256(got))
	assert.Equal(t, sum[:], h.digest)
}

// With a fixed cost per request (like the hosting edge adds), the window
// opens and the data still arrives intact and in order.
func TestUploadChunked_OpensWindowWhenRequestsAreSlow(t *testing.T) {
	delay := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(60 * time.Millisecond)
			next.ServeHTTP(w, r)
		})
	}
	h := newRelayHarness(t, delay, randomBytes(32))
	data := randomBytes(40 * ChunkMinBytes)
	stats, err := h.client.UploadChunkedAtOffset(context.Background(), bytes.NewReader(data), 0, nil)
	require.NoError(t, err)
	got := h.wait(t)
	assert.Equal(t, sha256.Sum256(data), sha256.Sum256(got))
	assert.Greater(t, stats.MaxWindow, 1, "window should open when each request has a fixed cost")
}

// A chunk that fails before it reaches the relay is sent again. (The first
// chunk is small and the second large, so the second request fails.)
func TestUploadChunked_ResendsFailedChunk(t *testing.T) {
	var n atomic.Int32
	failThird := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if n.Add(1) == 2 {
				io.Copy(io.Discard, r.Body)
				http.Error(w, "edge hiccup", http.StatusBadGateway)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
	h := newRelayHarness(t, failThird, nil)
	data := randomBytes(6 * ChunkMinBytes)
	stats, err := h.client.UploadChunkedAtOffset(context.Background(), bytes.NewReader(data), 0, nil)
	require.NoError(t, err)
	got := h.wait(t)
	assert.Equal(t, sha256.Sum256(data), sha256.Sum256(got))
	assert.Equal(t, 1, stats.Resends)
}

// A chunk whose answer is lost after the relay wrote it is resent, and the
// relay drops the duplicate.
func TestUploadChunked_LostAnswerIsNotWrittenTwice(t *testing.T) {
	var n atomic.Int32
	loseSecondAnswer := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if n.Add(1) == 2 {
				rec := httptest.NewRecorder()
				next.ServeHTTP(rec, r)
				http.Error(w, "answer lost", http.StatusBadGateway)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
	h := newRelayHarness(t, loseSecondAnswer, randomBytes(32))
	data := randomBytes(5 * ChunkMinBytes)
	stats, err := h.client.UploadChunkedAtOffset(context.Background(), bytes.NewReader(data), 0, nil)
	require.NoError(t, err)
	got := h.wait(t)
	assert.Equal(t, sha256.Sum256(data), sha256.Sum256(got))
	assert.Equal(t, 1, stats.Resends)
}

func TestUploadChunked_ConflictIsFatal(t *testing.T) {
	conflict := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "receiver reconnected", http.StatusConflict)
		})
	}
	h := newRelayHarness(t, conflict, nil)
	_, err := h.client.UploadChunkedAtOffset(context.Background(), bytes.NewReader(randomBytes(1000)), 0, nil)
	require.Error(t, err)
	var fatal errChunkFatal
	assert.True(t, errors.As(err, &fatal))
	assert.True(t, strings.Contains(err.Error(), "409"))
}

func TestUploadChunked_ReportsProgress(t *testing.T) {
	h := newRelayHarness(t, nil, nil)
	data := randomBytes(3 * ChunkMinBytes)
	var last int64
	calls := 0
	_, err := h.client.UploadChunkedAtOffset(context.Background(), bytes.NewReader(data), 0, func(confirmed int64) {
		assert.GreaterOrEqual(t, confirmed, last)
		last = confirmed
		calls++
	})
	require.NoError(t, err)
	h.wait(t)
	assert.Equal(t, int64(len(data)), last)
	assert.GreaterOrEqual(t, calls, 2)
}

func TestWindow_FullStartsAtMaxAndFallsBackOnFailure(t *testing.T) {
	now := time.Now()
	w := NewFullWindow(4, now)
	assert.Equal(t, 4, w.Size())
	for i := 0; i < 10; i++ {
		w.Success(1000, now.Add(time.Duration(i)*time.Second))
	}
	assert.Equal(t, 4, w.Size())
	w.Failure(now)
	assert.Equal(t, 1, w.Size())
}

func TestUploadChunked_FullWindowStartsPipelined(t *testing.T) {
	h := newRelayHarness(t, nil, nil)
	h.client.FullWindow = true
	data := randomBytes(8 * ChunkMinBytes)
	stats, err := h.client.UploadChunkedAtOffset(context.Background(), bytes.NewReader(data), 0, nil)
	require.NoError(t, err)
	assert.Equal(t, sha256.Sum256(data), sha256.Sum256(h.wait(t)))
	assert.Equal(t, DefaultMaxPipelinedChunks, stats.MaxWindow)
}
