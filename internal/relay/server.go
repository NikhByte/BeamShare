package relay

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/beamshare/beam/internal/assets"
	qrcode "github.com/skip2/go-qrcode"
)

type DownloadRequest struct {
	Offset int64  `json:"offset,omitempty"`
	Range  string `json:"range,omitempty"`
}

// uploadRequest keeps the filename notification and its pipe endpoints
// together. The sender poll and pull handlers must never reconstruct that
// identity from separate channel/field reads.
type uploadRequest struct {
	filename string
	reader   *io.PipeReader
	writer   *io.PipeWriter
}

type Session struct {
	ID          string
	SenderToken string
	Offer       string
	IceServers  []map[string]interface{}
	Candidates  []map[string]interface{}
	Meta        map[string]interface{}

	AnswerReady  chan string
	UploadReq    chan *uploadRequest
	UploadPipeR  *io.PipeReader
	UploadPipeW  *io.PipeWriter
	uploadCancel func()
	activeUpload *uploadRequest

	DataPipeR *io.PipeReader
	DataPipeW *io.PipeWriter
	// dataPipeGen changes every time a receiver opens a new download pipe, so
	// a chunked sender can tell that its continuation targets the same pipe.
	dataPipeGen uint64
	// Pipelined chunks (seq=<n>) are written to the pipe in seq order.
	// dataNextSeq is the next seq to write, dataSeqBusy is set while that
	// chunk is being copied, and dataSeqChanged is closed (and replaced)
	// whenever either changes or the pipe is replaced.
	dataNextSeq    int64
	dataSeqBusy    bool
	dataSeqChanged chan struct{}

	RequestedOffset int64
	SenderOffset    int64

	expiresAt time.Time
	ctx       context.Context
	cancel    context.CancelCauseFunc
	mu        sync.Mutex
	closed    bool

	pendingDownload    *DownloadRequest
	downloadNotify     chan struct{}
	activePollers      atomic.Int32
	activeDataHandlers atomic.Int32
	activePullers      atomic.Int32
	lastUsed           atomic.Int64
}

func (s *Session) tryAcquirePoller(limit int) bool {
	if limit <= 0 {
		return true
	}
	for {
		current := s.activePollers.Load()
		if int(current) >= limit {
			return false
		}
		if s.activePollers.CompareAndSwap(current, current+1) {
			return true
		}
	}
}

// ActivePollers returns the number of active long-polling connections waiting on the session.
func (s *Session) ActivePollers() int {
	return int(s.activePollers.Load())
}

func tryAcquireHandler(counter *atomic.Int32, limit int) bool {
	if limit <= 0 {
		limit = 1
	}
	for {
		current := counter.Load()
		if int(current) >= limit {
			return false
		}
		if counter.CompareAndSwap(current, current+1) {
			return true
		}
	}
}

func (s *Session) tryAcquireDataHandler(limit int) bool {
	return tryAcquireHandler(&s.activeDataHandlers, limit)
}

func (s *Session) tryAcquirePuller(limit int) bool {
	return tryAcquireHandler(&s.activePullers, limit)
}

func (s *Session) ActiveDataHandlers() int {
	return int(s.activeDataHandlers.Load())
}

func (s *Session) ActivePullers() int {
	return int(s.activePullers.Load())
}

func (s *Session) Close(err error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	if s.cancel != nil {
		s.cancel(err)
	}
	if s.AnswerReady != nil {
		close(s.AnswerReady)
	}
	if s.UploadReq != nil {
		close(s.UploadReq)
	}
	s.closePipesIfMatchLocked(nil, nil, err)
	s.activeUpload = nil
	s.pendingDownload = nil
	if s.downloadNotify != nil {
		select {
		case <-s.downloadNotify:
		default:
		}
	}
	s.mu.Unlock()
}

func (s *Session) ensureContextDone() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx == nil {
		ctx, cancel := context.WithCancelCause(context.Background())
		if s.closed {
			cancel(fmt.Errorf("session closed"))
		}
		s.ctx = ctx
		s.cancel = cancel
	}
	return s.ctx.Done()
}

func (s *Session) contextDone() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx == nil {
		return nil
	}
	return s.ctx.Done()
}

func (s *Session) contextErr() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx == nil {
		return nil
	}
	return s.ctx.Err()
}

func (s *Session) EnqueueDownload(req DownloadRequest) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.enqueueDownloadLocked(req)
}

func (s *Session) enqueueDownloadLocked(req DownloadRequest) bool {
	if s.closed {
		return false
	}
	reqCopy := req
	s.pendingDownload = &reqCopy
	select {
	case s.downloadNotify <- struct{}{}:
	default:
	}
	return true
}

func (s *Session) DequeueDownload() (DownloadRequest, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pendingDownload == nil {
		return DownloadRequest{}, false
	}
	req := *s.pendingDownload
	s.pendingDownload = nil
	select {
	case <-s.downloadNotify:
	default:
	}
	return req, true
}

func (s *Session) ClearDownloadQueue() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pendingDownload = nil
	select {
	case <-s.downloadNotify:
	default:
	}
}

func (s *Session) DownloadQueueLen() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pendingDownload != nil {
		return 1
	}
	return 0
}

func (s *Session) NotifyUpload(filename string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.activeUpload == nil || s.activeUpload.filename != filename {
		return false
	}
	return s.notifyUploadLocked(s.activeUpload)
}

func (s *Session) notifyUploadLocked(req *uploadRequest) bool {
	if s.closed || s.UploadReq == nil || req == nil {
		return false
	}
	select {
	case s.UploadReq <- req:
		return true
	default:
		return false
	}
}

func (s *Session) discardUploadNotificationLocked(req *uploadRequest) {
	if req == nil || s.UploadReq == nil {
		return
	}
	select {
	case queued, ok := <-s.UploadReq:
		if !ok || queued == req {
			return
		}
		select {
		case s.UploadReq <- queued:
		default:
		}
	default:
	}
}

func (s *Session) ClosePipes(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closePipesIfMatchLocked(nil, nil, err)
	s.closeUploadPipesIfMatchLocked(nil, nil, err)
}

func (s *Session) ClosePipesIfMatch(pr *io.PipeReader, pw *io.PipeWriter, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closePipesIfMatchLocked(pr, pw, err)
}

func (s *Session) CloseUploadPipes(err error) {
	s.CloseUploadPipesIfMatch(nil, nil, err)
}

func (s *Session) CloseUploadPipesIfMatch(pr *io.PipeReader, pw *io.PipeWriter, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeUploadPipesIfMatchLocked(pr, pw, err)
}

func (s *Session) closeUploadPipesIfMatchLocked(pr *io.PipeReader, pw *io.PipeWriter, err error) {
	if pr == nil && pw == nil {
		s.closeUploadPipesLocked(err)
		return
	}

	uploadR := s.UploadPipeR
	uploadW := s.UploadPipeW
	matched := (pr != nil && s.UploadPipeR == pr) || (pw != nil && s.UploadPipeW == pw)

	if matched {
		if err != nil {
			s.closeUploadPipesLocked(err)
		} else {
			s.uploadCancel = nil
			if pw != nil && s.UploadPipeW == pw && pr == nil {
				s.UploadPipeW.Close()
				s.UploadPipeW = nil
			} else {
				s.closeUploadPipesLocked(nil)
			}
		}
	}

	if pw != nil && pw != uploadW {
		if err != nil {
			pw.CloseWithError(err)
		} else {
			pw.Close()
		}
	}
	if pr != nil && pr != uploadR {
		if pw == nil || pw == uploadW {
			if err != nil {
				pr.CloseWithError(err)
			} else {
				pr.Close()
			}
		}
	}
}

func closePipePairWithErr(r **io.PipeReader, w **io.PipeWriter, err error) {
	wWasNotNil := *w != nil
	if *w != nil {
		if err != nil {
			(*w).CloseWithError(err)
		} else {
			(*w).Close()
		}
		*w = nil
	}
	if *r != nil {
		if !wWasNotNil {
			if err != nil {
				(*r).CloseWithError(err)
			} else {
				(*r).Close()
			}
		}
		*r = nil
	}
}

func (s *Session) closeDataPipesLocked(err error) {
	closePipePairWithErr(&s.DataPipeR, &s.DataPipeW, err)
}

func (s *Session) closeUploadPipesLocked(err error) {
	activeUpload := s.activeUpload
	if s.uploadCancel != nil {
		s.uploadCancel()
		s.uploadCancel = nil
	}
	closePipePairWithErr(&s.UploadPipeR, &s.UploadPipeW, err)
	s.activeUpload = nil
	s.discardUploadNotificationLocked(activeUpload)
}

func (s *Session) closePipesIfMatchLocked(pr *io.PipeReader, pw *io.PipeWriter, err error) {
	if pr == nil && pw == nil {
		s.closeDataPipesLocked(err)
		s.closeUploadPipesLocked(err)
		return
	}

	dataR := s.DataPipeR
	dataW := s.DataPipeW
	uploadR := s.UploadPipeR
	uploadW := s.UploadPipeW

	matchData := (pr != nil && s.DataPipeR == pr) || (pw != nil && s.DataPipeW == pw)
	matchUpload := (pr != nil && s.UploadPipeR == pr) || (pw != nil && s.UploadPipeW == pw)

	if matchData {
		s.closeDataPipesLocked(err)
	}

	if matchUpload {
		if err != nil {
			s.closeUploadPipesLocked(err)
		} else {
			s.uploadCancel = nil
			if pw != nil && s.UploadPipeW == pw {
				s.UploadPipeW.Close()
				s.UploadPipeW = nil
			}
			if pr != nil && s.UploadPipeR == pr {
				s.closeUploadPipesLocked(nil)
			}
		}
	}

	if !matchData && !matchUpload {
		if pw != nil {
			if err != nil {
				pw.CloseWithError(err)
			} else {
				pw.Close()
			}
		} else if pr != nil {
			if err != nil {
				pr.CloseWithError(err)
			} else {
				pr.Close()
			}
		}
	} else {
		if pr != nil && pr != dataR && pr != uploadR {
			if err != nil {
				pr.CloseWithError(err)
			} else {
				pr.Close()
			}
		}
		if pw != nil && pw != dataW && pw != uploadW {
			if err != nil {
				pw.CloseWithError(err)
			} else {
				pw.Close()
			}
		}
	}
}

