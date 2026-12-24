package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type dummyReader struct {
	size int64
	read int64
}

func (r *dummyReader) Read(p []byte) (int, error) {
	if r.read >= r.size {
		return 0, io.EOF
	}
	rem := r.size - r.read
	n := len(p)
	if int64(n) > rem {
		n = int(rem)
	}
	for i := 0; i < n; i++ {
		p[i] = 0
	}
	r.read += int64(n)
	return n, nil
}

func TestUploadDownloadLargeFile(t *testing.T) {
	const fileSize = 1 * 1024 * 1024

	srv, err := New("", 10*1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	defer http.DefaultClient.CloseIdleConnections()

	token := srv.Token()

	t.Run("Upload large file", func(t *testing.T) {
		bodyReader, bodyWriter := io.Pipe()
		writer := multipart.NewWriter(bodyWriter)

		go func() {
			defer bodyWriter.Close()
			defer writer.Close()

			part, err := writer.CreateFormFile("file", "large_test.bin")
			require.NoError(t, err)

			_, err = io.Copy(part, &dummyReader{size: fileSize})
			require.NoError(t, err)
		}()

		req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?token="+token, bodyReader)
		require.NoError(t, err)
		req.Header.Set("Content-Type", writer.FormDataContentType())
		req.Header.Set("Authorization", "Bearer "+srv.Token())
		req.Header.Set("X-Beam-Token", srv.AuthToken())

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)

		outName := "received_large_test.bin"
		defer os.Remove(outName)

		info, err := os.Stat(outName)
		require.NoError(t, err)
		assert.Equal(t, int64(fileSize), info.Size())
		if runtime.GOOS != "windows" {
			assert.Equal(t, os.FileMode(0600), info.Mode().Perm())
		}

		srv.UpdateSharedFile(outName, "large_test.bin", int64(fileSize))

		t.Run("Download large file", func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?token="+token, nil)
			require.NoError(t, err)
			req.Header.Set("Authorization", "Bearer "+srv.SessionToken())
			req.Header.Set("X-Beam-Token", srv.AuthToken())

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusOK, resp.StatusCode)

			n, err := io.Copy(io.Discard, resp.Body)
			require.NoError(t, err)

			assert.Equal(t, int64(fileSize), n)
		})
	})
}

func TestUploadInterruptedFile(t *testing.T) {
	srv, err := New("", 10*1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	bodyReader, bodyWriter := io.Pipe()
	writer := multipart.NewWriter(bodyWriter)

	go func() {
		part, err := writer.CreateFormFile("file", "interrupted_test.bin")
		if err != nil {
			bodyWriter.CloseWithError(err)
			return
		}
		_, _ = part.Write([]byte("some initial chunk"))
		_ = bodyWriter.CloseWithError(fmt.Errorf("connection reset by peer"))
	}()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?token="+srv.Token(), bodyReader)
	require.NoError(t, err)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+srv.Token())
	req.Header.Set("X-Beam-Token", srv.AuthToken())

	resp, err := http.DefaultClient.Do(req)
	if err == nil {
		resp.Body.Close()
		assert.NotEqual(t, http.StatusOK, resp.StatusCode)
	}

	outName := "received_interrupted_test.bin"
	assert.Eventually(t, func() bool {
		_, statErr := os.Stat(outName)
		return os.IsNotExist(statErr)
	}, 1*time.Second, 10*time.Millisecond, "partial file should be removed upon interrupted upload")
}

func TestWriteLive_Truncation(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	part1 := make([]byte, 1024*1024)
	for i := range part1 {
		part1[i] = 'A'
	}
	part1[len(part1)-1] = '\n'

	part2 := []byte("hello world\n")

	srv.WriteLive(part1)
	srv.WriteLive(part2)

	backlog := srv.GetLiveBacklog()
	assert.Equal(t, part2, backlog)
}

func TestWriteLive_BackpressureDoesNotDropChunks(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	reader := srv.NewLiveStreamReader(context.Background(), 0)
	defer reader.Close()

	const chunkCount = 1100 // exceeds the reader's 1024-chunk queue
	want := strings.Builder{}
	chunks := make([][]byte, chunkCount)
	for i := 0; i < chunkCount; i++ {
		chunks[i] = []byte(fmt.Sprintf("chunk-%04d\n", i))
		want.Write(chunks[i])
	}
	writeDone := make(chan struct{})
	go func() {
		defer close(writeDone)
		for i := 0; i < chunkCount; i++ {
			srv.WriteLive(chunks[i])
		}
	}()

	var got strings.Builder
	buf := make([]byte, 64)
	for got.Len() < want.Len() {
		n, readErr := reader.Read(buf)
		require.NoError(t, readErr)
		got.Write(buf[:n])
	}

	select {
	case <-writeDone:
	case <-time.After(2 * time.Second):
		t.Fatal("live writer remained blocked after the subscriber drained the queue")
	}
	assert.Equal(t, want.String(), got.String())
}

func TestLiveStreamReader_RejectsOffsetOlderThanRetainedData(t *testing.T) {
	srv, err := New("", MinRingBufferSize)
	require.NoError(t, err)

	srv.WriteLive(bytes.Repeat([]byte{'x'}, MinRingBufferSize+16))
	reader := srv.NewLiveStreamReader(context.Background(), 1)
	defer reader.Close()

	_, err = reader.Read(make([]byte, 32))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "outside retained range")
}

func TestUploadPathTraversalAndPermissions(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	traversalFilenames := []struct {
		inputFilename    string
		expectedFilename string
	}{
		{"../../evil.sh", "received_evil.sh"},
		{"..\\..\\evil_win.bat", "received_evil_win.bat"},
		{"/absolute/path/test.txt", "received_test.txt"},
		{"nested/dir/sub/data.dat", "received_data.dat"},
		{"../../../etc/passwd", "received_passwd"},
		{"....", "received_upload.bin"},
		{"", "received_upload.bin"},
	}

	for _, tc := range traversalFilenames {
		t.Run(tc.inputFilename, func(t *testing.T) {
			bodyReader, bodyWriter := io.Pipe()
			writer := multipart.NewWriter(bodyWriter)

			go func() {
				defer bodyWriter.Close()
				defer writer.Close()

				part, err := writer.CreateFormFile("file", tc.inputFilename)
				require.NoError(t, err)
				_, err = part.Write([]byte("test content"))
				require.NoError(t, err)
			}()

			req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?token="+srv.Token(), bodyReader)
			require.NoError(t, err)
			req.Header.Set("Content-Type", writer.FormDataContentType())
			req.Header.Set("Authorization", "Bearer "+srv.Token())
			req.Header.Set("X-Beam-Token", srv.AuthToken())

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusOK, resp.StatusCode)

			info, err := os.Stat(tc.expectedFilename)
			require.NoError(t, err, "File should be created at sanitized path: %s", tc.expectedFilename)
			defer os.Remove(tc.expectedFilename)

			if runtime.GOOS != "windows" {
				assert.Equal(t, os.FileMode(0600), info.Mode().Perm())
			}
		})
	}
}

func TestLiveStream_ClientCleanupOnUpdateSharedFile(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/live/stream?token="+srv.AuthToken(), nil)
	require.NoError(t, err)

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusOK, resp.StatusCode)

	require.Eventually(t, func() bool {
		srv.mu.Lock()
		defer srv.mu.Unlock()
		return len(srv.liveClients) == 1
	}, 5*time.Second, 10*time.Millisecond)

	srv.UpdateSharedFile("new_file.txt", "new_file.txt", 100)

	srv.mu.Lock()
	clientsLen := len(srv.liveClients)
	srv.mu.Unlock()
	assert.Equal(t, 0, clientsLen)
}

func TestNewRingBuffer_Clamping(t *testing.T) {
	rbSmall := NewRingBuffer(10)
	assert.Equal(t, MinRingBufferSize, len(rbSmall.buf))

	rbLarge := NewRingBuffer(500 * 1024 * 1024)
	assert.Equal(t, MaxRingBufferSize, len(rbLarge.buf))

	rbNormal := NewRingBuffer(1024 * 1024)
	assert.Equal(t, 1024*1024, len(rbNormal.buf))
}

