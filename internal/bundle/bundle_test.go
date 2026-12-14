package bundle

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var jpegHead = []byte{0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, 'J', 'F', 'I', 'F'}

func writePhoto(t *testing.T, dir, name string, body []byte) string {
	t.Helper()
	p := filepath.Join(dir, name)
	require.NoError(t, os.WriteFile(p, body, 0o644))
	return p
}

func jpeg(n int, seed byte) []byte {
	b := append([]byte{}, jpegHead...)
	for len(b) < n {
		b = append(b, seed+byte(len(b)))
	}
	return b[:n]
}

func TestBundleStreamRoundTrip(t *testing.T) {
	dir := t.TempDir()
	a := jpeg(70000, 1)
	b := append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}, bytes.Repeat([]byte{7}, 500)...)
	sub := filepath.Join(dir, "sub")
	require.NoError(t, os.Mkdir(sub, 0o755))
	pa := writePhoto(t, dir, "a.JPG", a)
	pb := writePhoto(t, sub, "a.jpg", b) // same name, other folder

	bd, err := New([]string{pa, pb})
	require.NoError(t, err)
	assert.Equal(t, "2 photos", bd.DisplayName())
	assert.Equal(t, []string{"a.JPG", "a (2).jpg"}, []string{bd.Manifest.Photos[0].Name, bd.Manifest.Photos[1].Name})

	r, err := bd.Open()
	require.NoError(t, err)
	defer r.Close()
	stream, err := io.ReadAll(r)
	require.NoError(t, err)
	assert.Equal(t, bd.Size(), int64(len(stream)))

	m, hdr, err := ParseHeader(bytes.NewReader(stream))
	require.NoError(t, err)
	assert.Equal(t, bd.Manifest.Photos[0].Name, m.Photos[0].Name)
	assert.Equal(t, a, stream[hdr:hdr+int64(len(a))])
	assert.Equal(t, b, stream[hdr+int64(len(a)):])

	// Seeking anywhere (resume) gives the same bytes.
	for _, off := range []int64{0, 5, hdr, hdr + 1, hdr + int64(len(a)) - 1, hdr + int64(len(a)), bd.Size() - 1} {
		_, err := r.Seek(off, io.SeekStart)
		require.NoError(t, err)
		rest, err := io.ReadAll(r)
		require.NoError(t, err)
		assert.Equal(t, stream[off:], rest, "offset %d", off)
	}
}

func TestBundleRefusesNonPhotosAndLimits(t *testing.T) {
	dir := t.TempDir()
	good := writePhoto(t, dir, "ok.jpg", jpeg(100, 0))
	txt := writePhoto(t, dir, "notes.txt", []byte("hello"))
	fake := writePhoto(t, dir, "fake.jpg", []byte("not really a jpeg"))

	_, err := New([]string{good, txt})
	assert.True(t, errors.Is(err, ErrNotAllPhotos), "%v", err)
	_, err = New([]string{good, fake})
	assert.True(t, errors.Is(err, ErrNotAllPhotos), "%v", err)

	big := filepath.Join(dir, "big.jpg")
	f, err := os.Create(big)
	require.NoError(t, err)
	_, _ = f.Write(jpegHead)
	require.NoError(t, f.Truncate(MaxPhotoBytes+1))
	f.Close()
	_, err = New([]string{good, big})
	assert.ErrorContains(t, err, "at most")

	many := make([]string, MaxPhotos+1)
	for i := range many {
		many[i] = good
	}
	_, err = New(many)
	assert.ErrorContains(t, err, "more than")
}

func TestSniffPhoto(t *testing.T) {
	assert.True(t, SniffPhoto(jpegHead))
	assert.True(t, SniffPhoto([]byte("GIF89a....")))
	assert.True(t, SniffPhoto([]byte("RIFF\x00\x00\x00\x00WEBPVP8 ")))
	assert.True(t, SniffPhoto([]byte("\x00\x00\x00\x18ftypheic\x00\x00")))
	assert.False(t, SniffPhoto([]byte("\x00\x00\x00\x18ftypmp42\x00\x00")))
	assert.False(t, SniffPhoto([]byte("%PDF-1.7")))
}

func TestExpandPathsReadsFolderInNameOrder(t *testing.T) {
	dir := t.TempDir()
	writePhoto(t, dir, "b.jpg", jpeg(20, 0))
	writePhoto(t, dir, "a.jpg", jpeg(20, 0))
	writePhoto(t, dir, ".hidden.jpg", jpeg(20, 0))
	require.NoError(t, os.Mkdir(filepath.Join(dir, "nested"), 0o755))
	files, err := ExpandPaths([]string{dir})
	require.NoError(t, err)
	assert.Equal(t, []string{filepath.Join(dir, "a.jpg"), filepath.Join(dir, "b.jpg")}, files)
}

func TestParseHeaderRejectsGarbage(t *testing.T) {
	_, _, err := ParseHeader(bytes.NewReader([]byte("NOTAPHOTOBUNDLE-------")))
	assert.Error(t, err)
	_, _, err = ParseHeader(bytes.NewReader([]byte(Magic + "\xff\xff\xff\xff")))
	assert.Error(t, err)
}
