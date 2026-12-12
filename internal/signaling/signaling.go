// Package signaling implements the WebRTC signaling layer for Beam.
//
// Phase 3 — Optical Handshake:
//   - The CLI generates a WebRTC "Offer" SDP, compresses it with zlib + base64,
//     and encodes the result into a QR code (the "optical handshake").
//   - The receiver's browser scans the QR, decodes the offer, and POSTs its
//     "Answer" SDP back to /api/signal/answer.
//   - Once both sides have each other's SDP + ICE candidates, the RTCPeerConnection
//     opens a data channel and file transfer begins peer-to-peer.
//
// Privacy guarantee: STUN servers are only used to discover the public IP for
// the ICE handshake. The actual file bytes travel directly between peers.
package signaling

import (
	"bytes"
	"compress/zlib"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/pion/ice/v2"
	"github.com/pion/stun"
	"github.com/pion/webrtc/v3"
)

// NewWebRTCAPI creates a WebRTC API with mDNS candidate masking disabled
// and loopback candidates enabled for reliable direct P2P connections.
func NewWebRTCAPI() *webrtc.API {
	settingEngine := webrtc.SettingEngine{}
	settingEngine.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	settingEngine.SetIncludeLoopbackCandidate(true)
	return webrtc.NewAPI(webrtc.WithSettingEngine(settingEngine))
}

// ICEServers are the default ICE servers used for NAT traversal.
// TURN servers and credentials should be explicitly supplied via configuration
// or CLI flags to prevent unauthorized usage and credential leakage.
var ICEServers = []webrtc.ICEServer{
	{URLs: []string{"stun:stun.l.google.com:19302"}},
	{URLs: []string{"stun:stun1.l.google.com:19302"}},
}

const maxSignalAnswerBytes int64 = 1 << 20

// Signaler defines the interface for WebRTC signaling sessions.
type Signaler interface {
	CreateOffer(ctx context.Context) (string, error)
	CompressedOffer() string
	RegisterHandlers(mux *http.ServeMux)
	WaitForAnswer(ctx context.Context) error
	DataChannel() *webrtc.DataChannel
	Close() error
}

// Session holds the state of one WebRTC sender session.
type Session struct {
	pc               *webrtc.PeerConnection
	dc               *webrtc.DataChannel
	offerSDP         string // compressed+b64 for QR encoding
	rawOffer         string // full SDP text
	token            string // ephemeral session token
	answerReady      chan struct{}
	candidates       []webrtc.ICECandidateInit
	mu               sync.Mutex
	iceServers       []webrtc.ICEServer
	discoveryTimeout time.Duration

	// OnOpen is called when the data channel is open and ready to send.
	OnOpen func(dc *webrtc.DataChannel)
}

// NewSession creates a new WebRTC PeerConnection configured as the sender.
func NewSession(iceServers []webrtc.ICEServer, discoveryTimeout time.Duration) (*Session, error) {
	if iceServers == nil {
		iceServers = ICEServers
	}
	config := webrtc.Configuration{ICEServers: iceServers}
	api := NewWebRTCAPI()
	pc, err := api.NewPeerConnection(config)
	if err != nil {
		return nil, fmt.Errorf("create peer connection: %w", err)
	}

	s := &Session{
		pc:               pc,
		answerReady:      make(chan struct{}, 1),
		iceServers:       iceServers,
		discoveryTimeout: discoveryTimeout,
	}

	// Collect trickle ICE candidates as they arrive.
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		s.mu.Lock()
		s.candidates = append(s.candidates, c.ToJSON())
		s.mu.Unlock()
	})

	// Create the ordered, reliable data channel for file transfer.
	ordered := true
	dc, err := pc.CreateDataChannel("beam-file", &webrtc.DataChannelInit{
		Ordered: &ordered,
	})
	if err != nil {
		pc.Close()
		return nil, fmt.Errorf("create data channel: %w", err)
	}
	s.dc = dc

	dc.OnOpen(func() {
		if s.OnOpen != nil {
			s.OnOpen(dc)
		}
	})

	return s, nil
}

