package relay

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
)

// Small values that the receiver needs but the relay must not read (the
// sender's LAN address with its token, TURN credentials) travel in the
// session meta sealed with the session key, which only the link fragment
// carries.
//
// Format: base64url (no padding) of a 12-byte nonce followed by the AES-GCM
// ciphertext. The additional data is "beam-secret:" + label, so a value
// sealed for one field cannot be swapped into another.
const secretAADPrefix = "beam-secret:"

// ErrSecretInvalid is returned when a sealed value cannot be opened.
var ErrSecretInvalid = errors.New("relay: sealed value is invalid")

// SealSecret encrypts plaintext with key for the given label.
func SealSecret(key []byte, label string, plaintext []byte) (string, error) {
	gcm, err := newGCM(key)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	out := gcm.Seal(nonce, nonce, plaintext, []byte(secretAADPrefix+label))
	return base64.RawURLEncoding.EncodeToString(out), nil
}

// OpenSecret reverses SealSecret.
func OpenSecret(key []byte, label, sealed string) ([]byte, error) {
	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	raw, err := base64.RawURLEncoding.DecodeString(sealed)
	if err != nil || len(raw) < gcm.NonceSize()+gcm.Overhead() {
		return nil, ErrSecretInvalid
	}
	nonce, ct := raw[:gcm.NonceSize()], raw[gcm.NonceSize():]
	pt, err := gcm.Open(nil, nonce, ct, []byte(secretAADPrefix+label))
	if err != nil {
		return nil, ErrSecretInvalid
	}
	return pt, nil
}
