// Package server implements the local HTTP server that serves the Gaze
// receiver UI, the file-download API, and (Phase 3+) the WebRTC signaling API.
package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/beamshare/beam/internal/assets"
	"github.com/beamshare/beam/internal/ui"
	qrcode "github.com/skip2/go-qrcode"
)

type ctxKey int

const authCheckedKey ctxKey = 1

// Server holds the state for one Beam session.
type Server struct {
	filePath       string
	fileName       string
	fileSize       int64
	port           int
	sessionToken   string
	trustedOrigins []string
	allowedOrigins map[string]bool
	srv            *http.Server
	mux            *http.ServeMux
	mu             sync.RWMutex
	downloads      int

	// The listener is opened when the server is created, so the port that
	// is printed in the link is already ours (no window for another process
	// to take it before Serve).
	ln     net.Listener
	served bool

	// Which parts of the file the current download has been sent, so the
	// sender can say when the receiver has the whole file even when the
	// browser fetched it in ranges.
	coverage     byteCoverage
	coverageFrom time.Time
	coverageReqs int

	// SHA-256 of the file at digestPath, set once the sender has hashed it.
	digestPath string
	digestHex  string

	// A served stream that is not one file on disk (a photo bundle). When
	// set, filePath is only its key.
	source *Source

	// Phase 5: Live Pipe
	isLivePipe   bool
	liveBuf      *RingBuffer
	liveClients  []*liveClient
	liveFinished bool
}

type liveClient struct {
	ch   chan []byte
	done <-chan struct{}
}

// FileMeta is the JSON response for /api/meta.
type FileMeta struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	MIME string `json:"mime"`
	// SHA256 is the hex SHA-256 of the whole file. It is empty until the
	// sender has finished hashing, so a receiver asks again at the end.
	SHA256 string `json:"sha256,omitempty"`
	// Frames is the encrypted frame format of a relay session (set by the
	// relay sender; the LAN server never sets it).
	Frames int `json:"frames,omitempty"`
	// Kind is "photos" for a photo bundle; Count is its number of photos.
	Kind  string `json:"kind,omitempty"`
	Count int    `json:"count,omitempty"`
}

// Source is a stream served in place of a file on disk.
type Source struct {
	Key   string // stands in for the file path (digests are keyed by it)
	Name  string
	Size  int64
	MIME  string
	Kind  string
	Count int
	Open  func() (io.ReadSeekCloser, error)
}

// NewWithSource creates a Server that serves src instead of a file.
func NewWithSource(src *Source) (*Server, error) {
	if src == nil || src.Open == nil || src.Key == "" {
		return nil, fmt.Errorf("invalid source")
	}
	s, err := newServer("", false, 0)
	if err != nil {
		return nil, err
	}
	s.filePath = src.Key
	s.fileName = src.Name
	s.fileSize = src.Size
	s.source = src
	return s, nil
}

// SetSHA256 records the hex SHA-256 of the file at filePath. It is reported
// by /api/meta only while that file is the one being served.
func (s *Server) SetSHA256(filePath, hexDigest string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.digestPath = filePath
	s.digestHex = hexDigest
}

func generateSessionToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("generate session token: %w", err)
	}
	return hex.EncodeToString(b), nil
}

// New creates and configures a new Server. If filePath is empty,
// it runs in Live Pipe mode.
func New(filePath string, bufferSize int) (*Server, error) {
	var fileName string
	var fileSize int64
	var isLive bool

	if filePath != "" {
		info, err := os.Stat(filePath)
		if err != nil {
			return nil, fmt.Errorf("stat file: %w", err)
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("not a regular file: %s", filePath)
		}
		fileName = filepath.Base(filePath)
		fileSize = info.Size()
	} else {
		fileName = "live.log"
		fileSize = -1 // -1 signifies live stream / pipe
		isLive = true
	}

	s, err := newServer(filePath, isLive, bufferSize)
	if err != nil {
		return nil, err
	}
	s.fileName = fileName
	s.fileSize = fileSize
	return s, nil
}

// ListenHost is the address the sender's HTTP server binds to (beam send
// --bind). Empty means every interface. A specific address is also the one
// advertised in the link.
var ListenHost string

// ReadHeaderTimeout bounds how long a client may take to send its request
// headers. Body and write timeouts stay off for large files.
const ReadHeaderTimeout = 10 * time.Second

