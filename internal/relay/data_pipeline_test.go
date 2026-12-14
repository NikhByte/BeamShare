package relay

import (
	"bytes"
	"context"
	"crypto/rand"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// startChunkedDownload registers a session, opens a receiver download and
// returns the receiver's response and the sender client.
func startChunkedDownload(t *testing.T, srv *Server) (*httptest.Server, *Client, *http.Response) {
	t.Helper()
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	client := NewClient(ts.URL)
	_, err := client.Register(context.Background())
	require.NoError(t, err)
	require.NoError(t, client.PushState(context.Background(), "offer", nil, map[string]interface{}{"name": "f", "size": float64(1)}, nil))

	dl := make(chan *http.Response, 1)
	go func() {
		resp, err := http.Get(ts.URL + "/api/download?s=" + client.SessionID)
		if err == nil {
			dl <- resp
		}
	}()
	cmd, err := client.Poll(context.Background())
	require.NoError(t, err)
	require.Equal(t, "download", cmd.Action)
	resp := <-dl
	t.Cleanup(func() { resp.Body.Close() })
	return ts, client, resp
}

func randomChunks(n, size int) [][]byte {
	chunks := make([][]byte, n)
	for i := range chunks {
		chunks[i] = make([]byte, size)
		_, _ = rand.Read(chunks[i])
	}
	return chunks
}

func readAllAsync(r io.Reader) <-chan []byte {
	got := make(chan []byte, 1)
	go func() {
		b, _ := io.ReadAll(r)
		got <- b
	}()
	return got
}

func TestRegisterAdvertisesDataPipeline(t *testing.T) {
	ts := httptest.NewServer(NewServer())
	defer ts.Close()
	resp, err := http.Post(ts.URL+"/relay/register", "", nil)
	require.NoError(t, err)
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	assert.Contains(t, string(b), `"data_pipeline":"4"`)
}

// Chunks that arrive out of order are written to the receiver in seq order.
func TestHandleData_PipelinedChunksAreWrittenInOrder(t *testing.T) {
	ts, client, resp := startChunkedDownload(t, NewServer())
	chunks := randomChunks(4, 8192)
	got := readAllAsync(resp.Body)

	first := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=0", chunks[0])
	require.Equal(t, http.StatusOK, first.StatusCode)
	pipe := first.Header.Get("X-Relay-Pipe")
	require.NotEmpty(t, pipe)

	// Send 3, 2, 1 at once; 3 is the last chunk.
	var wg sync.WaitGroup
	codes := make([]int, 4)
	for _, i := range []int{3, 2, 1} {
		i := i
		q := "&pipe=" + pipe + "&seq=" + itoa(i)
		if i < 3 {
			q += "&more=1"
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, q, chunks[i]).StatusCode
		}()
		time.Sleep(20 * time.Millisecond)
	}
	wg.Wait()
	assert.Equal(t, []int{0, 200, 200, 200}, codes)

	select {
	case b := <-got:
		assert.Equal(t, bytes.Join(chunks, nil), b)
	case <-time.After(5 * time.Second):
		t.Fatal("receiver did not get the whole stream")
	}
}

// A chunk sent again after it was written is acknowledged and dropped.
func TestHandleData_DuplicateChunkIsDropped(t *testing.T) {
	ts, client, resp := startChunkedDownload(t, NewServer())
	chunks := randomChunks(2, 4096)
	got := readAllAsync(resp.Body)

	first := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=0", chunks[0])
	require.Equal(t, http.StatusOK, first.StatusCode)
	pipe := first.Header.Get("X-Relay-Pipe")

	dup := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=0&pipe="+pipe, chunks[0])
	require.Equal(t, http.StatusOK, dup.StatusCode)
	assert.Equal(t, "1", dup.Header.Get("X-Relay-Duplicate"))

	last := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&seq=1&pipe="+pipe, chunks[1])
	require.Equal(t, http.StatusOK, last.StatusCode)
	assert.Empty(t, last.Header.Get("X-Relay-Duplicate"))

	select {
	case b := <-got:
		assert.Equal(t, bytes.Join(chunks, nil), b)
	case <-time.After(5 * time.Second):
		t.Fatal("receiver did not get the whole stream")
	}
}

func TestHandleData_ChunkTooFarAheadIsRejected(t *testing.T) {
	ts, client, resp := startChunkedDownload(t, NewServer())
	go io.Copy(io.Discard, resp.Body)
	first := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=0", []byte("a"))
	pipe := first.Header.Get("X-Relay-Pipe")
	far := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=5&pipe="+pipe, []byte("b"))
	assert.Equal(t, http.StatusBadRequest, far.StatusCode)
}

func TestHandleData_LaterChunkWithoutPipeIsRejected(t *testing.T) {
	ts, client, resp := startChunkedDownload(t, NewServer())
	go io.Copy(io.Discard, resp.Body)
	r := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=1", []byte("b"))
	assert.Equal(t, http.StatusBadRequest, r.StatusCode)
}

