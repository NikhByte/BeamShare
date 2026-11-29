package relay

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
)

// MaxFramePayloadSize is the maximum allowable payload size for an encrypted frame (65,564 bytes).
// EncryptingReader chunks plaintext into 64KB (65,536 bytes) blocks, which with AES-GCM 12-byte nonce
// and 16-byte tag produces frames of at most 65,564 bytes.
const (
	MinFrameLength = 28
	MaxFrameLength = 65564
	// MaxFrameSize is the maximum allowed frame length (64KB payload + 12-byte nonce + 16-byte GCM tag).
	MaxFrameSize        = MaxFrameLength
	MaxFramePayloadSize = MaxFrameLength
)

var (
	// ErrInvalidFrameLength is returned when a frame length header is invalid.
	ErrInvalidFrameLength = errors.New("invalid frame length")
	// ErrFrameTooLarge is returned when a frame length header exceeds MaxFramePayloadSize.
	ErrFrameTooLarge = ErrInvalidFrameLength
	// ErrMaxFrameSizeExceeded is an alias for ErrFrameTooLarge.
	ErrMaxFrameSizeExceeded = ErrFrameTooLarge
	// ErrInvalidKeySize is returned when an encryption key is not 32 bytes.
	ErrInvalidKeySize = errors.New("invalid key size: must be 32 bytes")
)

type EncryptingReader struct {
	r     io.Reader
	gcm   cipher.AEAD
	buf   []byte // current chunk buffer
	chunk []byte // plaintext read buffer
}

func NewEncryptingReader(r io.Reader, key []byte) (*EncryptingReader, error) {
	if len(key) != 32 {
		return nil, ErrInvalidKeySize
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &EncryptingReader{
		r:     r,
		gcm:   gcm,
		chunk: make([]byte, 65536), // 64KB chunks
	}, nil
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
		nonce := make([]byte, er.gcm.NonceSize())
		if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
			return 0, err
		}

		ciphertext := er.gcm.Seal(nil, nonce, er.chunk[:n], nil)

		frame := make([]byte, 4+len(nonce)+len(ciphertext))
		binary.BigEndian.PutUint32(frame[0:4], uint32(len(nonce)+len(ciphertext)))
		copy(frame[4:4+len(nonce)], nonce)
		copy(frame[4+len(nonce):], ciphertext)

		er.buf = frame

		cp := copy(p, er.buf)
		er.buf = er.buf[cp:]
		return cp, nil
	}

	return 0, err
}

type DecryptingReader struct {
	r        io.Reader
	gcm      cipher.AEAD
	buf      []byte  // view of unconsumed plaintext slice from plainBuf
	frameBuf []byte  // reusable read buffer sized to MaxFrameSize
	plainBuf []byte  // reusable buffer for decrypted plaintext sized to MaxFrameSize
	header   [4]byte // reusable header buffer for frame length reading
}

func NewDecryptingReader(r io.Reader, key []byte) (*DecryptingReader, error) {
	if len(key) != 32 {
		return nil, ErrInvalidKeySize
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &DecryptingReader{
		r:        r,
		gcm:      gcm,
		frameBuf: make([]byte, MaxFrameSize),
		plainBuf: make([]byte, MaxFrameSize),
	}, nil
}

type EncryptingWriter struct {
	w   io.Writer
	gcm cipher.AEAD
}

func NewEncryptingWriter(w io.Writer, key []byte) (*EncryptingWriter, error) {
	if len(key) != 32 {
		return nil, ErrInvalidKeySize
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &EncryptingWriter{
		w:   w,
		gcm: gcm,
	}, nil
}

func (ew *EncryptingWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	written := 0
	for written < len(p) {
		chunkSize := len(p) - written
		if chunkSize > 65536 {
			chunkSize = 65536
		}
		chunk := p[written : written+chunkSize]

		nonce := make([]byte, ew.gcm.NonceSize())
		if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
			return written, err
		}

		ciphertext := ew.gcm.Seal(nil, nonce, chunk, nil)

		frame := make([]byte, 4+len(nonce)+len(ciphertext))
		binary.BigEndian.PutUint32(frame[0:4], uint32(len(nonce)+len(ciphertext)))
		copy(frame[4:4+len(nonce)], nonce)
		copy(frame[4+len(nonce):], ciphertext)

		if _, err := ew.w.Write(frame); err != nil {
			return written, err
		}
		written += chunkSize
	}
	return written, nil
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

	if _, err := io.ReadFull(dr.r, dr.header[:]); err != nil {
		return 0, err
	}
	length := binary.BigEndian.Uint32(dr.header[:])
	if length < MinFrameLength || length > MaxFramePayloadSize {
		return 0, ErrFrameTooLarge
	}

	frameData := dr.frameBuf[:length]
	if _, err := io.ReadFull(dr.r, frameData); err != nil {
		return 0, err
	}

	nonceSize := dr.gcm.NonceSize()
	nonce := frameData[:nonceSize]
	ciphertext := frameData[nonceSize:]

	plaintext, err := dr.gcm.Open(dr.plainBuf[:0], nonce, ciphertext, nil)
	if err != nil {
		return 0, err
	}

	dr.buf = plaintext
	n := copy(p, dr.buf)
	dr.buf = dr.buf[n:]
	return n, nil
}
