package relay

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"runtime"
	"testing"
)

func TestEncryptDecryptRoundTrip(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// 150KB to test multi-chunk encryption (chunk size is 64KB)
	originalData := make([]byte, 150*1024)
	if _, err := io.ReadFull(rand.Reader, originalData); err != nil {
		t.Fatalf("failed to generate random data: %v", err)
	}

	encReader, err := NewEncryptingReader(bytes.NewReader(originalData), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	encryptedData, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("reading encrypted data failed: %v", err)
	}

	if bytes.Equal(encryptedData, originalData) {
		t.Fatal("encrypted data matches plaintext")
	}

	decReader, err := NewDecryptingReader(bytes.NewReader(encryptedData), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	decryptedData, err := io.ReadAll(decReader)
	if err != nil {
		t.Fatalf("reading decrypted data failed: %v", err)
	}

	if !bytes.Equal(decryptedData, originalData) {
		t.Fatal("decrypted data does not match original data")
	}
}

func TestEncryptDecryptEmptyData(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	encReader, err := NewEncryptingReader(bytes.NewReader([]byte{}), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	encryptedData, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("reading encrypted data failed: %v", err)
	}

	decReader, err := NewDecryptingReader(bytes.NewReader(encryptedData), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	decryptedData, err := io.ReadAll(decReader)
	if err != nil {
		t.Fatalf("reading decrypted data failed: %v", err)
	}

	if len(decryptedData) != 0 {
		t.Fatalf("expected empty decrypted data, got %d bytes", len(decryptedData))
	}
}

func TestInvalidKeyLengths(t *testing.T) {
	testKeys := []struct {
		name string
		key  []byte
	}{
		{"nil key", nil},
		{"empty key", []byte{}},
		{"short key 10", make([]byte, 10)},
		{"AES-128 key 16", make([]byte, 16)},
		{"AES-192 key 24", make([]byte, 24)},
		{"long key 31", make([]byte, 31)},
		{"long key 33", make([]byte, 33)},
		{"long key 40", make([]byte, 40)},
		{"long key 64", make([]byte, 64)},
	}

	for _, tc := range testKeys {
		t.Run("NewEncryptingWriter_"+tc.name, func(t *testing.T) {
			var buf bytes.Buffer
			_, err := NewEncryptingWriter(&buf, tc.key)
			if !errors.Is(err, ErrInvalidKeySize) {
				t.Fatalf("expected ErrInvalidKeySize for key length %d, got %v", len(tc.key), err)
			}
		})

		t.Run("NewEncryptingReader_"+tc.name, func(t *testing.T) {
			_, err := NewEncryptingReader(bytes.NewReader([]byte("test")), tc.key)
			if !errors.Is(err, ErrInvalidKeySize) {
				t.Fatalf("expected ErrInvalidKeySize for key length %d, got %v", len(tc.key), err)
			}
		})

		t.Run("NewDecryptingReader_"+tc.name, func(t *testing.T) {
			_, err := NewDecryptingReader(bytes.NewReader([]byte("test")), tc.key)
			if !errors.Is(err, ErrInvalidKeySize) {
				t.Fatalf("expected ErrInvalidKeySize for key length %d, got %v", len(tc.key), err)
			}
		})
	}
}

func TestEncryptingWriterRoundTrip(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	originalData := make([]byte, 150*1024)
	if _, err := io.ReadFull(rand.Reader, originalData); err != nil {
		t.Fatalf("failed to generate random data: %v", err)
	}

	var buf bytes.Buffer
	writer, err := NewEncryptingWriter(&buf, key)
	if err != nil {
		t.Fatalf("NewEncryptingWriter failed: %v", err)
	}

	n, err := writer.Write(originalData)
	if err != nil {
		t.Fatalf("writer.Write failed: %v", err)
	}
	if n != len(originalData) {
		t.Fatalf("expected to write %d bytes, wrote %d", len(originalData), n)
	}

	decReader, err := NewDecryptingReader(&buf, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	decryptedData, err := io.ReadAll(decReader)
	if err != nil {
		t.Fatalf("reading decrypted data failed: %v", err)
	}

	if !bytes.Equal(decryptedData, originalData) {
		t.Fatal("decrypted data does not match original data")
	}
}

func TestTamperedCiphertextVerification(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	originalData := []byte("secret payload that should be tamper-proof")
	encReader, err := NewEncryptingReader(bytes.NewReader(originalData), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	encryptedData, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("reading encrypted data failed: %v", err)
	}

	// Tamper with the last byte (authentication tag or ciphertext)
	encryptedData[len(encryptedData)-1] ^= 0xFF

	decReader, err := NewDecryptingReader(bytes.NewReader(encryptedData), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	_, err = io.ReadAll(decReader)
	if err == nil {
		t.Fatal("expected decryption/tag verification error on tampered data, got nil")
	}
}

func TestTruncatedFrame(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// Create a frame claiming length of 5 bytes
	buf := new(bytes.Buffer)
	binary.Write(buf, binary.BigEndian, uint32(5))
	buf.Write([]byte("short"))

	decReader, err := NewDecryptingReader(buf, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64)
	_, err = decReader.Read(out)
	if !errors.Is(err, ErrInvalidFrameLength) && err != io.ErrUnexpectedEOF {
		t.Fatalf("expected ErrInvalidFrameLength or io.ErrUnexpectedEOF for frame shorter than NonceSize, got %v", err)
	}
}

func TestTruncatedStream(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// Create a frame claiming length of 30 bytes (valid bound), but only provide 10 bytes of body
	buf := new(bytes.Buffer)
	binary.Write(buf, binary.BigEndian, uint32(30))
	buf.Write(make([]byte, 10))

	decReader, err := NewDecryptingReader(buf, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64)
	_, err = decReader.Read(out)
	if err != io.ErrUnexpectedEOF && !errors.Is(err, ErrInvalidFrameLength) {
		t.Fatalf("expected io.ErrUnexpectedEOF for truncated body, got %v", err)
	}
}

func TestFrameHeaderOutOfBoundsLow(t *testing.T) {
	key := make([]byte, 32)
	io.ReadFull(rand.Reader, key)

	for _, invalidLen := range []uint32{0, 1, 5, 11} {
		buf := new(bytes.Buffer)
		binary.Write(buf, binary.BigEndian, invalidLen)
		buf.Write(make([]byte, 100)) // Extra trailing bytes that should NOT be read

		decReader, err := NewDecryptingReader(buf, key)
		if err != nil {
			t.Fatalf("NewDecryptingReader failed: %v", err)
		}

		out := make([]byte, 64)
		_, err = decReader.Read(out)
		if !errors.Is(err, ErrInvalidFrameLength) && err != io.ErrUnexpectedEOF {
			t.Fatalf("expected ErrInvalidFrameLength or io.ErrUnexpectedEOF for length %d, got %v", invalidLen, err)
		}

		// Verify no payload bytes past 4-byte uint32 header were read
		if buf.Len() != 100 {
			t.Fatalf("expected 100 unread bytes remaining in stream for length %d, got %d", invalidLen, buf.Len())
		}
	}
}

func TestFrameHeaderOutOfBoundsHigh(t *testing.T) {
	key := make([]byte, 32)
	io.ReadFull(rand.Reader, key)

	for _, invalidLen := range []uint32{MaxFrameSize + 1, 10 * 1024 * 1024, 0xFFFFFFFF} {
		buf := new(bytes.Buffer)
		binary.Write(buf, binary.BigEndian, invalidLen)
		buf.Write(make([]byte, 100)) // Extra trailing bytes that should NOT be read

		decReader, err := NewDecryptingReader(buf, key)
		if err != nil {
			t.Fatalf("NewDecryptingReader failed: %v", err)
		}

		out := make([]byte, 64)
		_, err = decReader.Read(out)
		if !errors.Is(err, ErrFrameTooLarge) && !errors.Is(err, ErrInvalidFrameLength) {
			t.Fatalf("expected ErrFrameTooLarge for length %d, got %v", invalidLen, err)
		}

		// Verify no payload bytes past 4-byte uint32 header were read
		if buf.Len() != 100 {
			t.Fatalf("expected 100 unread bytes remaining in stream for length %d, got %d", invalidLen, buf.Len())
		}
	}
}

func TestSimulated4GBHeaderZeroAllocations(t *testing.T) {
	key := make([]byte, 32)
	io.ReadFull(rand.Reader, key)

	headerBytes := []byte{0xFF, 0xFF, 0xFF, 0xFF}
	r := bytes.NewReader(headerBytes)
	decReader, err := NewDecryptingReader(r, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64)

	allocs := testing.AllocsPerRun(100, func() {
		r.Reset(headerBytes)
		_, err := decReader.Read(out)
		if !errors.Is(err, ErrFrameTooLarge) && !errors.Is(err, ErrInvalidFrameLength) {
			t.Fatalf("expected ErrFrameTooLarge, got %v", err)
		}
	})

	if allocs > 0 {
		t.Fatalf("expected 0 allocations on 4GB header rejection, got %f", allocs)
	}
}

func TestZeroHeapAllocationsPerChunk(t *testing.T) {
	key := make([]byte, 32)
	io.ReadFull(rand.Reader, key)

	// Generate encrypted stream containing 200 frames of 64KB
	encReader, err := NewEncryptingReader(bytes.NewReader(make([]byte, 64*1024*200)), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}
	multiChunkData, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("reading encrypted data failed: %v", err)
	}

	rMulti := bytes.NewReader(multiChunkData)
	decReader, err := NewDecryptingReader(rMulti, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64*1024)

	allocs := testing.AllocsPerRun(100, func() {
		n, err := decReader.Read(out)
		if err != nil || n != 64*1024 {
			t.Fatalf("chunk read failed: %v, n=%d", err, n)
		}
	})

	if allocs > 0 {
		t.Fatalf("expected 0 heap allocations per decrypted frame, got %f", allocs)
	}
}

func TestNonceUniquenessAcrossChunks(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// 130KB will produce at least two 64KB chunks
	data := make([]byte, 130*1024)
	encReader, err := NewEncryptingReader(bytes.NewReader(data), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	encryptedData, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("reading encrypted data failed: %v", err)
	}

	// Extract first frame's nonce
	if len(encryptedData) < 16 {
		t.Fatal("encrypted data too short")
	}
	len1 := binary.BigEndian.Uint32(encryptedData[0:4])
	nonce1 := encryptedData[4 : 4+12]

	offset2 := 4 + int(len1)
	if len(encryptedData) < offset2+16 {
		t.Fatal("second frame missing")
	}
	nonce2 := encryptedData[offset2+4 : offset2+4+12]

	if bytes.Equal(nonce1, nonce2) {
		t.Fatal("consecutive frames reused the same nonce")
	}
}

type byteCountReader struct {
	r     io.Reader
	nRead int
}

func (tr *byteCountReader) Read(p []byte) (int, error) {
	n, err := tr.r.Read(p)
	tr.nRead += n
	return n, err
}

func TestDecryptingReader_FrameTooLarge(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// Create a length header of MaxFrameSize + 1 followed by payload data
	buf := new(bytes.Buffer)
	binary.Write(buf, binary.BigEndian, uint32(MaxFrameSize+1))
	buf.Write(make([]byte, 2000)) // trailing payload that shouldn't be read

	tr := &byteCountReader{r: buf}
	decReader, err := NewDecryptingReader(tr, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64)
	_, err = decReader.Read(out)
	if !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("expected ErrFrameTooLarge, got %v", err)
	}

	if tr.nRead != 4 {
		t.Fatalf("expected only 4 bytes (the length header) to be read, but read %d bytes", tr.nRead)
	}
}

func TestDecryptingReader_FrameHeaderValidation(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	testCases := []struct {
		name        string
		claimLength uint32
	}{
		{name: "One Byte Over MaxFrameSize", claimLength: MaxFrameSize + 1},
		{name: "10MB Oversized Frame", claimLength: 10 * 1024 * 1024},
		{name: "1GB Frame Header", claimLength: 1024 * 1024 * 1024},
		{name: "Max Uint32 Oversized Frame", claimLength: 0xFFFFFFFF},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			buf := new(bytes.Buffer)
			if err := binary.Write(buf, binary.BigEndian, tc.claimLength); err != nil {
				t.Fatalf("failed to write frame length header: %v", err)
			}
			buf.Write(make([]byte, 100)) // put payload in buffer

			decReader, err := NewDecryptingReader(buf, key)
			if err != nil {
				t.Fatalf("NewDecryptingReader failed: %v", err)
			}

			out := make([]byte, 64)
			_, err = decReader.Read(out)
			if !errors.Is(err, ErrFrameTooLarge) {
				t.Fatalf("expected ErrFrameTooLarge, got %v", err)
			}

			// Verify payload bytes were NOT consumed
			if buf.Len() != 100 {
				t.Fatalf("expected 100 payload bytes remaining unread, got %d", buf.Len())
			}
		})
	}

	t.Run("ExactMaxFrameSizeValid", func(t *testing.T) {
		payload := make([]byte, 65536)
		encReader, err := NewEncryptingReader(bytes.NewReader(payload), key)
		if err != nil {
			t.Fatalf("NewEncryptingReader failed: %v", err)
		}

		encryptedData, err := io.ReadAll(encReader)
		if err != nil {
			t.Fatalf("reading encrypted data failed: %v", err)
		}

		decReader, err := NewDecryptingReader(bytes.NewReader(encryptedData), key)
		if err != nil {
			t.Fatalf("NewDecryptingReader failed: %v", err)
		}

		decryptedData, err := io.ReadAll(decReader)
		if err != nil {
			t.Fatalf("decryption failed for MaxFrameSize payload: %v", err)
		}

		if !bytes.Equal(decryptedData, payload) {
			t.Fatal("decrypted payload does not match original")
		}
	})

	t.Run("Exact MaxFrameSize boundary passes length check", func(t *testing.T) {
		buf := new(bytes.Buffer)
		binary.Write(buf, binary.BigEndian, uint32(MaxFrameSize))

		decReader, err := NewDecryptingReader(buf, key)
		if err != nil {
			t.Fatalf("NewDecryptingReader failed: %v", err)
		}

		out := make([]byte, 64)
		_, err = decReader.Read(out)
		if errors.Is(err, ErrFrameTooLarge) {
			t.Fatalf("expected length check to pass for MaxFrameSize, but got ErrFrameTooLarge")
		}
	})

	t.Run("ZeroLengthHeader", func(t *testing.T) {
		buf := new(bytes.Buffer)
		binary.Write(buf, binary.BigEndian, uint32(0))

		decReader, err := NewDecryptingReader(buf, key)
		if err != nil {
			t.Fatalf("NewDecryptingReader failed: %v", err)
		}

		out := make([]byte, 64)
		_, err = decReader.Read(out)
		if !errors.Is(err, ErrInvalidFrameLength) && err != io.ErrUnexpectedEOF {
			t.Fatalf("expected ErrInvalidFrameLength or io.ErrUnexpectedEOF for zero length header, got %v", err)
		}
	})

	t.Run("ShortFrameHeaderLessThanNonce", func(t *testing.T) {
		buf := new(bytes.Buffer)
		// Header claims 5 bytes (< NonceSize 12)
		binary.Write(buf, binary.BigEndian, uint32(5))
		buf.Write([]byte("short"))

		decReader, err := NewDecryptingReader(buf, key)
		if err != nil {
			t.Fatalf("NewDecryptingReader failed: %v", err)
		}

		p := make([]byte, 1024)
		_, err = decReader.Read(p)
		if !errors.Is(err, ErrInvalidFrameLength) && !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("expected ErrInvalidFrameLength or io.ErrUnexpectedEOF, got %v", err)
		}
	})
}

