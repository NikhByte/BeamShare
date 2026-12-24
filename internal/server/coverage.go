package server

import (
	"net/http"
	"sort"
	"strconv"
	"strings"
)

// byteCoverage records which byte ranges of a file have been sent, merged
// into sorted, non-overlapping [start, end) spans.
type byteCoverage struct {
	spans [][2]int64
}

func (c *byteCoverage) reset() { c.spans = nil }

func (c *byteCoverage) add(start, end int64) {
	if end <= start {
		return
	}
	c.spans = append(c.spans, [2]int64{start, end})
	sort.Slice(c.spans, func(i, j int) bool { return c.spans[i][0] < c.spans[j][0] })
	merged := c.spans[:1]
	for _, sp := range c.spans[1:] {
		last := &merged[len(merged)-1]
		if sp[0] <= last[1] {
			if sp[1] > last[1] {
				last[1] = sp[1]
			}
			continue
		}
		merged = append(merged, sp)
	}
	c.spans = merged
}

// covers reports whether [0, size) has been sent in full.
func (c *byteCoverage) covers(size int64) bool {
	return size > 0 && len(c.spans) == 1 && c.spans[0][0] == 0 && c.spans[0][1] >= size
}

// startsDownload reports whether a request begins a new download, as
// opposed to a range retry or a later part: a GET with no Range header or a
// Range from byte 0.
func startsDownload(r *http.Request) bool {
	if r.Method != http.MethodGet {
		return false
	}
	rng := strings.TrimSpace(r.Header.Get("Range"))
	if rng == "" {
		return true
	}
	return strings.HasPrefix(strings.ReplaceAll(rng, " ", ""), "bytes=0-")
}

// responseStart is where the body of a 200 or 206 response begins in the
// file, read from Content-Range ("bytes 100-199/1000").
func responseStart(status int, contentRange string) (int64, bool) {
	switch status {
	case http.StatusOK:
		return 0, true
	case http.StatusPartialContent:
		cr := strings.TrimPrefix(strings.TrimSpace(contentRange), "bytes ")
		dash := strings.IndexByte(cr, '-')
		if dash <= 0 {
			return 0, false
		}
		start, err := strconv.ParseInt(cr[:dash], 10, 64)
		if err != nil || start < 0 {
			return 0, false
		}
		return start, true
	}
	return 0, false
}