func newServer(filePath string, isLive bool, bufferSize int) (*Server, error) {
	token, err := generateSessionToken()
	if err != nil {
		return nil, fmt.Errorf("generate session token: %w", err)
	}

	ln, err := net.Listen("tcp", net.JoinHostPort(ListenHost, "0"))
	if err != nil {
		return nil, fmt.Errorf("listen: %w", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port

	mux := http.NewServeMux()

	s := &Server{
		filePath:     filePath,
		port:         port,
		ln:           ln,
		sessionToken: token,
		mux:          mux,
		isLivePipe:   isLive,
	}

	if isLive {
		s.liveBuf = NewRingBuffer(bufferSize)
	}

	// Core routes.
	mux.HandleFunc("/", s.handleIndex)
	mux.HandleFunc("/about", s.handleAbout)
	mux.HandleFunc("/sw.js", s.handleServiceWorker)
	mux.HandleFunc("/robots.txt", assets.RobotsTxtHandler)
	mux.HandleFunc("/sitemap.xml", assets.SitemapXMLHandler)
	mux.HandleFunc("/api/meta", s.authMiddleware(s.handleMeta))
	mux.HandleFunc("/api/download", s.authMiddleware(s.handleDownload))
	mux.HandleFunc("/sw-download-pipe/", s.authMiddleware(s.handleDownload))
	mux.HandleFunc("/api/upload", s.authMiddleware(s.handleUpload))
	mux.HandleFunc("/api/qr", s.authMiddleware(s.handleQR))

	if isLive {
		mux.HandleFunc("/api/live/stream", s.authMiddleware(s.handleLiveStream))
	}

	// Static assets (CSS, JS) embedded at compile time.
	mux.Handle("/static/", http.StripPrefix("/static/", assets.StaticHandler()))

	s.srv = &http.Server{
		Addr:              ln.Addr().String(),
		Handler:           s,
		ReadHeaderTimeout: ReadHeaderTimeout,
		ReadTimeout:       0, // disable read timeout for large uploads
		WriteTimeout:      0, // disable write timeout for large downloads
		IdleTimeout:       120 * time.Second,
	}

	return s, nil
}

func isLocalHost(host string) bool {
	if host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]" || strings.HasSuffix(strings.ToLower(host), ".local") {
		return true
	}
	if host == GetLocalIP() {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
			return true
		}
	}
	if ifaces, err := net.Interfaces(); err == nil {
		for _, iface := range ifaces {
			addrs, err := iface.Addrs()
			if err != nil {
				continue
			}
			for _, addr := range addrs {
				var ifIP net.IP
				switch v := addr.(type) {
				case *net.IPNet:
					ifIP = v.IP
				case *net.IPAddr:
					ifIP = v.IP
				}
				if ifIP != nil && ifIP.String() == host {
					return true
				}
			}
		}
	}
	return false
}

// ServeHTTP wraps the ServeMux with session token authentication on API and download pipe endpoints, and local-origin CORS validation.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/sw-download-pipe/") {
		s.AuthMiddleware(s.mux).ServeHTTP(w, r)
		return
	}
	CorsMiddleware(s.mux).ServeHTTP(w, r)
}

// Handler returns the HTTP handler wrapped with session token authentication middleware.
func (s *Server) Handler() http.Handler {
	if s.srv != nil && s.srv.Handler != nil {
		return s.srv.Handler
	}
	return s
}

// WriteLive broadcasts new input to all connected SSE clients.
func (s *Server) WriteLive(data []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.liveBuf != nil {
		s.liveBuf.Write(data)
	}

	for _, client := range s.liveClients {
		// Apply backpressure instead of silently dropping live input. A
		// disconnected subscriber can still release the writer through done.
		select {
		case client.ch <- data:
		case <-client.done:
		}
	}
}

// CloseLive signals to all SSE clients that the stream is finished.
func (s *Server) CloseLive() {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.liveFinished = true
	for _, client := range s.liveClients {
		close(client.ch)
	}
	s.liveClients = nil
}

// GetLiveBacklog returns the accumulated stream buffer.
func (s *Server) GetLiveBacklog() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.liveBuf != nil {
		return s.liveBuf.Bytes()
	}
	return nil
}

// Mux returns the underlying ServeMux.
func (s *Server) Mux() *http.ServeMux { return s.mux }

// BaseURL returns the http://lan-ip:port URL without query parameters.
func (s *Server) BaseURL() string {
	return fmt.Sprintf("http://%s:%d", GetLocalIP(), s.port)
}

// SessionToken returns the active session token.
func (s *Server) SessionToken() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.sessionToken
}

// Token returns the cryptographic session token generated for this server session.
func (s *Server) Token() string {
	return s.SessionToken()
}

// AuthToken returns the per-session token for authentication.
func (s *Server) AuthToken() string {
	return s.SessionToken()
}

// SetSessionToken explicitly sets a session token.
func (s *Server) SetSessionToken(token string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sessionToken = token
}

// SetToken overrides the session authentication token (alias for SetSessionToken).
func (s *Server) SetToken(token string) {
	s.SetSessionToken(token)
}