func TestDownload_HTTPRangeRequests(t *testing.T) {
	tmpDir := t.TempDir()
	filePath := filepath.Join(tmpDir, "rangetest.bin")
	content := []byte("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz")
	totalSize := int64(len(content))
	err := os.WriteFile(filePath, content, 0644)
	require.NoError(t, err)

	srv, err := New(filePath, 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	token := srv.SessionToken()

	// 1. Full Download without Range header
	t.Run("Full Download", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?token="+token, nil)
		require.NoError(t, err)
		req.Header.Set("X-Beam-Token", srv.AuthToken())

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, "bytes", resp.Header.Get("Accept-Ranges"))
		assert.Equal(t, fmt.Sprintf("%d", totalSize), resp.Header.Get("Content-Length"))

		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		assert.Equal(t, content, body)
	})

	t.Run("Initial Range bytes=0-9", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?token="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Range", "bytes=0-9")
		req.Header.Set("Authorization", "Bearer "+srv.Token())
		req.Header.Set("X-Beam-Token", srv.AuthToken())

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusPartialContent, resp.StatusCode)
		assert.Equal(t, "10", resp.Header.Get("Content-Length"))
		assert.Equal(t, fmt.Sprintf("bytes 0-9/%d", totalSize), resp.Header.Get("Content-Range"))

		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		assert.Equal(t, content[0:10], body)
	})

	t.Run("Resume Range bytes=20-", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?token="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Range", "bytes=20-")
		req.Header.Set("Authorization", "Bearer "+srv.Token())
		req.Header.Set("X-Beam-Token", srv.AuthToken())

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusPartialContent, resp.StatusCode)
		expectedLength := fmt.Sprintf("%d", totalSize-20)
		assert.Equal(t, expectedLength, resp.Header.Get("Content-Length"))
		assert.Equal(t, fmt.Sprintf("bytes 20-%d/%d", totalSize-1, totalSize), resp.Header.Get("Content-Range"))

		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		assert.Equal(t, content[20:], body)
	})

	t.Run("Suffix Range bytes=-10", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?token="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Range", "bytes=-10")
		req.Header.Set("Authorization", "Bearer "+srv.Token())
		req.Header.Set("X-Beam-Token", srv.AuthToken())

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusPartialContent, resp.StatusCode)
		assert.Equal(t, "10", resp.Header.Get("Content-Length"))
		assert.Equal(t, fmt.Sprintf("bytes %d-%d/%d", totalSize-10, totalSize-1, totalSize), resp.Header.Get("Content-Range"))

		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		assert.Equal(t, content[totalSize-10:], body)
	})

	t.Run("Unsatisfiable Range", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download?token="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Range", "bytes=5000-6000")
		req.Header.Set("Authorization", "Bearer "+srv.Token())
		req.Header.Set("X-Beam-Token", srv.AuthToken())

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusRequestedRangeNotSatisfiable, resp.StatusCode)
		assert.Equal(t, fmt.Sprintf("bytes */%d", totalSize), resp.Header.Get("Content-Range"))
	})

	t.Run("CORS Preflight", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodOptions, ts.URL+"/api/download?token="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "http://example.com")
		srv.AddAllowedOrigin("http://example.com")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusNoContent, resp.StatusCode)
		assert.Contains(t, resp.Header.Get("Access-Control-Allow-Headers"), "Range")
		assert.Equal(t, "http://example.com", resp.Header.Get("Access-Control-Allow-Origin"))
	})
}

func TestServer_CacheControlHeaders(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	respIndex, err := http.Get(ts.URL + "/")
	require.NoError(t, err)
	defer respIndex.Body.Close()
	assert.Equal(t, http.StatusOK, respIndex.StatusCode)
	assert.Equal(t, "no-cache", respIndex.Header.Get("Cache-Control"))

	respSW, err := http.Get(ts.URL + "/sw.js")
	require.NoError(t, err)
	defer respSW.Body.Close()
	assert.Equal(t, http.StatusOK, respSW.StatusCode)
	assert.Equal(t, "no-cache, no-store, must-revalidate", respSW.Header.Get("Cache-Control"))
	assert.Equal(t, "/", respSW.Header.Get("Service-Worker-Allowed"))
}

