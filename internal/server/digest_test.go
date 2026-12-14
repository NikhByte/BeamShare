package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func fetchMeta(t *testing.T, ts *httptest.Server, token string) FileMeta {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/meta", nil)
	require.NoError(t, err)
	req.Header.Set("X-Beam-Token", token)
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	assert.Equal(t, "no-store", resp.Header.Get("Cache-Control"))
	var meta FileMeta
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&meta))
	return meta
}

func TestMetaReportsSHA256OnlyForTheServedFile(t *testing.T) {
	dir := t.TempDir()
	a := filepath.Join(dir, "a.bin")
	b := filepath.Join(dir, "b.bin")
	require.NoError(t, os.WriteFile(a, []byte("aaa"), 0o644))
	require.NoError(t, os.WriteFile(b, []byte("bbbb"), 0o644))

	srv, err := New(a, 1024)
	require.NoError(t, err)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	assert.Empty(t, fetchMeta(t, ts, srv.Token()).SHA256, "no digest before hashing finishes")

	srv.SetSHA256(a, "abc123")
	assert.Equal(t, "abc123", fetchMeta(t, ts, srv.Token()).SHA256)

	srv.UpdateSharedFile(b, "b.bin", 4)
	assert.Empty(t, fetchMeta(t, ts, srv.Token()).SHA256, "digest of a different file is not reported")
}
