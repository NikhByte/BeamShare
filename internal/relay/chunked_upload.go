package relay

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"time"
)

// Chunk sizes for a chunked relay upload. Each request aims to take about
// ChunkTargetDuration: long enough to hide the per-request cost, short enough
// that progress keeps moving. While more than one chunk is in flight the size
// is capped lower, so the chunks held for a resend stay small.
const (
	ChunkMinBytes           = 256 * 1024
	ChunkMaxBytes           = 16 * 1024 * 1024
	ChunkMaxPipelinedBytes  = 4 * 1024 * 1024
	ChunkTargetDuration     = 2 * time.Second
	chunkRequestTimeout     = 2 * time.Minute
	chunkMaxAttempts        = 5
	windowGrowAfterSuccess  = 3
	windowMinImprovementPct = 10
)

// NextChunkSize sizes the next chunk from how long the last one took.
func NextChunkSize(lastBytes int, elapsed time.Duration, window int) int {
	limit := ChunkMaxBytes
	if window > 1 {
		limit = ChunkMaxPipelinedBytes
	}
	size := limit
	if elapsed > 0 {
		size = int(float64(lastBytes) * float64(ChunkTargetDuration) / float64(elapsed))
	}
	if size < ChunkMinBytes {
		size = ChunkMinBytes
	}
	if size > limit {
		size = limit
	}
	return size
}

// Window decides how many chunks may be in flight. It starts at 1, which is
// plain stop-and-wait. After windowGrowAfterSuccess chunks in a row succeed
// it allows one more, but only while each step raises the measured
// throughput by at least windowMinImprovementPct; a step that does not help
// is undone and growth stops. Any failure drops it back to 1. On a slow link
// the per-request cost is small next to the transfer time, so extra chunks in
// flight do not raise throughput and the window stays small.
type Window struct {
	max      int
	size     int
	streak   int
	frozen   bool
	levelAt  time.Time
	levelLen int64
	prevRate float64
}

// NewWindow returns a window that may grow up to max.
func NewWindow(max int, now time.Time) *Window {
	if max < 1 {
		max = 1
	}
	return &Window{max: max, size: 1, levelAt: now}
}

// NewFullWindow returns a window that starts with max chunks in flight, for
// a sender that chose speed over caution (Fast mode). A failure still drops
// it to one, and it grows back like any window.
func NewFullWindow(max int, now time.Time) *Window {
	w := NewWindow(max, now)
	w.size = w.max
	w.frozen = true
	return w
}

// Size is the number of chunks that may be in flight.
func (w *Window) Size() int { return w.size }

// Success records a confirmed chunk of n bytes.
func (w *Window) Success(n int, now time.Time) {
	w.streak++
	w.levelLen += int64(n)
	if w.frozen || w.streak < windowGrowAfterSuccess {
		return
	}
	rate := 0.0
	if d := now.Sub(w.levelAt).Seconds(); d > 0 {
		rate = float64(w.levelLen) / d
	}
	if w.prevRate > 0 && rate < w.prevRate*(1+windowMinImprovementPct/100.0) {
		// The last step did not pay off: undo it and stop growing.
		w.size--
		w.frozen = true
		w.reset(now)
		return
	}
	if w.size >= w.max {
		w.frozen = true
		return
	}
	w.prevRate = rate
	w.size++
	w.reset(now)
}

// Failure records a failed chunk: back to one chunk in flight, and allow
// growth again once the link has recovered.
func (w *Window) Failure(now time.Time) {
	w.size = 1
	w.frozen = false
	w.prevRate = 0
	w.reset(now)
}

func (w *Window) reset(now time.Time) {
	w.streak = 0
	w.levelAt = now
	w.levelLen = 0
}

// UploadStats describes a finished chunked upload.
type UploadStats struct {
	Bytes     int64 // bytes sent on the wire, including encryption framing
	Chunks    int
	Resends   int
	MaxWindow int
}

type uploadChunk struct {
	seq      int64
	data     []byte
	last     bool
	attempts int
}

type chunkResult struct {
	chunk   *uploadChunk
	pipe    string
	elapsed time.Duration
	status  int
	err     error
}

// errChunkFatal marks an answer that a resend cannot fix.
type errChunkFatal struct{ status int }

func (e errChunkFatal) Error() string {
	if e.status == http.StatusConflict {
		return "relay upload stopped: the receiver reconnected (HTTP 409)"
	}
	return fmt.Sprintf("relay upload failed with status: %d", e.status)
}