func TestSessionTokenAuthAndHeaderHardening(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)
	assert.Len(t, srv.Token(), 64, "Token should be a 64-char hex string (256 bits)")

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	token := srv.SessionToken()

	endpoints := []struct {
		path   string
		method string
	}{
		{"/api/meta", http.MethodGet},
		{"/api/download", http.MethodGet},
		{"/api/upload", http.MethodPost},
		{"/api/live/stream", http.MethodGet},
		{"/api/qr?url=test", http.MethodGet},
	}

	for _, ep := range endpoints {
		t.Run(fmt.Sprintf("Unauthenticated OPTIONS %s", ep.path), func(t *testing.T) {
			req, err := http.NewRequest(http.MethodOptions, ts.URL+ep.path, nil)
			require.NoError(t, err)
			req.Header.Set("Origin", "http://localhost:3000")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode, "Unauthenticated OPTIONS request must return 401")
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"), "Unauthenticated OPTIONS response must not contain wildcard CORS")
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"), "Unauthenticated OPTIONS response must not contain PNA header")
		})

		t.Run(fmt.Sprintf("Unauthenticated %s %s returns 401 without PNA", ep.method, ep.path), func(t *testing.T) {
			var req *http.Request
			if ep.method == http.MethodPost {
				var b bytes.Buffer
				writer := multipart.NewWriter(&b)
				writer.Close()
				req, err = http.NewRequest(http.MethodPost, ts.URL+ep.path, &b)
				require.NoError(t, err)
				req.Header.Set("Content-Type", writer.FormDataContentType())
			} else {
				req, err = http.NewRequest(ep.method, ts.URL+ep.path, nil)
				require.NoError(t, err)
			}

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
		})

		t.Run(fmt.Sprintf("Authenticated OPTIONS %s", ep.path), func(t *testing.T) {
			delim := "?"
			if strings.Contains(ep.path, "?") {
				delim = "&"
			}
			req, err := http.NewRequest(http.MethodOptions, ts.URL+ep.path+delim+"token="+token, nil)
			require.NoError(t, err)
			req.Header.Set("Origin", "http://localhost:3000")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusNoContent, resp.StatusCode)
			assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
			assert.NotEqual(t, "*", resp.Header.Get("Access-Control-Allow-Origin"))
		})

		t.Run(fmt.Sprintf("Unauthenticated %s %s", ep.method, ep.path), func(t *testing.T) {
			var req *http.Request
			if ep.method == http.MethodPost {
				var b bytes.Buffer
				writer := multipart.NewWriter(&b)
				writer.Close()
				req, err = http.NewRequest(http.MethodPost, ts.URL+ep.path, &b)
				require.NoError(t, err)
				req.Header.Set("Content-Type", writer.FormDataContentType())
			} else {
				req, err = http.NewRequest(ep.method, ts.URL+ep.path, nil)
				require.NoError(t, err)
			}
			req.Header.Set("Origin", "http://localhost:3000")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
			assert.NotEqual(t, "*", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.NotEqual(t, "true", resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run(fmt.Sprintf("Authenticated query token %s", ep.path), func(t *testing.T) {
			sep := "?"
			if bytes.Contains([]byte(ep.path), []byte("?")) {
				sep = "&"
			}
			reqURL := ts.URL + ep.path + sep + "token=" + srv.Token()
			var req *http.Request
			if ep.method == http.MethodPost {
				var b bytes.Buffer
				writer := multipart.NewWriter(&b)
				writer.Close()
				req, err = http.NewRequest(http.MethodPost, reqURL, &b)
				require.NoError(t, err)
				req.Header.Set("Content-Type", writer.FormDataContentType())
			} else {
				req, err = http.NewRequest(ep.method, reqURL, nil)
				require.NoError(t, err)
			}
			req.Header.Set("Origin", "http://localhost:3000")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.NotEqual(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.NotEqual(t, "*", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.NotEqual(t, "true", resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run(fmt.Sprintf("Authenticated Bearer header %s", ep.path), func(t *testing.T) {
			var req *http.Request
			if ep.method == http.MethodPost {
				var b bytes.Buffer
				writer := multipart.NewWriter(&b)
				writer.Close()
				req, err = http.NewRequest(http.MethodPost, ts.URL+ep.path, &b)
				require.NoError(t, err)
				req.Header.Set("Content-Type", writer.FormDataContentType())
			} else {
				req, err = http.NewRequest(ep.method, ts.URL+ep.path, nil)
				require.NoError(t, err)
			}
			req.Header.Set("Authorization", "Bearer "+srv.Token())
			req.Header.Set("Origin", "http://localhost:3000")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.NotEqual(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.NotEqual(t, "*", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.NotEqual(t, "true", resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run(fmt.Sprintf("Authenticated X-Beam-Token header %s", ep.path), func(t *testing.T) {
			var req *http.Request
			if ep.method == http.MethodPost {
				var b bytes.Buffer
				writer := multipart.NewWriter(&b)
				writer.Close()
				req, err = http.NewRequest(http.MethodPost, ts.URL+ep.path, &b)
				require.NoError(t, err)
				req.Header.Set("Content-Type", writer.FormDataContentType())
			} else {
				req, err = http.NewRequest(ep.method, ts.URL+ep.path, nil)
				require.NoError(t, err)
			}
			req.Header.Set("X-Beam-Token", srv.Token())
			req.Header.Set("Origin", "http://localhost:3000")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.NotEqual(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.NotEqual(t, "*", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.NotEqual(t, "true", resp.Header.Get("Access-Control-Allow-Private-Network"))
		})
	}
}

func TestSessionTokenAuth_AllEndpoints(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv)
	defer ts.Close()

	endpoints := []string{"/api/meta", "/api/download", "/api/upload", "/api/qr?url=test", "/api/live/stream", "/sw-download-pipe/test"}

	for _, ep := range endpoints {
		t.Run("Rejects missing token "+ep, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, ts.URL+ep, nil)
			require.NoError(t, err)
			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run("Rejects invalid token "+ep, func(t *testing.T) {
			sep := "?"
			if strings.Contains(ep, "?") {
				sep = "&"
			}
			req, err := http.NewRequest(http.MethodGet, ts.URL+ep+sep+"token=invalid_token", nil)
			require.NoError(t, err)
			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run("Accepts Bearer token in header "+ep, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, ts.URL+ep, nil)
			require.NoError(t, err)
			req.Header.Set("Authorization", "Bearer "+srv.Token())

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.NotEqual(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
		})
	}
}

func TestSessionTokenAuthAndCORS(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv)
	defer ts.Close()

	token := srv.SessionToken()
	require.Len(t, token, 64, "Token should be a 256-bit hex string (64 characters)")

	// 1. Unauthenticated request returns 401 Unauthorized with JSON error and NO CORS/PNA headers
	t.Run("Unauthenticated GET /api/meta returns 401", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://untrusted.com")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))

		var errResp map[string]string
		err = json.NewDecoder(resp.Body).Decode(&errResp)
		require.NoError(t, err)
		assert.Contains(t, errResp["error"], "unauthorized")
	})

	// 2. Unauthenticated OPTIONS preflight returns 401 Unauthorized without CORS/PNA
	t.Run("Unauthenticated OPTIONS /api/meta returns 401", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodOptions, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://untrusted.com")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
	})

	// 3. Authenticated via ?s= query parameter with valid local origin
	t.Run("Authenticated GET /api/meta with ?s=", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?s="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "http://localhost:3000")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
	})

	// 4. Authenticated via ?token= query parameter
	t.Run("Authenticated GET /api/meta with ?token=", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+token, nil)
		require.NoError(t, err)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 5. Authenticated via Authorization Bearer header
	t.Run("Authenticated GET /api/meta with Authorization Bearer header", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+token)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 6. Authenticated via X-Beam-Token header
	t.Run("Authenticated GET /api/meta with X-Beam-Token header", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("X-Beam-Token", token)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 7. Invalid token returns 401
	t.Run("Invalid Token", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/api/meta?token=invalidtoken123")
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	})

	// 8. Static files accessible without token
	staticPaths := []string{
		"/",
		"/sw.js",
		"/robots.txt",
		"/sitemap.xml",
	}

	for _, path := range staticPaths {
		t.Run("Static Unauthenticated GET "+path, func(t *testing.T) {
			resp, err := http.Get(ts.URL + path)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusOK, resp.StatusCode)
		})
	}

	// 9. Explicitly trusted origin access without token
	t.Run("Trusted Origin GET /api/meta without token", func(t *testing.T) {
		srv.SetTrustedOrigins([]string{"https://app.beamshare.io"})

		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://app.beamshare.io")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, "https://app.beamshare.io", resp.Header.Get("Access-Control-Allow-Origin"))
	})
}

func TestLiveStream_ConcurrentSubscribersStress(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	token := srv.Token()

	const numSubscribers = 30
	const numMessages = 20

	var wg sync.WaitGroup
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	receivedCounts := make([]int64, numSubscribers)

	// Launch concurrent SSE subscribers with valid session token
	for i := 0; i < numSubscribers; i++ {
		wg.Add(1)
		go func(subIdx int) {
			defer wg.Done()
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/live/stream?token="+token, nil)
			if err != nil {
				return
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				return
			}
			defer resp.Body.Close()

			buf := make([]byte, 1024)
			for {
				n, err := resp.Body.Read(buf)
				if n > 0 {
					atomic.AddInt64(&receivedCounts[subIdx], int64(n))
				}
				if err != nil {
					return
				}
			}
		}(i)
	}

	require.Eventually(t, func() bool {
		srv.mu.Lock()
		defer srv.mu.Unlock()
		return len(srv.liveClients) == numSubscribers
	}, 5*time.Second, 20*time.Millisecond)

	for m := 0; m < numMessages; m++ {
		msg := fmt.Sprintf("event-message-%04d\n", m)
		srv.WriteLive([]byte(msg))
		time.Sleep(5 * time.Millisecond)
	}

	require.Eventually(t, func() bool {
		for i := 0; i < numSubscribers; i++ {
			if atomic.LoadInt64(&receivedCounts[i]) == 0 {
				return false
			}
		}
		return true
	}, 5*time.Second, 20*time.Millisecond)

	cancel()
	wg.Wait()

	require.Eventually(t, func() bool {
		srv.mu.Lock()
		defer srv.mu.Unlock()
		return len(srv.liveClients) == 0
	}, 5*time.Second, 20*time.Millisecond)
}
func TestSessionTokenAuth(t *testing.T) {
	tmpDir := t.TempDir()
	filePath := filepath.Join(tmpDir, "authtest.txt")
	err := os.WriteFile(filePath, []byte("secret content"), 0644)
	require.NoError(t, err)

	srv, err := New(filePath, 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Request without token -> 401 Unauthorized
	t.Run("No token returns 401", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/api/download")
		require.NoError(t, err)
		defer resp.Body.Close()
		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
	})

	// 2. Request with invalid token -> 401 Unauthorized
	t.Run("Invalid token returns 401", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer invalidtoken")
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	})

	// 3. Request with valid Bearer token -> 200 OK
	t.Run("Valid Bearer token returns 200", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+srv.Token())
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 4. Request with valid X-Beam-Token header -> 200 OK
	t.Run("Valid X-Beam-Token returns 200", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("X-Beam-Token", srv.Token())
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 5. Request with valid query parameter token -> 200 OK
	t.Run("Valid query param token returns 200", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/api/meta?token=" + srv.Token())
		require.NoError(t, err)
		defer resp.Body.Close()
		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 6. Index page injects meta beam-token for local hosts but not untrusted Host headers
	t.Run("Index injects beam-token only for trusted local hosts", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/")
		require.NoError(t, err)
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		require.NoError(t, err)
		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, "nosniff", resp.Header.Get("X-Content-Type-Options"))
		assert.Contains(t, string(body), `<meta name="beam-token" content="`+srv.Token()+`" />`)

		rebindReq, err := http.NewRequest(http.MethodGet, ts.URL+"/", nil)
		require.NoError(t, err)
		rebindReq.Host = "rebind.malicious-website.com:8080"
		rebindResp, err := http.DefaultClient.Do(rebindReq)
		require.NoError(t, err)
		rebindBody, err := io.ReadAll(rebindResp.Body)
		rebindResp.Body.Close()
		require.NoError(t, err)
		assert.Equal(t, http.StatusOK, rebindResp.StatusCode)
		assert.NotContains(t, string(rebindBody), "beam-token")
	})
}

func TestCORSAccessControl(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	token := srv.Token()

	// 1. Request from trusted local origin -> returns Access-Control-Allow-Origin: <origin>
	t.Run("Allowed local origin", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "http://localhost:3000")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
		assert.NotEqual(t, "*", resp.Header.Get("Access-Control-Allow-Origin"))
	})

	// 2. Unauthenticated request from untrusted external domain -> rejected with 401 and no CORS headers
	t.Run("Untrusted external origin rejected", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://malicious-website.com")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
	})
}

func TestServer_SessionBearerTokenAndStrictCORS(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Unauthenticated requests must return 401 Unauthorized
	endpoints := []string{
		"/api/meta",
		"/api/download",
		"/api/upload",
		"/api/live/stream",
		"/api/qr?url=test",
	}

	for _, ep := range endpoints {
		t.Run("401 Unauthorized "+ep, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, ts.URL+ep, nil)
			require.NoError(t, err)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
			assert.NotEqual(t, "*", resp.Header.Get("Access-Control-Allow-Origin"))
		})
	}

	// 2. Authenticated requests with Bearer header must succeed
	t.Run("Bearer token header auth /api/meta", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+srv.Token())

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
	})

	// 3. Strict CORS Origin headers
	t.Run("Untrusted unauthenticated origin blocked", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://malicious-attacker.com")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
	})

	t.Run("Wildcard origin rejected", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+srv.Token(), nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "*")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
	})

	t.Run("Trusted origin accepted", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+srv.Token(), nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "http://localhost:8080")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, "http://localhost:8080", resp.Header.Get("Access-Control-Allow-Origin"))
		assert.Equal(t, "Origin", resp.Header.Get("Vary"))
	})
}