func (s *Session) SetPipes(pr *io.PipeReader, pw *io.PipeWriter) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.DataPipeR != nil || s.DataPipeW != nil {
		s.closeDataPipesLocked(fmt.Errorf("replaced by new download request"))
	}
	s.DataPipeR = pr
	s.DataPipeW = pw
	s.bumpDataPipeGenLocked()
}

// bumpDataPipeGenLocked marks a new download pipe: chunk numbering starts
// again at 0 and chunks waiting for the old pipe are woken so they can fail.
func (s *Session) bumpDataPipeGenLocked() {
	s.dataPipeGen++
	s.dataNextSeq = 0
	s.dataSeqBusy = false
	s.notifyDataSeqLocked()
}

func (s *Session) notifyDataSeqLocked() {
	if s.dataSeqChanged != nil {
		close(s.dataSeqChanged)
	}
	s.dataSeqChanged = make(chan struct{})
}

func (s *Session) SetUploadPipes(pr *io.PipeReader, pw *io.PipeWriter) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.UploadPipeR != nil || s.UploadPipeW != nil {
		s.closeUploadPipesLocked(fmt.Errorf("replaced by new upload request"))
	}
	s.UploadPipeR = pr
	s.UploadPipeW = pw
}

func (s *Session) IsPipeReady() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.DataPipeR != nil && s.DataPipeW != nil
}

func (s *Session) IsUploadPipeReady() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.UploadPipeR != nil && s.UploadPipeW != nil
}

type failedAttempt struct {
	count     int
	firstSeen time.Time
}

const maxFailedAttemptsEntries = 10000

// DefaultMaxPipelinedChunks is the number of numbered chunks a sender may
// have in flight per session. It is advertised at registration.
const DefaultMaxPipelinedChunks = 4

type Server struct {
	sessions                  map[string]*Session
	expiredSessions           map[string]time.Time
	sessionTTL                time.Duration
	cleanupInterval           time.Duration
	UploadTimeout             time.Duration
	uploadTimeout             time.Duration
	rateLimitWindow           time.Duration
	rateLimitCleanupInterval  time.Duration
	stopChan                  chan struct{}
	ticker                    *time.Ticker
	rateLimitTicker           *time.Ticker
	sweeperMu                 sync.Mutex
	wg                        sync.WaitGroup
	SessionIDGenerator        func() string
	mu                        sync.Mutex
	failedAttemptsMu          sync.Mutex
	failedAttempts            map[string]*failedAttempt
	registrationAttempts      map[string]*failedAttempt
	MaxSessions               int
	MaxPollersPerSession      int
	MaxDataHandlersPerSession int
	MaxPullersPerSession      int
	// MaxPipelinedChunks is how many numbered chunks (seq=<n>) of one
	// session may be in flight at once. ChunkWaitTimeout bounds how long a
	// chunk waits for the chunks before it.
	MaxPipelinedChunks int
	ChunkWaitTimeout   time.Duration
}

func NewServer() *Server {
	return NewServerWithConfig(2*time.Hour, 1*time.Minute)
}

func NewServerWithConfig(ttl, cleanupInterval time.Duration) *Server {
	rlInterval := 5 * time.Minute
	if cleanupInterval > 0 && cleanupInterval < 5*time.Minute {
		rlInterval = cleanupInterval
	}
	s := &Server{
		sessions:                  make(map[string]*Session),
		failedAttempts:            make(map[string]*failedAttempt),
		registrationAttempts:      make(map[string]*failedAttempt),
		sessionTTL:                ttl,
		cleanupInterval:           cleanupInterval,
		UploadTimeout:             30 * time.Second,
		rateLimitWindow:           1 * time.Minute,
		rateLimitCleanupInterval:  rlInterval,
		MaxSessions:               1000,
		MaxPollersPerSession:      32,
		MaxDataHandlersPerSession: 1,
		MaxPullersPerSession:      1,
		MaxPipelinedChunks:        DefaultMaxPipelinedChunks,
		ChunkWaitTimeout:          60 * time.Second,
		stopChan:                  make(chan struct{}),
	}
	s.startSweeper()
	return s
}

func (s *Server) startSweeper() {
	s.sweeperMu.Lock()
	defer s.sweeperMu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.startSweeperLocked()
}

func (s *Server) startSweeperLocked() {
	if s.stopChan == nil {
		s.stopChan = make(chan struct{})
	}

	if s.cleanupInterval > 0 && s.ticker == nil {
		ticker := time.NewTicker(s.cleanupInterval)
		s.ticker = ticker
		stopChan := s.stopChan

		s.wg.Add(1)
		go func(stop <-chan struct{}) {
			defer s.wg.Done()
			for {
				select {
				case <-ticker.C:
					s.SweepExpiredSessions()
				case <-stop:
					return
				}
			}
		}(stopChan)
	}

	rlInterval := s.rateLimitCleanupInterval
	if rlInterval <= 0 {
		if s.cleanupInterval > 0 && s.cleanupInterval < 5*time.Minute {
			rlInterval = s.cleanupInterval
		} else {
			rlInterval = 5 * time.Minute
		}
	}

	if rlInterval > 0 && s.rateLimitTicker == nil {
		rlTicker := time.NewTicker(rlInterval)
		s.rateLimitTicker = rlTicker
		stopChan := s.stopChan

		s.wg.Add(1)
		go func(stop <-chan struct{}) {
			defer s.wg.Done()
			for {
				select {
				case <-rlTicker.C:
					s.SweepExpiredFailedAttempts()
				case <-stop:
					return
				}
			}
		}(stopChan)
	}
}

func (s *Server) Stop() {
	s.sweeperMu.Lock()
	defer s.sweeperMu.Unlock()
	s.mu.Lock()
	if s.ticker != nil {
		s.ticker.Stop()
		s.ticker = nil
	}
	if s.rateLimitTicker != nil {
		s.rateLimitTicker.Stop()
		s.rateLimitTicker = nil
	}
	if s.stopChan != nil {
		close(s.stopChan)
		s.stopChan = nil
	}
	s.mu.Unlock()
	s.wg.Wait()
}

func (s *Server) SweepExpiredSessions() {
	type expiredEntry struct {
		id   string
		sess *Session
	}

	s.mu.Lock()
	now := time.Now()
	for id, expTime := range s.expiredSessions {
		if now.Sub(expTime) > time.Minute {
			delete(s.expiredSessions, id)
		}
	}
	var expired []expiredEntry
	for id, sess := range s.sessions {
		sess.mu.Lock()
		exp := sess.expiresAt
		sess.mu.Unlock()
		if !exp.IsZero() && now.After(exp) {
			expired = append(expired, expiredEntry{id: id, sess: sess})
		}
	}
	for _, entry := range expired {
		if s.sessions[entry.id] != entry.sess {
			continue
		}
		entry.sess.mu.Lock()
		stillExpired := !entry.sess.closed && !entry.sess.expiresAt.IsZero() && now.After(entry.sess.expiresAt)
		entry.sess.mu.Unlock()
		if !stillExpired {
			continue
		}
		entry.sess.Close(fmt.Errorf("session expired"))
		delete(s.sessions, entry.id)
		if s.expiredSessions == nil {
			s.expiredSessions = make(map[string]time.Time)
		}
		if len(s.expiredSessions) < maxFailedAttemptsEntries {
			s.expiredSessions[entry.id] = now
		}
	}
	s.mu.Unlock()

	s.SweepFailedAttempts()
}

func (s *Server) SweepFailedAttempts() {
	s.SweepExpiredFailedAttempts()
}

func (s *Server) SweepExpiredIPs() {
	s.SweepExpiredFailedAttempts()
}

func (s *Server) GetSession(id string) *Session {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessions == nil {
		return nil
	}
	return s.sessions[id]
}

func (s *Server) getSession(id string) *Session {
	sess := s.GetSession(id)
	if sess != nil {
		sess.lastUsed.Store(time.Now().UnixNano())
	}
	return sess
}

func (s *Server) getUploadTimeout() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.uploadTimeout > 0 {
		return s.uploadTimeout
	}
	if s.UploadTimeout > 0 {
		return s.UploadTimeout
	}
	return 30 * time.Second
}

func (s *Server) getRateLimitWindow() time.Duration {
	s.failedAttemptsMu.Lock()
	defer s.failedAttemptsMu.Unlock()
	if s.rateLimitWindow <= 0 {
		return 1 * time.Minute
	}
	return s.rateLimitWindow
}

func (s *Server) SetRateLimitWindow(d time.Duration) {
	s.failedAttemptsMu.Lock()
	defer s.failedAttemptsMu.Unlock()
	s.rateLimitWindow = d
}