// A chunk whose predecessor never arrives times out without writing anything,
// and the stream still accepts the missing chunk afterwards.
func TestHandleData_WaitingChunkTimesOutAndStreamRecovers(t *testing.T) {
	srv := NewServer()
	srv.ChunkWaitTimeout = 200 * time.Millisecond
	ts, client, resp := startChunkedDownload(t, srv)
	chunks := randomChunks(3, 2048)
	got := readAllAsync(resp.Body)

	first := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=0", chunks[0])
	pipe := first.Header.Get("X-Relay-Pipe")

	late := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&seq=2&pipe="+pipe, chunks[2])
	assert.Equal(t, http.StatusGatewayTimeout, late.StatusCode)

	// The sender resends from chunk 1.
	require.Equal(t, http.StatusOK, postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=1&pipe="+pipe, chunks[1]).StatusCode)
	require.Equal(t, http.StatusOK, postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&seq=2&pipe="+pipe, chunks[2]).StatusCode)

	select {
	case b := <-got:
		assert.Equal(t, bytes.Join(chunks, nil), b)
	case <-time.After(5 * time.Second):
		t.Fatal("receiver did not get the whole stream")
	}
}

// A chunk that the sender abandons while it waits for its turn must not
// break the receiver's stream.
func TestHandleData_CancelledWaitingChunkKeepsStream(t *testing.T) {
	ts, client, resp := startChunkedDownload(t, NewServer())
	chunks := randomChunks(3, 2048)
	got := readAllAsync(resp.Body)

	first := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=0", chunks[0])
	pipe := first.Header.Get("X-Relay-Pipe")

	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/relay/data?session="+client.SessionID+"&seq=2&pipe="+pipe, bytes.NewReader(chunks[2]))
	req.Header.Set("X-Relay-Sender-Token", client.SenderToken)
	_, err := http.DefaultClient.Do(req)
	require.Error(t, err)

	// The sender resends from chunk 1. The abandoned chunk 2 may or may not
	// have reached the relay; either way the resend is accepted (as a
	// duplicate if the relay already wrote it) and the stream is intact.
	require.Equal(t, http.StatusOK, postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=1&pipe="+pipe, chunks[1]).StatusCode)
	require.Equal(t, http.StatusOK, postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&seq=2&pipe="+pipe, chunks[2]).StatusCode)

	select {
	case b := <-got:
		assert.Equal(t, bytes.Join(chunks, nil), b)
	case <-time.After(5 * time.Second):
		t.Fatal("receiver did not get the whole stream")
	}
}

// Resending the last chunk after the stream has ended is a duplicate, not 404.
func TestHandleData_ResentLastChunkAfterEndIsDuplicate(t *testing.T) {
	ts, client, resp := startChunkedDownload(t, NewServer())
	got := readAllAsync(resp.Body)
	first := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&seq=0", []byte("only"))
	require.Equal(t, http.StatusOK, first.StatusCode)
	pipe := first.Header.Get("X-Relay-Pipe")
	select {
	case b := <-got:
		assert.Equal(t, []byte("only"), b)
	case <-time.After(5 * time.Second):
		t.Fatal("receiver did not get the stream")
	}
	again := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&seq=0&pipe="+pipe, []byte("only"))
	assert.Equal(t, http.StatusOK, again.StatusCode)
	assert.Equal(t, "1", again.Header.Get("X-Relay-Duplicate"))
}

func itoa(i int) string { return string(rune('0' + i)) }

// A sender that gives up halfway through a chunk's body, after it got its
// turn, must leave the stream intact so the chunk can be sent again.
func TestHandleData_ChunkAbandonedMidBodyKeepsStream(t *testing.T) {
	ts, client, resp := startChunkedDownload(t, NewServer())
	chunks := randomChunks(3, 4096)
	got := readAllAsync(resp.Body)

	first := postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=0", chunks[0])
	pipe := first.Header.Get("X-Relay-Pipe")

	pr, pw := io.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/relay/data?session="+client.SessionID+"&more=1&seq=1&pipe="+pipe, pr)
	req.Header.Set("X-Relay-Sender-Token", client.SenderToken)
	errc := make(chan error, 1)
	go func() {
		_, err := http.DefaultClient.Do(req)
		errc <- err
	}()
	_, _ = pw.Write(chunks[1][:1000]) // half a chunk, then the sender gives up
	time.Sleep(100 * time.Millisecond)
	cancel()
	pw.CloseWithError(context.Canceled)
	require.Error(t, <-errc)
	time.Sleep(100 * time.Millisecond)

	require.Equal(t, http.StatusOK, postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&more=1&seq=1&pipe="+pipe, chunks[1]).StatusCode)
	require.Equal(t, http.StatusOK, postDataChunk(t, ts.URL, client.SessionID, client.SenderToken, "&seq=2&pipe="+pipe, chunks[2]).StatusCode)

	select {
	case b := <-got:
		assert.Equal(t, bytes.Join(chunks, nil), b)
	case <-time.After(5 * time.Second):
		t.Fatal("receiver did not get the whole stream")
	}
}
