package relay

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

// MaxFrameSize is the maximum allowable payload size for an encrypted frame (1MB).
const (
	MinFrameLength      = 28
	MaxFrameSize        = 1024 * 1024
	MaxFrameLength      = MaxFrameSize
	MaxFramePayloadSize = MaxFrameSize
)

var (
	// ErrInvalidFrameLength is returned when a frame length header is invalid.
	ErrInvalidFrameLength = errors.New("invalid frame length")
	// ErrFrameTooLarge is returned when a frame length header exceeds MaxFrameSize.
	ErrFrameTooLarge = errors.New("frame size exceeds maximum limit")
	// ErrMaxFrameSizeExceeded is an alias for ErrFrameTooLarge.
	ErrMaxFrameSizeExceeded = ErrFrameTooLarge
	// ErrInvalidKeySize is returned when an encryption key is not 32 bytes.
	ErrInvalidKeySize = errors.New("invalid key size: must be 32 bytes")
	// ErrStreamTruncated is returned when a position-bound stream ends before
	// its closing digest frame, so the receiver cannot know it got every byte.
	ErrStreamTruncated = errors.New("encrypted stream ended before its closing frame")
	// ErrDataAfterEnd is returned when a frame follows the closing digest frame.
	ErrDataAfterEnd = errors.New("encrypted data after the closing frame")
)

// Position-bound frames (frame format 2).
//
// Each data frame is sealed with the additional data "beam-v2" followed by
// the 8-byte big-endian plaintext offset of its first byte, so a frame that
// is moved, repeated or dropped no longer decrypts. After the last data frame
// the sender adds one closing frame: its plaintext is the SHA-256 digest of
// the whole file and its additional data is "beam-v2-end" followed by the
// total plaintext size. A receiver that never sees the closing frame knows
// the stream was cut short.
const (
	// FrameFormatBound is the value of the "frames" field in the relay
	// metadata when the sender uses position-bound frames.
	FrameFormatBound = 2
	// DigestSize is the size of the digest carried in the closing frame.
	DigestSize = 32

	frameAADData = "beam-v2"
	frameAADEnd  = "beam-v2-end"
)

func frameAAD(label string, offset int64) []byte {
	aad := make([]byte, len(label)+8)
	copy(aad, label)
	binary.BigEndian.PutUint64(aad[len(label):], uint64(offset))
	return aad
}