type trackedReader struct {
	header    []byte
	bytesRead int
}

func (tr *trackedReader) Read(p []byte) (int, error) {
	if tr.bytesRead < len(tr.header) {
		n := copy(p, tr.header[tr.bytesRead:])
		tr.bytesRead += n
		return n, nil
	}
	tr.bytesRead += len(p)
	return len(p), nil
}

func TestFrameSizeExceedsLimit(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// Header claiming 2MB frame length (> 1MB MaxFrameSize)
	header := make([]byte, 4)
	binary.BigEndian.PutUint32(header, 2*1024*1024)

	tr := &trackedReader{header: header}
	decReader, err := NewDecryptingReader(tr, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64)
	_, err = decReader.Read(out)
	if err == nil {
		t.Fatal("expected error for frame exceeding 1MB limit, got nil")
	}

	if !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("expected ErrFrameTooLarge error, got: %v", err)
	}

	// Verify that ONLY the 4-byte header was read from the underlying reader
	if tr.bytesRead != 4 {
		t.Fatalf("expected 4 bytes read (header only), but %d bytes were read from reader", tr.bytesRead)
	}
}

func TestOversizedFrameHeader_NoAllocationOrOOM(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// Max uint32 length header (4 GB frame length)
	buf := make([]byte, 4)
	binary.BigEndian.PutUint32(buf[0:4], 0xFFFFFFFF)

	decReader, err := NewDecryptingReader(bytes.NewReader(buf), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64)
	_, err = decReader.Read(out)
	if !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("expected ErrFrameTooLarge for 4GB frame header, got %v", err)
	}
}