// SetTrustedOrigins explicitly sets trusted web origins for CORS.
func (s *Server) SetTrustedOrigins(origins []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.trustedOrigins = make([]string, 0, len(origins))
	for _, o := range origins {
		if o != "" {
			s.trustedOrigins = append(s.trustedOrigins, strings.TrimRight(o, "/"))
		}
	}
}

// AddAllowedOrigin adds a CORS preflight-allowed origin.
func (s *Server) AddAllowedOrigin(origin string) {
	if origin == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.allowedOrigins == nil {
		s.allowedOrigins = make(map[string]bool)
	}
	s.allowedOrigins[strings.TrimRight(origin, "/")] = true
}

// SetAllowedOrigins configures the CORS preflight-allowed origins list.
func (s *Server) SetAllowedOrigins(origins []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.allowedOrigins = make(map[string]bool)
	for _, o := range origins {
		if o != "" {
			s.allowedOrigins[strings.TrimRight(o, "/")] = true
		}
	}
}

// isAllowedOrigin checks if the origin is a permitted local host / IP.
func isAllowedOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return false
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".local") {
		return true
	}
	ip := net.ParseIP(host)
	if ip != nil {
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
			return true
		}
	}
	return false
}

// CorsMiddleware validates origin headers against authorized local IP/host lists rather than returning wildcard '*'.
func CorsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && isAllowedOrigin(origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
		}

		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Range, X-Beam-Token")
			w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Content-Disposition, Accept-Ranges")
			w.WriteHeader(http.StatusNoContent)
			return
		}

		next.ServeHTTP(w, r)
	})
}

func extractCandidateTokens(r *http.Request) []string {
	var candidates []string
	q := r.URL.Query()
	for _, key := range []string{"token", "t", "s"} {
		if v := q.Get(key); v != "" {
			candidates = append(candidates, v)
		}
	}
	if authHeader := r.Header.Get("Authorization"); authHeader != "" {
		fields := strings.Fields(authHeader)
		if len(fields) == 2 && strings.EqualFold(fields[0], "Bearer") {
			candidates = append(candidates, fields[1])
		} else if len(authHeader) > 7 && strings.EqualFold(authHeader[:7], "Bearer ") {
			candidates = append(candidates, strings.TrimSpace(authHeader[7:]))
		} else if v := strings.TrimSpace(authHeader); v != "" {
			candidates = append(candidates, v)
		}
	}
	if v := strings.TrimSpace(r.Header.Get("X-Beam-Token")); v != "" {
		candidates = append(candidates, v)
	}
	return candidates
}

func matchesConstantTime(candidate, expected string) bool {
	if candidate == "" || expected == "" || len(candidate) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(candidate), []byte(expected)) == 1
}

func (s *Server) authMiddleware(next http.HandlerFunc) http.HandlerFunc {
	return s.AuthMiddleware(next).ServeHTTP
}