func newGCM(key []byte) (cipher.AEAD, error) {
	if len(key) != 32 {
		return nil, ErrInvalidKeySize
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

type EncryptingReader struct {
	r     io.Reader
	gcm   cipher.AEAD
	buf   []byte // current chunk buffer
	chunk []byte // plaintext read buffer

	// Position-bound mode (see FrameFormatBound).
	bound   bool
	pos     int64                  // plaintext offset of the next frame
	digest  func() ([]byte, error) // whole-file digest for the closing frame
	endSent bool
}

// NewEncryptingReader seals r into frames without position binding (frame
// format 1). Receivers that predate format 2 understand only this one.
func NewEncryptingReader(r io.Reader, key []byte) (*EncryptingReader, error) {
	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	return &EncryptingReader{
		r:     r,
		gcm:   gcm,
		chunk: make([]byte, 65536), // 64KB chunks
	}, nil
}

// NewBoundEncryptingReader seals r into position-bound frames (format 2).
// offset is the plaintext offset of r's first byte (non-zero on resume).
// digest is called once r is drained and must return the SHA-256 digest of
// the whole file; it may block until a background hash finishes.
func NewBoundEncryptingReader(r io.Reader, key []byte, offset int64, digest func() ([]byte, error)) (*EncryptingReader, error) {
	if digest == nil {
		return nil, errors.New("bound frames need a digest source")
	}
	er, err := NewEncryptingReader(r, key)
	if err != nil {
		return nil, err
	}
	er.bound = true
	er.pos = offset
	er.digest = digest
	return er, nil
}

func (er *EncryptingReader) seal(plaintext, aad []byte) error {
	nonce := make([]byte, er.gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return err
	}
	ciphertext := er.gcm.Seal(nil, nonce, plaintext, aad)
	frame := make([]byte, 4+len(nonce)+len(ciphertext))
	binary.BigEndian.PutUint32(frame[0:4], uint32(len(nonce)+len(ciphertext)))
	copy(frame[4:4+len(nonce)], nonce)
	copy(frame[4+len(nonce):], ciphertext)
	er.buf = frame
	return nil
}

func (er *EncryptingReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if len(er.buf) > 0 {
		n := copy(p, er.buf)
		er.buf = er.buf[n:]
		return n, nil
	}

	n, err := er.r.Read(er.chunk)
	if n > 0 {
		var aad []byte
		if er.bound {
			aad = frameAAD(frameAADData, er.pos)
			er.pos += int64(n)
		}
		if errSeal := er.seal(er.chunk[:n], aad); errSeal != nil {
			return 0, errSeal
		}
		cp := copy(p, er.buf)
		er.buf = er.buf[cp:]
		return cp, nil
	}

	if err == io.EOF && er.bound && !er.endSent {
		sum, errDigest := er.digest()
		if errDigest != nil {
			return 0, fmt.Errorf("file digest: %w", errDigest)
		}
		if len(sum) != DigestSize {
			return 0, fmt.Errorf("file digest has %d bytes, want %d", len(sum), DigestSize)
		}
		if errSeal := er.seal(sum, frameAAD(frameAADEnd, er.pos)); errSeal != nil {
			return 0, errSeal
		}
		er.endSent = true
		cp := copy(p, er.buf)
		er.buf = er.buf[cp:]
		return cp, nil
	}

	return 0, err
}

type DecryptingReader struct {
	r        io.Reader
	gcm      cipher.AEAD
	buf      []byte  // slice of unread decrypted plaintext
	frameBuf []byte  // 1MB reusable buffer for frame payload and in-place decryption
	header   [4]byte // reusable header buffer for frame length reading

	// Position-bound mode (see FrameFormatBound).
	bound  bool
	pos    int64  // plaintext offset of the next frame
	digest []byte // set once the closing frame has been read
}

// NewDecryptingReader opens frames without position binding (format 1).
func NewDecryptingReader(r io.Reader, key []byte) (*DecryptingReader, error) {
	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	return &DecryptingReader{
		r:        r,
		gcm:      gcm,
		frameBuf: make([]byte, MaxFrameSize),
	}, nil
}

// NewBoundDecryptingReader opens position-bound frames (format 2). offset is
// the plaintext offset the stream starts at (the resume point, or 0). Read
// returns io.EOF only after the closing frame; Digest then returns the
// sender's SHA-256 of the whole file.
func NewBoundDecryptingReader(r io.Reader, key []byte, offset int64) (*DecryptingReader, error) {
	dr, err := NewDecryptingReader(r, key)
	if err != nil {
		return nil, err
	}
	dr.bound = true
	dr.pos = offset
	return dr, nil
}

// Digest returns the whole-file SHA-256 from the closing frame, or nil if the
// stream is not position-bound or the closing frame has not arrived yet.
func (dr *DecryptingReader) Digest() []byte {
	return dr.digest
}

func (dr *DecryptingReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if len(dr.buf) > 0 {
		n := copy(p, dr.buf)
		dr.buf = dr.buf[n:]
		return n, nil
	}

	for {
		n, err := dr.readFrame(p)
		if n == 0 && err == nil {
			continue // closing frame read; look for the end of the stream
		}
		return n, err
	}
}

func (dr *DecryptingReader) readFrame(p []byte) (int, error) {
	if _, err := io.ReadFull(dr.r, dr.header[:]); err != nil {
		if err == io.EOF && dr.bound && dr.digest == nil {
			return 0, ErrStreamTruncated
		}
		return 0, err
	}
	if dr.bound && dr.digest != nil {
		return 0, ErrDataAfterEnd
	}
	length := binary.BigEndian.Uint32(dr.header[:])
	nonceSize := dr.gcm.NonceSize()
	if length < uint32(nonceSize) {
		return 0, io.ErrUnexpectedEOF
	}
	if length > MaxFrameSize {
		return 0, ErrFrameTooLarge
	}

	frameData := dr.frameBuf[:length]
	if _, err := io.ReadFull(dr.r, frameData); err != nil {
		return 0, err
	}

	nonce := frameData[:nonceSize]
	ciphertext := frameData[nonceSize:]

	if !dr.bound {
		plaintext, err := dr.gcm.Open(ciphertext[:0], nonce, ciphertext, nil)
		if err != nil {
			return 0, err
		}
		dr.buf = plaintext
		n := copy(p, dr.buf)
		dr.buf = dr.buf[n:]
		return n, nil
	}

	// Open into a separate buffer: a failed Open may have overwritten its
	// destination, and the closing-frame attempt below needs the ciphertext.
	plaintext, err := dr.gcm.Open(nil, nonce, ciphertext, frameAAD(frameAADData, dr.pos))
	if err != nil {
		sum, errEnd := dr.gcm.Open(nil, nonce, ciphertext, frameAAD(frameAADEnd, dr.pos))
		if errEnd != nil || len(sum) != DigestSize {
			return 0, err
		}
		dr.digest = sum
		return 0, nil
	}
	if len(plaintext) == 0 {
		return 0, ErrInvalidFrameLength
	}
	dr.pos += int64(len(plaintext))

	dr.buf = plaintext
	n := copy(p, dr.buf)
	dr.buf = dr.buf[n:]
	return n, nil
}
