package relay

import (
	"bytes"
	"context"
	"crypto/rand"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func postDataChunk(t *testing.T, base, session, token, query string, body []byte) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, base+"/relay/data?session="+session+query, bytes.NewReader(body))
	require.NoError(t, err)
	req.Header.Set("X-Relay-Sender-Token", token)
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	return resp
}

// A sender can split the body over several requests. Each response returns
// only after the receiver's download has taken the bytes, and the stream
// stays open until a request without more=1.
func TestHandleData_ChunkedRequestsReachReceiverInOrder(t *testing.T) {
	ts := httptest.NewServer(NewServer())
	defer ts.Close()

	client := NewClient(ts.URL)
	session, err := client.Register(context.Background())
	require.NoError(t, err)
	require.NoError(t, client.PushState(context.Background(), "offer", nil, map[string]interface{}{"name": "f", "size": float64(3 * 4096)}, nil))

	dlResp := make(chan *http.Response, 1)
	go func() {
		resp, err := http.Get(ts.URL + "/api/download?s=" + session)
		if err == nil {
			dlResp <- resp
		}
	}()
	cmd, err := client.Poll(context.Background())
	require.NoError(t, err)
	require.Equal(t, "download", cmd.Action)
	resp := <-dlResp
	defer resp.Body.Close()

	chunks := make([][]byte, 3)
	for i := range chunks {
		chunks[i] = make([]byte, 4096)
		_, _ = rand.Read(chunks[i])
	}

	got := make(chan []byte, 1)
	go func() {
		b, _ := io.ReadAll(resp.Body)
		got <- b
	}()

	first := postDataChunk(t, ts.URL, session, client.SenderToken, "&more=1", chunks[0])
	require.Equal(t, http.StatusOK, first.StatusCode)
	pipe := first.Header.Get("X-Relay-Pipe")
	require.NotEmpty(t, pipe)
	assert.Contains(t, first.Header.Get("Access-Control-Expose-Headers"), "X-Relay-Pipe")

	second := postDataChunk(t, ts.URL, session, client.SenderToken, "&more=1&pipe="+pipe, chunks[1])
	require.Equal(t, http.StatusOK, second.StatusCode)
	last := postDataChunk(t, ts.URL, session, client.SenderToken, "&pipe="+pipe, chunks[2])
	require.Equal(t, http.StatusOK, last.StatusCode)

	select {
	case b := <-got:
		assert.Equal(t, bytes.Join(chunks, nil), b)
	case <-time.After(5 * time.Second):
		t.Fatal("receiver did not get the end of the stream")
	}
}

// A continuation must not land in a pipe that a reconnecting receiver opened
// after the sender's first chunk.
func TestHandleData_ContinuationForReplacedPipeIsRejected(t *testing.T) {
	ts := httptest.NewServer(NewServer())
	defer ts.Close()

	client := NewClient(ts.URL)
	session, err := client.Register(context.Background())
	require.NoError(t, err)
	require.NoError(t, client.PushState(context.Background(), "offer", nil, map[string]interface{}{"name": "f", "size": float64(8192)}, nil))

	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()
	firstDL := make(chan *http.Response, 1)
	go func() {
		req, _ := http.NewRequestWithContext(ctx1, http.MethodGet, ts.URL+"/api/download?s="+session, nil)
		if resp, err := http.DefaultClient.Do(req); err == nil {
			firstDL <- resp
		}
	}()
	_, err = client.Poll(context.Background())
	require.NoError(t, err)
	resp1 := <-firstDL
	go io.Copy(io.Discard, resp1.Body)

	first := postDataChunk(t, ts.URL, session, client.SenderToken, "&more=1", make([]byte, 1024))
	require.Equal(t, http.StatusOK, first.StatusCode)
	pipe := first.Header.Get("X-Relay-Pipe")

	// The receiver reconnects: a new download replaces the pipe.
	secondDL := make(chan *http.Response, 1)
	go func() {
		if resp, err := http.Get(ts.URL + "/api/download?s=" + session); err == nil {
			secondDL <- resp
		}
	}()
	_, err = client.Poll(context.Background())
	require.NoError(t, err)
	resp2 := <-secondDL
	defer resp2.Body.Close()

	stale := postDataChunk(t, ts.URL, session, client.SenderToken, "&more=1&pipe="+pipe, make([]byte, 1024))
	assert.Equal(t, http.StatusConflict, stale.StatusCode)
}

func TestRegisterAdvertisesDataChunks(t *testing.T) {
	ts := httptest.NewServer(NewServer())
	defer ts.Close()
	resp, err := http.Post(ts.URL+"/relay/register", "", nil)
	require.NoError(t, err)
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	assert.Contains(t, string(b), `"data_chunks":"1"`)
}
