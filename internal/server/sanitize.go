package server

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// SanitizeFilename cleans incoming filenames by removing path traversal components,
// relative directory references, null characters, and leading path separators.
// If the cleaned filename evaluates to empty, it returns fallback (or "upload.bin"
// if fallback is omitted or empty).
func SanitizeFilename(name string, fallback ...string) string {
	defaultFallback := "upload.bin"
	if len(fallback) > 0 && fallback[0] != "" {
		defaultFallback = fallback[0]
	}

	// Remove null bytes
	clean := strings.ReplaceAll(name, "\x00", "")

	// Replace backslashes with forward slashes so path operations work consistently across OSes
	clean = strings.ReplaceAll(clean, "\\", "/")

	// Extract base name after cleaning path
	clean = path.Base(path.Clean(clean))

	// Trim remaining null bytes, dots, slashes, backslashes, and surrounding spaces
	clean = strings.Trim(clean, "\x00./\\ \t\r\n")

	if clean == "" {
		return defaultFallback
	}

	return clean
}

// CreateReceivedFile atomically creates a private, non-clobbering destination
// for an incoming upload. Concurrent uploads with the same name receive a
// numeric suffix instead of overwriting one another.
func CreateReceivedFile(name string, fallback ...string) (*os.File, string, error) {
	cleanBase := SanitizeFilename(name, fallback...)
	ext := filepath.Ext(cleanBase)
	stem := strings.TrimSuffix(cleanBase, ext)
	for i := 0; i < 10_000; i++ {
		candidate := "received_" + cleanBase
		if i > 0 {
			candidate = fmt.Sprintf("received_%s_%d%s", stem, i, ext)
		}
		file, err := os.OpenFile(candidate, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err == nil {
			return file, candidate, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, "", err
		}
	}
	return nil, "", fmt.Errorf("too many existing uploads named %q", cleanBase)
}