// CreateOffer generates the SDP offer and compresses it for QR encoding.
// Must be called before RegisterHandlers.
func (s *Session) CreateOffer(ctx context.Context) (compressedOffer string, err error) {
	offer, err := s.pc.CreateOffer(nil)
	if err != nil {
		return "", fmt.Errorf("create offer: %w", err)
	}
	if err := s.pc.SetLocalDescription(offer); err != nil {
		return "", fmt.Errorf("set local description: %w", err)
	}

	// Wait for ICE gathering to complete (or timeout).
	gatherDone := webrtc.GatheringCompletePromise(s.pc)
	select {
	case <-gatherDone:
	case <-time.After(s.discoveryTimeout):
	case <-ctx.Done():
		return "", ctx.Err()
	}

	// Use the final (trickle-complete) local description.
	finalSDP := s.pc.LocalDescription().SDP
	s.rawOffer = finalSDP

	compressed, err := compressSDP(finalSDP)
	if err != nil {
		return "", fmt.Errorf("compress sdp: %w", err)
	}
	s.offerSDP = compressed
	return compressed, nil
}

// CompressedOffer returns the zlib+base64 encoded SDP, ready for embedding in a QR.
func (s *Session) CompressedOffer() string { return s.offerSDP }

func isAllowedLocalOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return false
	}
	host := u.Hostname()
	if host == "localhost" || strings.HasSuffix(strings.ToLower(host), ".local") {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast()
	}
	return false
}

// SetToken sets the ephemeral session token required for signaling route authentication.
func (s *Session) SetToken(token string) {
	s.mu.Lock()
	s.token = token
	s.mu.Unlock()
}

func (s *Session) validateToken(r *http.Request) bool {
	s.mu.Lock()
	tok := s.token
	s.mu.Unlock()

	if tok == "" {
		return true
	}

	var candidates []string
	if auth := r.Header.Get("Authorization"); auth != "" {
		parts := strings.SplitN(auth, " ", 2)
		if len(parts) == 2 && strings.EqualFold(parts[0], "Bearer") {
			candidates = append(candidates, strings.TrimSpace(parts[1]))
		} else {
			candidates = append(candidates, strings.TrimSpace(auth))
		}
	}
	if xTok := r.Header.Get("X-Beam-Token"); xTok != "" {
		candidates = append(candidates, strings.TrimSpace(xTok))
	}
	for _, key := range []string{"token", "t", "s"} {
		if qTok := r.URL.Query().Get(key); qTok != "" {
			candidates = append(candidates, qTok)
		}
	}

	for _, reqToken := range candidates {
		if len(reqToken) == len(tok) && subtle.ConstantTimeCompare([]byte(reqToken), []byte(tok)) == 1 {
			return true
		}
	}
	return false
}

func (s *Session) handleSignalCORS(w http.ResponseWriter, r *http.Request, allowedMethods string) bool {
	if !s.validateToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return true
	}

	if w.Header().Get("Access-Control-Allow-Origin") == "" {
		if origin := r.Header.Get("Origin"); origin != "" && isAllowedLocalOrigin(origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
		}
	}

	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", allowedMethods)
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Range, X-Beam-Token, Authorization")
		w.WriteHeader(http.StatusNoContent)
		return true
	}

	return false
}

// RegisterHandlers mounts the signaling API routes on the given mux:
//   - GET  /api/signal/offer  → returns the compressed SDP offer
//   - POST /api/signal/answer → accepts the receiver's SDP answer
//   - GET  /api/signal/candidates → returns ICE candidates as JSON
func (s *Session) RegisterHandlers(mux *http.ServeMux) {
	// Offer endpoint — receiver fetches this after scanning the QR.
	mux.HandleFunc("/api/signal/offer", func(w http.ResponseWriter, r *http.Request) {
		if s.handleSignalCORS(w, r, "GET, OPTIONS") {
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]interface{}{
			"sdp":        s.rawOffer,
			"type":       "offer",
			"iceServers": s.iceServers,
			"timeout":    s.discoveryTimeout.Milliseconds(),
		})
	})

	// Answer endpoint — receiver POSTs its SDP answer here.
	mux.HandleFunc("/api/signal/answer", func(w http.ResponseWriter, r *http.Request) {
		if s.handleSignalCORS(w, r, "POST, OPTIONS") {
			return
		}
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}

		if r.ContentLength > maxSignalAnswerBytes {
			http.Error(w, "answer too large", http.StatusRequestEntityTooLarge)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxSignalAnswerBytes)
		var answer webrtc.SessionDescription
		if err := json.NewDecoder(r.Body).Decode(&answer); err != nil {
			if strings.Contains(err.Error(), "request body too large") {
				http.Error(w, "answer too large", http.StatusRequestEntityTooLarge)
				return
			}
			http.Error(w, "bad request: "+err.Error(), http.StatusBadRequest)
			return
		}
		if err := s.pc.SetRemoteDescription(answer); err != nil {
			http.Error(w, "set remote desc: "+err.Error(), http.StatusInternalServerError)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})

		// Unblock WaitForAnswer.
		select {
		case s.answerReady <- struct{}{}:
		default:
		}
	})

	// ICE candidates endpoint — receiver polls this to add remote candidates.
	mux.HandleFunc("/api/signal/candidates", func(w http.ResponseWriter, r *http.Request) {
		if s.handleSignalCORS(w, r, "GET, OPTIONS") {
			return
		}
		w.Header().Set("Content-Type", "application/json")
		cands := s.GetCandidates()
		json.NewEncoder(w).Encode(cands)
	})
}