func TestAuthMiddleware_TokenAuthentication(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv)
	defer ts.Close()

	token := srv.Token()
	require.NotEmpty(t, token)

	// 1. Unauthenticated request -> 401 Unauthorized
	t.Run("Missing token -> 401", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
	})

	t.Run("Invalid token -> 401", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token=invalid_token_123456", nil)
		require.NoError(t, err)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	})

	// 2. Valid token via ?token=
	t.Run("Valid token via ?token=", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+token, nil)
		require.NoError(t, err)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 3. Valid token via ?s=
	t.Run("Valid token via ?s=", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?s="+token, nil)
		require.NoError(t, err)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 4. Valid token via X-Beam-Token header
	t.Run("Valid token via X-Beam-Token header", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("X-Beam-Token", token)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 5. Valid token via Authorization: Bearer <token>
	t.Run("Valid token via Authorization header", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+token)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 6. Public static routes -> 200 without token
	t.Run("Public static routes accessible without token", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/")
		require.NoError(t, err)
		defer resp.Body.Close()
		assert.Equal(t, http.StatusOK, resp.StatusCode)

		respSW, err := http.Get(ts.URL + "/sw.js")
		require.NoError(t, err)
		defer respSW.Body.Close()
		assert.Equal(t, http.StatusOK, respSW.StatusCode)
	})
}

func TestCORSAndPNA_PreflightAndOriginValidation(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv)
	defer ts.Close()

	token := srv.Token()

	t.Run("Preflight OPTIONS without token -> 401 Unauthorized, no CORS headers", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodOptions, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://malicious-website.com")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
	})

	t.Run("Preflight OPTIONS with token -> 204 No Content with hardened CORS headers", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodOptions, ts.URL+"/api/meta?token="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "http://localhost:3000")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusNoContent, resp.StatusCode)
		assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
	})
}

func TestLiveStreamReader_ContinuousStreaming(t *testing.T) {
	srv, err := New("", 10*1024*1024)
	require.NoError(t, err)

	srv.WriteLive([]byte("backlog 1\n"))

	reader := srv.NewLiveStreamReader(context.Background(), 0)
	defer reader.Close()

	buf := make([]byte, 1024)

	// Read initial backlog
	n, err := reader.Read(buf)
	require.NoError(t, err)
	assert.Equal(t, "backlog 1\n", string(buf[:n]))

	// Asynchronously write live chunks
	go func() {
		time.Sleep(20 * time.Millisecond)
		srv.WriteLive([]byte("live chunk 2\n"))
		time.Sleep(20 * time.Millisecond)
		srv.CloseLive()
	}()

	// Read live chunk
	n, err = reader.Read(buf)
	require.NoError(t, err)
	assert.Equal(t, "live chunk 2\n", string(buf[:n]))

	// Read EOF after CloseLive
	_, err = reader.Read(buf)
	assert.Equal(t, io.EOF, err)
}

func TestLiveStreamReader_WithOffset(t *testing.T) {
	srv, err := New("", 10*1024*1024)
	require.NoError(t, err)

	srv.WriteLive([]byte("0123456789"))

	reader := srv.NewLiveStreamReader(context.Background(), 5)
	defer reader.Close()

	buf := make([]byte, 1024)

	n, err := reader.Read(buf)
	require.NoError(t, err)
	assert.Equal(t, "56789", string(buf[:n]))

	go func() {
		time.Sleep(10 * time.Millisecond)
		srv.WriteLive([]byte("next"))
		srv.CloseLive()
	}()

	n, err = reader.Read(buf)
	require.NoError(t, err)
	assert.Equal(t, "next", string(buf[:n]))

	_, err = reader.Read(buf)
	assert.Equal(t, io.EOF, err)
}

func TestLiveStreamReader_CloseAndCleanup(t *testing.T) {
	srv, err := New("", 10*1024*1024)
	require.NoError(t, err)

	reader := srv.NewLiveStreamReader(context.Background(), 0)

	srv.mu.Lock()
	clientCount := len(srv.liveClients)
	srv.mu.Unlock()
	assert.Equal(t, 1, clientCount)

	err = reader.Close()
	require.NoError(t, err)

	srv.mu.Lock()
	clientCount = len(srv.liveClients)
	srv.mu.Unlock()
	assert.Equal(t, 0, clientCount)

	buf := make([]byte, 100)
	_, err = reader.Read(buf)
	assert.Equal(t, io.EOF, err)
}
func TestConcurrentMetaDownloadUpdateSharedFile(t *testing.T) {
	tmpDir := t.TempDir()
	filePath1 := filepath.Join(tmpDir, "file1.txt")
	filePath2 := filepath.Join(tmpDir, "file2.txt")
	content1 := []byte("content of file 1")
	content2 := []byte("content of file 2 - larger size")

	require.NoError(t, os.WriteFile(filePath1, content1, 0644))
	require.NoError(t, os.WriteFile(filePath2, content2, 0644))

	srv, err := New(filePath1, 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	token := srv.Token()
	const iterations = 100
	var wg sync.WaitGroup

	// Goroutine 1: Continuously update shared file state
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < iterations; i++ {
			if i%2 == 0 {
				srv.UpdateSharedFile(filePath1, "file1.txt", int64(len(content1)))
			} else {
				srv.UpdateSharedFile(filePath2, "file2.txt", int64(len(content2)))
			}
			time.Sleep(500 * time.Microsecond)
		}
	}()

	// Goroutine 2: Continuously request /api/meta
	wg.Add(1)
	go func() {
		defer wg.Done()
		client := &http.Client{Timeout: 2 * time.Second}
		for i := 0; i < iterations; i++ {
			resp, err := client.Get(ts.URL + "/api/meta?token=" + token)
			if err == nil {
				assert.Equal(t, http.StatusOK, resp.StatusCode)
				var meta FileMeta
				if err := json.NewDecoder(resp.Body).Decode(&meta); err == nil {
					assert.Contains(t, []string{"file1.txt", "file2.txt"}, meta.Name)
				}
				resp.Body.Close()
			}
			time.Sleep(500 * time.Microsecond)
		}
	}()

	// Goroutine 3: Continuously request /api/download
	wg.Add(1)
	go func() {
		defer wg.Done()
		client := &http.Client{Timeout: 2 * time.Second}
		for i := 0; i < iterations; i++ {
			resp, err := client.Get(ts.URL + "/api/download?token=" + token)
			if err == nil {
				assert.Equal(t, http.StatusOK, resp.StatusCode)
				_, _ = io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
			}
			time.Sleep(500 * time.Microsecond)
		}
	}()

	wg.Wait()
}

func TestSessionTokenAuthentication_BearerAndTokenParam(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Verify authToken length and generation
	assert.NotEmpty(t, srv.AuthToken())
	assert.Equal(t, 64, len(srv.AuthToken())) // 256 bits = 32 bytes = 64 hex chars

	endpoints := []string{
		"/api/meta",
		"/api/download",
		"/api/upload",
		"/api/live/stream",
		"/api/qr?url=http%3A%2F%2Ftest",
	}

	// 1. Unauthenticated requests must return 401 Unauthorized with JSON error
	for _, path := range endpoints {
		t.Run("401 Unauthenticated "+path, func(t *testing.T) {
			method := http.MethodGet
			if path == "/api/upload" {
				method = http.MethodPost
			}
			req, err := http.NewRequest(method, ts.URL+path, nil)
			require.NoError(t, err)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Equal(t, "application/json", resp.Header.Get("Content-Type"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
			assert.NotEqual(t, "*", resp.Header.Get("Access-Control-Allow-Origin"))

			var errJson map[string]string
			err = json.NewDecoder(resp.Body).Decode(&errJson)
			require.NoError(t, err)
			assert.NotEmpty(t, errJson["error"])
		})
	}

	// 2. Invalid token must return 401
	t.Run("401 Invalid Token", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("X-Beam-Token", "invalid_token_12345")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	})

	// 3. Authenticated via X-Beam-Token header
	t.Run("Auth via X-Beam-Token Header", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("X-Beam-Token", srv.AuthToken())

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 4. Authenticated via Authorization: Bearer header
	t.Run("Auth via Authorization Bearer Header", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+srv.AuthToken())

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 5. Authenticated via token query parameter
	t.Run("Auth via token Query Param", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+srv.AuthToken(), nil)
		require.NoError(t, err)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 6. Origin reflection & CORS headers
	t.Run("Origin Reflection without Wildcard", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+srv.AuthToken(), nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "http://localhost:3000")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
		assert.Equal(t, "Origin", resp.Header.Get("Vary"))
	})
}