func (s *Server) SweepExpiredFailedAttempts() {
	window := s.getRateLimitWindow()
	s.failedAttemptsMu.Lock()
	defer s.failedAttemptsMu.Unlock()
	if s.failedAttempts == nil && s.registrationAttempts == nil {
		return
	}
	now := time.Now()
	for ip, fa := range s.failedAttempts {
		if fa == nil || now.Sub(fa.firstSeen) > window {
			delete(s.failedAttempts, ip)
		}
	}
	for ip, attempt := range s.registrationAttempts {
		if attempt == nil || now.Sub(attempt.firstSeen) > window {
			delete(s.registrationAttempts, ip)
		}
	}
}

func requestIP(r *http.Request) string {
	ip := r.RemoteAddr
	if host, _, err := net.SplitHostPort(ip); err == nil {
		ip = host
	}
	if ip == "" {
		return "unknown"
	}
	return ip
}

func (s *Server) allowRegistration(ip string) bool {
	window := s.getRateLimitWindow()
	s.failedAttemptsMu.Lock()
	defer s.failedAttemptsMu.Unlock()
	if s.registrationAttempts == nil {
		s.registrationAttempts = make(map[string]*failedAttempt)
	}
	now := time.Now()
	if len(s.registrationAttempts) >= maxFailedAttemptsEntries {
		for k, attempt := range s.registrationAttempts {
			if attempt == nil || now.Sub(attempt.firstSeen) > window {
				delete(s.registrationAttempts, k)
			}
		}
	}
	attempt, ok := s.registrationAttempts[ip]
	if !ok || now.Sub(attempt.firstSeen) > window {
		if !ok && len(s.registrationAttempts) >= maxFailedAttemptsEntries {
			return false
		}
		s.registrationAttempts[ip] = &failedAttempt{count: 1, firstSeen: now}
		return true
	}
	if attempt.count >= 30 {
		return false
	}
	attempt.count++
	return true
}

func (s *Server) checkFailedAttempts(ip string) bool {
	window := s.getRateLimitWindow()
	s.failedAttemptsMu.Lock()
	defer s.failedAttemptsMu.Unlock()
	if s.failedAttempts == nil {
		s.failedAttempts = make(map[string]*failedAttempt)
		return true
	}
	fa, ok := s.failedAttempts[ip]
	if !ok {
		return true
	}
	if time.Since(fa.firstSeen) > window {
		delete(s.failedAttempts, ip)
		return true
	}
	return fa.count < 30
}

func (s *Server) recordFailedAttempt(ip string) {
	window := s.getRateLimitWindow()
	s.failedAttemptsMu.Lock()
	defer s.failedAttemptsMu.Unlock()
	if s.failedAttempts == nil {
		s.failedAttempts = make(map[string]*failedAttempt)
	}
	if len(s.failedAttempts) >= maxFailedAttemptsEntries {
		now := time.Now()
		for k, fa := range s.failedAttempts {
			if fa == nil || now.Sub(fa.firstSeen) > window {
				delete(s.failedAttempts, k)
			}
		}
	}
	fa, ok := s.failedAttempts[ip]
	if !ok || time.Since(fa.firstSeen) > window {
		if !ok && len(s.failedAttempts) >= maxFailedAttemptsEntries {
			return
		}
		s.failedAttempts[ip] = &failedAttempt{count: 1, firstSeen: time.Now()}
		return
	}
	fa.count++
}

func (s *Server) getSessionFromQuery(w http.ResponseWriter, r *http.Request, key string) *Session {
	ip := requestIP(r)
	if !s.checkFailedAttempts(ip) {
		if r.Method == http.MethodPost {
			abortUploadConnection(w, http.NewResponseController(w))
		}
		http.Error(w, "rate limit exceeded: too many failed session lookups", http.StatusTooManyRequests)
		return nil
	}
	id := r.URL.Query().Get(key)
	if id == "" && key == "s" {
		id = r.URL.Query().Get("session")
	} else if id == "" && key == "session" {
		id = r.URL.Query().Get("s")
	}
	sess := s.getSession(id)
	if sess == nil {
		s.recordFailedAttempt(ip)
		if r.Method == http.MethodPost {
			abortUploadConnection(w, http.NewResponseController(w))
		}
		http.Error(w, "not found", http.StatusNotFound)
		return nil
	}
	return sess
}

// authorizeSenderSession protects sender-only relay operations without changing
// the public receiver URL. Sessions created through the HTTP registration
// endpoint have a token; direct in-process sessions used by legacy callers and
// tests remain compatible because they have no token.
func (s *Server) authorizeSenderSession(w http.ResponseWriter, r *http.Request, sess *Session) bool {
	if sess == nil {
		return false
	}
	sess.mu.Lock()
	token := sess.SenderToken
	sess.mu.Unlock()
	if token == "" {
		return true
	}
	supplied := r.Header.Get("X-Relay-Sender-Token")
	if supplied == "" || len(supplied) != len(token) || subtle.ConstantTimeCompare([]byte(supplied), []byte(token)) != 1 {
		http.Error(w, "sender authentication required", http.StatusUnauthorized)
		return false
	}
	return true
}

func (s *Server) getSenderSession(w http.ResponseWriter, r *http.Request) *Session {
	sess := s.getSessionFromQuery(w, r, "session")
	if sess == nil || !s.authorizeSenderSession(w, r, sess) {
		return nil
	}
	return sess
}

// refreshSessionExpiry extends a live session only for an authenticated
// transfer handler. It uses the same server->session lock order as the
// sweeper, so expiry decisions and lease refreshes are serialized.
func (s *Server) refreshSessionExpiry(sess *Session) bool {
	if sess == nil {
		return false
	}
	now := time.Now()
	s.mu.Lock()
	ttl := s.sessionTTL
	if ttl <= 0 {
		ttl = 2 * time.Hour
	}
	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		s.mu.Unlock()
		return false
	}
	if sess.SenderToken == "" {
		// Legacy in-process sessions remain compatible but do not receive a
		// lease extension because they have no authenticated sender authority.
		sess.mu.Unlock()
		s.mu.Unlock()
		return true
	}
	sess.expiresAt = now.Add(ttl)
	sess.lastUsed.Store(now.UnixNano())
	sess.mu.Unlock()
	s.mu.Unlock()
	return true
}

// startSessionLease keeps an authenticated transfer alive while its handler
// is active. The returned stop function owns the heartbeat goroutine and is
// idempotent so every handler has one obvious cancellation path.
func (s *Server) startSessionLease(sess *Session) func() {
	sess.mu.Lock()
	authenticated := sess.SenderToken != "" && !sess.closed
	sess.mu.Unlock()
	if !authenticated {
		return func() {}
	}
	if !s.refreshSessionExpiry(sess) {
		return func() {}
	}
	s.mu.Lock()
	ttl := s.sessionTTL
	if ttl <= 0 {
		ttl = 2 * time.Hour
	}
	s.mu.Unlock()
	interval := ttl / 3
	if interval <= 0 {
		interval = time.Millisecond
	}
	if interval > time.Minute {
		interval = time.Minute
	}

	done := make(chan struct{})
	var stopOnce sync.Once
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				if !s.refreshSessionExpiry(sess) {
					return
				}
			case <-done:
				return
			}
		}
	}()
	return func() {
		stopOnce.Do(func() { close(done) })
	}
}

type sessionActivityWriter struct {
	server  *Server
	session *Session
	writer  io.Writer
}

func (w sessionActivityWriter) Write(p []byte) (int, error) {
	if !w.server.refreshSessionExpiry(w.session) {
		return 0, fmt.Errorf("session closed during transfer")
	}
	return w.writer.Write(p)
}

func (s *Server) createSession() *Session {
	s.sweeperMu.Lock()
	defer s.sweeperMu.Unlock()
	s.mu.Lock()

	if s.sessions == nil {
		s.sessions = make(map[string]*Session)
	}
	if s.sessionTTL <= 0 {
		s.sessionTTL = 2 * time.Hour
	}
	if s.cleanupInterval <= 0 {
		s.cleanupInterval = 1 * time.Minute
	}
	s.startSweeperLocked()
	maxSessions := s.MaxSessions
	if maxSessions <= 0 {
		maxSessions = 1000
	}
	var evicted *Session
	if len(s.sessions) >= maxSessions {
		evicted = s.evictIdleSessionLocked(time.Now())
		if len(s.sessions) >= maxSessions {
			s.mu.Unlock()
			if evicted != nil {
				evicted.Close(fmt.Errorf("session evicted at relay capacity"))
			}
			return nil
		}
	}

	var id string
	for {
		if s.SessionIDGenerator != nil {
			id = s.SessionIDGenerator()
		} else {
			b := make([]byte, 16)
			if _, err := io.ReadFull(rand.Reader, b); err != nil {
				panic("crypto/rand is unavailable: " + err.Error())
			}
			id = hex.EncodeToString(b)
		}
		if _, exists := s.sessions[id]; !exists {
			break
		}
	}

	ctx, cancel := context.WithCancelCause(context.Background())
	sess := &Session{
		ID:             id,
		AnswerReady:    make(chan string, 1),
		downloadNotify: make(chan struct{}, 1),
		UploadReq:      make(chan *uploadRequest, 1),
		expiresAt:      time.Now().Add(s.sessionTTL),
		ctx:            ctx,
		cancel:         cancel,
	}
	sess.lastUsed.Store(time.Now().UnixNano())
	delete(s.expiredSessions, id)
	s.sessions[id] = sess
	s.mu.Unlock()
	if evicted != nil {
		evicted.Close(fmt.Errorf("session evicted at relay capacity"))
	}

	return sess
}

