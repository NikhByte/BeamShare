package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"strconv"
	"time"
)

// ErrInvalidKeyLength indicates that a non-empty encryption key length is not 32 bytes (AES-256).
// It is an alias for ErrInvalidKeySize for backwards compatibility.
var ErrInvalidKeyLength = ErrInvalidKeySize

// BackoffConfig defines exponential backoff retry parameters for relay client reconnections.
type BackoffConfig struct {
	BaseDelay time.Duration
	MaxDelay  time.Duration
	Factor    float64
}

// DefaultBackoffConfig provides standard backoff defaults (1s base, 30s max, 2.0x factor).
func DefaultBackoffConfig() BackoffConfig {
	return BackoffConfig{
		BaseDelay: 1 * time.Second,
		MaxDelay:  30 * time.Second,
		Factor:    2.0,
	}
}

// CalculateBackoff computes the exponential backoff duration for a given retry attempt (0-indexed).
// It ensures that delays increase exponentially and never exceed MaxDelay.
func (b BackoffConfig) CalculateBackoff(attempt int) time.Duration {
	if attempt <= 0 {
		return b.BaseDelay
	}
	base := float64(b.BaseDelay)
	factor := b.Factor
	if factor <= 1.0 {
		factor = 2.0
	}

	delay := base * math.Pow(factor, float64(attempt))
	if delay > float64(b.MaxDelay) || delay <= 0 {
		return b.MaxDelay
	}
	return time.Duration(delay)
}

// HTTPClient defines an abstract HTTP transport interface for relay operations.
type HTTPClient interface {
	Do(req *http.Request) (*http.Response, error)
	Get(url string) (*http.Response, error)
	Post(url, contentType string, body io.Reader) (*http.Response, error)
}

type Client struct {
	Key []byte

	BaseURL     string
	SessionID   string
	SenderToken string
	HTTP        HTTPClient

	// DataChunks is set when the relay accepts a body split over several
	// /relay/data requests; DataPipeline is how many numbered chunks it lets
	// a sender keep in flight (0 when it does not number chunks).
	DataChunks   bool
	DataPipeline int

	// Digest, when set, switches uploads to position-bound frames (format 2)
	// and supplies the whole-file SHA-256 for the closing frame. The sender
	// must also put "frames": FrameFormatBound in the session metadata.
	Digest func() ([]byte, error)

	// FullWindow starts chunked uploads with DataPipeline chunks in flight
	// instead of one (Fast mode).
	FullWindow bool
}

// encryptFrom wraps reader in the frame format this client sends. offset is
// the plaintext offset of reader's first byte.
func (c *Client) encryptFrom(reader io.Reader, offset int64) (io.Reader, error) {
	if len(c.Key) == 0 {
		return reader, nil
	}
	if c.Digest != nil {
		return NewBoundEncryptingReader(reader, c.Key, offset, c.Digest)
	}
	return NewEncryptingReader(reader, c.Key)
}

func NewClient(url string) *Client {
	return &Client{
		BaseURL: url,
		HTTP: &http.Client{
			Timeout: 0, // No global timeout for long polling/streaming
		},
	}
}

func ensureTimeout(ctx context.Context, defaultTimeout time.Duration) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline && defaultTimeout > 0 {
		return context.WithTimeout(ctx, defaultTimeout)
	}
	return ctx, func() {}
}

func (c *Client) Register(ctx context.Context) (string, error) {
	reqCtx, cancel := ensureTimeout(ctx, 10*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.BaseURL+"/relay/register", nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("relay register failed with status: %d", resp.StatusCode)
	}

	var result map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return "", err
	}
	c.SessionID = result["session"]
	c.SenderToken = result["sender_token"]
	c.DataChunks = result["data_chunks"] == "1"
	c.DataPipeline = 0
	if n, err := strconv.Atoi(result["data_pipeline"]); err == nil && n > 0 {
		c.DataPipeline = n
	}
	return c.SessionID, nil
}

// RegisterWithRetry registers with the relay and keeps retrying with backoff
// until it succeeds or ctx ends. A relay on a free hosting plan sleeps when idle
// and can take about a minute to wake, so a single short attempt is not enough.
// Each attempt is bounded by attemptTimeout.
func (c *Client) RegisterWithRetry(ctx context.Context, attemptTimeout time.Duration, backoff BackoffConfig) (string, error) {
	var lastErr error
	for attempt := 0; ; attempt++ {
		attemptCtx, cancel := context.WithTimeout(ctx, attemptTimeout)
		id, err := c.Register(attemptCtx)
		cancel()
		if err == nil {
			return id, nil
		}
		lastErr = err
		if ctx.Err() != nil {
			return "", fmt.Errorf("relay unreachable: %w", lastErr)
		}
		select {
		case <-time.After(backoff.CalculateBackoff(attempt)):
		case <-ctx.Done():
			return "", fmt.Errorf("relay unreachable: %w", lastErr)
		}
	}
}