// WaitForAnswer blocks until the receiver has posted its SDP answer,
// or until the context is cancelled.
func (s *Session) WaitForAnswer(ctx context.Context) error {
	select {
	case <-s.answerReady:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// DataChannel returns the WebRTC data channel once the connection is ready.
func (s *Session) DataChannel() *webrtc.DataChannel { return s.dc }

// Close shuts down the peer connection.
func (s *Session) Close() error { return s.pc.Close() }

// NATProber is a function interface for checking NAT status without network calls.
type NATProber func(stunURL, localIP string) bool

// CheckNATWithProber checks NAT status using a custom prober function if provided.
func CheckNATWithProber(stunURL string, localIP string, prober NATProber) bool {
	if prober != nil {
		return prober(stunURL, localIP)
	}
	return CheckNAT(stunURL, localIP)
}

// ParseICEURL validates and extracts the scheme, host, and port from an ICE server URL (STUN/TURN).
func ParseICEURL(rawURL string) (scheme, hostPort string, err error) {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return "", "", fmt.Errorf("empty ICE URL")
	}

	parts := strings.SplitN(rawURL, ":", 2)
	if len(parts) != 2 {
		return "", "", fmt.Errorf("missing scheme in ICE URL: %s", rawURL)
	}

	scheme = strings.ToLower(parts[0])
	switch scheme {
	case "stun", "stuns", "turn", "turns":
	default:
		return "", "", fmt.Errorf("invalid ICE URL scheme %q, must be stun, stuns, turn, or turns", scheme)
	}

	rest := parts[1]
	// Strip query parameters if present (e.g. ?transport=udp)
	if qIdx := strings.Index(rest, "?"); qIdx != -1 {
		rest = rest[:qIdx]
	}

	if rest == "" {
		return "", "", fmt.Errorf("missing host in ICE URL: %s", rawURL)
	}

	defaultPort := "3478"
	if scheme == "stuns" || scheme == "turns" {
		defaultPort = "5349"
	}

	host, port, errSplit := net.SplitHostPort(rest)
	if errSplit != nil {
		host = rest
		port = defaultPort
	}

	if host == "" {
		return "", "", fmt.Errorf("invalid empty host in ICE URL: %s", rawURL)
	}

	return scheme, net.JoinHostPort(host, port), nil
}

// NATStatus is the result of a STUN probe.
type NATStatus int

const (
	// NATUnknown means the probe failed or timed out.
	NATUnknown NATStatus = iota
	// NATNone means the public address matches the local address.
	NATNone
	// NATMapped means the public address differs from the local address.
	NATMapped
)

func (s NATStatus) String() string {
	switch s {
	case NATNone:
		return "none"
	case NATMapped:
		return "mapped"
	default:
		return "unknown"
	}
}

// CheckNAT returns true only when a STUN probe positively shows that the
// public IP differs from localIP. Errors and timeouts are not treated as NAT.
// Being behind NAT is not a reason to force the relay: direct WebRTC and the
// LAN link usually still work.
func CheckNAT(stunURL string, localIP string) bool {
	return DetectNAT(stunURL, localIP) == NATMapped
}

// DetectNAT queries the STUN server and compares the mapped public IP with
// localIP. It times out after 500ms and returns NATUnknown on any error.
func DetectNAT(stunURL string, localIP string) NATStatus {
	var targetAddr string
	if _, hostPort, err := ParseICEURL(stunURL); err == nil {
		targetAddr = hostPort
	} else if strings.Contains(stunURL, ":") {
		targetAddr = stunURL
	} else if stunURL != "" {
		targetAddr = net.JoinHostPort(stunURL, "3478")
	} else {
		return NATUnknown
	}

	c, err := stun.Dial("udp", targetAddr)
	if err != nil {
		return NATUnknown
	}
	defer c.Close()

	msg := stun.MustBuild(stun.TransactionID, stun.BindingRequest)
	ipCh := make(chan string, 1)

	err = c.Start(msg, func(res stun.Event) {
		if res.Error != nil {
			return
		}
		var xorAddr stun.XORMappedAddress
		if err := xorAddr.GetFrom(res.Message); err != nil {
			return
		}
		select {
		case ipCh <- xorAddr.IP.String():
		default:
		}
	})
	if err != nil {
		return NATUnknown
	}

	select {
	case publicIP := <-ipCh:
		if publicIP == localIP {
			return NATNone
		}
		return NATMapped
	case <-time.After(500 * time.Millisecond):
		return NATUnknown
	}
}

// ─── SDP compression helpers ──────────────────────────────────────────────────

var outboundIPFinder = defaultGetOutboundIP

func getOutboundIP() net.IP {
	return outboundIPFinder()
}

func defaultGetOutboundIP() net.IP {
	conn, err := net.DialTimeout("udp", "8.8.8.8:80", 200*time.Millisecond)
	if err == nil {
		defer conn.Close()
		if udpAddr, ok := conn.LocalAddr().(*net.UDPAddr); ok {
			return udpAddr.IP
		}
	}

	// Fallback to searching local interfaces
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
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
				return ip4
			}
		}
	}

	return nil
}