func TestConcurrentMetaDownloadUpdateSharedFile_Race(t *testing.T) {
	tmpDir := t.TempDir()

	file1Path := filepath.Join(tmpDir, "file1.txt")
	file2Path := filepath.Join(tmpDir, "file2.pdf")
	file1Content := []byte("Hello World File 1 Data")
	file2Content := []byte("Hello World File 2 Data PDF format")

	require.NoError(t, os.WriteFile(file1Path, file1Content, 0644))
	require.NoError(t, os.WriteFile(file2Path, file2Content, 0644))

	srv, err := New(file1Path, 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Mux())
	defer ts.Close()

	if tr, ok := ts.Client().Transport.(*http.Transport); ok {
		tr.MaxIdleConns = 64
		tr.MaxIdleConnsPerHost = 64
	}

	stopCh := make(chan struct{})
	var wg sync.WaitGroup

	// Concurrently query /api/meta
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			client := ts.Client()
			for {
				select {
				case <-stopCh:
					return
				default:
					resp, err := client.Get(ts.URL + "/api/meta?token=" + srv.Token())
					if err == nil {
						assert.Equal(t, http.StatusOK, resp.StatusCode)
						assert.Equal(t, "application/json", resp.Header.Get("Content-Type"))
						var meta FileMeta
						assert.NoError(t, json.NewDecoder(resp.Body).Decode(&meta))
						_, _ = io.Copy(io.Discard, resp.Body)
						resp.Body.Close()
					}
					time.Sleep(time.Millisecond)
				}
			}
		}()
	}

	// Concurrently query /api/download
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			client := ts.Client()
			for {
				select {
				case <-stopCh:
					return
				default:
					resp, err := client.Get(ts.URL + "/api/download?token=" + srv.Token())
					if err == nil {
						assert.Equal(t, http.StatusOK, resp.StatusCode)
						body, err := io.ReadAll(resp.Body)
						resp.Body.Close()
						assert.NoError(t, err)
						assert.NotEmpty(t, body)
					}
					time.Sleep(time.Millisecond)
				}
			}
		}()
	}

	// Concurrently mutate state via UpdateSharedFile
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			toggle := false
			for {
				select {
				case <-stopCh:
					return
				default:
					if toggle {
						srv.UpdateSharedFile(file1Path, "file1.txt", int64(len(file1Content)))
					} else {
						srv.UpdateSharedFile(file2Path, "file2.pdf", int64(len(file2Content)))
					}
					toggle = !toggle
					time.Sleep(2 * time.Millisecond)
				}
			}
		}(i)
	}

	// Run stress test for 500 milliseconds
	time.Sleep(500 * time.Millisecond)
	close(stopCh)
	wg.Wait()
}