// AuthMiddleware wraps an http.Handler to enforce session token validation and hardened local/trusted-origin CORS headers.
func (s *Server) AuthMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Context().Value(authCheckedKey) != nil {
			next.ServeHTTP(w, r)
			return
		}

		rawOrigin := r.Header.Get("Origin")
		normOrigin := strings.TrimRight(rawOrigin, "/")

		s.mu.RLock()
		expectedToken := s.sessionToken
		trustedOrigins := append([]string(nil), s.trustedOrigins...)
		isExplicitAllowedOrigin := false
		if normOrigin != "" && s.allowedOrigins != nil {
			if s.allowedOrigins[normOrigin] {
				isExplicitAllowedOrigin = true
			} else {
				for ao := range s.allowedOrigins {
					if strings.EqualFold(normOrigin, ao) {
						isExplicitAllowedOrigin = true
						break
					}
				}
			}
		}
		s.mu.RUnlock()

		isValidToken := false
		if expectedToken != "" {
			for _, cand := range extractCandidateTokens(r) {
				if matchesConstantTime(cand, expectedToken) {
					isValidToken = true
					break
				}
			}
		}

		isTrustedOrigin := false
		if normOrigin != "" {
			for _, trusted := range trustedOrigins {
				if strings.EqualFold(normOrigin, strings.TrimRight(trusted, "/")) {
					isTrustedOrigin = true
					break
				}
			}
		}

		isPreflightAllowed := r.Method == http.MethodOptions && isExplicitAllowedOrigin
		if !isValidToken && !isTrustedOrigin && !isPreflightAllowed {
			// Unauthenticated responses must NOT contain wildcard CORS or PNA headers.
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error":   "unauthorized: missing or invalid session token",
				"message": "valid session token required",
			})
			return
		}

		// Authenticated request: reflect Origin ONLY for validated local hosts or explicitly trusted/allowed origins (never '*' or PNA)
		if rawOrigin != "" && (isAllowedOrigin(rawOrigin) || isTrustedOrigin || isExplicitAllowedOrigin) {
			w.Header().Set("Access-Control-Allow-Origin", rawOrigin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Credentials", "true")
		}
		w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Content-Disposition, Accept-Ranges")

		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			reqHeaders := r.Header.Get("Access-Control-Request-Headers")
			if reqHeaders != "" {
				w.Header().Set("Access-Control-Allow-Headers", reqHeaders)
			} else {
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Range, Authorization, X-Beam-Token, X-Offset")
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}

		ctx := context.WithValue(r.Context(), authCheckedKey, true)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// LocalURL returns the http://lan-ip:port/?token=<token> URL for this session.
func (s *Server) LocalURL() string {
	return s.LocalURLWithToken()
}

// LocalURLWithToken returns the http://lan-ip:port/?token=<token> URL for this session.
func (s *Server) LocalURLWithToken() string {
	tok := s.SessionToken()
	host := net.JoinHostPort(advertisedIP(), strconv.Itoa(s.port))
	if tok != "" {
		return fmt.Sprintf("http://%s/?token=%s", host, tok)
	}
	return fmt.Sprintf("http://%s", host)
}

// advertisedIP is the address put in the link: the --bind address when it
// names one, otherwise the LAN address GetLocalIP picks.
func advertisedIP() string {
	if ip := net.ParseIP(ListenHost); ip != nil && !ip.IsUnspecified() {
		return ip.String()
	}
	return GetLocalIP()
}

// Port returns the bound port.
func (s *Server) Port() int { return s.port }

// Serve starts listening.
func (s *Server) Serve() error {
	s.mu.Lock()
	s.served = true
	ln := s.ln
	s.mu.Unlock()
	return s.srv.Serve(ln)
}

// Shutdown gracefully stops the server and invalidates the session token.
func (s *Server) Shutdown(ctx context.Context) error {
	s.mu.Lock()
	s.sessionToken = ""
	s.trustedOrigins = nil
	s.allowedOrigins = nil
	served := s.served
	s.mu.Unlock()
	if !served {
		// http.Server.Shutdown only closes listeners it is serving.
		s.ln.Close()
	}
	return s.srv.Shutdown(ctx)
}

// ─── handlers ────────────────────────────────────────────────────────────────

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "SAMEORIGIN")

	page := assets.IndexHTML()
	if u, err := url.Parse("http://" + r.Host); err == nil && isLocalHost(u.Hostname()) {
		if tok := s.Token(); tok != "" {
			metaTag := fmt.Sprintf(`<meta name="beam-token" content="%s" />`, html.EscapeString(tok))
			page = strings.Replace(page, "</head>", "  "+metaTag+"\n</head>", 1)
		}
	}
	w.Write([]byte(page))
}

func (s *Server) handleAbout(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "SAMEORIGIN")
	w.Write([]byte(assets.AboutHTML()))
}

func (s *Server) handleServiceWorker(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("Service-Worker-Allowed", "/")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Write([]byte(assets.ServiceWorkerJS()))
}

type fileSnapshot struct {
	filePath   string
	fileName   string
	fileSize   int64
	isLivePipe bool
	source     *Source
}

func (s *Server) fileSnapshot() fileSnapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return fileSnapshot{
		filePath:   s.filePath,
		fileName:   s.fileName,
		fileSize:   s.fileSize,
		isLivePipe: s.isLivePipe,
		source:     s.source,
	}
}