func minifySDP(sdp string) string {
	preferredIP := getOutboundIP()
	preferredIPStr := ""
	if preferredIP != nil {
		preferredIPStr = preferredIP.String()
	}

	lines := strings.Split(sdp, "\r\n")

	var preferredHostCandidate string
	var fallbackHostCandidate string
	var anyHostCandidate string
	var srflxCandidate string
	var relayCandidates []string
	seenRelayTransports := make(map[string]bool)

	for _, line := range lines {
		if strings.HasPrefix(line, "a=candidate") {
			minLine := line
			if idx := strings.Index(minLine, " raddr"); idx > 0 {
				minLine = minLine[:idx]
			}
			if idx := strings.Index(minLine, " rport"); idx > 0 {
				minLine = minLine[:idx]
			}
			if strings.Contains(line, "typ host") {
				if anyHostCandidate == "" {
					anyHostCandidate = minLine
				}

				if fallbackHostCandidate == "" {
					parts := strings.Fields(line)
					if len(parts) > 4 {
						ipStr := parts[4]
						ip := net.ParseIP(ipStr)
						if ip != nil && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() && !ip.IsLinkLocalMulticast() && ip.To4() != nil {
							fallbackHostCandidate = minLine
						}
					}
				}

				if preferredIPStr != "" && strings.Contains(line, " "+preferredIPStr+" ") && preferredHostCandidate == "" {
					preferredHostCandidate = minLine
				}
			} else if strings.Contains(line, "typ srflx") {
				if srflxCandidate == "" {
					srflxCandidate = minLine
				}
			} else if strings.Contains(line, "typ relay") {
				candBody := strings.TrimPrefix(line, "a=candidate:")
				candParts := strings.Fields(candBody)
				var transport string
				if len(candParts) > 2 {
					transport = strings.ToLower(candParts[2])
				}
				if transport != "" {
					if !seenRelayTransports[transport] {
						seenRelayTransports[transport] = true
						relayCandidates = append(relayCandidates, minLine)
					}
				} else if len(relayCandidates) == 0 {
					relayCandidates = append(relayCandidates, minLine)
				}
			}
		}
	}

	var outCandidates []string
	if preferredHostCandidate != "" {
		outCandidates = append(outCandidates, preferredHostCandidate)
	}
	if fallbackHostCandidate != "" && fallbackHostCandidate != preferredHostCandidate {
		outCandidates = append(outCandidates, fallbackHostCandidate)
	}
	if len(outCandidates) == 0 && anyHostCandidate != "" {
		outCandidates = append(outCandidates, anyHostCandidate)
	}
	if srflxCandidate != "" {
		outCandidates = append(outCandidates, srflxCandidate)
	}
	if len(relayCandidates) > 0 {
		outCandidates = append(outCandidates, relayCandidates...)
	}

	var out []string
	candidatesInserted := false

	for _, line := range lines {
		// Remove unneeded verbosity
		// Keep a=sctp-port: it is mandatory for an SDP data-channel media
		// section. Chromium and WebKit accept an offer without it, but Firefox
		// rejects the remote description before ICE negotiation starts.
		if strings.HasPrefix(line, "a=extmap") || strings.HasPrefix(line, "a=msid") || strings.HasPrefix(line, "a=ice-options") || strings.HasPrefix(line, "b=") {
			continue
		}

		if strings.HasPrefix(line, "a=candidate") {
			if !candidatesInserted {
				out = append(out, outCandidates...)
				candidatesInserted = true
			}
			continue
		}

		out = append(out, line)
	}
	return strings.Join(out, "\r\n")
}