func (s *Server) evictIdleSessionLocked(now time.Time) *Session {
	var candidateID string
	var candidate *Session
	var candidateLastUsed int64
	for id, sess := range s.sessions {
		sess.mu.Lock()
		expired := !sess.expiresAt.IsZero() && now.After(sess.expiresAt)
		busy := sess.pendingDownload != nil || sess.DataPipeR != nil || sess.DataPipeW != nil || sess.UploadPipeR != nil || sess.UploadPipeW != nil || sess.activePollers.Load() > 0
		lastUsed := sess.lastUsed.Load()
		sess.mu.Unlock()
		if busy && !expired {
			continue
		}
		if expired || candidate == nil || lastUsed < candidateLastUsed {
			candidateID = id
			candidate = sess
			candidateLastUsed = lastUsed
			if expired {
				break
			}
		}
	}
	if candidate == nil {
		return nil
	}
	delete(s.sessions, candidateID)
	if s.expiredSessions == nil {
		s.expiredSessions = make(map[string]time.Time)
	}
	if len(s.expiredSessions) < maxFailedAttemptsEntries {
		s.expiredSessions[candidateID] = now
	}
	return candidate
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Range, X-Beam-Token, Authorization, X-Relay-Sender-Token")
	w.Header().Set("Access-Control-Allow-Private-Network", "true")

	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	mux := http.NewServeMux()

	// --- Relay Control Endpoints (Sender -> Relay) ---
	mux.HandleFunc("/relay/register", s.handleRegister)
	mux.HandleFunc("/relay/state", s.handleState)
	mux.HandleFunc("/relay/poll", s.handlePoll)
	mux.HandleFunc("/relay/data", s.handleData)
	mux.HandleFunc("/relay/pull", s.handlePull)

	// --- Public UI Endpoints (Receiver -> Relay) ---
	mux.HandleFunc("/", s.handleUI)
	mux.HandleFunc("/api/meta", s.handleMeta)
	mux.HandleFunc("/api/signal/offer", s.handleOffer)
	mux.HandleFunc("/api/signal/answer", s.handleAnswer)
	mux.HandleFunc("/api/signal/candidates", s.handleCandidates)
	mux.HandleFunc("/api/download", s.handleDownload)
	mux.HandleFunc("/sw-download-pipe/", s.handleDownload)
	mux.HandleFunc("/api/upload", s.handleUpload)

	// Add support for QR API since app.js requests it (we can just return an empty image or real one)
	mux.HandleFunc("/api/qr", s.handleQR)

	mux.ServeHTTP(w, r)
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.allowRegistration(requestIP(r)) {
		w.Header().Set("Retry-After", "60")
		http.Error(w, "rate limit exceeded: too many registrations", http.StatusTooManyRequests)
		return
	}
	sess := s.createSession()
	if sess == nil {
		http.Error(w, "relay session capacity reached", http.StatusServiceUnavailable)
		return
	}
	b := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		http.Error(w, "unable to create sender credentials", http.StatusInternalServerError)
		return
	}
	sess.mu.Lock()
	sess.SenderToken = hex.EncodeToString(b)
	sess.mu.Unlock()
	json.NewEncoder(w).Encode(map[string]string{
		"session":      sess.ID,
		"session_id":   sess.ID,
		"sender_token": sess.SenderToken,
		// Tells senders that /relay/data accepts the body in several
		// requests (more=1, pipe=<id>), see handleData.
		"data_chunks": "1",
		// How many numbered chunks (seq=<n>) may be in flight at once.
		"data_pipeline": strconv.Itoa(s.maxPipelinedChunks()),
	})
}