func (c *Client) setSenderAuth(req *http.Request) {
	if c.SenderToken != "" {
		req.Header.Set("X-Relay-Sender-Token", c.SenderToken)
	}
}

func (c *Client) PushState(ctx context.Context, offer string, candidates []map[string]interface{}, meta map[string]interface{}, iceServers []map[string]interface{}) error {
	reqCtx, cancel := ensureTimeout(ctx, 10*time.Second)
	defer cancel()

	body := map[string]interface{}{
		"offer":      offer,
		"candidates": candidates,
		"meta":       meta,
		"iceServers": iceServers,
	}
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, fmt.Sprintf("%s/relay/state?session=%s", c.BaseURL, c.SessionID), bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	c.setSenderAuth(req)

	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("relay state failed with status: %d", resp.StatusCode)
	}
	return nil
}

// StatusError is a relay answer with an unexpected HTTP status.
type StatusError struct {
	Op     string
	Status int
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("relay %s failed with status: %d", e.Op, e.Status)
}

// IsSessionGone reports whether err means the relay no longer knows the
// session (404 after a relay restart, 410 after it expired).
func IsSessionGone(err error) bool {
	var se *StatusError
	return errors.As(err, &se) && (se.Status == http.StatusNotFound || se.Status == http.StatusGone)
}

type PollCommand struct {
	Action   string `json:"action"`
	Answer   string `json:"answer,omitempty"`
	Offset   int64  `json:"offset,omitempty"`
	Range    string `json:"range,omitempty"`
	Filename string `json:"filename,omitempty"`
}

func (c *Client) Poll(ctx context.Context) (*PollCommand, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("%s/relay/poll?session=%s", c.BaseURL, c.SessionID), nil)
	if err != nil {
		return nil, err
	}
	c.setSenderAuth(req)

	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, &StatusError{Op: "poll", Status: resp.StatusCode}
	}

	var cmd PollCommand
	if err := json.NewDecoder(resp.Body).Decode(&cmd); err != nil {
		return nil, err
	}
	return &cmd, nil
}

// ValidateKey checks the encryption key configuration on the Client.
// If Key is set (len(Key) > 0), it must be exactly 32 bytes for AES-256 encryption.
// Returns nil if no key is set (len(Key) == 0) or if the key length is 32 bytes.
func (c *Client) ValidateKey() error {
	if len(c.Key) > 0 && len(c.Key) != 32 {
		return ErrInvalidKeySize
	}
	return nil
}

// UploadData streams file data starting at the beginning of the file.
func (c *Client) UploadData(ctx context.Context, filePath string) error {
	return c.UploadDataAtOffset(ctx, filePath, 0)
}

// UploadDataAtOffset streams file data starting at a specified byte offset (for resumable transfers).
func (c *Client) UploadDataAtOffset(ctx context.Context, filePath string, offset int64) error {
	if err := c.ValidateKey(); err != nil {
		return err
	}

	file, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer file.Close()

	if offset > 0 {
		if _, err := file.Seek(offset, io.SeekStart); err != nil {
			return fmt.Errorf("seek file to offset %d: %w", offset, err)
		}
	}

	return c.UploadReaderAtOffset(ctx, file, offset)
}

// UploadReaderAtOffset streams data from an io.Reader starting at a specified byte offset.
func (c *Client) UploadReaderAtOffset(ctx context.Context, reader io.Reader, offset int64) error {
	if err := c.ValidateKey(); err != nil {
		return err
	}

	if ctx == nil {
		ctx = context.Background()
	}

	r, err := c.encryptFrom(reader, offset)
	if err != nil {
		return err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fmt.Sprintf("%s/relay/data?session=%s&offset=%d", c.BaseURL, c.SessionID, offset), r)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	c.setSenderAuth(req)

	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("relay upload failed with status: %d", resp.StatusCode)
	}
	return nil
}

func (c *Client) DownloadData() (io.ReadCloser, error) {
	req, err := http.NewRequest(http.MethodGet, fmt.Sprintf("%s/relay/pull?session=%s", c.BaseURL, c.SessionID), nil)
	if err != nil {
		return nil, err
	}
	c.setSenderAuth(req)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}

	// Check for non-200 status code
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("HTTP error: %d", resp.StatusCode)
	}

	return resp.Body, nil
}