// CompressSDP applies zlib deflate + URL-safe base64 to reduce SDP size
// so it fits in a single scannable QR code (≈1500 bytes max at Version 40).
func CompressSDP(sdp string) (string, error) {
	sdp = minifySDP(sdp)
	var buf bytes.Buffer
	w, err := zlib.NewWriterLevel(&buf, zlib.BestCompression)
	if err != nil {
		return "", err
	}
	if _, err := io.WriteString(w, sdp); err != nil {
		return "", err
	}
	if err := w.Close(); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf.Bytes()), nil
}

func compressSDP(sdp string) (string, error) {
	return CompressSDP(sdp)
}

const maxDecompressedSDPSize = 1024 * 1024 // 1 MB limit on decompressed SDP payloads

// DecompressSDP reverses compressSDP — used by the browser (via JS atob +
// pako) and optionally by Go unit tests.
func DecompressSDP(compressed string) (string, error) {
	var raw []byte
	var err error
	if strings.ContainsAny(compressed, "=") || len(compressed)%4 == 0 {
		raw, err = base64.URLEncoding.DecodeString(compressed)
	} else {
		raw, err = base64.RawURLEncoding.DecodeString(compressed)
	}
	if err != nil {
		return "", fmt.Errorf("base64 decode: %w", err)
	}
	r, err := zlib.NewReader(bytes.NewReader(raw))
	if err != nil {
		return "", fmt.Errorf("zlib open: %w", err)
	}
	defer r.Close()
	out, err := io.ReadAll(io.LimitReader(r, maxDecompressedSDPSize+1))
	if err != nil {
		return "", fmt.Errorf("zlib read: %w", err)
	}
	if len(out) > maxDecompressedSDPSize {
		return "", fmt.Errorf("decompressed SDP exceeds maximum limit of 1MB")
	}
	return string(out), nil
}

func (s *Session) GetCandidates() []webrtc.ICECandidateInit {
	s.mu.Lock()
	cands := append([]webrtc.ICECandidateInit(nil), s.candidates...)
	s.mu.Unlock()
	return cands
}

func (s *Session) ProvideAnswer(answer string) error {
	var ans webrtc.SessionDescription
	if err := json.Unmarshal([]byte(answer), &ans); err != nil {
		return err
	}
	if err := s.pc.SetRemoteDescription(ans); err != nil {
		return err
	}
	select {
	case s.answerReady <- struct{}{}:
	default:
	}
	return nil
}

func (s *Session) RawOffer() string {
	return s.rawOffer
}

func (s *Session) OnICEConnectionStateChange(f func(webrtc.ICEConnectionState)) {
	s.pc.OnICEConnectionStateChange(f)
}

func (s *Session) OnICECandidate(f func(*webrtc.ICECandidate)) {
	s.pc.OnICECandidate(f)
}

func (s *Session) AddICECandidate(c webrtc.ICECandidateInit) error {
	return s.pc.AddICECandidate(c)
}