func TestFrameHeader_LessThanNonceSize_UnexpectedEOF(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// Frame length = 11 bytes (GCM nonce is 12 bytes, MinFrameLength is 28 bytes)
	buf := make([]byte, 4+11)
	binary.BigEndian.PutUint32(buf[0:4], 11)

	decReader, err := NewDecryptingReader(bytes.NewReader(buf), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64)
	_, err = decReader.Read(out)
	if !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, ErrInvalidFrameLength) {
		t.Fatalf("expected io.ErrUnexpectedEOF or ErrInvalidFrameLength, got %v", err)
	}
}

func TestDecryptingReader_FrameTooShortBeforeRead(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// Create a length header claiming 11 bytes (< 12-byte NonceSize)
	buf := new(bytes.Buffer)
	binary.Write(buf, binary.BigEndian, uint32(11))
	buf.Write(make([]byte, 20)) // trailing payload that shouldn't be read

	tr := &byteCountReader{r: buf}
	decReader, err := NewDecryptingReader(tr, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64)
	_, err = decReader.Read(out)
	if !errors.Is(err, ErrInvalidFrameLength) && err != io.ErrUnexpectedEOF {
		t.Fatalf("expected ErrInvalidFrameLength or io.ErrUnexpectedEOF, got %v", err)
	}

	if tr.nRead != 4 {
		t.Fatalf("expected only 4 bytes (the length header) to be read, but read %d bytes", tr.nRead)
	}
}