// UploadChunkedAtOffset sends reader (encrypted when c.Key is set) to the
// receiver in numbered chunks, keeping up to c.DataPipeline of them in flight
// as the Window allows. Each chunk is confirmed by the relay only after it has
// handed the bytes to the receiver's download. A chunk that fails is sent
// again; the relay drops a resend of a chunk it already wrote. onProgress, if
// set, gets the wire bytes confirmed so far.
func (c *Client) UploadChunkedAtOffset(ctx context.Context, reader io.Reader, offset int64, onProgress func(confirmed int64)) (UploadStats, error) {
	var stats UploadStats
	if err := c.ValidateKey(); err != nil {
		return stats, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	src, err := c.encryptFrom(reader, offset)
	if err != nil {
		return stats, err
	}
	br := bufio.NewReaderSize(src, 64*1024)

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	maxWindow := c.DataPipeline
	if maxWindow < 1 {
		maxWindow = 1
	}
	window := NewWindow(maxWindow, time.Now())
	if c.FullWindow {
		window = NewFullWindow(maxWindow, time.Now())
	}
	stats.MaxWindow = window.Size()
	results := make(chan chunkResult, maxWindow)
	inFlight := map[int64]*uploadChunk{}
	var resend []*uploadChunk
	var nextSeq int64
	chunkSize := ChunkMinBytes
	eof := false
	pipe := ""

	// Wait for chunks still in flight before returning, so none outlives the call.
	defer func() {
		cancel()
		for range inFlight {
			<-results
		}
	}()

	for {
		// A resend of an earlier chunk goes out even when the window is full:
		// the chunks after it are waiting at the relay for it.
		for len(inFlight) < window.Size() || (len(resend) > 0 && resend[0].seq < minSeq(inFlight)) {
			var ch *uploadChunk
			switch {
			case len(resend) > 0:
				ch = resend[0]
			case !eof:
				size := chunkSize
				if window.Size() > 1 && size > ChunkMaxPipelinedBytes {
					size = ChunkMaxPipelinedBytes
				}
				buf := make([]byte, size)
				n, err := io.ReadFull(br, buf)
				if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
					return stats, err
				}
				last := err == io.EOF || err == io.ErrUnexpectedEOF
				if !last {
					if _, perr := br.Peek(1); perr == io.EOF {
						last = true
					} else if perr != nil {
						return stats, perr
					}
				}
				eof = last
				ch = &uploadChunk{seq: nextSeq, data: buf[:n], last: last}
				nextSeq++
				resend = append(resend, ch)
			}
			if ch == nil {
				break
			}
			// Later chunks name the pipe from the first answer.
			if ch.seq > 0 && pipe == "" {
				break
			}
			resend = resend[1:]
			inFlight[ch.seq] = ch
			go c.sendChunk(ctx, ch, pipe, offset, results)
		}
		if len(inFlight) == 0 {
			if eof && len(resend) == 0 {
				return stats, nil
			}
			if len(resend) > 0 && resend[0].seq > 0 && pipe == "" {
				return stats, fmt.Errorf("relay did not confirm the transfer stream")
			}
		}

		var res chunkResult
		select {
		case res = <-results:
		case <-ctx.Done():
			return stats, ctx.Err()
		}
		delete(inFlight, res.chunk.seq)
		now := time.Now()

		if res.err == nil && res.status == http.StatusOK {
			if pipe == "" {
				pipe = res.pipe
			}
			n := len(res.chunk.data)
			stats.Bytes += int64(n)
			stats.Chunks++
			window.Success(n, now)
			if window.Size() > stats.MaxWindow {
				stats.MaxWindow = window.Size()
			}
			chunkSize = NextChunkSize(n, res.elapsed, window.Size())
			res.chunk.data = nil
			if onProgress != nil {
				onProgress(stats.Bytes)
			}
			continue
		}

		if res.err == nil && !retryableStatus(res.status) {
			return stats, errChunkFatal{status: res.status}
		}
		res.chunk.attempts++
		if res.chunk.attempts >= chunkMaxAttempts {
			if res.err != nil {
				return stats, fmt.Errorf("relay chunk %d failed after %d attempts: %w", res.chunk.seq, res.chunk.attempts, res.err)
			}
			return stats, fmt.Errorf("relay chunk %d failed after %d attempts: status %d", res.chunk.seq, res.chunk.attempts, res.status)
		}
		stats.Resends++
		window.Failure(now)
		resend = append(resend, res.chunk)
		sort.Slice(resend, func(i, j int) bool { return resend[i].seq < resend[j].seq })
		delay := time.Duration(1<<uint(res.chunk.attempts-1)) * time.Second
		if delay > 8*time.Second {
			delay = 8 * time.Second
		}
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return stats, ctx.Err()
		}
	}
}

func retryableStatus(status int) bool {
	switch status {
	case http.StatusTooManyRequests, http.StatusRequestTimeout, http.StatusGatewayTimeout,
		http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusInternalServerError:
		return true
	}
	return false
}

func (c *Client) sendChunk(ctx context.Context, ch *uploadChunk, pipe string, offset int64, results chan<- chunkResult) {
	q := url.Values{}
	q.Set("session", c.SessionID)
	q.Set("seq", strconv.FormatInt(ch.seq, 10))
	if ch.seq == 0 {
		q.Set("offset", strconv.FormatInt(offset, 10))
	}
	if !ch.last {
		q.Set("more", "1")
	}
	if pipe != "" {
		q.Set("pipe", pipe)
	}
	reqCtx, cancel := context.WithTimeout(ctx, chunkRequestTimeout)
	defer cancel()
	res := chunkResult{chunk: ch}
	started := time.Now()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.BaseURL+"/relay/data?"+q.Encode(), bytes.NewReader(ch.data))
	if err != nil {
		res.err = err
		results <- res
		return
	}
	req.ContentLength = int64(len(ch.data))
	req.Header.Set("Content-Type", "application/octet-stream")
	c.setSenderAuth(req)
	resp, err := c.HTTP.Do(req)
	res.elapsed = time.Since(started)
	if err != nil {
		res.err = err
		results <- res
		return
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	res.status = resp.StatusCode
	res.pipe = resp.Header.Get("X-Relay-Pipe")
	results <- res
}

func minSeq(m map[int64]*uploadChunk) int64 {
	min := int64(-1)
	for seq := range m {
		if min < 0 || seq < min {
			min = seq
		}
	}
	if min < 0 {
		return 0
	}
	return min
}