func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	snap := s.fileSnapshot()
	s.mu.RLock()
	var digest string
	if s.digestPath != "" && s.digestPath == snap.filePath {
		digest = s.digestHex
	}
	s.mu.RUnlock()

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	meta := FileMeta{
		Name:   snap.fileName,
		Size:   snap.fileSize,
		MIME:   guessMIME(snap.fileName),
		SHA256: digest,
	}
	if snap.source != nil {
		meta.MIME = snap.source.MIME
		meta.Kind = snap.source.Kind
		meta.Count = snap.source.Count
	}
	json.NewEncoder(w).Encode(meta)
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	newDownload := startsDownload(r)
	count := s.downloads
	if newDownload {
		// Range retries, later parts and prefetches are not new receivers.
		s.downloads++
		count = s.downloads
		s.coverage.reset()
		s.coverageFrom = time.Now()
		s.coverageReqs = 0
	} else if s.coverageFrom.IsZero() {
		s.coverageFrom = time.Now()
	}
	snap := fileSnapshot{
		filePath:   s.filePath,
		fileName:   s.fileName,
		fileSize:   s.fileSize,
		isLivePipe: s.isLivePipe,
		source:     s.source,
	}
	var liveData []byte
	if snap.isLivePipe && s.liveBuf != nil {
		liveData = s.liveBuf.Bytes()
	}
	s.mu.Unlock()

	if newDownload {
		fmt.Printf("\r  Receiver connected (download #%d)…\n", count)
	}

	w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Content-Disposition, Accept-Ranges")
	w.Header().Set("Accept-Ranges", "bytes")

	if snap.isLivePipe {
		w.Header().Set("Content-Disposition", contentDisposition(snap.fileName))
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		http.ServeContent(w, r, snap.fileName, time.Time{}, bytes.NewReader(liveData))
		return
	}

	var f io.ReadSeekCloser
	var modTime time.Time
	contentType := guessMIME(snap.fileName)
	if snap.source != nil {
		src, err := snap.source.Open()
		if err != nil {
			http.Error(w, "file not found", http.StatusNotFound)
			return
		}
		f = src
		contentType = snap.source.MIME
	} else {
		file, err := os.Open(snap.filePath)
		if err != nil {
			http.Error(w, "file not found", http.StatusNotFound)
			return
		}
		if stat, err := file.Stat(); err == nil {
			modTime = stat.ModTime()
		}
		f = file
	}
	defer f.Close()

	w.Header().Set("Content-Disposition", contentDisposition(snap.fileName))
	w.Header().Set("Content-Type", contentType)

	cw := &countingWriter{ResponseWriter: w}
	http.ServeContent(cw, r, snap.fileName, modTime, f)
	s.recordSent(r, cw, snap.fileSize)
}

// recordSent adds the bytes a response carried to the current download's
// coverage and prints one summary once the receiver has been sent the whole
// file, whether in one response or in ranges.
func (s *Server) recordSent(r *http.Request, cw *countingWriter, fileSize int64) {
	if r.Method != http.MethodGet || cw.n == 0 {
		return
	}
	start, ok := responseStart(cw.status, cw.Header().Get("Content-Range"))
	if !ok {
		return
	}
	s.mu.Lock()
	s.coverageReqs++
	s.coverage.add(start, start+cw.n)
	done := s.coverage.covers(fileSize)
	reqs := s.coverageReqs
	elapsed := time.Since(s.coverageFrom)
	if done {
		s.coverage.reset()
		s.coverageReqs = 0
		s.coverageFrom = time.Time{}
	}
	s.mu.Unlock()
	if !done {
		return
	}
	summary := ui.TransferSummary(ui.PathLANHTTP, fileSize, elapsed)
	if reqs > 1 {
		summary += fmt.Sprintf(" over %d requests", reqs)
	}
	fmt.Printf("\n  %s\n", summary)
}

// contentDisposition builds an attachment header that survives quotes,
// non-ASCII and control characters in the file name (RFC 6266 / 5987).
func contentDisposition(name string) string {
	if cd := mime.FormatMediaType("attachment", map[string]string{"filename": name}); cd != "" {
		return cd
	}
	return "attachment"
}

// countingWriter counts the body bytes written so the sender can report a
// finished LAN HTTP download.
type countingWriter struct {
	http.ResponseWriter
	status int
	n      int64
}

func (c *countingWriter) WriteHeader(code int) {
	c.status = code
	c.ResponseWriter.WriteHeader(code)
}

func (c *countingWriter) Write(p []byte) (int, error) {
	if c.status == 0 {
		c.status = http.StatusOK
	}
	n, err := c.ResponseWriter.Write(p)
	c.n += int64(n)
	return n, err
}