func TestDecryptingReader_ExactMaxFrameSize(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatalf("aes.NewCipher failed: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("cipher.NewGCM failed: %v", err)
	}

	// Plaintext length such that nonce (12) + len(plaintext) + tag (16) == MaxFrameSize
	plaintextLen := MaxFrameSize - gcm.NonceSize() - gcm.Overhead()
	plaintext := make([]byte, plaintextLen)
	if _, err := io.ReadFull(rand.Reader, plaintext); err != nil {
		t.Fatalf("failed to generate plaintext: %v", err)
	}

	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		t.Fatalf("failed to generate nonce: %v", err)
	}

	ciphertext := gcm.Seal(nil, nonce, plaintext, nil)

	buf := new(bytes.Buffer)
	binary.Write(buf, binary.BigEndian, uint32(len(nonce)+len(ciphertext)))
	buf.Write(nonce)
	buf.Write(ciphertext)

	if buf.Len() != 4+MaxFrameSize {
		t.Fatalf("expected frame buffer len %d, got %d", 4+MaxFrameSize, buf.Len())
	}

	decReader, err := NewDecryptingReader(buf, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	decrypted, err := io.ReadAll(decReader)
	if err != nil {
		t.Fatalf("failed to decrypt max frame size payload: %v", err)
	}

	if !bytes.Equal(decrypted, plaintext) {
		t.Fatal("decrypted payload does not match original plaintext for max frame size")
	}
}