func (s *Server) handleState(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := s.getSenderSession(w, r)
	if sess == nil {
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 2*1024*1024)
	var req struct {
		Offer      string                   `json:"offer"`
		IceServers []map[string]interface{} `json:"iceServers"`
		Candidates []map[string]interface{} `json:"candidates"`
		Meta       map[string]interface{}   `json:"meta"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, err.Error(), 400)
		return
	}

	sess.mu.Lock()
	if req.Offer != "" {
		sess.Offer = req.Offer
	}
	if req.IceServers != nil {
		sanitizedIceServers := make([]map[string]interface{}, 0, len(req.IceServers))
		for _, s := range req.IceServers {
			if s != nil {
				sanitizedIceServers = append(sanitizedIceServers, s)
			}
		}
		sess.IceServers = sanitizedIceServers
	}
	if req.Candidates != nil {
		sanitizedCandidates := make([]map[string]interface{}, 0, len(req.Candidates))
		for _, c := range req.Candidates {
			if c != nil {
				sanitizedCandidates = append(sanitizedCandidates, c)
			}
		}
		sess.Candidates = sanitizedCandidates
	} else if sess.Candidates == nil {
		sess.Candidates = []map[string]interface{}{}
	}
	if req.Meta != nil {
		sanitizedMeta := make(map[string]interface{})
		for k, v := range req.Meta {
			if k == "" {
				continue
			}
			switch val := v.(type) {
			case string:
				sanitizedMeta[k] = val
			case float64:
				sanitizedMeta[k] = int64(val)
			case int64, int, bool:
				sanitizedMeta[k] = val
			}
		}
		sess.Meta = sanitizedMeta
	} else if sess.Meta == nil {
		sess.Meta = map[string]interface{}{}
	}
	sess.mu.Unlock()

	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

func respondWithDownload(w http.ResponseWriter, dlReq DownloadRequest) {
	resp := map[string]interface{}{
		"action": "download",
	}
	if dlReq.Offset > 0 {
		resp["offset"] = dlReq.Offset
	}
	if dlReq.Range != "" {
		resp["range"] = dlReq.Range
	}
	json.NewEncoder(w).Encode(resp)
}

func (s *Server) lookupPollSession(id string) (*Session, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessions != nil {
		if sess, ok := s.sessions[id]; ok {
			sess.lastUsed.Store(time.Now().UnixNano())
			return sess, false
		}
	}
	if id != "" && s.expiredSessions != nil {
		if expTime, ok := s.expiredSessions[id]; ok {
			if time.Since(expTime) <= time.Minute {
				return nil, true
			}
			delete(s.expiredSessions, id)
		}
	}
	return nil, false
}

func (s *Server) handlePoll(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ip := requestIP(r)
	if !s.checkFailedAttempts(ip) {
		http.Error(w, "rate limit exceeded: too many failed session lookups", http.StatusTooManyRequests)
		return
	}
	id := r.URL.Query().Get("session")
	if id == "" {
		id = r.URL.Query().Get("s")
	}
	sess, expired := s.lookupPollSession(id)
	if expired {
		log.Printf("relay: session %s expired during poll", id)
		http.Error(w, "session expired", http.StatusGone)
		return
	}
	if sess == nil {
		s.recordFailedAttempt(ip)
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if !s.authorizeSenderSession(w, r, sess) {
		return
	}
	maxPollers := s.MaxPollersPerSession
	if maxPollers <= 0 {
		maxPollers = 32
	}
	if !sess.tryAcquirePoller(maxPollers) {
		w.Header().Set("Retry-After", "1")
		http.Error(w, "too many active pollers for session", http.StatusTooManyRequests)
		return
	}
	defer sess.activePollers.Add(-1)

	ctxDone := sess.ensureContextDone()
	select {
	case <-ctxDone:
		log.Printf("relay: session %s expired during poll", sess.ID)
		http.Error(w, "session expired", http.StatusGone)
		return
	default:
	}

	if dlReq, ok := sess.DequeueDownload(); ok {
		respondWithDownload(w, dlReq)
		return
	}

	for {
		select {
		case answer, ok := <-sess.AnswerReady:
			if !ok {
				log.Printf("relay: session %s expired during poll", sess.ID)
				http.Error(w, "session expired", http.StatusGone)
				return
			}
			json.NewEncoder(w).Encode(map[string]interface{}{
				"action": "answer",
				"answer": answer,
			})
			return
		case uploadReq, ok := <-sess.UploadReq:
			if !ok {
				log.Printf("relay: session %s expired during poll", sess.ID)
				http.Error(w, "session expired", http.StatusGone)
				return
			}
			sess.mu.Lock()
			active := sess.activeUpload == uploadReq && uploadReq != nil &&
				(sess.UploadPipeR == uploadReq.reader || sess.UploadPipeW == uploadReq.writer)
			sess.mu.Unlock()
			if !active {
				continue
			}
			json.NewEncoder(w).Encode(map[string]interface{}{
				"action":   "upload",
				"filename": uploadReq.filename,
			})
			return
		case <-sess.downloadNotify:
			if dlReq, ok := sess.DequeueDownload(); ok {
				respondWithDownload(w, dlReq)
				return
			}
		case <-ctxDone:
			log.Printf("relay: session %s expired during poll", sess.ID)
			http.Error(w, "session expired", http.StatusGone)
			return
		case <-r.Context().Done():
			return
		}
	}
}

func (s *Server) handleData(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := s.getSenderSession(w, r)
	if sess == nil {
		return
	}
	q := r.URL.Query()
	seq, hasSeq, seqErr := parseChunkSeq(q.Get("seq"))
	if seqErr != nil {
		http.Error(w, seqErr.Error(), http.StatusBadRequest)
		return
	}
	maxHandlers := s.MaxDataHandlersPerSession
	if maxHandlers <= 0 {
		maxHandlers = 1
	}
	if hasSeq && s.maxPipelinedChunks() > maxHandlers {
		maxHandlers = s.maxPipelinedChunks()
	}
	if !sess.tryAcquireDataHandler(maxHandlers) {
		w.Header().Set("Retry-After", "1")
		http.Error(w, "too many active data handlers for session", http.StatusTooManyRequests)
		return
	}
	defer sess.activeDataHandlers.Add(-1)

	// A sender may split the body over several requests: every request but the
	// last sends more=1 so the receiver's stream stays open, and each
	// continuation names the pipe from the first response (X-Relay-Pipe). The
	// hosting edge buffers a whole request body before it reaches the relay, so
	// one long streamed request delivers nothing until it ends; short requests
	// reach the receiver as they go, and each response means the relay handed
	// those bytes to the receiver's download.
	//
	// Chunks may also carry seq=<n> (0 for the first). Then up to
	// MaxPipelinedChunks requests may be in flight, and each is written to the
	// pipe only after chunk n-1, so a sender can upload the next chunk while
	// the relay still delivers the previous one. A chunk whose seq was already
	// written is answered 200 with X-Relay-Duplicate: 1 and dropped, so a
	// sender can safely resend a chunk whose answer it never got.
	keepOpen := q.Get("more") == "1"
	pipeParam := q.Get("pipe")
	continuation := pipeParam != ""

	sess.mu.Lock()
	pw := sess.DataPipeW
	pr := sess.DataPipeR
	pipeGen := sess.dataPipeGen
	alreadyWritten := hasSeq && continuation && pipeParam == strconv.FormatUint(pipeGen, 10) && seq < sess.dataNextSeq
	var senderOffset, reqOffset int64
	if !continuation {
		senderOffset = parseSenderOffset(r, 0)
		sess.SenderOffset = senderOffset
		reqOffset = sess.RequestedOffset
	}
	sess.mu.Unlock()

	if alreadyWritten {
		// A resend of a chunk the relay already wrote, possibly the last one
		// of a stream that has since ended.
		if r.Body != nil {
			io.Copy(io.Discard, r.Body)
		}
		w.Header().Set("Access-Control-Expose-Headers", "X-Relay-Pipe, X-Relay-Duplicate")
		w.Header().Set("X-Relay-Pipe", pipeParam)
		w.Header().Set("X-Relay-Duplicate", "1")
		w.WriteHeader(http.StatusOK)
		return
	}

	if pw == nil || pr == nil {
		http.Error(w, "not found or pipe not ready", 404)
		return
	}

	if continuation && pipeParam != strconv.FormatUint(pipeGen, 10) {
		if r.Body != nil {
			r.Body.Close()
		}
		http.Error(w, "receiver reconnected; restart from the new download request", http.StatusConflict)
		return
	}
	w.Header().Set("Access-Control-Expose-Headers", "X-Relay-Pipe, X-Relay-Duplicate")
	w.Header().Set("X-Relay-Pipe", strconv.FormatUint(pipeGen, 10))

	if hasSeq && seq > 0 && !continuation {
		http.Error(w, "a chunk after the first must name its pipe", http.StatusBadRequest)
		return
	}

	if senderOffset > reqOffset {
		if r.Body != nil {
			r.Body.Close()
		}
		err := fmt.Errorf("relay stream offset mismatch: sender offset %d exceeds requested offset %d", senderOffset, reqOffset)
		sess.ClosePipes(err)
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}

	if hasSeq {
		status, msg := s.waitForChunkTurn(r.Context(), sess, pipeGen, seq)
		switch status {
		case http.StatusOK:
		case chunkDuplicate:
			if r.Body != nil {
				io.Copy(io.Discard, r.Body)
			}
			w.Header().Set("X-Relay-Duplicate", "1")
			w.WriteHeader(http.StatusOK)
			return
		default:
			if status != 0 {
				http.Error(w, msg, status)
			}
			return
		}
		defer sess.finishChunk(pipeGen, seq)

		// Read the whole numbered chunk before writing any of it, so a sender
		// that gives up halfway leaves the stream untouched and can send the
		// chunk again. Only the chunk whose turn it is is held in memory.
		body, errRead := io.ReadAll(io.LimitReader(r.Body, maxNumberedChunkBytes+1))
		if errRead != nil {
			return // the sender went away; the chunk is not marked written
		}
		if int64(len(body)) > maxNumberedChunkBytes {
			http.Error(w, "chunk too large", http.StatusRequestEntityTooLarge)
			return
		}
		stopLease := s.startSessionLease(sess)
		defer stopLease()
		if _, errWrite := (sessionActivityWriter{server: s, session: sess, writer: pw}).Write(body); errWrite != nil {
			sess.ClosePipesIfMatch(pr, pw, errWrite)
			http.Error(w, "receiver is gone", http.StatusGone)
			return
		}
		if !keepOpen {
			pw.Close()
		}
		sess.markChunkWritten(pipeGen, seq)
		return
	}

	stopLease := s.startSessionLease(sess)
	defer stopLease()

	var copyErr error
	defer func() {
		if copyErr != nil {
			sess.ClosePipesIfMatch(pr, pw, copyErr)
		}
	}()

	done := make(chan struct{})
	defer close(done)

	go func() {
		sessDone := sess.contextDone()
		select {
		case <-done:
			return
		case <-r.Context().Done():
			select {
			case <-done:
				return
			default:
				sess.ClosePipes(fmt.Errorf("sender context cancelled: %w", r.Context().Err()))
			}
		case <-sessDone:
			select {
			case <-done:
				return
			default:
				sess.ClosePipes(fmt.Errorf("session context cancelled"))
			}
		}
	}()

	_, copyErr = io.Copy(sessionActivityWriter{server: s, session: sess, writer: pw}, r.Body)
	if copyErr == nil && !keepOpen {
		pw.Close()
	}
}

// maxNumberedChunkBytes bounds one numbered chunk: the largest chunk a
// sender makes (16 MB) plus its encryption framing, with room to spare.
const maxNumberedChunkBytes = 17 << 20

// chunkDuplicate is returned by waitForChunkTurn for a chunk that was already
// written to the pipe.
const chunkDuplicate = -1

func (s *Server) maxPipelinedChunks() int {
	if s.MaxPipelinedChunks <= 0 {
		return 1
	}
	return s.MaxPipelinedChunks
}

func parseChunkSeq(v string) (int64, bool, error) {
	if v == "" {
		return 0, false, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 0 {
		return 0, false, fmt.Errorf("invalid seq %q", v)
	}
	return n, true, nil
}

// waitForChunkTurn blocks until chunk seq is the next one to write to the pipe
// of generation gen and claims it. It does not read the request body, so a
// waiting chunk costs the relay no memory (the hosting edge already holds the
// body). It returns http.StatusOK when the caller may write, chunkDuplicate
// for a chunk that was already written, 0 when the sender went away (nothing
// to answer), or an error status with a message.
func (s *Server) waitForChunkTurn(ctx context.Context, sess *Session, gen uint64, seq int64) (int, string) {
	timeout := s.ChunkWaitTimeout
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	sessDone := sess.contextDone()
	for {
		sess.mu.Lock()
		switch {
		case sess.closed:
			sess.mu.Unlock()
			return http.StatusGone, "session closed"
		case sess.dataPipeGen != gen:
			sess.mu.Unlock()
			return http.StatusConflict, "receiver reconnected; restart from the new download request"
		case seq < sess.dataNextSeq:
			sess.mu.Unlock()
			return chunkDuplicate, ""
		case seq == sess.dataNextSeq && !sess.dataSeqBusy:
			sess.dataSeqBusy = true
			sess.mu.Unlock()
			return http.StatusOK, ""
		}
		if seq >= sess.dataNextSeq+int64(s.maxPipelinedChunks()) {
			sess.mu.Unlock()
			return http.StatusBadRequest, fmt.Sprintf("chunk %d is too far ahead of chunk %d", seq, sess.dataNextSeq)
		}
		if sess.dataSeqChanged == nil {
			sess.dataSeqChanged = make(chan struct{})
		}
		changed := sess.dataSeqChanged
		sess.mu.Unlock()

		select {
		case <-changed:
		case <-ctx.Done():
			return 0, ""
		case <-sessDone:
			return http.StatusGone, "session closed"
		case <-timer.C:
			return http.StatusGatewayTimeout, fmt.Sprintf("chunk %d waited too long for the chunks before it", seq)
		}
	}
}

// markChunkWritten records that chunk seq reached the pipe.
func (s *Session) markChunkWritten(gen uint64, seq int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dataPipeGen == gen && s.dataNextSeq == seq {
		s.dataNextSeq = seq + 1
	}
}

// finishChunk releases the claim on chunk seq, whether or not it was written,
// and wakes the chunks waiting behind it. A chunk that failed is not marked
// written, so the sender can send it again.
func (s *Session) finishChunk(gen uint64, seq int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dataPipeGen == gen {
		s.dataSeqBusy = false
		s.notifyDataSeqLocked()
	}
}

type byteRange struct {
	start int64
	end   int64 // inclusive; -1 if open-ended or totalSize unknown
}

func parseRangeHeader(rangeHdr string, totalSize int64) (hasRange bool, r byteRange, unsatisfiable bool) {
	if rangeHdr == "" || !strings.HasPrefix(rangeHdr, "bytes=") {
		return false, byteRange{}, false
	}

	spec := strings.TrimPrefix(rangeHdr, "bytes=")
	if idx := strings.Index(spec, ","); idx != -1 {
		spec = spec[:idx]
	}
	spec = strings.TrimSpace(spec)

	parts := strings.Split(spec, "-")
	if len(parts) != 2 {
		return true, byteRange{}, true
	}

	var start, end int64 = -1, -1

	if parts[0] != "" {
		parsedStart, err := strconv.ParseInt(parts[0], 10, 64)
		if err != nil || parsedStart < 0 {
			return true, byteRange{}, true
		}
		start = parsedStart
	}

	if parts[1] != "" {
		parsedEnd, err := strconv.ParseInt(parts[1], 10, 64)
		if err != nil || parsedEnd < 0 {
			return true, byteRange{}, true
		}
		end = parsedEnd
	}

	if start == -1 && end == -1 {
		return true, byteRange{}, true
	}

	// Suffix range: bytes=-500
	if start == -1 {
		if totalSize <= 0 {
			return true, byteRange{}, true
		}
		suffixLen := end
		if suffixLen <= 0 {
			return true, byteRange{}, true
		}
		start = totalSize - suffixLen
		if start < 0 {
			start = 0
		}
		end = totalSize - 1
	} else if end == -1 {
		// Open-ended range: bytes=500-
		if totalSize > 0 {
			end = totalSize - 1
		}
	}

	if start > end && end != -1 {
		return true, byteRange{}, true
	}

	if totalSize > 0 {
		if start >= totalSize {
			return true, byteRange{}, true
		}
		if end >= totalSize {
			end = totalSize - 1
		}
	}

	return true, byteRange{start: start, end: end}, false
}

func parseSenderOffset(r *http.Request, defaultOffset int64) int64 {
	if offStr := r.URL.Query().Get("offset"); offStr != "" {
		if val, err := strconv.ParseInt(offStr, 10, 64); err == nil && val >= 0 {
			return val
		}
	}
	if cr := r.Header.Get("Content-Range"); cr != "" && strings.HasPrefix(cr, "bytes ") {
		spec := strings.TrimPrefix(cr, "bytes ")
		parts := strings.Split(spec, "-")
		if len(parts) > 0 {
			if val, err := strconv.ParseInt(parts[0], 10, 64); err == nil && val >= 0 {
				return val
			}
		}
	}
	if rng := r.Header.Get("Range"); rng != "" && strings.HasPrefix(rng, "bytes=") {
		spec := strings.TrimPrefix(rng, "bytes=")
		parts := strings.Split(spec, "-")
		if len(parts) > 0 && parts[0] != "" {
			if val, err := strconv.ParseInt(parts[0], 10, 64); err == nil && val >= 0 {
				return val
			}
		}
	}
	if offHdr := r.Header.Get("X-Offset"); offHdr != "" {
		if val, err := strconv.ParseInt(offHdr, 10, 64); err == nil && val >= 0 {
			return val
		}
	}
	return defaultOffset
}

// --- Receiver Handlers ---

func (s *Server) handleUI(w http.ResponseWriter, r *http.Request) {
	// Serve assets
	if r.URL.Path == "/" || r.URL.Path == "/index.html" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write([]byte(assets.IndexHTML()))
		return
	}
	if r.URL.Path == "/about" || r.URL.Path == "/about.html" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write([]byte(assets.AboutHTML()))
		return
	}
	if r.URL.Path == "/docs" || r.URL.Path == "/docs.html" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write([]byte(assets.DocsHTML()))
		return
	}
	if r.URL.Path == "/cli" || r.URL.Path == "/cli.html" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write([]byte(assets.CliHTML()))
		return
	}
	if r.URL.Path == "/sw.js" {
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		w.Header().Set("Service-Worker-Allowed", "/")
		w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
		w.Write([]byte(assets.ServiceWorkerJS()))
		return
	}
	if r.URL.Path == "/robots.txt" {
		assets.RobotsTxtHandler(w, r)
		return
	}
	if r.URL.Path == "/sitemap.xml" {
		assets.SitemapXMLHandler(w, r)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/static/") {
		http.StripPrefix("/static/", assets.StaticHandler()).ServeHTTP(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusNotFound)
	w.Write([]byte(assets.NotFoundHTML()))
}

func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	sess := s.getSessionFromQuery(w, r, "s")
	if sess == nil {
		return
	}
	sess.mu.Lock()
	meta := sess.Meta
	if meta == nil {
		meta = map[string]interface{}{
			"name": "unknown",
			"size": int64(0),
			"mime": "application/octet-stream",
		}
	}
	sess.mu.Unlock()
	w.Header().Set("Access-Control-Allow-Origin", "*")
	json.NewEncoder(w).Encode(meta)
}

func (s *Server) handleOffer(w http.ResponseWriter, r *http.Request) {
	sess := s.getSessionFromQuery(w, r, "s")
	if sess == nil {
		return
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	w.Header().Set("Access-Control-Allow-Origin", "*")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"sdp":        sess.Offer,
		"type":       "offer",
		"iceServers": sess.IceServers,
	})
}

func (s *Server) handleAnswer(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Range, X-Beam-Token, Authorization")
		return
	}

	sess := s.getSessionFromQuery(w, r, "s")
	if sess == nil {
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 1*1024*1024)
	body, _ := io.ReadAll(r.Body)
	sess.mu.Lock()
	if !sess.closed && sess.AnswerReady != nil {
		select {
		case sess.AnswerReady <- string(body):
		default:
		}
	}
	sess.mu.Unlock()

	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

func (s *Server) handleCandidates(w http.ResponseWriter, r *http.Request) {
	sess := s.getSessionFromQuery(w, r, "s")
	if sess == nil {
		return
	}
	sess.mu.Lock()
	candidates := sess.Candidates
	if candidates == nil {
		candidates = []map[string]interface{}{}
	}
	sess.mu.Unlock()
	w.Header().Set("Access-Control-Allow-Origin", "*")
	json.NewEncoder(w).Encode(candidates)
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	sess := s.getSessionFromQuery(w, r, "s")
	if sess == nil {
		return
	}

	rangeHdr := r.Header.Get("Range")

	sess.mu.Lock()
	var totalSize int64
	var relayEncrypted bool
	var fileName string
	if sess.Meta != nil {
		fileName, _ = sess.Meta["name"].(string)
		if sVal, ok := sess.Meta["size"].(int64); ok {
			totalSize = sVal
		} else if fVal, ok := sess.Meta["size"].(float64); ok {
			totalSize = int64(fVal)
		}
		relayEncrypted, _ = sess.Meta["relay_encrypted"].(bool)
	}
	sess.mu.Unlock()

	hasRange, rng, unsatisfiable := parseRangeHeader(rangeHdr, totalSize)

	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Disposition")
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Type", "application/octet-stream")

	if unsatisfiable {
		if totalSize > 0 {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", totalSize))
		}
		http.Error(w, "Range Not Satisfiable", http.StatusRequestedRangeNotSatisfiable)
		return
	}

	// A plain (Fast mode) session can be handed to the browser's own download
	// manager: dl=1 names the file and gives its length, so the browser shows
	// progress and notices a cut-short download.
	nativeDownload := !relayEncrypted && r.URL.Query().Get("dl") == "1"
	if nativeDownload {
		name := strings.TrimSpace(fileName)
		if name == "" {
			name = "download.bin"
		}
		if cd := mime.FormatMediaType("attachment", map[string]string{"filename": name}); cd != "" {
			w.Header().Set("Content-Disposition", cd)
		} else {
			w.Header().Set("Content-Disposition", "attachment")
		}
		if !hasRange && totalSize > 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(totalSize, 10))
		}
	}

	var offset int64
	// An encrypted stream starts again at the plaintext offset, but its bytes
	// (whole AES-GCM frames) are more than the plaintext range. A Content-Range
	// for the plaintext range makes browsers reject the longer body
	// (Chromium: ERR_CONTENT_LENGTH_MISMATCH), so such a resume is answered
	// 200 with the plaintext offset in X-Beam-Range-Start instead.
	encryptedResume := hasRange && relayEncrypted
	if encryptedResume {
		offset = rng.start
		w.Header().Set("X-Beam-Range-Start", strconv.FormatInt(rng.start, 10))
		w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Disposition, X-Beam-Range-Start")
	} else if hasRange {
		offset = rng.start
		if totalSize > 0 && rng.end >= rng.start {
			contentLen := rng.end - rng.start + 1
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", rng.start, rng.end, totalSize))
			// Encrypted relay frames are larger than their plaintext range. Setting a
			// plaintext Content-Length makes net/http truncate the final AES-GCM frame.
			if contentLen < totalSize && !relayEncrypted {
				w.Header().Set("Content-Length", strconv.FormatInt(contentLen, 10))
			}
		} else {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-/*", rng.start))
		}
	}

	pr, pw := io.Pipe()

	sess.mu.Lock()
	var enqueued bool
	if !sess.closed {
		if sess.DataPipeR != nil || sess.DataPipeW != nil {
			sess.closePipesIfMatchLocked(sess.DataPipeR, sess.DataPipeW, fmt.Errorf("replaced by new download request"))
		}
		sess.DataPipeR = pr
		sess.DataPipeW = pw
		sess.bumpDataPipeGenLocked()
		sess.RequestedOffset = offset
		sess.SenderOffset = 0
		enqueued = sess.enqueueDownloadLocked(DownloadRequest{Offset: offset, Range: rangeHdr})
	}
	sess.mu.Unlock()

	var downloadErr error
	defer func() {
		sess.ClosePipesIfMatch(pr, pw, downloadErr)
	}()

	if !enqueued {
		downloadErr = fmt.Errorf("download queue full")
		http.Error(w, "Download queue full", http.StatusServiceUnavailable)
		return
	}

	if hasRange && !encryptedResume {
		w.WriteHeader(http.StatusPartialContent)
	} else {
		w.WriteHeader(http.StatusOK)
	}

	done := make(chan struct{})
	defer close(done)

	go func() {
		sessDone := sess.contextDone()
		select {
		case <-done:
			return
		case <-r.Context().Done():
			select {
			case <-done:
				return
			default:
				sess.ClosePipesIfMatch(pr, pw, fmt.Errorf("receiver context cancelled: %w", r.Context().Err()))
			}
		case <-sessDone:
			select {
			case <-done:
				return
			default:
				sess.ClosePipesIfMatch(pr, pw, fmt.Errorf("session context cancelled"))
			}
		}
	}()

	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}

	var streamReader io.Reader = &seekingReader{pr: pr, sess: sess, ctx: r.Context()}
	if hasRange && rng.end >= rng.start && !relayEncrypted {
		limit := rng.end - rng.start + 1
		streamReader = io.LimitReader(streamReader, limit)
	}

	buf := make([]byte, 32*1024)
	for {
		n, errRead := streamReader.Read(buf)
		if n > 0 {
			_, errWrite := w.Write(buf[:n])
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			if errWrite != nil {
				downloadErr = errWrite
				sess.ClosePipesIfMatch(pr, pw, errWrite)
				break
			}
		}
		if errRead != nil {
			if errRead != io.EOF {
				downloadErr = errRead
				sess.ClosePipesIfMatch(pr, pw, errRead)
			}
			break
		}
	}
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
}

type seekingReader struct {
	pr          *io.PipeReader
	sess        *Session
	ctx         context.Context
	bytesToSkip int64
	initDone    bool
}

func (sr *seekingReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if sr.ctx != nil && sr.ctx.Err() != nil {
		return 0, sr.ctx.Err()
	}
	if sr.sess != nil {
		if err := sr.sess.contextErr(); err != nil {
			return 0, err
		}
	}

	for {
		if sr.ctx != nil && sr.ctx.Err() != nil {
			return 0, sr.ctx.Err()
		}
		if sr.sess != nil {
			if err := sr.sess.contextErr(); err != nil {
				return 0, err
			}
		}

		if !sr.initDone {
			sr.sess.mu.Lock()
			reqOff := sr.sess.RequestedOffset
			sendOff := sr.sess.SenderOffset
			sr.sess.mu.Unlock()

			sr.bytesToSkip = reqOff - sendOff
			if sr.bytesToSkip < 0 {
				sr.initDone = true
				return 0, fmt.Errorf("relay stream offset mismatch: sender offset %d exceeds requested offset %d", sendOff, reqOff)
			}

			n, err := sr.pr.Read(p)

			sr.sess.mu.Lock()
			reqOff = sr.sess.RequestedOffset
			sendOff = sr.sess.SenderOffset
			sr.sess.mu.Unlock()

			sr.bytesToSkip = reqOff - sendOff
			sr.initDone = true

			if sr.bytesToSkip < 0 {
				return 0, fmt.Errorf("relay stream offset mismatch: sender offset %d exceeds requested offset %d", sendOff, reqOff)
			}

			if sr.bytesToSkip == 0 {
				return n, err
			}

			if int64(n) <= sr.bytesToSkip {
				sr.bytesToSkip -= int64(n)
				if err != nil {
					return 0, err
				}
				continue
			}

			discard := sr.bytesToSkip
			sr.bytesToSkip = 0
			copied := copy(p, p[discard:n])
			return copied, err
		}

		if sr.bytesToSkip < 0 {
			sr.sess.mu.Lock()
			reqOff := sr.sess.RequestedOffset
			sendOff := sr.sess.SenderOffset
			sr.sess.mu.Unlock()
			return 0, fmt.Errorf("relay stream offset mismatch: sender offset %d exceeds requested offset %d", sendOff, reqOff)
		}

		if sr.bytesToSkip > 0 {
			n, err := sr.pr.Read(p)
			if int64(n) <= sr.bytesToSkip {
				sr.bytesToSkip -= int64(n)
				if err != nil {
					return 0, err
				}
				continue
			}
			discard := sr.bytesToSkip
			sr.bytesToSkip = 0
			copied := copy(p, p[discard:n])
			return copied, err
		}

		return sr.pr.Read(p)
	}
}

func (s *Server) handleQR(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
		w.Header().Set("Access-Control-Allow-Private-Network", "true")
		w.WriteHeader(http.StatusNoContent)
		return
	}

	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Private-Network", "true")
	urlParam := r.URL.Query().Get("url")
	if urlParam == "" {
		http.Error(w, "missing url parameter", http.StatusBadRequest)
		return
	}

	pngBytes, err := qrcode.Encode(urlParam, qrcode.Medium, 256)
	if err != nil {
		http.Error(w, "failed to generate qr code: "+err.Error(), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(pngBytes)))
	w.Write(pngBytes)
}

// SanitizeFilename cleans an untrusted filename to prevent path traversal vulnerabilities.
// It strips null bytes, path separators, and relative directory traversal markers.
// If the sanitized filename is empty, it falls back to "upload.bin".
func SanitizeFilename(name string) string {
	clean := strings.ReplaceAll(name, "\x00", "")
	clean = strings.ReplaceAll(clean, "\\", "/")
	cleanBase := filepath.Base(filepath.Clean(clean))
	cleanBase = strings.Trim(cleanBase, "\x00./\\")
	if cleanBase == "" {
		return "upload.bin"
	}
	return cleanBase
}

type activityWriter struct {
	w        io.Writer
	activity chan struct{}
}

func (aw *activityWriter) Write(p []byte) (int, error) {
	n, err := aw.w.Write(p)
	if n > 0 {
		select {
		case aw.activity <- struct{}{}:
		default:
		}
	}
	return n, err
}

func abortUploadConnection(w http.ResponseWriter, rc *http.ResponseController) {
	// Mark requestBodyLimitHit on net/http's response via a zero-limit MaxBytesReader
	// so server.go runs closeWriteAndWait (TCP CloseWrite + RST-avoidance window)
	// instead of immediately closing the socket with unread request data (which sends
	// TCP RST and races with the client reading the HTTP error response).
	mbr := http.MaxBytesReader(w, io.NopCloser(strings.NewReader("x")), 0)
	var one [1]byte
	_, _ = mbr.Read(one[:])
	if rc != nil {
		_ = rc.SetReadDeadline(time.Now())
	}
	w.Header().Set("Connection", "close")
}

type bodyErrTracker struct {
	io.ReadCloser
	sawBodyErr atomic.Bool
}

func (b *bodyErrTracker) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil && err != io.EOF {
		b.sawBodyErr.Store(true)
	}
	return n, err
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Range, X-Beam-Token, Authorization")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Access-Control-Allow-Origin", "*")

	sess := s.getSessionFromQuery(w, r, "s")
	if sess == nil {
		return
	}

	origBody := r.Body
	var bodyTracker *bodyErrTracker
	if origBody != nil {
		bodyTracker = &bodyErrTracker{ReadCloser: origBody}
		r.Body = bodyTracker
	}

	reader, err := r.MultipartReader()
	if err != nil {
		http.Error(w, "multipart reader error", http.StatusBadRequest)
		return
	}

	uploadTimeout := s.getUploadTimeout()

	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			http.Error(w, "read part error", http.StatusBadRequest)
			return
		}

		if part.FormName() == "file" {
			cleanBase := SanitizeFilename(part.FileName())
			rc := http.NewResponseController(w)

			const maxUploadBufBytes = 32 * 1024 * 1024
			var (
				bufMu       sync.Mutex
				bufCond     = sync.NewCond(&bufMu)
				pipeBuf     bytes.Buffer
				readDoneErr error
				stopped     bool
			)

			stopReader := make(chan struct{})
			var stopReaderOnce sync.Once
			closeStopReader := func() {
				stopReaderOnce.Do(func() {
					close(stopReader)
				})
			}
			defer closeStopReader()

			var closeBodyOnce sync.Once
			abortRequestRead := func(abortErr error) {
				closeStopReader()
				bufMu.Lock()
				stopped = true
				bufCond.Broadcast()
				bufMu.Unlock()

				// A read deadline is the cheapest way to interrupt a blocked socket read,
				// but it is not sufficient for every Request.Body implementation (and can
				// race with net/http resetting connection deadlines). Closing the body is
				// the reliable fallback. Do it asynchronously because this callback can be
				// invoked while the session mutex is held, and Body.Close itself may wait
				// for the in-flight Read to return.
				_ = rc.SetReadDeadline(time.Now())
				if pipeBody, ok := origBody.(*io.PipeReader); ok {
					pipeBody.CloseWithError(abortErr)
				} else if origBody != nil {
					closeBodyOnce.Do(func() {
						go func() { _ = origBody.Close() }()
					})
				}
			}

			sess.mu.Lock()
			if sess.closed {
				sess.mu.Unlock()
				abortUploadConnection(w, rc)
				http.Error(w, "upload failed: session expired", http.StatusInternalServerError)
				_ = rc.Flush()
				return
			}
			if sess.ctx == nil {
				ctx, cancel := context.WithCancelCause(context.Background())
				sess.ctx = ctx
				sess.cancel = cancel
			}
			sessCtx := sess.ctx
			sessDone := sessCtx.Done()
			if sess.UploadPipeR != nil || sess.UploadPipeW != nil {
				sess.mu.Unlock()
				abortUploadConnection(w, rc)
				http.Error(w, "upload already active", http.StatusConflict)
				_ = rc.Flush()
				return
			}
			pr, pw := io.Pipe()
			sess.UploadPipeR = pr
			sess.UploadPipeW = pw
			sess.discardUploadNotificationLocked(sess.activeUpload)
			uploadReq := &uploadRequest{filename: cleanBase, reader: pr, writer: pw}
			sess.activeUpload = uploadReq
			sess.uploadCancel = func() {
				abortRequestRead(fmt.Errorf("upload cancelled"))
			}

			// Notify sender under lock to avoid race with session close
			sess.notifyUploadLocked(uploadReq)
			sess.mu.Unlock()

			var uploadErr error
			uploadCompleted := false
			defer func() {
				sess.mu.Lock()
				if sess.UploadPipeR == pr || sess.UploadPipeW == pw {
					sess.uploadCancel = nil
				}
				sess.mu.Unlock()
				if !uploadCompleted {
					errToClose := uploadErr
					if errToClose == nil {
						if err := r.Context().Err(); err != nil {
							errToClose = fmt.Errorf("upload context cancelled: %w", err)
						}
					}
					if errToClose == nil {
						errToClose = io.ErrUnexpectedEOF
					}
					sess.CloseUploadPipesIfMatch(pr, pw, errToClose)
				}
			}()

			activity := make(chan struct{}, 1)
			aw := &activityWriter{w: pw, activity: activity}

			var timedOut atomic.Bool
			errTimeout := fmt.Errorf("upload write timeout: inactive for %v", uploadTimeout)

			var timerC <-chan time.Time
			var timer *time.Timer
			if uploadTimeout > 0 {
				timer = time.NewTimer(uploadTimeout)
				defer timer.Stop()
				timerC = timer.C
			}

			done := make(chan struct{})
			watcherDone := make(chan struct{})
			defer func() {
				close(done)
				<-watcherDone
			}()

			go func() {
				defer close(watcherDone)
				for {
					select {
					case <-done:
						return
					case <-activity:
						if timer != nil {
							if !timer.Stop() {
								select {
								case <-timer.C:
								default:
								}
							}
							timer.Reset(uploadTimeout)
						}
					case <-timerC:
						timedOut.Store(true)
						sess.CloseUploadPipesIfMatch(pr, pw, errTimeout)
						pw.CloseWithError(errTimeout)
						abortRequestRead(errTimeout)
						return
					case <-r.Context().Done():
						select {
						case <-done:
							return
						default:
							errCtx := fmt.Errorf("upload client context cancelled: %w", r.Context().Err())
							sess.CloseUploadPipesIfMatch(pr, pw, errCtx)
							pw.CloseWithError(errCtx)
							abortRequestRead(r.Context().Err())
							return
						}
					case <-sessDone:
						select {
						case <-done:
							return
						default:
							errSess := context.Cause(sessCtx)
							if errSess == nil || errSess == context.Canceled {
								errSess = fmt.Errorf("session expired")
							}
							sess.CloseUploadPipesIfMatch(pr, pw, errSess)
							pw.CloseWithError(errSess)
							abortRequestRead(errSess)
							return
						}
					}
				}
			}()

			readerDone := make(chan struct{})

			// Goroutine A: Socket reader to detect TCP disconnects even while pw.Write blocks
			go func() {
				defer close(readerDone)
				readChunk := make([]byte, 32*1024)
				for {
					n, readErr := part.Read(readChunk)
					bufMu.Lock()
					for !stopped && pipeBuf.Len() >= maxUploadBufBytes {
						bufCond.Wait()
					}
					if stopped {
						bufMu.Unlock()
						return
					}
					if n > 0 {
						pipeBuf.Write(readChunk[:n])
						bufCond.Signal()
					}
					if readErr != nil {
						readDoneErr = readErr
						bufCond.Signal()
						bufMu.Unlock()
						if readErr != io.EOF {
							sess.CloseUploadPipesIfMatch(pr, pw, fmt.Errorf("client disconnect: %w", readErr))
						}
						return
					}
					bufMu.Unlock()
				}
			}()

			// Goroutine B (Main handler): Pipe writer
			writeChunk := make([]byte, 32*1024)
			for {
				bufMu.Lock()
				for pipeBuf.Len() == 0 && readDoneErr == nil && !stopped {
					bufCond.Wait()
				}
				if pipeBuf.Len() > 0 && !stopped {
					n, _ := pipeBuf.Read(writeChunk)
					bufCond.Signal()
					bufMu.Unlock()
					if n > 0 {
						if _, writeErr := aw.Write(writeChunk[:n]); writeErr != nil {
							uploadErr = writeErr
							break
						}
					}
					continue
				}
				if readDoneErr != nil && readDoneErr != io.EOF {
					uploadErr = readDoneErr
				}
				bufMu.Unlock()
				break
			}

			bufMu.Lock()
			stopped = true
			bufCond.Broadcast()
			bufMu.Unlock()

			if timedOut.Load() {
				uploadErr = errTimeout
			}

			select {
			case <-r.Context().Done():
				if uploadErr == nil {
					uploadErr = fmt.Errorf("upload context cancelled: %w", r.Context().Err())
				}
			case <-sessDone:
				if uploadErr == nil {
					uploadErr = context.Cause(sessCtx)
					if uploadErr == nil || uploadErr == context.Canceled {
						uploadErr = fmt.Errorf("session expired")
					}
				}
			default:
			}

			if uploadErr != nil {
				sess.CloseUploadPipesIfMatch(pr, pw, uploadErr)
				pw.CloseWithError(uploadErr)
				abortRequestRead(uploadErr)
			} else {
				closeStopReader()
			}
			<-readerDone

			if uploadErr != nil {
				sess.CloseUploadPipesIfMatch(pr, pw, uploadErr)
				pw.CloseWithError(uploadErr)
				uploadCompleted = true
				// Do not call part.Close() here: (*multipart.Part).Close drains the remaining
				// request stream via io.Copy(io.Discard, part), which deadlocks against stalled
				// or still-streaming upload clients when a session expires or cancels mid-upload.
				abortUploadConnection(w, rc)
				status := http.StatusInternalServerError
				msg := fmt.Sprintf("upload error: %v\n", uploadErr)
				if timedOut.Load() || strings.Contains(uploadErr.Error(), "upload write timeout") {
					status = http.StatusGatewayTimeout
					msg = fmt.Sprintf("upload transfer failed: %v\n", uploadErr)
				}
				w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				w.Header().Set("X-Content-Type-Options", "nosniff")
				w.Header().Set("Content-Length", strconv.Itoa(len(msg)))
				w.WriteHeader(status)
				_, _ = io.WriteString(w, msg)
				_ = rc.Flush()
				if errDeadline := rc.SetReadDeadline(time.Now().Add(50 * time.Millisecond)); errDeadline == nil {
					_, _ = io.Copy(io.Discard, r.Body)
					_ = rc.SetReadDeadline(time.Now())
				}
				return
			}

			if r.Context().Err() != nil {
				uploadErr = fmt.Errorf("upload context cancelled: %w", r.Context().Err())
				sess.CloseUploadPipesIfMatch(pr, pw, uploadErr)
				uploadCompleted = true
				abortUploadConnection(w, rc)
				http.Error(w, r.Context().Err().Error(), http.StatusInternalServerError)
				_ = rc.Flush()
				return
			}

			sess.CloseUploadPipesIfMatch(nil, pw, nil)
			pw.Close()
			uploadCompleted = true
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{"status": "ok", "filename": cleanBase})
			return
		}
		part.Close()
	}
	http.Error(w, "no file part found", http.StatusBadRequest)
}

func (s *Server) handlePull(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := s.getSenderSession(w, r)
	if sess == nil {
		return
	}
	maxPullers := s.MaxPullersPerSession
	if maxPullers <= 0 {
		maxPullers = 1
	}
	if !sess.tryAcquirePuller(maxPullers) {
		w.Header().Set("Retry-After", "1")
		http.Error(w, "too many active pull handlers for session", http.StatusTooManyRequests)
		return
	}
	defer sess.activePullers.Add(-1)

	sess.mu.Lock()
	pr := sess.UploadPipeR
	pw := sess.UploadPipeW
	if sess.activeUpload != nil {
		pr = sess.activeUpload.reader
		pw = sess.activeUpload.writer
	}
	var sessDone <-chan struct{}
	if pr != nil {
		if sess.ctx == nil {
			ctx, cancel := context.WithCancelCause(context.Background())
			if sess.closed {
				cancel(fmt.Errorf("session closed"))
			}
			sess.ctx = ctx
			sess.cancel = cancel
		}
		sessDone = sess.ctx.Done()
	}
	sess.mu.Unlock()

	if pr == nil {
		http.Error(w, "no active upload", 404)
		return
	}

	stopLease := s.startSessionLease(sess)
	defer stopLease()

	var pullErr error
	defer func() {
		sess.CloseUploadPipesIfMatch(pr, pw, pullErr)
	}()

	var closeNotify <-chan bool
	if cn, ok := w.(http.CloseNotifier); ok {
		closeNotify = cn.CloseNotify()
	}

	done := make(chan struct{})
	defer close(done)

	go func() {
		select {
		case <-done:
			return
		case <-r.Context().Done():
			select {
			case <-done:
				return
			default:
				sess.CloseUploadPipesIfMatch(pr, pw, fmt.Errorf("pull context cancelled: %w", r.Context().Err()))
			}
		case <-closeNotify:
			select {
			case <-done:
				return
			default:
				sess.CloseUploadPipesIfMatch(pr, pw, fmt.Errorf("receiver disconnect: close notify"))
			}
		case <-sessDone:
			select {
			case <-done:
				return
			default:
				sess.CloseUploadPipesIfMatch(pr, pw, fmt.Errorf("session context cancelled"))
			}
		}
	}()

	w.Header().Set("Content-Type", "application/octet-stream")
	_, pullErr = io.Copy(sessionActivityWriter{server: s, session: sess, writer: w}, pr)
	select {
	case <-r.Context().Done():
		if pullErr == nil {
			pullErr = fmt.Errorf("pull context cancelled: %w", r.Context().Err())
		}
	default:
	}
}
