package relay

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
	"testing"
)

func boundTestKey(t *testing.T) []byte {
	t.Helper()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	return key
}

func boundTestData(t *testing.T, n int) []byte {
	t.Helper()
	data := make([]byte, n)
	if _, err := rand.Read(data); err != nil {
		t.Fatal(err)
	}
	return data
}

func sealBound(t *testing.T, key, data []byte, offset int64, digest []byte) []byte {
	t.Helper()
	enc, err := NewBoundEncryptingReader(bytes.NewReader(data), key, offset, func() ([]byte, error) { return digest, nil })
	if err != nil {
		t.Fatal(err)
	}
	out, err := io.ReadAll(enc)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// splitFrames returns each [len][nonce][ciphertext] frame of an encrypted stream.
func splitFrames(t *testing.T, stream []byte) [][]byte {
	t.Helper()
	var frames [][]byte
	for len(stream) > 0 {
		if len(stream) < 4 {
			t.Fatalf("dangling %d bytes", len(stream))
		}
		n := int(binary.BigEndian.Uint32(stream[:4]))
		frames = append(frames, stream[:4+n])
		stream = stream[4+n:]
	}
	return frames
}

func openBound(key, stream []byte, offset int64) ([]byte, []byte, error) {
	dec, err := NewBoundDecryptingReader(bytes.NewReader(stream), key, offset)
	if err != nil {
		return nil, nil, err
	}
	out, err := io.ReadAll(dec)
	return out, dec.Digest(), err
}

func TestBoundFramesRoundTripCarriesDigest(t *testing.T) {
	key := boundTestKey(t)
	for _, size := range []int{0, 1, 65536, 65537, 300000} {
		data := boundTestData(t, size)
		sum := sha256.Sum256(data)
		stream := sealBound(t, key, data, 0, sum[:])
		got, digest, err := openBound(key, stream, 0)
		if err != nil {
			t.Fatalf("size %d: %v", size, err)
		}
		if !bytes.Equal(got, data) {
			t.Fatalf("size %d: plaintext differs", size)
		}
		if !bytes.Equal(digest, sum[:]) {
			t.Fatalf("size %d: digest %x, want %x", size, digest, sum)
		}
	}
}

func TestBoundFramesResumeFromOffset(t *testing.T) {
	key := boundTestKey(t)
	data := boundTestData(t, 200000)
	sum := sha256.Sum256(data)
	const start = 131072
	stream := sealBound(t, key, data[start:], start, sum[:])
	got, digest, err := openBound(key, stream, start)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, data[start:]) || !bytes.Equal(digest, sum[:]) {
		t.Fatal("resumed stream did not round-trip")
	}
	// The receiver must agree on the offset: a different start is rejected.
	if _, _, err := openBound(key, stream, 0); err == nil {
		t.Fatal("stream opened at the wrong offset")
	}
}

func TestBoundFramesDetectReorderRepeatAndDrop(t *testing.T) {
	key := boundTestKey(t)
	data := boundTestData(t, 3*65536+100)
	sum := sha256.Sum256(data)
	frames := splitFrames(t, sealBound(t, key, data, 0, sum[:]))
	if len(frames) != 5 { // 4 data frames + closing frame
		t.Fatalf("got %d frames, want 5", len(frames))
	}
	join := func(idx ...int) []byte {
		var b []byte
		for _, i := range idx {
			b = append(b, frames[i]...)
		}
		return b
	}
	cases := map[string][]byte{
		"swapped":        join(1, 0, 2, 3, 4),
		"repeated":       join(0, 0, 1, 2, 3, 4),
		"dropped middle": join(0, 2, 3, 4),
		"no closing":     join(0, 1, 2, 3),
		"cut after one":  join(0),
		"data after end": join(0, 1, 2, 3, 4, 3),
		"closing early":  join(0, 1, 4),
	}
	for name, stream := range cases {
		if _, _, err := openBound(key, stream, 0); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	if _, _, err := openBound(key, join(0, 1, 2, 3), 0); !errors.Is(err, ErrStreamTruncated) {
		t.Errorf("missing closing frame: err %v, want ErrStreamTruncated", err)
	}
}

func TestBoundFramesNotReadableAsFormat1(t *testing.T) {
	key := boundTestKey(t)
	data := boundTestData(t, 1000)
	sum := sha256.Sum256(data)
	stream := sealBound(t, key, data, 0, sum[:])
	dec, _ := NewDecryptingReader(bytes.NewReader(stream), key)
	if _, err := io.ReadAll(dec); err == nil {
		t.Fatal("format 2 stream opened without its additional data")
	}
	// And a format 1 stream is refused by a format 2 reader.
	enc, _ := NewEncryptingReader(bytes.NewReader(data), key)
	old, _ := io.ReadAll(enc)
	if _, _, err := openBound(key, old, 0); err == nil {
		t.Fatal("format 1 stream accepted as format 2")
	}
}

func TestBoundEncryptingReaderReportsDigestError(t *testing.T) {
	key := boundTestKey(t)
	enc, err := NewBoundEncryptingReader(bytes.NewReader([]byte("abc")), key, 0, func() ([]byte, error) {
		return nil, errors.New("disk read failed")
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadAll(enc); err == nil {
		t.Fatal("digest error swallowed")
	}
	if _, err := NewBoundEncryptingReader(bytes.NewReader(nil), key, 0, nil); err == nil {
		t.Fatal("nil digest accepted")
	}
}