func TestConcurrentUpdateAndHandlers(t *testing.T) {
	tmpDir := t.TempDir()
	file1Path := filepath.Join(tmpDir, "file1.txt")
	file2Path := filepath.Join(tmpDir, "file2.txt")

	require.NoError(t, os.WriteFile(file1Path, []byte("content for file 1"), 0600))
	require.NoError(t, os.WriteFile(file2Path, []byte("content for file 2 - longer data"), 0600))

	srv, err := New(file1Path, 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Mux())
	defer ts.Close()

	token := srv.Token()
	var wg sync.WaitGroup
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	// Goroutine 1: Concurrently update shared file state
	wg.Add(1)
	go func() {
		defer wg.Done()
		i := 0
		for {
			select {
			case <-ctx.Done():
				return
			default:
				if i%2 == 0 {
					srv.UpdateSharedFile(file1Path, "file1.txt", 18)
				} else {
					srv.UpdateSharedFile(file2Path, "file2.txt", 32)
				}
				i++
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	// Goroutine 2: Concurrently call /api/meta
	wg.Add(1)
	go func() {
		defer wg.Done()
		client := ts.Client()
		for {
			select {
			case <-ctx.Done():
				return
			default:
				resp, err := client.Get(ts.URL + "/api/meta?s=" + token)
				if err == nil {
					assert.Equal(t, http.StatusOK, resp.StatusCode)
					io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	// Goroutine 3: Concurrently call /api/download
	wg.Add(1)
	go func() {
		defer wg.Done()
		client := ts.Client()
		for {
			select {
			case <-ctx.Done():
				return
			default:
				resp, err := client.Get(ts.URL + "/api/download?s=" + token)
				if err == nil {
					assert.Equal(t, http.StatusOK, resp.StatusCode)
					io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	wg.Wait()
}

func TestConcurrentMetaAndDownloadDuringUpload(t *testing.T) {
	tmpDir := t.TempDir()
	filePath := filepath.Join(tmpDir, "test.bin")
	err := os.WriteFile(filePath, []byte("initial file content"), 0644)
	require.NoError(t, err)

	srv, err := New(filePath, 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	token := srv.Token()
	stop := make(chan struct{})
	var wg sync.WaitGroup

	// Goroutine 1: Rapidly update shared file metadata
	wg.Add(1)
	go func() {
		defer wg.Done()
		i := 0
		for {
			select {
			case <-stop:
				return
			default:
				i++
				newFile := filepath.Join(tmpDir, fmt.Sprintf("file_%d.bin", i))
				content := fmt.Sprintf("content_%d", i)
				_ = os.WriteFile(newFile, []byte(content), 0644)
				srv.UpdateSharedFile(newFile, fmt.Sprintf("file_%d.bin", i), int64(len(content)))
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	// Goroutine 2: Query /api/meta concurrently
	wg.Add(1)
	go func() {
		defer wg.Done()
		client := &http.Client{Timeout: 1 * time.Second}
		for {
			select {
			case <-stop:
				return
			default:
				resp, err := client.Get(ts.URL + "/api/meta?token=" + token)
				if err == nil {
					_, _ = io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
			}
		}
	}()

	// Goroutine 3: Query /api/download concurrently
	wg.Add(1)
	go func() {
		defer wg.Done()
		client := &http.Client{Timeout: 1 * time.Second}
		for {
			select {
			case <-stop:
				return
			default:
				resp, err := client.Get(ts.URL + "/api/download?token=" + token)
				if err == nil {
					_, _ = io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
			}
		}
	}()

	time.Sleep(500 * time.Millisecond)
	close(stop)
	wg.Wait()
}

func TestCORSOriginValidation(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	validOrigins := []string{
		"http://localhost:3000",
		"http://127.0.0.1:8080",
		"http://192.168.1.50:8080",
		"http://10.0.0.5:3000",
		"http://beam.local:8080",
	}

	for _, origin := range validOrigins {
		t.Run("ValidOrigin_"+origin, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+srv.Token(), nil)
			require.NoError(t, err)
			req.Header.Set("Origin", origin)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusOK, resp.StatusCode)
			assert.Equal(t, origin, resp.Header.Get("Access-Control-Allow-Origin"))
		})
	}

	invalidOrigins := []string{
		"http://evil.com",
		"https://attacker.org",
		"http://8.8.8.8:8080",
	}

	for _, origin := range invalidOrigins {
		t.Run("InvalidOrigin_"+origin, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+srv.Token(), nil)
			require.NoError(t, err)
			req.Header.Set("Origin", origin)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.NotEqual(t, origin, resp.Header.Get("Access-Control-Allow-Origin"))
			assert.NotEqual(t, "*", resp.Header.Get("Access-Control-Allow-Origin"))
		})
	}
}

func TestSessionToken_GenerationAndValidation(t *testing.T) {
	srv1, err := New("", 1024*1024)
	require.NoError(t, err)

	srv2, err := New("", 1024*1024)
	require.NoError(t, err)

	assert.NotEmpty(t, srv1.Token())
	assert.NotEmpty(t, srv2.Token())
	assert.Equal(t, 64, len(srv1.Token()), "256-bit token encoded as hex should be 64 characters")
	assert.NotEqual(t, srv1.Token(), srv2.Token(), "each instance must generate a unique session token")
	assert.Contains(t, srv1.LocalURL(), "?token="+srv1.Token())
}

func TestSessionToken_Generation(t *testing.T) {
	srv1, err := New("", 1024*1024)
	require.NoError(t, err)
	tok1 := srv1.Token()
	assert.Len(t, tok1, 64, "Token should be 64 hex characters (256-bit)")

	srv2, err := New("", 1024*1024)
	require.NoError(t, err)
	tok2 := srv2.Token()
	assert.Len(t, tok2, 64)
	assert.NotEqual(t, tok1, tok2, "Tokens across server instances must be distinct")
}

func TestSessionToken_Authentication(t *testing.T) {
	tmpDir := t.TempDir()
	filePath := filepath.Join(tmpDir, "authtest.txt")
	require.NoError(t, os.WriteFile(filePath, []byte("secret content"), 0644))

	srv, err := New(filePath, 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Mux())
	defer ts.Close()

	token := srv.Token()

	endpoints := []struct {
		name   string
		path   string
		method string
	}{
		{"meta", "/api/meta", http.MethodGet},
		{"download", "/api/download", http.MethodGet},
		{"upload", "/api/upload", http.MethodPost},
		{"qr", "/api/qr?url=test", http.MethodGet},
	}

	for _, ep := range endpoints {
		t.Run("Unauthenticated "+ep.name, func(t *testing.T) {
			req, err := http.NewRequest(ep.method, ts.URL+ep.path, nil)
			require.NoError(t, err)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		})

		t.Run("Invalid Token "+ep.name, func(t *testing.T) {
			path := ep.path
			if strings.Contains(path, "?") {
				path += "&token=invalidtoken123"
			} else {
				path += "?token=invalidtoken123"
			}
			req, err := http.NewRequest(ep.method, ts.URL+path, nil)
			require.NoError(t, err)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		})

		t.Run("Valid Query Token "+ep.name, func(t *testing.T) {
			path := ep.path
			if strings.Contains(path, "?") {
				path += "&token=" + token
			} else {
				path += "?token=" + token
			}
			var req *http.Request
			var err error
			if ep.method == http.MethodPost {
				var b bytes.Buffer
				writer := multipart.NewWriter(&b)
				part, pErr := writer.CreateFormFile("file", "test.txt")
				require.NoError(t, pErr)
				_, _ = part.Write([]byte("test"))
				writer.Close()
				defer os.Remove("received_test.txt")
				req, err = http.NewRequest(http.MethodPost, ts.URL+path, &b)
				require.NoError(t, err)
				req.Header.Set("Content-Type", writer.FormDataContentType())
			} else {
				req, err = http.NewRequest(ep.method, ts.URL+path, nil)
				require.NoError(t, err)
			}

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusOK, resp.StatusCode)
		})

		t.Run("Valid Bearer Header Token "+ep.name, func(t *testing.T) {
			var req *http.Request
			var err error
			if ep.method == http.MethodPost {
				var b bytes.Buffer
				writer := multipart.NewWriter(&b)
				part, pErr := writer.CreateFormFile("file", "test.txt")
				require.NoError(t, pErr)
				_, _ = part.Write([]byte("test"))
				writer.Close()
				defer os.Remove("received_test.txt")
				req, err = http.NewRequest(http.MethodPost, ts.URL+ep.path, &b)
				require.NoError(t, err)
				req.Header.Set("Content-Type", writer.FormDataContentType())
			} else {
				req, err = http.NewRequest(ep.method, ts.URL+ep.path, nil)
				require.NoError(t, err)
			}
			req.Header.Set("Authorization", "Bearer "+token)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusOK, resp.StatusCode)
		})
	}
}

func TestSessionTokenAuthentication(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	t.Run("No Token", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/api/download")
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	})

	t.Run("Invalid Token", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer invalid-token")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	})

	t.Run("Valid Bearer Token", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/download", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+srv.Token())

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	t.Run("Valid Query Token", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/api/download?token=" + srv.Token())
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	endpoints := []struct {
		name   string
		method string
		path   string
	}{
		{"Meta", http.MethodGet, "/api/meta"},
		{"Download", http.MethodGet, "/api/download"},
		{"Upload", http.MethodPost, "/api/upload"},
		{"LiveStream", http.MethodGet, "/api/live/stream"},
		{"QR", http.MethodGet, "/api/qr?url=http://example.com"},
	}

	for _, ep := range endpoints {
		t.Run("Unauthenticated_"+ep.name, func(t *testing.T) {
			req, err := http.NewRequest(ep.method, ts.URL+ep.path, nil)
			require.NoError(t, err)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run("Unauthenticated_Preflight_"+ep.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodOptions, ts.URL+ep.path, nil)
			require.NoError(t, err)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run("Authenticated_Query_"+ep.name, func(t *testing.T) {
			sep := "?"
			if strings.Contains(ep.path, "?") {
				sep = "&"
			}
			req, err := http.NewRequest(ep.method, ts.URL+ep.path+sep+"s="+srv.SessionToken(), nil)
			require.NoError(t, err)
			req.Header.Set("Origin", "http://localhost:3000")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.NotEqual(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run("Authenticated_Header_"+ep.name, func(t *testing.T) {
			req, err := http.NewRequest(ep.method, ts.URL+ep.path, nil)
			require.NoError(t, err)
			req.Header.Set("X-Beam-Token", srv.SessionToken())
			req.Header.Set("Origin", "http://localhost:3000")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.NotEqual(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run("Authenticated_Preflight_"+ep.name, func(t *testing.T) {
			sep := "?"
			if strings.Contains(ep.path, "?") {
				sep = "&"
			}
			req, err := http.NewRequest(http.MethodOptions, ts.URL+ep.path+sep+"s="+srv.SessionToken(), nil)
			require.NoError(t, err)
			req.Header.Set("Origin", "http://localhost:3000")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusNoContent, resp.StatusCode)
			assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})
	}
}

func TestConcurrentSharedFieldsDataRace(t *testing.T) {
	tmpDir := t.TempDir()
	fPath1 := filepath.Join(tmpDir, "test1.txt")
	fPath2 := filepath.Join(tmpDir, "test2.txt")
	require.NoError(t, os.WriteFile(fPath1, []byte("initial content"), 0644))
	require.NoError(t, os.WriteFile(fPath2, []byte("updated content"), 0644))

	srv, err := New(fPath1, 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Mux())
	defer ts.Close()

	token := srv.Token()
	var wg sync.WaitGroup
	stopCh := make(chan struct{})

	// Goroutine 1: Continuously update shared file state
	wg.Add(1)
	go func() {
		defer wg.Done()
		i := 0
		for {
			select {
			case <-stopCh:
				return
			default:
				if i%2 == 0 {
					srv.UpdateSharedFile(fPath1, "test1.txt", 15)
				} else {
					srv.UpdateSharedFile(fPath2, "test2.txt", 15)
				}
				i++
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	// Goroutine 2: Continuously query /api/meta
	wg.Add(1)
	go func() {
		defer wg.Done()
		client := ts.Client()
		for {
			select {
			case <-stopCh:
				return
			default:
				resp, err := client.Get(ts.URL + "/api/meta?token=" + token)
				if err == nil {
					assert.Equal(t, http.StatusOK, resp.StatusCode)
					io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	// Goroutine 3: Continuously query /api/download
	wg.Add(1)
	go func() {
		defer wg.Done()
		client := ts.Client()
		for {
			select {
			case <-stopCh:
				return
			default:
				resp, err := client.Get(ts.URL + "/api/download?token=" + token)
				if err == nil {
					assert.Equal(t, http.StatusOK, resp.StatusCode)
					io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	// Let the concurrent operations execute for 500ms
	time.Sleep(500 * time.Millisecond)
	close(stopCh)
	wg.Wait()
}

func TestConcurrentUpdateSharedFile(t *testing.T) {
	tmpDir := t.TempDir()
	filePath := filepath.Join(tmpDir, "testfile.txt")
	require.NoError(t, os.WriteFile(filePath, []byte("hello world"), 0600))

	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Mux())
	defer ts.Close()

	client := ts.Client()
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()

	var wg sync.WaitGroup

	// Continuous GET /api/meta
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-ctx.Done():
				return
			default:
				req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/meta?token="+srv.Token(), nil)
				if reqErr != nil {
					return
				}
				resp, err := client.Do(req)
				if err == nil {
					assert.Equal(t, http.StatusOK, resp.StatusCode)
					io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	// Continuous GET /api/download
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-ctx.Done():
				return
			default:
				req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/download?token="+srv.Token(), nil)
				if reqErr != nil {
					return
				}
				resp, err := client.Do(req)
				if err == nil {
					assert.Equal(t, http.StatusOK, resp.StatusCode)
					io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	// Continuous UpdateSharedFile
	wg.Add(1)
	go func() {
		defer wg.Done()
		i := 0
		for {
			select {
			case <-ctx.Done():
				return
			default:
				i++
				fileName := fmt.Sprintf("file_%d.txt", i)
				srv.UpdateSharedFile(filePath, fileName, int64(100+i))
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	wg.Wait()
}

func TestSessionTokenAuth_UnauthenticatedRejection(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Mux())
	defer ts.Close()

	endpoints := []struct {
		path   string
		method string
	}{
		{"/api/meta", http.MethodGet},
		{"/api/download", http.MethodGet},
		{"/api/upload", http.MethodPost},
		{"/api/live/stream", http.MethodGet},
		{"/api/qr?url=http://example.com", http.MethodGet},
	}

	for _, ep := range endpoints {
		t.Run("GET/POST "+ep.path+" without token", func(t *testing.T) {
			req, err := http.NewRequest(ep.method, ts.URL+ep.path, nil)
			require.NoError(t, err)
			req.Header.Set("Origin", "http://evil.com")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run("OPTIONS "+ep.path+" without token", func(t *testing.T) {
			req, err := http.NewRequest(http.MethodOptions, ts.URL+ep.path, nil)
			require.NoError(t, err)
			req.Header.Set("Origin", "http://evil.com")

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})
	}
}

func TestCORS_DynamicOriginReflection(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Mux())
	defer ts.Close()

	token := srv.Token()
	testOrigin := "http://localhost:3000"

	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+token, nil)
	require.NoError(t, err)
	req.Header.Set("Origin", testOrigin)

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusOK, resp.StatusCode)
	assert.Equal(t, testOrigin, resp.Header.Get("Access-Control-Allow-Origin"))
	assert.Equal(t, "Origin", resp.Header.Get("Vary"))
	assert.NotEqual(t, "*", resp.Header.Get("Access-Control-Allow-Origin"))
}

func TestSessionTokenAuth_DynamicCORS(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Mux())
	defer ts.Close()

	token := srv.Token()
	origin := "http://localhost:3000"

	t.Run("Header X-Beam-Token authentication and dynamic origin", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("X-Beam-Token", token)
		req.Header.Set("Origin", origin)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, origin, resp.Header.Get("Access-Control-Allow-Origin"))
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
	})

	t.Run("Header Authorization Bearer authentication", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Origin", origin)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, origin, resp.Header.Get("Access-Control-Allow-Origin"))
	})

	t.Run("Query parameter ?token= authentication", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Origin", origin)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, origin, resp.Header.Get("Access-Control-Allow-Origin"))
	})

	t.Run("Authenticated OPTIONS preflight", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodOptions, ts.URL+"/api/meta?s="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Origin", origin)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusNoContent, resp.StatusCode)
		assert.Equal(t, origin, resp.Header.Get("Access-Control-Allow-Origin"))
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		assert.Contains(t, resp.Header.Get("Access-Control-Allow-Methods"), "GET")
	})
}

func TestSessionTokenAuth_TokenInvalidationOnShutdown(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Mux())
	defer ts.Close()

	token := srv.Token()
	require.NotEmpty(t, token)
	assert.Len(t, token, 64) // 256 bits = 32 bytes = 64 hex chars

	// Invalidate on shutdown
	err = srv.Shutdown(context.Background())
	require.NoError(t, err)

	assert.Empty(t, srv.Token())

	// Request with old token should now fail with 401
	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?s="+token, nil)
	require.NoError(t, err)

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()

	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
}

func TestAuthMiddleware(t *testing.T) {
	srv, err := New("", 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	token := srv.Token()
	require.NotEmpty(t, token)
	assert.Len(t, token, 64)

	// 1. Unauthenticated requests receive 401 Unauthorized and zero CORS/PNA headers
	apiEndpoints := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/meta"},
		{http.MethodGet, "/api/download"},
		{http.MethodPost, "/api/upload"},
		{http.MethodGet, "/api/live/stream"},
		{http.MethodGet, "/api/qr?url=test"},
	}

	for _, ep := range apiEndpoints {
		t.Run("Unauthenticated "+ep.method+" "+ep.path, func(t *testing.T) {
			req, err := http.NewRequest(ep.method, ts.URL+ep.path, nil)
			require.NoError(t, err)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})

		t.Run("Unauthenticated OPTIONS "+ep.path, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodOptions, ts.URL+ep.path, nil)
			require.NoError(t, err)

			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()

			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
			assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
		})
	}

	// 2. Token via Query Parameter ?token=
	t.Run("Auth via ?token=", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token="+token, nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "http://localhost:3000")

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, "http://localhost:3000", resp.Header.Get("Access-Control-Allow-Origin"))
		assert.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
	})

	// 3. Token via Query Parameter ?s=
	t.Run("Auth via ?s=", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?s="+token, nil)
		require.NoError(t, err)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 4. Token via Header X-Beam-Token
	t.Run("Auth via X-Beam-Token header", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("X-Beam-Token", token)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 5. Token via Authorization: Bearer <token>
	t.Run("Auth via Authorization Bearer header", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+token)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})

	// 6. Invalid token returns 401 Unauthorized
	t.Run("Invalid Token", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta?token=invalidtoken123", nil)
		require.NoError(t, err)

		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	})

	// 7. Static endpoints accessible without token
	t.Run("Static endpoints public", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/")
		require.NoError(t, err)
		resp.Body.Close()
		assert.Equal(t, http.StatusOK, resp.StatusCode)

		respSW, err := http.Get(ts.URL + "/sw.js")
		require.NoError(t, err)
		respSW.Body.Close()
		assert.Equal(t, http.StatusOK, respSW.StatusCode)
	})
}

func TestConcurrentMetaDownloadAndUpload(t *testing.T) {
	tmpDir := t.TempDir()
	filePath := filepath.Join(tmpDir, "testfile.txt")
	require.NoError(t, os.WriteFile(filePath, []byte("hello world"), 0644))

	srv, err := New(filePath, 1024*1024)
	require.NoError(t, err)

	ts := httptest.NewServer(srv.Mux())
	defer ts.Close()

	httpClient := &http.Client{
		Timeout: 2 * time.Second,
		Transport: &http.Transport{
			MaxIdleConns:        32,
			MaxIdleConnsPerHost: 32,
		},
	}
	defer httpClient.CloseIdleConnections()

	var wg sync.WaitGroup
	stopCh := make(chan struct{})

	// Routine 1: call UpdateSharedFile repeatedly
	wg.Add(1)
	go func() {
		defer wg.Done()
		i := 0
		for {
			select {
			case <-stopCh:
				return
			default:
				i++
				newName := fmt.Sprintf("file_%d.txt", i)
				srv.UpdateSharedFile(filePath, newName, int64(100+i))
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	// Routine 2: query /api/meta concurrently
	for k := 0; k < 5; k++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stopCh:
					return
				default:
					resp, err := httpClient.Get(ts.URL + "/api/meta?token=" + srv.Token())
					if err == nil {
						assert.Equal(t, http.StatusOK, resp.StatusCode)
						_, _ = io.Copy(io.Discard, resp.Body)
						resp.Body.Close()
					}
					time.Sleep(500 * time.Microsecond)
				}
			}
		}()
	}

	// Routine 3: query /api/download concurrently
	for k := 0; k < 5; k++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stopCh:
					return
				default:
					resp, err := httpClient.Get(ts.URL + "/api/download?token=" + srv.Token())
					if err == nil {
						assert.Equal(t, http.StatusOK, resp.StatusCode)
						_, _ = io.Copy(io.Discard, resp.Body)
						resp.Body.Close()
					}
					time.Sleep(500 * time.Microsecond)
				}
			}
		}()
	}

	time.Sleep(200 * time.Millisecond)
	close(stopCh)
	wg.Wait()
}

func TestConcurrentMetaAndDownloadWithUpdateSharedFile(t *testing.T) {
	tmpDir := t.TempDir()
	alphaPath := filepath.Join(tmpDir, "alpha.txt")
	betaPath := filepath.Join(tmpDir, "beta.pdf")
	alphaContent := []byte("alpha file payload")
	betaContent := []byte("beta file payload with pdf mime")

	require.NoError(t, os.WriteFile(alphaPath, alphaContent, 0600))
	require.NoError(t, os.WriteFile(betaPath, betaContent, 0600))

	srv, err := New("", 64*1024)
	require.NoError(t, err)
	srv.WriteLive([]byte("initial live stream line\n"))

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	httpClient := &http.Client{
		Timeout: 2 * time.Second,
		Transport: &http.Transport{
			MaxIdleConns:        32,
			MaxIdleConnsPerHost: 32,
		},
	}
	defer httpClient.CloseIdleConnections()

	token := srv.Token()
	stopCh := make(chan struct{})
	var wg sync.WaitGroup

	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; ; i++ {
			select {
			case <-stopCh:
				return
			default:
				if i%2 == 0 {
					srv.UpdateSharedFile(alphaPath, "alpha.txt", int64(len(alphaContent)))
				} else {
					srv.UpdateSharedFile(betaPath, "beta.pdf", int64(len(betaContent)))
				}
				time.Sleep(1 * time.Millisecond)
			}
		}
	}()

	for k := 0; k < 4; k++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stopCh:
					return
				default:
					resp, err := httpClient.Get(ts.URL + "/api/meta?token=" + token)
					if err == nil {
						assert.Equal(t, http.StatusOK, resp.StatusCode)
						var meta FileMeta
						if assert.NoError(t, json.NewDecoder(resp.Body).Decode(&meta)) {
							switch meta.Name {
							case "live.log":
								assert.Equal(t, int64(-1), meta.Size)
							case "alpha.txt":
								assert.Equal(t, int64(len(alphaContent)), meta.Size)
								assert.Equal(t, "text/plain", meta.MIME)
							case "beta.pdf":
								assert.Equal(t, int64(len(betaContent)), meta.Size)
								assert.Equal(t, "application/pdf", meta.MIME)
							default:
								t.Errorf("unexpected file metadata name: %q", meta.Name)
							}
						}
						_, _ = io.Copy(io.Discard, resp.Body)
						resp.Body.Close()
					}
					time.Sleep(1 * time.Millisecond)
				}
			}
		}()
	}

	for k := 0; k < 4; k++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stopCh:
					return
				default:
					resp, err := httpClient.Get(ts.URL + "/api/download?token=" + token)
					if err == nil {
						assert.Equal(t, http.StatusOK, resp.StatusCode)
						body, readErr := io.ReadAll(resp.Body)
						resp.Body.Close()
						assert.NoError(t, readErr)
						assert.NotEmpty(t, body)
					}
					time.Sleep(1 * time.Millisecond)
				}
			}
		}()
	}

	time.Sleep(250 * time.Millisecond)
	close(stopCh)
	wg.Wait()
}

func captureServerStdout(t *testing.T, fn func()) string {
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
	fn()
	w.Close()
	os.Stdout = old
	return <-done
}

func TestDownloadReportsLANHTTPCompletion(t *testing.T) {
	p := filepath.Join(t.TempDir(), "report.bin")
	if err := os.WriteFile(p, bytes.Repeat([]byte("x"), 4096), 0o644); err != nil {
		t.Fatal(err)
	}
	srv, err := New(p, 0)
	if err != nil {
		t.Fatal(err)
	}

	out := captureServerStdout(t, func() {
		req := httptest.NewRequest(http.MethodGet, "/api/download?token="+srv.Token(), nil)
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, req)
		if rr.Code != http.StatusOK || rr.Body.Len() != 4096 {
			t.Fatalf("status=%d len=%d", rr.Code, rr.Body.Len())
		}
	})
	if !strings.Contains(out, "Transfer complete via LAN HTTP: 4.0 KB") {
		t.Fatalf("expected LAN HTTP completion summary, got %q", out)
	}

	out = captureServerStdout(t, func() {
		req := httptest.NewRequest(http.MethodHead, "/api/download?token="+srv.Token(), nil)
		srv.ServeHTTP(httptest.NewRecorder(), req)
	})
	if strings.Contains(out, "Transfer complete") {
		t.Fatalf("HEAD must not report a completed transfer, got %q", out)
	}
}

func TestNewRejectsDirectory(t *testing.T) {
	if _, err := New(t.TempDir(), 0); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("expected New to reject a directory, got %v", err)
	}
}

func TestDownloadInRangesReportsOnceWhenWholeFileSent(t *testing.T) {
	p := filepath.Join(t.TempDir(), "big.bin")
	if err := os.WriteFile(p, bytes.Repeat([]byte("y"), 3000), 0o644); err != nil {
		t.Fatal(err)
	}
	srv, err := New(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Shutdown(context.Background())
	get := func(rng string) {
		req := httptest.NewRequest(http.MethodGet, "/api/download?token="+srv.Token(), nil)
		if rng != "" {
			req.Header.Set("Range", rng)
		}
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, req)
		if rr.Code != http.StatusOK && rr.Code != http.StatusPartialContent {
			t.Fatalf("range %q: status=%d", rng, rr.Code)
		}
	}
	out := captureServerStdout(t, func() {
		get("bytes=0-999")
		get("bytes=2000-2999")
		get("bytes=500-1499") // overlapping retry
	})
	if strings.Count(out, "Receiver connected") != 1 {
		t.Fatalf("only the request from byte 0 starts a download: %q", out)
	}
	if strings.Contains(out, "Transfer complete") {
		t.Fatalf("bytes 1500-1999 were never sent, so nothing is complete: %q", out)
	}
	out = captureServerStdout(t, func() { get("bytes=1500-1999") })
	if !strings.Contains(out, "Transfer complete via LAN HTTP: 2.9 KB") || !strings.Contains(out, "over 4 requests") {
		t.Fatalf("expected one whole-file summary, got %q", out)
	}
	if strings.Contains(out, "Receiver connected") {
		t.Fatalf("a later part is not a new receiver: %q", out)
	}
	// A plain GET is a new download and completes in one request.
	out = captureServerStdout(t, func() { get("") })
	if strings.Count(out, "Receiver connected (download #2)") != 1 || strings.Count(out, "Transfer complete") != 1 || strings.Contains(out, "requests") {
		t.Fatalf("got %q", out)
	}
	// HEAD requests are neither downloads nor progress.
	out = captureServerStdout(t, func() {
		req := httptest.NewRequest(http.MethodHead, "/api/download?token="+srv.Token(), nil)
		srv.ServeHTTP(httptest.NewRecorder(), req)
	})
	if out != "" {
		t.Fatalf("HEAD printed %q", out)
	}
}

func TestByteCoverage(t *testing.T) {
	var c byteCoverage
	c.add(10, 20)
	c.add(0, 5)
	if c.covers(20) {
		t.Fatal("gap 5-10 is not covered")
	}
	c.add(5, 10)
	if !c.covers(20) || c.covers(21) {
		t.Fatalf("spans %v", c.spans)
	}
	c.add(3, 3) // empty
	if len(c.spans) != 1 {
		t.Fatalf("spans %v", c.spans)
	}
	var empty byteCoverage
	if empty.covers(0) {
		t.Fatal("an empty file is reported by the plain path, not coverage")
	}
}

func TestContentDispositionEscapesNames(t *testing.T) {
	cases := map[string]string{
		"plain.bin":       "attachment; filename=plain.bin",
		"a b.txt":         `attachment; filename="a b.txt"`,
		`we"ird é 漢字.txt`: "attachment; filename*=utf-8''we%22ird%20%C3%A9%20%E6%BC%A2%E5%AD%97.txt",
		"new\nline.txt":   "attachment; filename*=utf-8''new%0Aline.txt",
	}
	for name, want := range cases {
		got := contentDisposition(name)
		if got != want {
			t.Errorf("%q: got %q, want %q", name, got, want)
		}
		if _, params, err := mime.ParseMediaType(got); err != nil || params["filename"] != name {
			t.Errorf("%q: header %q parses back to %q (%v)", name, got, params["filename"], err)
		}
	}
}

func TestDownloadHeaderKeepsUnusualFileName(t *testing.T) {
	name := `we"ird é 漢字.txt`
	p := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(p, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv, err := New(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Shutdown(context.Background())
	captureServerStdout(t, func() {
		req := httptest.NewRequest(http.MethodGet, "/api/download?token="+srv.Token(), nil)
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, req)
		_, params, err := mime.ParseMediaType(rr.Header().Get("Content-Disposition"))
		if err != nil || params["filename"] != name {
			t.Fatalf("Content-Disposition %q -> %q (%v)", rr.Header().Get("Content-Disposition"), params["filename"], err)
		}
	})
}

func TestServerHardening(t *testing.T) {
	p := filepath.Join(t.TempDir(), "f.bin")
	os.WriteFile(p, []byte("x"), 0o644)
	srv, err := New(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	if srv.srv.ReadHeaderTimeout != ReadHeaderTimeout || ReadHeaderTimeout <= 0 {
		t.Fatalf("ReadHeaderTimeout = %v", srv.srv.ReadHeaderTimeout)
	}
	// The port in the link is held from the moment the server exists.
	if _, err := net.Listen("tcp", fmt.Sprintf(":%d", srv.Port())); err == nil {
		t.Fatal("the advertised port was free before Serve; another process could take it")
	}
	if err := srv.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	// Shutdown before Serve releases the port.
	ln, err := net.Listen("tcp", fmt.Sprintf(":%d", srv.Port()))
	if err != nil {
		t.Fatalf("port still held after Shutdown: %v", err)
	}
	ln.Close()
}

func TestBindAddressIsListenedOnAndAdvertised(t *testing.T) {
	old := ListenHost
	ListenHost = "127.0.0.1"
	defer func() { ListenHost = old }()
	p := filepath.Join(t.TempDir(), "f.bin")
	os.WriteFile(p, []byte("x"), 0o644)
	srv, err := New(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Shutdown(context.Background())
	if got := srv.ln.Addr().(*net.TCPAddr).IP.String(); got != "127.0.0.1" {
		t.Fatalf("listening on %s", got)
	}
	if !strings.HasPrefix(srv.LocalURLWithToken(), fmt.Sprintf("http://127.0.0.1:%d/", srv.Port())) {
		t.Fatalf("link %s does not use the bind address", srv.LocalURLWithToken())
	}
}

func TestSlowHeadersAreCutOff(t *testing.T) {
	p := filepath.Join(t.TempDir(), "f.bin")
	os.WriteFile(p, []byte("x"), 0o644)
	srv, err := New(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	srv.srv.ReadHeaderTimeout = 200 * time.Millisecond
	go srv.Serve()
	defer srv.Shutdown(context.Background())
	conn, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", srv.Port()))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.Write([]byte("GET / HTTP/1.1\r\nHost: x\r\n")) // never finishes the headers
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	buf := make([]byte, 512)
	start := time.Now()
	for {
		if _, err := conn.Read(buf); err != nil {
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				t.Fatal("server kept a connection with unfinished headers open")
			}
			break
		}
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("connection closed only after %v", time.Since(start))
	}
}