func (c *countingWriter) Flush() {
	if f, ok := c.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (s *Server) handleLiveStream(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	flusher.Flush()

	ch := make(chan []byte, 100)
	client := &liveClient{ch: ch, done: r.Context().Done()}

	var backlog []byte
	var finished bool

	s.mu.Lock()
	if s.liveBuf != nil {
		backlog = s.liveBuf.Bytes()
	}
	finished = s.liveFinished
	if !finished {
		s.liveClients = append(s.liveClients, client)
	}
	s.mu.Unlock()

	// Send backlog outside mutex
	if len(backlog) > 0 {
		backlogEvent := map[string]interface{}{
			"type":    "backlog",
			"payload": string(backlog),
		}
		if jsonBytes, err := json.Marshal(backlogEvent); err == nil {
			fmt.Fprintf(w, "data: %s\n\n", string(jsonBytes))
			flusher.Flush()
		}
	}

	if finished {
		eofEvent := map[string]interface{}{"type": "eof"}
		if jsonBytes, err := json.Marshal(eofEvent); err == nil {
			fmt.Fprintf(w, "data: %s\n\n", string(jsonBytes))
			flusher.Flush()
		}
		return
	}

	defer func() {
		s.mu.Lock()
		// Remove client channel
		for i, c := range s.liveClients {
			if c == client {
				s.liveClients = append(s.liveClients[:i], s.liveClients[i+1:]...)
				break
			}
		}
		s.mu.Unlock()
	}()

	for {
		select {
		case data, ok := <-ch:
			if !ok {
				// Stream closed
				eofEvent := map[string]interface{}{"type": "eof"}
				if jsonBytes, err := json.Marshal(eofEvent); err == nil {
					fmt.Fprintf(w, "data: %s\n\n", string(jsonBytes))
					flusher.Flush()
				}
				return
			}
			dataEvent := map[string]interface{}{
				"type":    "data",
				"payload": string(data),
			}
			if jsonBytes, err := json.Marshal(dataEvent); err == nil {
				fmt.Fprintf(w, "data: %s\n\n", string(jsonBytes))
				flusher.Flush()
			}
		case <-r.Context().Done():
			return
		}
	}
}

// ─── helpers ─────────────────────────────────────────────────────────────────

func GetLocalIP() string {
	// Multi-homed laptops often have a default route on USB Ethernet, VPN, or
	// a virtual adapter while the receiver is reachable over Wi-Fi. Allow the
	// user to select the advertised address without changing the bind address.
	if configured := strings.TrimSpace(os.Getenv("BEAM_HOST")); configured != "" {
		if ip := net.ParseIP(configured); ip != nil {
			if ip4 := ip.To4(); ip4 != nil {
				return ip4.String()
			}
		}
	}

	conn, err := net.DialTimeout("udp", "8.8.8.8:80", 200*time.Millisecond)
	if err == nil {
		defer conn.Close()
		return conn.LocalAddr().(*net.UDPAddr).IP.String()
	}

	// Fallback to searching local interfaces
	ifaces, err := net.Interfaces()
	if err != nil {
		return "127.0.0.1"
	}

	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
				continue
			}
			ip4 := ip.To4()
			if ip4 != nil {
				return ip4.String()
			}
		}
	}

	return "127.0.0.1"
}

func guessMIME(name string) string {
	ext := filepath.Ext(name)
	mimes := map[string]string{
		".pdf":  "application/pdf",
		".zip":  "application/zip",
		".tar":  "application/x-tar",
		".gz":   "application/gzip",
		".mp4":  "video/mp4",
		".mkv":  "video/x-matroska",
		".mp3":  "audio/mpeg",
		".png":  "image/png",
		".jpg":  "image/jpeg",
		".jpeg": "image/jpeg",
		".gif":  "image/gif",
		".webp": "image/webp",
		".txt":  "text/plain",
		".md":   "text/markdown",
		".html": "text/html",
		".json": "application/json",
		".csv":  "text/csv",
		".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	}
	if m, ok := mimes[ext]; ok {
		return m
	}
	return "application/octet-stream"
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	reader, err := r.MultipartReader()
	if err != nil {
		http.Error(w, "multipart reader error: "+err.Error(), http.StatusBadRequest)
		return
	}

	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			http.Error(w, "read part error: "+err.Error(), http.StatusBadRequest)
			return
		}

		if part.FormName() == "file" {
			cleanBase := SanitizeFilename(part.FileName(), "upload.bin")
			outFile, outName, err := CreateReceivedFile(cleanBase, "upload.bin")
			if err != nil {
				part.Close()
				http.Error(w, "create file error: "+err.Error(), http.StatusInternalServerError)
				return
			}
			_ = outFile.Chmod(0600)

			buffer := make([]byte, 64*1024)
			totalReceived := int64(0)
			start := time.Now()

			for {
				n, errRead := part.Read(buffer)
				if n > 0 {
					_, errWrite := outFile.Write(buffer[:n])
					if errWrite != nil {
						outFile.Close()
						part.Close()
						_ = os.Remove(outName)
						http.Error(w, "write file error: "+errWrite.Error(), http.StatusInternalServerError)
						return
					}
					totalReceived += int64(n)

					if r.ContentLength > 0 {
						pct := float64(totalReceived) / float64(r.ContentLength) * 100
						fmt.Printf("\r  📥 Receiving HTTP Upload: %.1f%% (%s/%s)",
							pct,
							formatBytes(totalReceived),
							formatBytes(r.ContentLength),
						)
					} else {
						fmt.Printf("\r  📥 Receiving HTTP Upload: %s",
							formatBytes(totalReceived),
						)
					}
				}
				if errRead != nil {
					if errRead != io.EOF {
						outFile.Close()
						part.Close()
						os.Remove(outName)
						fmt.Printf("\n  ❌ HTTP Upload failed: connection interrupted (%v)\n", errRead)
						http.Error(w, "read file error: "+errRead.Error(), http.StatusInternalServerError)
						return
					}
					break
				}
			}
			outFile.Close()
			part.Close()

			elapsed := time.Since(start)
			speed := float64(0)
			if elapsed.Seconds() > 0 {
				speed = float64(totalReceived) / elapsed.Seconds()
			}
			fmt.Printf("\n  ✅ HTTP Upload complete! Received %s and saved to %s in %.1fs (avg %s/s)\n",
				formatBytes(totalReceived),
				outName,
				elapsed.Seconds(),
				formatBytes(int64(speed)),
			)
			s.AdoptUploadedFileIfIdle(outName, cleanBase, totalReceived)

			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{"status": "ok", "filename": outName})
			return
		}
		part.Close()
	}

	http.Error(w, "no file part found", http.StatusBadRequest)
}

