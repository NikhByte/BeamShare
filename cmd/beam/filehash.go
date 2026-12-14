package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
)

// fileDigest is a SHA-256 of a file computed in the background, so the
// transfer can start at once and the digest is ready by the time the last
// byte goes out (hashing runs at disk speed, well ahead of any network).
type fileDigest struct {
	done chan struct{}
	sum  []byte
	err  error
}

func hashFileInBackground(ctx context.Context, path string, onDone func(sum []byte)) *fileDigest {
	d := &fileDigest{done: make(chan struct{})}
	go func() {
		defer close(d.done)
		d.sum, d.err = hashFile(ctx, path)
		if d.err == nil && onDone != nil {
			onDone(d.sum)
		}
	}()
	return d
}

func hashFile(ctx context.Context, path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	h := sha256.New()
	buf := make([]byte, 1<<20)
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		n, errRead := f.Read(buf)
		h.Write(buf[:n])
		if errRead == io.EOF {
			return h.Sum(nil), nil
		}
		if errRead != nil {
			return nil, errRead
		}
	}
}

// Wait blocks until the digest is ready.
func (d *fileDigest) Wait() ([]byte, error) {
	<-d.done
	return d.sum, d.err
}

// Hex returns the digest in hex if it is ready, or "" if not (yet).
func (d *fileDigest) Hex() string {
	select {
	case <-d.done:
		if d.err == nil {
			return hex.EncodeToString(d.sum)
		}
	default:
	}
	return ""
}
