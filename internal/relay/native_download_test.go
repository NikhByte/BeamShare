package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type nativeResult struct {
	header http.Header
	body   []byte
	err    error
}

func startNativeDownload(t *testing.T, encrypted bool, data []byte) (*Client, chan nativeResult) {
	t.Helper()
	ts := httptest.NewServer(NewServer())
	t.Cleanup(ts.Close)
	client := NewClient(ts.URL)
	if encrypted {
		client.Key = randomBytes(32)
	}
	sessionID, err := client.Register(context.Background())
	require.NoError(t, err)
	require.NoError(t, client.PushState(context.Background(), "", nil, map[string]interface{}{
		"name":            "beach day.jpg",
		"size":            float64(len(data)),
		"relay_encrypted": encrypted,
	}, nil))

	out := make(chan nativeResult, 1)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go func() {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/download?s="+sessionID+"&dl=1", nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			out <- nativeResult{err: err}
			return
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		out <- nativeResult{header: resp.Header, body: b, err: err}
	}()
	cmd, err := client.Poll(context.Background())
	require.NoError(t, err)
	require.Equal(t, "download", cmd.Action)
	return client, out
}

func TestNativeDownloadOfPlainSessionNamesFileAndLength(t *testing.T) {
	data := randomBytes(3*ChunkMinBytes + 11)
	client, out := startNativeDownload(t, false, data)
	client.FullWindow = true
	_, err := client.UploadChunkedAtOffset(context.Background(), bytes.NewReader(data), 0, nil)
	require.NoError(t, err)
	res := <-out
	require.NoError(t, res.err)
	assert.Equal(t, sha256.Sum256(data), sha256.Sum256(res.body))
	assert.Equal(t, strconv.Itoa(len(data)), res.header.Get("Content-Length"))
	disp, params, err := mime.ParseMediaType(res.header.Get("Content-Disposition"))
	require.NoError(t, err)
	assert.Equal(t, "attachment", disp)
	assert.Equal(t, "beach day.jpg", params["filename"])
}

func TestNativeDownloadIsNotOfferedForEncryptedSessions(t *testing.T) {
	data := randomBytes(1000)
	client, out := startNativeDownload(t, true, data)
	_, err := client.UploadChunkedAtOffset(context.Background(), bytes.NewReader(data), 0, nil)
	require.NoError(t, err)
	res := <-out
	require.NoError(t, res.err)
	assert.Empty(t, res.header.Get("Content-Disposition"))
	assert.Empty(t, res.header.Get("Content-Length"))
}