func TestOversizedFrameHeader(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	tests := []struct {
		name   string
		length uint32
	}{
		{
			name:   "OneByteOverMax",
			length: MaxFrameSize + 1,
		},
		{
			name:   "2GBHeaderAttack",
			length: 2 * 1024 * 1024 * 1024,
		},
		{
			name:   "MaxUint32Header",
			length: 0xFFFFFFFF,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			buf := new(bytes.Buffer)
			binary.Write(buf, binary.BigEndian, tt.length)

			decReader, err := NewDecryptingReader(buf, key)
			if err != nil {
				t.Fatalf("NewDecryptingReader failed: %v", err)
			}

			out := make([]byte, 64)
			_, err = decReader.Read(out)
			if !errors.Is(err, ErrFrameTooLarge) {
				t.Fatalf("expected ErrFrameTooLarge for length %d, got %v", tt.length, err)
			}
		})
	}
}

func TestMaxValidFramePayload(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// 64KB full chunk
	plaintext := make([]byte, 64*1024)
	if _, err := io.ReadFull(rand.Reader, plaintext); err != nil {
		t.Fatalf("failed to generate random plaintext: %v", err)
	}

	encReader, err := NewEncryptingReader(bytes.NewReader(plaintext), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	encryptedData, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("reading encrypted data failed: %v", err)
	}

	frameLen := binary.BigEndian.Uint32(encryptedData[0:4])
	const expectedChunkFrameLen = 64*1024 + 28 // 64KB plaintext + 12B nonce + 16B GCM tag
	if frameLen != expectedChunkFrameLen || frameLen > MaxFramePayloadSize {
		t.Fatalf("expected frame payload size %d (<= %d), got %d", expectedChunkFrameLen, MaxFramePayloadSize, frameLen)
	}

	decReader, err := NewDecryptingReader(bytes.NewReader(encryptedData), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	decryptedData, err := io.ReadAll(decReader)
	if err != nil {
		t.Fatalf("reading decrypted data failed: %v", err)
	}

	if !bytes.Equal(decryptedData, plaintext) {
		t.Fatal("decrypted max frame data does not match original plaintext")
	}
}

func TestZeroAllocationsPerFrame(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// Prepare multiple chunks of data encrypted with EncryptingReader
	plaintext := make([]byte, 64*1024*5) // 5 frames of 64KB
	if _, err := io.ReadFull(rand.Reader, plaintext); err != nil {
		t.Fatalf("failed to generate plaintext: %v", err)
	}

	encReader, err := NewEncryptingReader(bytes.NewReader(plaintext), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	encryptedData, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("reading encrypted data failed: %v", err)
	}

	decReader, err := NewDecryptingReader(bytes.NewReader(encryptedData), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	outBuf := make([]byte, 64*1024)

	// Measure heap allocations during frame read loop
	allocs := testing.AllocsPerRun(5, func() {
		_, err := decReader.Read(outBuf)
		if err != nil && err != io.EOF {
			t.Fatalf("unexpected error during read: %v", err)
		}
	})

	if allocs > 0 {
		t.Fatalf("expected 0 per-frame heap allocations, got %f allocs/run", allocs)
	}
}

func TestFrameSizeZeroOrSmallerThanNonce(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	undersizedLengths := []uint32{0, 1, 5, 11} // Less than NonceSize (12)

	for _, size := range undersizedLengths {
		header := make([]byte, 4)
		binary.BigEndian.PutUint32(header, size)

		tr := &trackedReader{header: header}
		decReader, err := NewDecryptingReader(tr, key)
		if err != nil {
			t.Fatalf("NewDecryptingReader failed: %v", err)
		}

		out := make([]byte, 64)
		_, err = decReader.Read(out)
		if err != io.ErrUnexpectedEOF {
			t.Fatalf("expected io.ErrUnexpectedEOF for length %d, got %v", size, err)
		}

		if tr.bytesRead != 4 {
			t.Fatalf("expected 4 bytes read (header only), but %d bytes were read from reader", tr.bytesRead)
		}
	}
}

type repeatingReader struct {
	data   []byte
	offset int
}

func (r *repeatingReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	n := 0
	for n < len(p) {
		if r.offset >= len(r.data) {
			r.offset = 0
		}
		copied := copy(p[n:], r.data[r.offset:])
		r.offset += copied
		n += copied
	}
	return n, nil
}

func TestDecryptingReader_BufferReuseAndZeroAllocations(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	data := make([]byte, 64*1024*10) // 640KB
	if _, err := io.ReadFull(rand.Reader, data); err != nil {
		t.Fatalf("failed to generate data: %v", err)
	}

	encReader, err := NewEncryptingReader(bytes.NewReader(data), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	encryptedData, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("io.ReadAll failed: %v", err)
	}

	repeater := &repeatingReader{data: encryptedData}
	decReader, err := NewDecryptingReader(repeater, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	outBuf := make([]byte, 64*1024)
	// Warm up first read call
	_, err = decReader.Read(outBuf)
	if err != nil {
		t.Fatalf("warmup read failed: %v", err)
	}

	allocs := testing.AllocsPerRun(10, func() {
		_, err := decReader.Read(outBuf)
		if err != nil {
			t.Fatalf("Read failed during alloc test: %v", err)
		}
	})

	if allocs > 0 {
		t.Fatalf("expected 0 allocations per frame read call, got %f", allocs)
	}
}

func TestDecryptingReader_ZeroAllocations(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// Produce frames of encrypted data
	plainData := make([]byte, 64*1024)
	encReader, err := NewEncryptingReader(bytes.NewReader(plainData), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	singleFrame, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("failed to read single frame: %v", err)
	}

	// Repeat singleFrame 105 times into a multiFrame buffer
	multiFrame := bytes.Repeat(singleFrame, 105)
	decReader, err := NewDecryptingReader(bytes.NewReader(multiFrame), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	p := make([]byte, 64*1024)

	// Warmup 1 frame
	if _, err := decReader.Read(p); err != nil {
		t.Fatalf("warmup Read failed: %v", err)
	}

	allocs := testing.AllocsPerRun(100, func() {
		_, err := decReader.Read(p)
		if err != nil {
			t.Fatalf("Read failed during AllocsPerRun: %v", err)
		}
	})

	if allocs > 0 {
		t.Fatalf("expected 0 allocations per frame read call, got %f", allocs)
	}
}

func TestZeroAllocationOnInvalidFrameHeader(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	oversizedBuf := make([]byte, 4)
	binary.BigEndian.PutUint32(oversizedBuf, MaxFrameSize+100)

	truncatedBuf := make([]byte, 4)
	binary.BigEndian.PutUint32(truncatedBuf, 5)

	out := make([]byte, 64)

	rOversized := bytes.NewReader(oversizedBuf)
	drOversized, err := NewDecryptingReader(rOversized, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	allocsReadOversized := testing.AllocsPerRun(100, func() {
		rOversized.Seek(0, io.SeekStart)
		_, _ = drOversized.Read(out)
	})

	if allocsReadOversized != 0 {
		t.Fatalf("expected 0 allocations in Read for oversized frame header, got %f", allocsReadOversized)
	}

	rTruncated := bytes.NewReader(truncatedBuf)
	drTruncated, err := NewDecryptingReader(rTruncated, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	allocsReadTruncated := testing.AllocsPerRun(100, func() {
		rTruncated.Seek(0, io.SeekStart)
		_, _ = drTruncated.Read(out)
	})

	if allocsReadTruncated != 0 {
		t.Fatalf("expected 0 allocations in Read for truncated frame header, got %f", allocsReadTruncated)
	}
}

func BenchmarkDecryptingReaderRead(b *testing.B) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		b.Fatalf("failed to generate key: %v", err)
	}

	payload := make([]byte, 64*1024)
	if _, err := io.ReadFull(rand.Reader, payload); err != nil {
		b.Fatalf("failed to generate payload: %v", err)
	}

	encReader, err := NewEncryptingReader(bytes.NewReader(payload), key)
	if err != nil {
		b.Fatalf("NewEncryptingReader failed: %v", err)
	}

	encryptedData, err := io.ReadAll(encReader)
	if err != nil {
		b.Fatalf("io.ReadAll failed: %v", err)
	}

	repeater := &repeatingReader{data: encryptedData}
	decReader, err := NewDecryptingReader(repeater, key)
	if err != nil {
		b.Fatalf("NewDecryptingReader failed: %v", err)
	}

	readBuf := make([]byte, 64*1024)
	b.ReportAllocs()
	b.ResetTimer()

	for i := 0; i < b.N; i++ {
		_, err := decReader.Read(readBuf)
		if err != nil {
			b.Fatalf("Read failed during benchmark: %v", err)
		}
	}
}

func TestOversizedFrameHeader_1GB(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// 1GB frame header (1073741824 bytes)
	buf := new(bytes.Buffer)
	if err := binary.Write(buf, binary.BigEndian, uint32(1073741824)); err != nil {
		t.Fatalf("failed to write header: %v", err)
	}

	decReader, err := NewDecryptingReader(buf, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	var m1, m2 runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&m1)

	out := make([]byte, 64)
	_, err = decReader.Read(out)
	if err != ErrFrameTooLarge {
		t.Fatalf("expected ErrFrameTooLarge, got %v", err)
	}

	runtime.GC()
	runtime.ReadMemStats(&m2)

	// Verify memory allocation remained flat (no 1GB allocation)
	const maxAllowedAlloc = 10 * 1024 * 1024 // 10MB
	if m2.TotalAlloc-m1.TotalAlloc > maxAllowedAlloc {
		t.Fatalf("memory increased excessively: %d bytes allocated", m2.TotalAlloc-m1.TotalAlloc)
	}
}

func TestMaxFrameSizeBoundary(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// 64KB plaintext payload matches the max chunk size
	payload := make([]byte, 65536)
	if _, err := io.ReadFull(rand.Reader, payload); err != nil {
		t.Fatalf("failed to generate payload: %v", err)
	}

	encReader, err := NewEncryptingReader(bytes.NewReader(payload), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	encryptedData, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("reading encrypted data failed: %v", err)
	}

	// Verify header length is <= MaxFrameSize
	frameLen := binary.BigEndian.Uint32(encryptedData[0:4])
	if frameLen > MaxFrameSize {
		t.Fatalf("expected frame length %d to be <= MaxFrameSize (%d)", frameLen, MaxFrameSize)
	}

	decReader, err := NewDecryptingReader(bytes.NewReader(encryptedData), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	decryptedData, err := io.ReadAll(decReader)
	if err != nil {
		t.Fatalf("decryption of frame failed: %v", err)
	}

	if !bytes.Equal(decryptedData, payload) {
		t.Fatal("decrypted payload does not match original payload")
	}
}

func TestBufferReuseZeroAllocations(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	data := make([]byte, 64*1024*10) // 10 chunks of 64KB
	if _, err := io.ReadFull(rand.Reader, data); err != nil {
		t.Fatalf("failed to generate random data: %v", err)
	}

	encReader, err := NewEncryptingReader(bytes.NewReader(data), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	encryptedData, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("reading encrypted data failed: %v", err)
	}

	decReader, err := NewDecryptingReader(bytes.NewReader(encryptedData), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64*1024)

	allocs := testing.AllocsPerRun(8, func() {
		_, _ = decReader.Read(out)
	})

	if allocs > 0 {
		t.Fatalf("expected 0 heap allocations per frame Read call, got %f", allocs)
	}
}

func TestMemoryFlatOnOversizedFrameHeader(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	buf := new(bytes.Buffer)
	binary.Write(buf, binary.BigEndian, uint32(1024*1024*1024))

	decReader, err := NewDecryptingReader(buf, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	runtime.GC()
	var mBefore runtime.MemStats
	runtime.ReadMemStats(&mBefore)

	out := make([]byte, 64)
	_, err = decReader.Read(out)
	if !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("expected ErrFrameTooLarge, got %v", err)
	}

	var mAfter runtime.MemStats
	runtime.ReadMemStats(&mAfter)

	allocated := mAfter.TotalAlloc - mBefore.TotalAlloc
	if allocated > 1024*1024 {
		t.Fatalf("excessive heap memory allocated (%d bytes) when processing oversized frame header", allocated)
	}
}

func TestMaxFramePayloadSizeConstantAndBounds(t *testing.T) {
	if MaxFramePayloadSize != 1024*1024 {
		t.Fatalf("expected MaxFramePayloadSize to be %d, got %d", 1024*1024, MaxFramePayloadSize)
	}

	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	for _, claimLen := range []uint32{MaxFramePayloadSize + 1, 1024 * 1024 * 1024, 0xFFFFFFFF} {
		buf := new(bytes.Buffer)
		_ = binary.Write(buf, binary.BigEndian, claimLen)
		buf.Write(make([]byte, 32))

		decReader, err := NewDecryptingReader(buf, key)
		if err != nil {
			t.Fatalf("NewDecryptingReader failed: %v", err)
		}

		out := make([]byte, 64)
		_, err = decReader.Read(out)
		if !errors.Is(err, ErrFrameTooLarge) {
			t.Fatalf("expected ErrFrameTooLarge for length %d, got %v", claimLen, err)
		}
		if buf.Len() != 32 {
			t.Fatalf("expected payload bytes to remain unread for oversized length %d, got %d remaining", claimLen, buf.Len())
		}
	}
}

func TestMaxFrameSizeAccepted(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	// 64KB chunk produces a frame with payload size within MaxFrameSize (65,564 bytes payload)
	data := make([]byte, 65536)
	if _, err := io.ReadFull(rand.Reader, data); err != nil {
		t.Fatalf("failed to generate random data: %v", err)
	}

	encReader, err := NewEncryptingReader(bytes.NewReader(data), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	decReader, err := NewDecryptingReader(encReader, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	decryptedData, err := io.ReadAll(decReader)
	if err != nil {
		t.Fatalf("reading decrypted data failed: %v", err)
	}

	if !bytes.Equal(decryptedData, data) {
		t.Fatal("decrypted data does not match original data")
	}
}

func TestDecryptingReaderFrameTooLarge(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	testCases := []struct {
		name   string
		length uint32
	}{
		{"MaxFrameSize + 1", MaxFrameSize + 1},
		{"4GB malicious frame", 4*1024*1024*1024 - 1},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			buf := new(bytes.Buffer)
			binary.Write(buf, binary.BigEndian, tc.length)
			buf.Write(make([]byte, 100))

			decReader, err := NewDecryptingReader(buf, key)
			if err != nil {
				t.Fatalf("NewDecryptingReader failed: %v", err)
			}

			out := make([]byte, 64)
			_, err = decReader.Read(out)
			if !errors.Is(err, ErrFrameTooLarge) {
				t.Fatalf("expected ErrFrameTooLarge for %s, got %v", tc.name, err)
			}
		})
	}
}

func TestDecryptingReaderExactMaxFrameSize(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatalf("aes.NewCipher failed: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("cipher.NewGCM failed: %v", err)
	}

	plaintext := make([]byte, MaxFrameSize-gcm.NonceSize()-gcm.Overhead())
	if _, err := io.ReadFull(rand.Reader, plaintext); err != nil {
		t.Fatalf("failed to generate plaintext: %v", err)
	}

	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		t.Fatalf("failed to generate nonce: %v", err)
	}
	ciphertext := gcm.Seal(nil, nonce, plaintext, nil)

	framePayloadLen := len(nonce) + len(ciphertext)
	if framePayloadLen != MaxFrameSize {
		t.Fatalf("expected frame payload length %d, got %d", MaxFrameSize, framePayloadLen)
	}

	encryptedFrame := make([]byte, 4+framePayloadLen)
	binary.BigEndian.PutUint32(encryptedFrame[0:4], uint32(framePayloadLen))
	copy(encryptedFrame[4:4+len(nonce)], nonce)
	copy(encryptedFrame[4+len(nonce):], ciphertext)

	decReader, err := NewDecryptingReader(bytes.NewReader(encryptedFrame), key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	decryptedData, err := io.ReadAll(decReader)
	if err != nil {
		t.Fatalf("reading decrypted data failed: %v", err)
	}

	if !bytes.Equal(decryptedData, plaintext) {
		t.Fatal("decrypted data does not match original plaintext")
	}
}

func BenchmarkDecryptingReaderPerFrameNoInitAlloc(b *testing.B) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		b.Fatalf("failed to generate key: %v", err)
	}

	plaintext := make([]byte, 65536)
	encReader, err := NewEncryptingReader(bytes.NewReader(plaintext), key)
	if err != nil {
		b.Fatalf("NewEncryptingReader failed: %v", err)
	}
	frameData, err := io.ReadAll(encReader)
	if err != nil {
		b.Fatalf("reading encrypted frame failed: %v", err)
	}

	repeater := &repeatingReader{data: frameData}
	decReader, err := NewDecryptingReader(repeater, key)
	if err != nil {
		b.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 65536)

	b.ResetTimer()
	b.ReportAllocs()

	for i := 0; i < b.N; i++ {
		_, err := decReader.Read(out)
		if err != nil {
			b.Fatalf("Read failed: %v", err)
		}
	}
}

func TestDecryptingReader_MaxFrameLengthBounds(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	for _, claimLength := range []uint32{MaxFrameLength + 1, 10 * 1024 * 1024, 0xFFFFFFFF} {
		buf := new(bytes.Buffer)
		binary.Write(buf, binary.BigEndian, claimLength)
		buf.Write(make([]byte, 100))

		decReader, err := NewDecryptingReader(buf, key)
		if err != nil {
			t.Fatalf("NewDecryptingReader failed: %v", err)
		}

		out := make([]byte, 64)
		_, err = decReader.Read(out)
		if !errors.Is(err, ErrFrameTooLarge) {
			t.Fatalf("expected ErrFrameTooLarge for length %d, got %v", claimLength, err)
		}
		if buf.Len() != 100 {
			t.Fatalf("expected 100 unread payload bytes for length %d, got %d", claimLength, buf.Len())
		}
	}
}

func TestDecryptingReader_ZeroPerReadAllocations(t *testing.T) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}

	plainData := make([]byte, 64*1024)
	encReader, err := NewEncryptingReader(bytes.NewReader(plainData), key)
	if err != nil {
		t.Fatalf("NewEncryptingReader failed: %v", err)
	}

	singleFrame, err := io.ReadAll(encReader)
	if err != nil {
		t.Fatalf("failed to read single frame: %v", err)
	}

	repeater := &repeatingReader{data: singleFrame}
	decReader, err := NewDecryptingReader(repeater, key)
	if err != nil {
		t.Fatalf("NewDecryptingReader failed: %v", err)
	}

	out := make([]byte, 64*1024)
	if _, err := decReader.Read(out); err != nil {
		t.Fatalf("warmup Read failed: %v", err)
	}

	allocs := testing.AllocsPerRun(100, func() {
		n, err := decReader.Read(out)
		if err != nil || n != len(plainData) {
			t.Fatalf("Read failed during AllocsPerRun: n=%d, err=%v", n, err)
		}
	})
	if allocs > 0 {
		t.Fatalf("expected 0 per-read heap allocations, got %f", allocs)
	}
}