// formatBytes helper for server logging
func formatBytes(b int64) string {
	const unit = 1024
	if b < unit {
		return fmt.Sprintf("%d B", b)
	}
	div, exp := int64(unit), 0
	for n := b / unit; n >= unit; n /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %cB", float64(b)/float64(div), "KMGTPE"[exp])
}

// UpdateSharedFile changes the server's current file to serve a newly uploaded file.
func (s *Server) UpdateSharedFile(filePath string, fileName string, fileSize int64) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.filePath = filePath
	s.fileName = fileName
	s.fileSize = fileSize
	s.source = nil
	s.isLivePipe = false
	s.liveFinished = true
	for _, client := range s.liveClients {
		close(client.ch)
	}
	s.liveClients = nil
}

// AdoptUploadedFileIfIdle preserves the receive-only workflow without letting
// a reverse upload replace an active file share or live stream.
func (s *Server) AdoptUploadedFileIfIdle(filePath string, fileName string, fileSize int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.filePath != "" || len(s.liveClients) != 0 || s.downloads != 0 || (s.liveBuf != nil && len(s.liveBuf.Bytes()) != 0) {
		return false
	}
	s.filePath = filePath
	s.fileName = fileName
	s.fileSize = fileSize
	s.source = nil
	s.isLivePipe = false
	s.liveFinished = true
	return true
}

func (s *Server) handleQR(w http.ResponseWriter, r *http.Request) {
	urlParam := r.URL.Query().Get("url")
	if urlParam == "" {
		http.Error(w, "missing url parameter", http.StatusBadRequest)
		return
	}

	if parsedURL, err := url.Parse(urlParam); err == nil && parsedURL.Scheme != "" && parsedURL.Host != "" {
		q := parsedURL.Query()
		tok := s.SessionToken()
		if tok != "" && q.Get("token") == "" && q.Get("s") == "" {
			q.Set("token", tok)
			parsedURL.RawQuery = q.Encode()
			urlParam = parsedURL.String()
		}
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

// RingBuffer is a byte-based circular buffer used to store a fixed size of the most recent live stream data.
type RingBuffer struct {
	buf        []byte
	head       int // read index
	tail       int // write index
	isFull     bool
	totalBytes int64 // absolute number of bytes written since creation
}

const (
	MinRingBufferSize = 64 * 1024         // 64 KB
	MaxRingBufferSize = 100 * 1024 * 1024 // 100 MB
)

// NewRingBuffer creates a RingBuffer of the specified size, clamped within safe boundaries.
func NewRingBuffer(size int) *RingBuffer {
	if size < MinRingBufferSize {
		size = MinRingBufferSize
	}
	if size > MaxRingBufferSize {
		size = MaxRingBufferSize
	}
	return &RingBuffer{
		buf: make([]byte, size),
	}
}

// Write appends bytes to the ring buffer, overwriting the oldest data if necessary.
func (r *RingBuffer) Write(p []byte) (n int, err error) {
	n = len(p)
	r.totalBytes += int64(n)
	if len(p) >= len(r.buf) {
		// Just keep the last len(r.buf) bytes
		p = p[len(p)-len(r.buf):]
		copy(r.buf, p)
		r.head = 0
		r.tail = 0
		r.isFull = true
		return n, nil
	}

	avail := len(r.buf) - r.tail
	if len(p) <= avail {
		copy(r.buf[r.tail:], p)
		r.tail += len(p)
		if r.tail == len(r.buf) {
			r.tail = 0
			r.isFull = true
		}
	} else {
		copy(r.buf[r.tail:], p[:avail])
		copy(r.buf, p[avail:])
		r.tail = len(p) - avail
		r.isFull = true
	}

	if r.isFull {
		r.head = r.tail
	}

	return n, nil
}

func (r *RingBuffer) orderedBytes() []byte {
	if !r.isFull {
		if r.tail == 0 {
			return nil
		}
		res := make([]byte, r.tail)
		copy(res, r.buf[:r.tail])
		return res
	}

	res := make([]byte, len(r.buf))
	copy(res, r.buf[r.head:])
	copy(res[len(r.buf)-r.head:], r.buf[:r.head])
	return res
}

func trimLivePrefix(data []byte) []byte {
	idx := bytes.IndexByte(data, '\n')
	if idx != -1 && idx < len(data)-1 {
		return data[idx+1:]
	}
	return data
}

// Bytes returns the ordered contents of the buffer, optionally trimmed to start at the first newline.
func (r *RingBuffer) Bytes() []byte {
	ordered := r.orderedBytes()
	if !r.isFull {
		return ordered
	}
	return trimLivePrefix(ordered)
}

// BytesFrom returns retained live data beginning at an absolute stream offset.
// It rejects offsets older than the retained, complete-line window instead of
// silently starting from a later byte after ring-buffer wraparound.
func (r *RingBuffer) BytesFrom(offset int64) ([]byte, bool) {
	ordered := r.orderedBytes()
	rawStart := r.totalBytes - int64(len(ordered))
	trimmed := ordered
	if r.isFull {
		trimmed = trimLivePrefix(ordered)
	}
	availableStart := rawStart + int64(len(ordered)-len(trimmed))
	if offset < availableStart || offset > r.totalBytes {
		return nil, false
	}
	idx := int(offset - availableStart)
	result := make([]byte, len(trimmed)-idx)
	copy(result, trimmed[idx:])
	return result, true
}

// TotalBytes returns the absolute end offset of the stream.
func (r *RingBuffer) TotalBytes() int64 {
	return r.totalBytes
}

// LiveStreamReader is an io.ReadCloser that continuously streams live piped stdin
// from a Server session, serving backlog first and then blocking on live stream channels until EOF.
type LiveStreamReader struct {
	srv    *Server
	ch     chan []byte
	buf    []byte
	ctx    context.Context
	cancel context.CancelFunc
	closed bool
	err    error
	mu     sync.Mutex
}

// NewLiveStreamReader instantiates a continuous streaming adapter for live stdin pipe transfers.
func (s *Server) NewLiveStreamReader(ctx context.Context, offset int64) *LiveStreamReader {
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithCancel(ctx)

	s.mu.Lock()
	defer s.mu.Unlock()

	r := &LiveStreamReader{
		srv:    s,
		ch:     make(chan []byte, 1024),
		ctx:    ctx,
		cancel: cancel,
	}

	var backlog []byte
	if s.liveBuf != nil {
		if offset > 0 {
			var ok bool
			backlog, ok = s.liveBuf.BytesFrom(offset)
			if !ok {
				r.err = fmt.Errorf("live stream offset %d is outside retained range ending at %d", offset, s.liveBuf.TotalBytes())
			}
		} else {
			backlog = s.liveBuf.Bytes()
		}
	}

	if r.err == nil && len(backlog) > 0 {
		r.buf = make([]byte, len(backlog))
		copy(r.buf, backlog)
	} else if len(backlog) > 0 {
		r.buf = nil
	}

	if !s.liveFinished {
		s.liveClients = append(s.liveClients, &liveClient{ch: r.ch, done: r.ctx.Done()})
	} else {
		close(r.ch)
	}

	return r
}

func (r *LiveStreamReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if r.err != nil {
		return 0, r.err
	}

	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return 0, io.EOF
	}

	if len(r.buf) > 0 {
		n := copy(p, r.buf)
		r.buf = r.buf[n:]
		r.mu.Unlock()
		return n, nil
	}
	r.mu.Unlock()

	if r.ctx.Err() != nil {
		return 0, r.ctx.Err()
	}

	select {
	case <-r.ctx.Done():
		return 0, r.ctx.Err()
	case chunk, ok := <-r.ch:
		if !ok {
			r.mu.Lock()
			r.closed = true
			r.mu.Unlock()
			return 0, io.EOF
		}
		if len(chunk) == 0 {
			return r.Read(p)
		}
		r.mu.Lock()
		n := copy(p, chunk)
		if n < len(chunk) {
			r.buf = make([]byte, len(chunk)-n)
			copy(r.buf, chunk[n:])
		}
		r.mu.Unlock()
		return n, nil
	}
}

func (r *LiveStreamReader) Close() error {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil
	}
	r.closed = true
	r.cancel()
	r.mu.Unlock()

	r.srv.mu.Lock()
	for i, c := range r.srv.liveClients {
		if c.ch == r.ch {
			r.srv.liveClients = append(r.srv.liveClients[:i], r.srv.liveClients[i+1:]...)
			break
		}
	}
	r.srv.mu.Unlock()

	return nil
}
