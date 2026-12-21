package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/beamshare/beam/internal/bundle"
	"github.com/beamshare/beam/internal/mdns"
	"github.com/beamshare/beam/internal/relay"
	"github.com/beamshare/beam/internal/server"
	"github.com/beamshare/beam/internal/signaling"
	"github.com/beamshare/beam/internal/ui"
	"github.com/pion/webrtc/v3"
)

// version is set at release time with -ldflags "-X main.version=...".
var version = "0.1.0-dev"

// defaultRelayURL is the hosted relay used as a fallback when the receiver
// cannot reach the sender directly. Turn it off with --no-relay.
const defaultRelayURL = "https://beamshare.onrender.com"

var (
	// relayWakeBudget is how long beam waits for a sleeping relay to wake up.
	relayWakeBudget = 60 * time.Second
	// relayAttemptTimeout bounds a single registration attempt.
	relayAttemptTimeout = 25 * time.Second
	// relaySlowNotice is how long beam waits before saying the relay is waking.
	relaySlowNotice = 2 * time.Second
	// relayQuickWait is how long the LAN QR code waits for the relay before
	// it is printed on its own.
	relayQuickWait = 1500 * time.Millisecond
)

var (
	activeChannels []*webrtc.DataChannel
	channelsMu     sync.Mutex
	liveFinished   bool
	relayURL       string
	receiverURL    string
	keyFlag        string
	fastMode       bool                    // --fast: no relay encryption, no WebRTC
	liveBufferSize int  = 10 * 1024 * 1024 // 10MB
)

type pauseController struct {
	mu     sync.Mutex
	cond   *sync.Cond
	paused bool
	closed bool
}

func newPauseController() *pauseController {
	pc := &pauseController{}
	pc.cond = sync.NewCond(&pc.mu)
	return pc
}

func (pc *pauseController) Pause() {
	pc.mu.Lock()
	pc.paused = true
	pc.mu.Unlock()
}

func (pc *pauseController) Resume() {
	pc.mu.Lock()
	pc.paused = false
	pc.cond.Broadcast()
	pc.mu.Unlock()
}

func (pc *pauseController) Close() {
	pc.mu.Lock()
	pc.closed = true
	pc.cond.Broadcast()
	pc.mu.Unlock()
}

func (pc *pauseController) Wake() {
	pc.mu.Lock()
	pc.cond.Broadcast()
	pc.mu.Unlock()
}

func (pc *pauseController) WaitIfPaused() bool {
	return pc.WaitIfPausedCtx(context.Background())
}

func (pc *pauseController) WaitIfPausedCtx(ctx context.Context) bool {
	pc.mu.Lock()
	defer pc.mu.Unlock()
	for pc.paused && !pc.closed && ctx.Err() == nil {
		pc.cond.Wait()
	}
	return !pc.closed && ctx.Err() == nil
}

func (pc *pauseController) WaitIfPausedContext(ctx context.Context) bool {
	stop := context.AfterFunc(ctx, func() {
		pc.mu.Lock()
		pc.cond.Broadcast()
		pc.mu.Unlock()
	})
	defer stop()

	pc.mu.Lock()
	defer pc.mu.Unlock()
	for pc.paused && !pc.closed && ctx.Err() == nil {
		pc.cond.Wait()
	}
	return !pc.closed && ctx.Err() == nil
}

type p2pFileStreamController struct {
	mu           sync.Mutex
	streamCancel context.CancelFunc
	streamDone   chan struct{}
	wg           sync.WaitGroup
	stopped      bool
}

func (c *p2pFileStreamController) Stop() {
	c.mu.Lock()
	c.stopped = true
	cancel := c.streamCancel
	c.streamCancel = nil
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	c.wg.Wait()
}

func (c *p2pFileStreamController) Start(parentCtx context.Context, fn func(ctx context.Context)) {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	c.mu.Lock()
	if c.stopped {
		c.mu.Unlock()
		return
	}
	prevCancel := c.streamCancel
	prevDone := c.streamDone
	if prevCancel != nil {
		prevCancel()
	}
	ctx, cancel := context.WithCancel(parentCtx)
	done := make(chan struct{})
	c.streamCancel = cancel
	c.streamDone = done
	c.wg.Add(1)
	c.mu.Unlock()

	go func(prevDone <-chan struct{}) {
		defer c.wg.Done()
		defer close(done)
		defer cancel()
		if prevDone != nil {
			select {
			case <-prevDone:
			case <-time.After(5 * time.Second):
			}
			if ctx.Err() != nil {
				return
			}
		}
		fn(ctx)
	}(prevDone)
}

// configureLogging silences the standard logger unless BEAM_DEBUG is set.
// The CLI prints user-facing output with fmt; the standard logger is only used
// for diagnostics by our packages and dependencies (such as zeroconf).
func configureLogging() {
	if os.Getenv("BEAM_DEBUG") == "" {
		log.SetOutput(io.Discard)
	}
}

func main() {
	configureLogging()
	relayURL = os.Getenv("BEAM_RELAY_URL")
	receiverURL = os.Getenv("BEAM_RECEIVER_URL")

	os.Args = parseGlobalArgs(os.Args)

	fi, err := os.Stdin.Stat()
	isPipe := err == nil && (fi.Mode()&os.ModeCharDevice) == 0

	args, iceServers, discoveryTimeout := parseFlags(os.Args[1:])

	if len(args) < 1 {
		if isPipe {
			runSend("", iceServers, discoveryTimeout)
			os.Exit(0)
		}
		printHelp()
		os.Exit(0)
	}

	cmd := args[0]
	switch cmd {
	case "send":
		if len(args) < 2 {
			if isPipe {
				runSend("", iceServers, discoveryTimeout)
				os.Exit(0)
			}
			fmt.Fprintln(os.Stderr, "beam: 'send' requires a file path or piped stdin")
			os.Exit(1)
		}
		runSendPaths(args[1:], iceServers, discoveryTimeout)
	case "receive":
		if len(args) < 2 {
			fmt.Fprintln(os.Stderr, "beam: 'receive' requires a connection code or URL")
			os.Exit(1)
		}
		runReceive(args[1])
		os.Exit(0)
	case "version", "--version", "-v":
		fmt.Printf("beam version %s\n", version)
	case "help", "--help", "-h":
		printHelp()
	default:
		if _, err := os.Stat(cmd); err == nil {
			runSendPaths(args, iceServers, discoveryTimeout)
		} else {
			if isPipe {
				runSend("", iceServers, discoveryTimeout)
				os.Exit(0)
			}
			fmt.Fprintf(os.Stderr, "beam: unknown command/file '%s'\nRun 'beam help' for usage.\n", cmd)
			os.Exit(1)
		}
	}
}

// parseGlobalArgs removes the relay and receiver flags from args and stores
// their values in relayURL and receiverURL.
func parseGlobalArgs(args []string) []string {
	var newArgs []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--no-relay" {
			relayURL = "none"
		} else if arg == "--fast" {
			fastMode = true
		} else if arg == "--relay" && i+1 < len(args) {
			relayURL = args[i+1]
			i++ // skip next
		} else if strings.HasPrefix(arg, "--relay=") {
			relayURL = strings.TrimPrefix(arg, "--relay=")
		} else if (arg == "--receiver" || arg == "--receiver-url") && i+1 < len(args) {
			receiverURL = args[i+1]
			i++ // skip next
		} else if strings.HasPrefix(arg, "--receiver=") {
			receiverURL = strings.TrimPrefix(arg, "--receiver=")
		} else if strings.HasPrefix(arg, "--receiver-url=") {
			receiverURL = strings.TrimPrefix(arg, "--receiver-url=")
		} else {
			newArgs = append(newArgs, arg)
		}
	}
	return newArgs
}

// resolveRelayURL turns the --relay / BEAM_RELAY_URL value into the relay to
// use. Empty means the default hosted relay; "none", "off" or "disabled" turn
// the relay off and return "".
func resolveRelayURL(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "none", "off", "disabled", "false", "0":
		return ""
	case "":
		return defaultRelayURL
	}
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

// relayHost returns the host part of a relay URL for display.
func relayHost(raw string) string {
	if u, err := url.Parse(raw); err == nil && u.Host != "" {
		return u.Host
	}
	return raw
}

type relayResult struct {
	client    *relay.Client
	sessionID string
	err       error
}

// startRelay registers with the relay in the background, retrying for up to
// relayWakeBudget so a sleeping relay has time to wake up.
func startRelay(ctx context.Context, baseURL string, key []byte) <-chan relayResult {
	ch := make(chan relayResult, 1)
	go func() {
		client := relay.NewClient(baseURL)
		client.Key = key
		wakeCtx, cancel := context.WithTimeout(ctx, relayWakeBudget)
		defer cancel()
		backoff := relay.BackoffConfig{BaseDelay: time.Second, MaxDelay: 8 * time.Second, Factor: 2}
		id, err := client.RegisterWithRetry(wakeCtx, relayAttemptTimeout, backoff)
		if err != nil {
			ch <- relayResult{err: err}
			return
		}
		ch <- relayResult{client: client, sessionID: id}
	}()
	return ch
}

// waitForRelay waits for the background registration and tells the user
// when the relay is slow to answer.
func waitForRelay(ch <-chan relayResult, host string) relayResult {
	select {
	case r := <-ch:
		return r
	case <-time.After(relaySlowNotice):
	}
	fmt.Printf("  %s\n", dimStr(fmt.Sprintf("Waking the relay at %s (can take up to a minute; the LAN link above works now, --no-relay skips this)...", host)))
	return <-ch
}

func parseFlags(args []string) ([]string, []webrtc.ICEServer, time.Duration) {
	var cleanArgs []string
	var stunServers []string
	var turnServers []string
	var turnUsername string
	var turnCredential string
	var discoveryTimeout = 10 * time.Second

	if envVal := os.Getenv("BEAM_DISCOVERY_TIMEOUT"); envVal != "" {
		if val, err := strconv.Atoi(envVal); err == nil {
			discoveryTimeout = time.Duration(val) * time.Second
		}
	}

	for i := 0; i < len(args); i++ {
		arg := args[i]

		if strings.HasPrefix(arg, "--stun-server=") {
			stunServers = append(stunServers, strings.TrimPrefix(arg, "--stun-server="))
		} else if arg == "--stun-server" {
			if i+1 < len(args) {
				stunServers = append(stunServers, args[i+1])
				i++
			}
		} else if strings.HasPrefix(arg, "--turn-server=") {
			turnServers = append(turnServers, strings.TrimPrefix(arg, "--turn-server="))
		} else if arg == "--turn-server" {
			if i+1 < len(args) {
				turnServers = append(turnServers, args[i+1])
				i++
			}
		} else if strings.HasPrefix(arg, "--turn-username=") {
			turnUsername = strings.TrimPrefix(arg, "--turn-username=")
		} else if arg == "--turn-username" {
			if i+1 < len(args) {
				turnUsername = args[i+1]
				i++
			}
		} else if strings.HasPrefix(arg, "--turn-credential=") {
			turnCredential = strings.TrimPrefix(arg, "--turn-credential=")
		} else if arg == "--turn-credential" {
			if i+1 < len(args) {
				turnCredential = args[i+1]
				i++
			}
		} else if strings.HasPrefix(arg, "--discovery-timeout=") {
			valStr := strings.TrimPrefix(arg, "--discovery-timeout=")
			if val, err := strconv.Atoi(valStr); err == nil {
				discoveryTimeout = time.Duration(val) * time.Second
			}
		} else if arg == "--discovery-timeout" {
			if i+1 < len(args) {
				if val, err := strconv.Atoi(args[i+1]); err == nil {
					discoveryTimeout = time.Duration(val) * time.Second
				}
				i++
			}
		} else if strings.HasPrefix(arg, "--buffer-size=") {
			valStr := strings.TrimPrefix(arg, "--buffer-size=")
			if val, err := strconv.Atoi(valStr); err == nil {
				liveBufferSize = val
			}
		} else if arg == "--buffer-size" {
			if i+1 < len(args) {
				if val, err := strconv.Atoi(args[i+1]); err == nil {
					liveBufferSize = val
				}
				i++
			}
		} else if strings.HasPrefix(arg, "--key=") {
			keyFlag = strings.TrimPrefix(arg, "--key=")
		} else if arg == "--key" || arg == "-k" {
			if i+1 < len(args) {
				keyFlag = args[i+1]
				i++
			}
		} else if strings.HasPrefix(arg, "-k=") {
			keyFlag = strings.TrimPrefix(arg, "-k=")
		} else {
			cleanArgs = append(cleanArgs, arg)
		}
	}

	if discoveryTimeout > 60*time.Second {
		discoveryTimeout = 60 * time.Second
	}

	if liveBufferSize < 64*1024 {
		liveBufferSize = 64 * 1024
	}
	if liveBufferSize > 100*1024*1024 {
		liveBufferSize = 100 * 1024 * 1024
	}

	var iceServers []webrtc.ICEServer

	if len(stunServers) > 0 {
		iceServers = append(iceServers, webrtc.ICEServer{
			URLs: stunServers,
		})
	}

	if len(turnServers) > 0 {
		iceServers = append(iceServers, webrtc.ICEServer{
			URLs:       turnServers,
			Username:   turnUsername,
			Credential: turnCredential,
		})
	}

	return cleanArgs, iceServers, discoveryTimeout
}

type dataChannelWriter interface {
	Send(data []byte) error
	SendText(text string) error
	BufferedAmount() uint64
	SetBufferedAmountLowThreshold(th uint64)
	OnBufferedAmountLow(f func())
}

type pauser interface {
	WaitIfPaused() bool
}

func streamFile(ctx context.Context, dc dataChannelWriter, filePath, fileName string, fileSize, offset int64, pausers ...pauser) error {
	return streamFileWithDigest(ctx, dc, filePath, fileName, fileSize, offset, nil, pausers...)
}

// streamFileWithDigest is streamFile that, when digest is set, sends
// "SHA256:<hex>" of the whole file just before "EOF" so the receiver can
// check what it saved. Receivers that do not know the message ignore it.
func streamFileWithDigest(ctx context.Context, dc dataChannelWriter, filePath, fileName string, fileSize, offset int64, digest *fileDigest, pausers ...pauser) error {
	var pauseCtrl pauser
	if len(pausers) > 0 {
		pauseCtrl = pausers[0]
	}

	if ctx.Err() != nil {
		return ctx.Err()
	}

	fmt.Println("\n  [P2P] Direct P2P tunnel established! Streaming file...")
	file, err := openSendFile(filePath)
	if err != nil {
		fmt.Printf("  Error opening file: %v\n", err)
		return err
	}
	defer file.Close()

	if offset > 0 {
		_, err = file.Seek(offset, io.SeekStart)
		if err != nil {
			fmt.Printf("  Error seeking file: %v\n", err)
			return err
		}
	}

	if ctx.Err() != nil {
		return ctx.Err()
	}

	// Send META header
	metaHeader := fmt.Sprintf("META:%s:%d", fileName, fileSize)
	if errSend := dc.SendText(metaHeader); errSend != nil {
		fmt.Printf("  Error sending meta header: %v\n", errSend)
		return errSend
	}

	checkReadyState := func() error {
		if rs, ok := dc.(interface {
			ReadyState() webrtc.DataChannelState
		}); ok {
			if rs.ReadyState() != webrtc.DataChannelStateOpen {
				return fmt.Errorf("data channel is no longer open")
			}
		}
		return nil
	}

	waitForBufferedAmountLow := func(waitCtx context.Context, targetThreshold uint64) error {
		dc.SetBufferedAmountLowThreshold(targetThreshold)
		if dc.BufferedAmount() <= targetThreshold {
			return nil
		}

		notifyChan := make(chan struct{}, 1)
		dc.OnBufferedAmountLow(func() {
			select {
			case notifyChan <- struct{}{}:
			default:
			}
		})
		defer dc.OnBufferedAmountLow(nil)

		// Immediate recheck after registering listener
		if dc.BufferedAmount() <= targetThreshold {
			return nil
		}

		ticker := time.NewTicker(5 * time.Millisecond)
		defer ticker.Stop()

		for {
			if err := checkReadyState(); err != nil {
				return err
			}
			if dc.BufferedAmount() <= targetThreshold {
				return nil
			}

			select {
			case <-waitCtx.Done():
				return waitCtx.Err()
			case <-notifyChan:
				if dc.BufferedAmount() <= targetThreshold {
					return nil
				}
			case <-ticker.C:
				if dc.BufferedAmount() <= targetThreshold {
					return nil
				}
			}
		}
	}

	readBuf := make([]byte, 32*1024) // 32KB chunk size (under 65,535-byte SCTP threshold)
	totalSent := offset
	start := time.Now()

	waitPaused := func() (bool, error) {
		if pauseCtrl == nil {
			return true, nil
		}
		if cp, ok := pauseCtrl.(interface{ WaitIfPausedContext(context.Context) bool }); ok {
			if !cp.WaitIfPausedContext(ctx) {
				if ctx.Err() != nil {
					return false, ctx.Err()
				}
				return false, nil
			}
			return true, nil
		}
		if !pauseCtrl.WaitIfPaused() {
			return false, nil
		}
		return true, nil
	}

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		if ok, errPause := waitPaused(); !ok {
			return errPause
		}

		if ctx.Err() != nil {
			return ctx.Err()
		}

		// Backpressure check: pause if buffered amount > 1MB until it drains below 512KB
		if dc.BufferedAmount() > 1024*1024 {
			if errWait := waitForBufferedAmountLow(ctx, 512*1024); errWait != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				fmt.Printf("\n  Error waiting for buffer drain: %v\n", errWait)
				return errWait
			}
		}

		if ok, errPause := waitPaused(); !ok {
			return errPause
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}

		n, readErr := file.Read(readBuf)
		if n > 0 {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			// Allocate an independent byte slice copy for async packet send
			chunk := make([]byte, n)
			copy(chunk, readBuf[:n])

			errSend := dc.Send(chunk)
			if errSend != nil {
				fmt.Printf("\n  Error sending chunk: %v\n", errSend)
				return errSend
			}
			totalSent += int64(n)
			fmt.Printf("\r  📤 Sending P2P: %s (%s/%s)",
				ui.FormatPercentage(totalSent, fileSize),
				ui.FormatBytes(totalSent),
				ui.FormatBytes(fileSize),
			)
		}
		if readErr != nil {
			break
		}
	}
	_ = file.Close()

	// Safe EOF flush: wait for buffer to clear before sending EOF
	dc.SetBufferedAmountLowThreshold(0)
	if dc.BufferedAmount() > 0 {
		flushCtx, flushCancel := context.WithTimeout(ctx, 5*time.Second)
		errWait := waitForBufferedAmountLow(flushCtx, 0)
		flushCancel()
		if errWait != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if !errors.Is(errWait, context.DeadlineExceeded) {
				fmt.Printf("\n  Error waiting for buffer drain: %v\n", errWait)
				return errWait
			}
		}
	}

	if ctx.Err() != nil {
		return ctx.Err()
	}

	if digest != nil {
		var sum []byte
		var errDigest error
		waited := make(chan struct{})
		go func() {
			sum, errDigest = digest.Wait()
			close(waited)
		}()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-waited:
		}
		if errDigest == nil {
			if errSend := dc.SendText("SHA256:" + hex.EncodeToString(sum)); errSend != nil {
				fmt.Printf("\n  Error sending file digest: %v\n", errSend)
				return errSend
			}
		}
	}

	if errSend := dc.SendText("EOF"); errSend != nil {
		fmt.Printf("\n  Error sending EOF: %v\n", errSend)
		return errSend
	}

	elapsed := time.Since(start)
	sentInSession := totalSent - offset
	fmt.Printf("\n  %s\n", ui.TransferSummary(ui.PathDirectWebRTC, sentInSession, elapsed))
	return nil
}

// validateSendPath checks that path is a regular file that can be read and
// returns its absolute path and FileInfo.
func validateSendPath(path string) (string, os.FileInfo, error) {
	absPath, err := filepath.Abs(path)
	if err != nil {
		return "", nil, err
	}
	info, err := os.Stat(absPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil, fmt.Errorf("file not found: %s", absPath)
		}
		return "", nil, fmt.Errorf("cannot access '%s': %v", path, err)
	}
	if info.IsDir() {
		name := filepath.Base(filepath.Clean(path))
		return "", nil, fmt.Errorf("'%s' is a directory; zip it first, e.g. `zip -r %s.zip %s`", path, name, path)
	}
	if !info.Mode().IsRegular() {
		return "", nil, fmt.Errorf("'%s' is not a regular file", path)
	}
	f, err := os.Open(absPath)
	if err != nil {
		return "", nil, fmt.Errorf("cannot read '%s': %v", path, err)
	}
	f.Close()
	return absPath, info, nil
}

func runSend(filePath string, iceServers []webrtc.ICEServer, discoveryTimeout time.Duration) {
	var isLive bool
	var fileName string
	var fileSize int64
	var fileInfo os.FileInfo

	if sendSource != nil {
		fileName = sendSource.Name
		fileSize = sendSource.Size
		filePath = sendSource.Key
	} else if filePath == "" {
		isLive = true
		fileName = "stdin.txt"
		fileSize = -1
	} else {
		absPath, info, err := validateSendPath(filePath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "beam: %v\n", err)
			os.Exit(1)
		}
		fileInfo = info
		fileName = fileInfo.Name()
		fileSize = fileInfo.Size()
		filePath = absPath
	}

	// ── Relay (fallback) ─────────────────────────────────────────────────────
	// The relay is only a fallback: the receiver page tries the LAN link and
	// direct WebRTC first. Register in the background so a sleeping relay can
	// wake up while the rest of setup runs.
	relayURL = resolveRelayURL(relayURL)

	// ── Banner + file metadata ────────────────────────────────────────────────
	ui.PrintBanner()
	ui.PrintFileMeta(fileName, fileSize)

	// ── HTTP server ───────────────────────────────────────────────────────────
	var srv *server.Server
	var err error
	if sendSource != nil {
		srv, err = server.NewWithSource(sendSource)
	} else {
		srv, err = server.New(filePath, liveBufferSize)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "beam: %v\n", err)
		os.Exit(1)
	}
	if receiverURL != "" {
		if recU, err := url.Parse(receiverURL); err == nil {
			srv.AddAllowedOrigin(recU.Scheme + "://" + recU.Host)
		}
	}
	if relayURL != "" {
		if relU, err := url.Parse(relayURL); err == nil {
			srv.AddAllowedOrigin(relU.Scheme + "://" + relU.Host)
		}
	}

	mainCtx, mainCancel := context.WithCancel(context.Background())
	defer mainCancel()

	// Hash the file while the transfer runs; receivers check it at the end.
	var digest *fileDigest
	if !isLive {
		digest = hashFileInBackground(mainCtx, filePath, func(sum []byte) {
			srv.SetSHA256(filePath, hex.EncodeToString(sum))
		})
	}

	var relClient *relay.Client
	var relSessionID string
	var relKey []byte
	var relKeyStr string
	var relayCh <-chan relayResult
	if relayURL != "" {
		if !fastMode {
			relKey = make([]byte, 32)
			rand.Read(relKey)
			relKeyStr = base64.URLEncoding.EncodeToString(relKey)
		}
		relayCh = startRelay(mainCtx, relayURL, relKey)
	}
	if fastMode {
		printFastModeWarning()
	}

	// ── Phase 3: WebRTC signaling session ─────────────────────────────────────
	var session *signaling.Session
	if fastMode {
		// Fast mode skips WebRTC: no STUN, no offer, nothing to negotiate.
		err = errFastModeNoWebRTC
	} else {
		fmt.Printf("  %s\n", dimStr("Setting up WebRTC session…"))
		session, err = signaling.NewSession(iceServers, discoveryTimeout)
	}
	if err == nil {
		session.SetToken(srv.Token())
	}
	// Gathering ICE candidates can take the whole discovery timeout on a
	// network that blocks STUN, so the offer is made in the background while
	// the LAN link and QR code are printed (#349). webrtcDone closes when
	// that has finished either way; webrtcOK says whether the offer exists.
	// session stays non-nil while WebRTC is being attempted.
	webrtcDone := make(chan struct{})
	var webrtcOK atomic.Bool
	var signalHandler atomic.Value // http.Handler, stored once the offer exists
	if errors.Is(err, errFastModeNoWebRTC) {
		close(webrtcDone)
	} else if err != nil {
		fmt.Fprintf(os.Stderr, "  warn: WebRTC unavailable (%v) — HTTP-only mode\n", err)
		close(webrtcDone)
	} else {
		go func() {
			defer close(webrtcDone)
			ctx, cancel := context.WithTimeout(mainCtx, discoveryTimeout+2*time.Second)
			defer cancel()
			_, offerErr := session.CreateOffer(ctx)
			if offerErr != nil {
				if mainCtx.Err() == nil {
					fmt.Fprintf(os.Stderr, "  warn: WebRTC offer failed (%v); the HTTP links still work\n", offerErr)
				}
			} else {
				signalMux := http.NewServeMux()
				session.RegisterHandlers(signalMux)
				signalHandler.Store(http.Handler(signalMux))
				session.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
					if state == webrtc.ICEConnectionStateFailed {
						fmt.Println("\n  [WebRTC] ICE connection failed. Switching to bridge...")
					}
				})

				// Hook up data channel handler
				session.OnOpen = func(dc *webrtc.DataChannel) {
					pauseCtrl := newPauseController()
					streamCtrl := &p2pFileStreamController{}

					dc.OnClose(func() {
						pauseCtrl.Close()
						streamCtrl.Stop()
					})

					// Upload state variables for incoming files from receiver
					var (
						uploadFile *os.File
						uploadName string
						uploadSize int64
						uploaded   int64
						uploadStat time.Time
					)

					dc.OnMessage(func(msg webrtc.DataChannelMessage) {
						if msg.IsString {
							dataStr := string(msg.Data)
							if dataStr == "PAUSE" {
								pauseCtrl.Pause()
							} else if dataStr == "RESUME" {
								pauseCtrl.Resume()
							} else if strings.HasPrefix(dataStr, "UPLOAD_META:") {
								parts := strings.SplitN(dataStr, ":", 3)
								if len(parts) == 3 {
									name := parts[1]
									size, _ := strconv.ParseInt(parts[2], 10, 64)

									cleanBase := server.SanitizeFilename(name, "upload.bin")
									uploadSize = size
									uploaded = 0
									uploadStat = time.Now()

									var errCreate error
									uploadFile, uploadName, errCreate = server.CreateReceivedFile(cleanBase, "upload.bin")
									if errCreate != nil {
										fmt.Printf("\n  Error creating upload file: %v\n", errCreate)
										uploadFile = nil
										return
									}
									fmt.Printf("\n  📥 Receiving P2P Upload: %s (%s)\n", uploadName, ui.FormatBytes(uploadSize))
								}
							} else if dataStr == "UPLOAD_EOF" {
								if uploadFile != nil {
									uploadFile.Close()
									elapsed := time.Since(uploadStat)
									fmt.Printf("\n  ✅ P2P Upload complete! Received %s and saved to %s in %.1fs (avg %s)\n",
										ui.FormatBytes(uploaded),
										uploadName,
										elapsed.Seconds(),
										ui.FormatSpeed(uploaded, elapsed),
									)
									uploadFile = nil
								}
							} else if strings.HasPrefix(dataStr, "OFFSET:") {
								if isLive {
									return
								}
								parts := strings.SplitN(dataStr, ":", 2)
								var offset int64
								if len(parts) == 2 {
									offset, _ = strconv.ParseInt(parts[1], 10, 64)
								}
								pauseCtrl.Resume()
								reqOffset := offset

								// File sender goroutine (Direct-to-Disk + Backpressure + Pause/Resume Flow Control)
								streamCtrl.Start(mainCtx, func(ctx context.Context) {
									if errStream := streamFileWithDigest(ctx, dc, filePath, fileName, fileSize, reqOffset, digest, pauseCtrl); errStream != nil && ctx.Err() == nil {
										fmt.Printf("  P2P transfer failed: %v\n", errStream)
									}
								})
							}
						} else {
							if uploadFile != nil {
								n, errWrite := uploadFile.Write(msg.Data)
								if errWrite != nil {
									fmt.Printf("\n  Error writing upload chunk: %v\n", errWrite)
									uploadFile.Close()
									uploadFile = nil
									return
								}
								uploaded += int64(n)
								fmt.Printf("\r  📥 Receiving P2P: %s (%s/%s)",
									ui.FormatPercentage(uploaded, uploadSize),
									ui.FormatBytes(uploaded),
									ui.FormatBytes(uploadSize),
								)
							}
						}
					})

					if isLive {
						channelsMu.Lock()
						if liveFinished {
							dc.SendText("EOF")
							dc.Close()
							channelsMu.Unlock()
							return
						}
						// Send backlog first so new connections see past piped input
						backlog := srv.GetLiveBacklog()
						if len(backlog) > 0 {
							dc.SendText(string(backlog))
						}
						dc.OnClose(func() {
							channelsMu.Lock()
							defer channelsMu.Unlock()
							var updated []*webrtc.DataChannel
							for _, ch := range activeChannels {
								if ch != dc {
									updated = append(updated, ch)
								}
							}
							activeChannels = updated
						})
						activeChannels = append(activeChannels, dc)
						channelsMu.Unlock()
						fmt.Println("\n  [P2P] Receiver subscribed to live log stream!")
					} else {
						// We wait for OFFSET message before starting the stream.
					}
				}
				webrtcOK.Store(true)
			}
		}()
	}
	// Receivers that arrive before the offer is ready wait for it.
	srv.Mux().Handle("/api/signal/", srv.AuthMiddleware(waitForSignal(webrtcDone, &signalHandler, discoveryTimeout+3*time.Second)))

	// ── Phase 5: Stdin reader for Live Pipe ──────────────────────────────────
	if isLive {
		go func() {
			buf := make([]byte, 4096)
			for {
				n, err := os.Stdin.Read(buf)
				if n > 0 {
					chunk := make([]byte, n)
					copy(chunk, buf[:n])

					// Print to local terminal stdout
					os.Stdout.Write(chunk)

					// Broadcast to HTTP SSE clients
					srv.WriteLive(chunk)

					// Broadcast to WebRTC data channels
					channelsMu.Lock()
					var validChannels []*webrtc.DataChannel
					for _, dc := range activeChannels {
						if dc.ReadyState() != webrtc.DataChannelStateOpen {
							continue
						}
						if err := dc.SendText(string(chunk)); err != nil {
							continue
						}
						validChannels = append(validChannels, dc)
					}
					activeChannels = validChannels
					channelsMu.Unlock()
				}
				if err != nil {
					// Stdin finished / EOF reached
					srv.CloseLive()

					channelsMu.Lock()
					liveFinished = true
					for _, dc := range activeChannels {
						if dc.ReadyState() == webrtc.DataChannelStateOpen {
							dc.SendText("EOF")
							dc.Close()
						}
					}
					activeChannels = nil
					channelsMu.Unlock()
					break
				}
			}
		}()
	}

	// Serve now: the LAN link is printed next and must work at once.
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve() }()

	localURLWithToken := srv.LocalURLWithToken()

	// ── Phase 2: mDNS ────────────────────────────────────────────────────────
	broadcaster := mdns.New("", srv.Port())
	mdnsErr := broadcaster.Start()
	var mdnsName string
	if mdnsErr != nil {
		ui.PrintMDNSError(mdnsErr)
	} else {
		mdnsName = broadcaster.LocalName()
	}

	// ── Print URLs ────────────────────────────────────────────────────────────
	ui.PrintDiscovery(localURLWithToken, mdnsName)

	// Keep the default QR compact and let the receiver fetch the offer from the
	// authenticated signaling endpoint. The old embedded-SDP form remains an
	// opt-in compatibility mode for environments that explicitly need it, and
	// it has to wait for the offer.
	embedSDPInQR := os.Getenv("BEAM_EMBED_SDP_IN_QR") == "1"
	if embedSDPInQR {
		<-webrtcDone
	}

	// lanQRURL is the QR link that needs no relay: the LAN link, or the
	// --receiver page pointed at it.
	lanQRURL := func() string {
		query := ""
		if session != nil {
			query = fmt.Sprintf("mode=webrtc&timeout=%d", discoveryTimeout.Milliseconds())
			if embedSDPInQR && webrtcOK.Load() {
				query += "&sdp=" + session.CompressedOffer()
			}
		}
		if receiverURL != "" {
			return customReceiverLink(strings.TrimRight(receiverURL, "/"), query, localURLWithToken)
		}
		if query == "" {
			return localURLWithToken
		}
		if strings.Contains(localURLWithToken, "?") {
			return localURLWithToken + "&" + query
		}
		return localURLWithToken + "/?" + query
	}
	lanQRShown := false
	showLANQR := func(title string) {
		if receiverURL != "" {
			fmt.Printf("    %s    (custom receiver)\n", customReceiverLink(strings.TrimRight(receiverURL, "/"), "", localURLWithToken))
		}
		printQRCode(title, lanQRURL())
		lanQRShown = true
	}

	if relayCh == nil {
		showLANQR("Or scan the QR code:")
	} else {
		// A relay that answers quickly gets the one QR code, as before; a
		// slow one (asleep on the free plan) must not hold back the LAN QR.
		var res relayResult
		select {
		case res = <-relayCh:
		case <-time.After(relayQuickWait):
			showLANQR("Same Wi-Fi? Scan this now (a QR code for other networks follows):")
			res = waitForRelay(relayCh, relayHost(relayURL))
		}
		if res.err != nil {
			fmt.Fprintf(os.Stderr, "  warn: LAN only: relay %s unreachable (%v)\n", relayHost(relayURL), res.err)
			if !lanQRShown {
				showLANQR("Or scan the QR code:")
			}
		} else {
			relClient = res.client
			relSessionID = res.sessionID
			if digest != nil {
				relClient.Digest = digest.Wait
			}
			relClient.FullWindow = fastMode
			fmt.Printf("  Other networks, via relay %s:\n", relayHost(relayURL))
			if fastMode {
				fmt.Printf("  %s\n", redStr("(Fast mode: the file passes through the relay NOT encrypted; the relay service can see it)"))
			} else {
				fmt.Printf("  %s\n", dimStr("(used only if a direct link fails; file bytes are end-to-end encrypted, the relay sees the file name and size, and the network addresses in the WebRTC offer; --no-relay turns it off)"))
			}
		}
	}

	// relayLinks builds the link to print and the link for the QR code for a
	// relay session.
	relayLinks := func(sessionID string) (display, qr string) {
		baseHost := relayURL
		if receiverURL != "" {
			baseHost = receiverURL
		}
		baseHost = strings.TrimRight(baseHost, "/")

		// Fast mode links carry fast=1 and no key: the relay stream is plain.
		linkMode := "enc=relay"
		if fastMode {
			linkMode = "fast=1"
		}
		// The link's query carries only the session and the mode. The fragment never reaches the page host or the relay. An
		// encrypted session keeps the LAN address sealed in the relay meta;
		// a Fast mode session has no key, so its LAN address rides in the
		// fragment instead.
		fragment := ""
		if relKeyStr != "" {
			fragment = "#k=" + relKeyStr
		} else if localURLWithToken != "" {
			fragment = "#l=" + url.QueryEscape(localURLWithToken)
		}
		display = fmt.Sprintf("%s/?s=%s&%s", baseHost, sessionID, linkMode)
		if receiverURL != "" {
			display += "&backend=" + url.QueryEscape(relayURL)
		}
		display += fragment

		qr = fmt.Sprintf("%s/?s=%s&%s", baseHost, sessionID, linkMode)
		if receiverURL != "" {
			qr += "&backend=" + url.QueryEscape(relayURL)
		}
		if session != nil {
			qr += fmt.Sprintf("&mode=webrtc&timeout=%d", discoveryTimeout.Milliseconds())
			if embedSDPInQR && webrtcOK.Load() {
				qr += "&sdp=" + session.CompressedOffer()
			}
		}
		qr += fragment
		return display, qr
	}

	if relClient != nil {
		pushRelayState := func() error {
			// The WebRTC offer is added once it exists; until then the relay
			// session carries only the file meta.
			var offer string
			var mCands []map[string]interface{}
			var mIceServers []map[string]interface{}
			var sealICE []webrtc.ICEServer
			if webrtcOK.Load() {
				offer = session.RawOffer()
				for _, c := range session.GetCandidates() {
					mCands = append(mCands, map[string]interface{}{
						"candidate":     c.Candidate,
						"sdpMid":        c.SDPMid,
						"sdpMLineIndex": c.SDPMLineIndex,
					})
				}
				// TURN credentials never go to the relay in the clear: the
				// relay gets only servers without credentials, and the full
				// list travels sealed with the session key (meta "ice_sealed").
				mIceServers = publicICEServers(iceServers)
				sealICE = iceServers
			}
			pushCtx, pushCancel := context.WithTimeout(mainCtx, 10*time.Second)
			defer pushCancel()
			meta := map[string]interface{}{
				"name":            fileName,
				"size":            fileSize,
				"mime":            "application/octet-stream",
				"relay_encrypted": len(relClient.Key) == 32,
				"kind":            sendSourceKind(),
				"count":           sendSourceCount(),
				"frames":          relayFrameFormat(relClient),
			}
			if errSeal := sealRelaySecrets(meta, relClient.Key, localURLWithToken, sealICE); errSeal != nil {
				return errSeal
			}
			// A plain (Fast mode) session shows the relay the file anyway, so
			// its digest can be listed too; an encrypted one keeps it inside
			// the encrypted stream.
			if len(relClient.Key) == 0 && digest != nil {
				if sum := digest.Hex(); sum != "" {
					meta["sha256"] = sum
				}
			}
			return relClient.PushState(pushCtx, offer, mCands, meta, mIceServers)
		}
		errPush := pushRelayState()
		if errPush != nil {
			fmt.Fprintf(os.Stderr, "  warn: Relay PushState failed (%v)\n", errPush)
		}
		select {
		case <-webrtcDone:
		default:
			go func() {
				<-webrtcDone
				if webrtcOK.Load() && mainCtx.Err() == nil {
					if errOffer := pushRelayState(); errOffer != nil && mainCtx.Err() == nil {
						fmt.Fprintf(os.Stderr, "  warn: could not give the relay the WebRTC offer (%v)\n", errOffer)
					}
				}
			}()
		}
		if len(relClient.Key) == 0 && digest != nil {
			go func() {
				if _, errDigest := digest.Wait(); errDigest == nil && mainCtx.Err() == nil {
					_ = pushRelayState()
				}
			}()
		}

		// Poll for answer and download commands with exponential backoff
		go func() {
			retryAttempt := 0
			backoff := relay.DefaultBackoffConfig()
			for {
				select {
				case <-mainCtx.Done():
					return
				default:
				}
				cmd, err := relClient.Poll(mainCtx)
				if err != nil {
					if mainCtx.Err() != nil {
						return
					}
					if relay.IsSessionGone(err) {
						// The relay forgot the session (it restarted or was
						// redeployed). Register again and show the new link;
						// the LAN link keeps working meanwhile.
						if newID, rerr := reregisterRelay(mainCtx, relClient, pushRelayState); rerr == nil {
							display, qr := relayLinks(newID)
							fmt.Printf("\n  %s\n    %s    (global relay)\n", "Relay restarted, so the old relay link no longer works. New link:", display)
							ui.PrintQR(qr)
							retryAttempt = 0
							continue
						} else if mainCtx.Err() == nil {
							fmt.Fprintf(os.Stderr, "  warn: relay session lost and registering again failed (%v); retrying\n", rerr)
						}
					}
					delay := backoff.CalculateBackoff(retryAttempt)
					retryAttempt++
					select {
					case <-time.After(delay):
					case <-mainCtx.Done():
						return
					}
					continue
				}
				retryAttempt = 0
				if cmd.Action == "answer" {
					if session != nil {
						session.ProvideAnswer(cmd.Answer)
					}
				} else if cmd.Action == "download" {
					if cmd.Offset > 0 {
						fmt.Printf("\n  [Relay] Bridge active! Resuming transfer from offset %d...\n", cmd.Offset)
					} else {
						fmt.Println("\n  [Relay] Bridge active! Streaming data via relay...")
					}
					relayStart := time.Now()
					if isLive {
						r := srv.NewLiveStreamReader(mainCtx, cmd.Offset)
						err = relClient.UploadReaderAtOffset(mainCtx, r, cmd.Offset)
						r.Close()
					} else if relClient.DataPipeline > 0 {
						err = uploadFileChunked(mainCtx, relClient, filePath, cmd.Offset)
					} else {
						// Older relay: one request for the whole file.
						err = uploadFileSingleRequest(mainCtx, relClient, filePath, cmd.Offset)
					}
					if err != nil {
						if mainCtx.Err() == nil {
							fmt.Printf("  Error uploading via relay: %v\n", err)
						}
					} else if isLive {
						fmt.Println("  ✅ Transfer complete via relay")
					} else {
						fmt.Printf("  %s\n", ui.TransferSummary(ui.PathRelay, fileSize-cmd.Offset, time.Since(relayStart)))
					}
				} else if cmd.Action == "upload" {
					cleanName := relay.SanitizeFilename(cmd.Filename)
					fmt.Printf("\n  [Relay] Bridge active! Receiving HTTP Upload from relay (%s)...\n", cleanName)
					rc, err := relClient.DownloadData()
					if err != nil {
						fmt.Printf("  Error downloading from relay: %v\n", err)
						continue
					}

					outFile, outName, err := server.CreateReceivedFile(cleanName, "upload.bin")
					if err != nil {
						fmt.Printf("  Error creating file: %v\n", err)
						rc.Close()
						continue
					}

					start := time.Now()
					copied, err := io.Copy(outFile, rc)
					outFile.Close()
					rc.Close()

					if err != nil && err != io.EOF {
						fmt.Printf("\n  Error during transfer: %v\n", err)
					} else {
						elapsed := time.Since(start)
						speed := float64(copied) / elapsed.Seconds()
						fmt.Printf("  ✅ Relay Upload Complete! Saved to %s in %.1fs (avg %s/s)\n",
							outName,
							elapsed.Seconds(),
							ui.FormatBytes(int64(speed)),
						)
					}
				}
			}
		}()
	}

	if relClient != nil {
		relayDisplayURL, relayQR := relayLinks(relSessionID)
		fmt.Printf("    %s    (global relay)\n", relayDisplayURL)
		title := "Or scan the QR code:"
		if lanQRShown {
			title = "Any network (tries the same Wi-Fi first), scan this:"
		}
		printQRCode(title, relayQR)
	}

	// The status lines below say whether WebRTC is ready.
	<-webrtcDone

	// ── Connection mode summary ───────────────────────────────────────────────
	if isLive {
		fmt.Printf("  Live Stream: %s\n", greenStr("active")+dimStr("  (experimental)"))
	}
	if relClient != nil {
		fmt.Printf("  Relay      : %s\n", greenStr("ready  (fallback, "+relayHost(relayURL)+")"))
	}
	if webrtcOK.Load() {
		fmt.Printf("  WebRTC P2P : %s\n", greenStr("ready"))
		fmt.Printf("  HTTP direct: %s\n", greenStr("ready  (fallback)"))
	} else {
		fmt.Printf("  HTTP direct: %s\n", greenStr("ready"))
	}
	fmt.Println()

	ui.PrintWaiting(mdnsErr == nil)

	// ── Graceful shutdown ────────────────────────────────────────────────────
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-quit
		fmt.Println("\n  beam: shutting down…")
		mainCancel()
		broadcaster.Stop()
		if session != nil {
			session.Close()
		}
		os.Exit(0)
	}()

	if err := <-serveErr; err != nil {
		fmt.Fprintf(os.Stderr, "beam: server error: %v\n", err)
		os.Exit(1)
	}
}

func printHelp() {
	fmt.Printf(`
  ██████╗ ███████╗ █████╗ ███╗   ███╗
  ██╔══██╗██╔════╝██╔══██╗████╗ ████║
  ██████╔╝█████╗  ███████║██╔████╔██║
  ██╔══██╗██╔══╝  ██╔══██║██║╚██╔╝██║
  ██████╔╝███████╗██║  ██║██║ ╚═╝ ██║
  ╚═════╝ ╚══════╝╚═╝  ╚═╝╚═╝     ╚═╝

  Send a file from your terminal to any browser: direct when possible, relay as a fallback.

  SUPPORTED: beam send <file> to a browser receiver, one file at a time.
  Live piping, browser sending and sending back to the laptop are experimental.

  USAGE:
    beam send <file>     Share a file — prints URL + QR, opens WebRTC tunnel
    beam send <photos…>  Share several photos, or a folder of photos, at once
                         (jpg, jpeg, png, heic, heif, webp, gif; up to 200
                         photos, 50 MB each, 2 GB in total)
    beam <file>          Shorthand for 'beam send <file>'
    beam [piped stdin]   Live terminal piping (experimental)
    beam receive <code>  Download a file from an active Beam sender or relay session
    beam version         Print version information
    beam help            Show this help message

  EXAMPLES:
    beam send report.pdf
    beam notes.txt
    cat logs.txt | beam   (experimental live pipe)
    beam --stun-server stun:my-stun.com:3478 send my-file.txt
    beam --turn-server turn:my-turn.com:3478 --turn-username user --turn-credential pass send file.zip

  OPTIONS:
    --no-relay           Do not use the hosted relay (same as --relay none)
    --fast               Fast mode, NOT private: the relay carries the file
                         unencrypted and WebRTC is skipped. Use it only for
                         files you would be fine posting publicly.
    --relay <url>        Relay to use as a fallback (default %s)
                         Accepts none, off or disabled to turn it off
    --receiver <url>     Custom receiver page URL (alias --receiver-url)
    --key, -k <key>      Encryption key for 'beam receive'
    --stun-server <url>  Custom STUN server URL (can be repeated)
    --turn-server <url>  Custom TURN server URL (can be repeated)
    --turn-username <u>  TURN server username
    --turn-credential <p> TURN server credential/password
    --discovery-timeout <s> ICE gathering timeout in seconds (default 10, max 60)
    --buffer-size <bytes> Live pipe backlog size (experimental, default 10 MB)

  RELAY:
    The receiver page tries the LAN link and direct WebRTC first. The relay
    is only a fallback for receivers on other networks. File bytes sent
    through it are end-to-end encrypted (the key stays in the link's #
    fragment); the relay sees the file name and size, and your network
    addresses in the WebRTC offer. Your LAN link token is sealed with the key.
    It runs on a free plan and can take up to a minute to wake up.

  ENVIRONMENT:
    BEAM_RELAY_URL          Same as --relay
    BEAM_RECEIVER_URL       Same as --receiver
    BEAM_HOST               IP address to advertise in the LAN link
    BEAM_DISCOVERY_TIMEOUT  Same as --discovery-timeout
    BEAM_EMBED_SDP_IN_QR=1  Embed the WebRTC offer in the QR code
    BEAM_PRINT_QR_URL=1     Also print the URL encoded in the QR code
    NO_COLOR=1              Disable colored output

  HOW IT WORKS:
    Phase 1  Local HTTP server + embedded Gaze web UI
    Phase 2  mDNS broadcast (<hostname>.local) + real QR code
    Phase 3  WebRTC offer baked into QR → optical handshake → P2P tunnel
    Phase 4  64KB chunked streaming + Direct-to-Disk API (large files)
    Phase 5  Live terminal piping with local log visualizer (experimental)

  Version: %s
`, defaultRelayURL, version)
}

func dimStr(s string) string   { return ui.Colorize("\033[2m", s) }
func greenStr(s string) string { return ui.Colorize("\033[32m", s) }
func redStr(s string) string   { return ui.Colorize("\033[1;31m", s) }

func extractKeyFromURL(u *url.URL) string {
	if k := u.Query().Get("k"); k != "" {
		return k
	}
	frag := u.Fragment
	if frag == "" {
		return ""
	}
	if strings.HasPrefix(frag, "k=") {
		return frag[2:]
	}
	if vals, err := url.ParseQuery(frag); err == nil {
		if k := vals.Get("k"); k != "" {
			return k
		}
	}
	return ""
}

// receive downloads code, using the --key/-k value when the link carries no
// key of its own.
func receive(code string) error {
	return downloadFile(code, keyFlag)
}

func runReceive(code string) {
	err := receive(code)
	if err != nil {
		fmt.Fprintf(os.Stderr, "\n  ❌ Download failed: %v\n", err)
		os.Exit(1)
	}
}

func decodeBase64Key(kStr string) ([]byte, error) {
	kStr = strings.TrimSpace(kStr)
	if strings.HasPrefix(kStr, "k=") {
		kStr = kStr[2:]
	}
	if strings.HasPrefix(kStr, "k%3D") || strings.HasPrefix(kStr, "k%3d") {
		kStr = kStr[4:]
	}
	if unescaped, err := url.QueryUnescape(kStr); err == nil {
		kStr = unescaped
	}
	kStr = strings.TrimPrefix(kStr, "k=")
	kStr = strings.TrimSpace(kStr)
	if kStr == "" {
		return nil, fmt.Errorf("empty key")
	}

	encodings := []*base64.Encoding{
		base64.URLEncoding,
		base64.RawURLEncoding,
		base64.StdEncoding,
		base64.RawStdEncoding,
	}
	var keyBytes []byte
	var err error
	for _, enc := range encodings {
		keyBytes, err = enc.DecodeString(kStr)
		if err == nil {
			break
		}
	}
	if err != nil {
		return nil, fmt.Errorf("invalid base64 key encoding: %w", err)
	}
	if len(keyBytes) != 32 {
		return nil, fmt.Errorf("invalid encryption key length: expected 32 bytes, got %d", len(keyBytes))
	}
	return keyBytes, nil
}

func decodeKey(k string) ([]byte, error) {
	return decodeBase64Key(k)
}

func downloadFile(code string, keyOverride ...string) error {
	defer http.DefaultClient.CloseIdleConnections()

	if !strings.HasPrefix(code, "http://") && !strings.HasPrefix(code, "https://") {
		code = "http://" + code
	}
	u, err := url.Parse(code)
	if err != nil {
		return fmt.Errorf("invalid code/URL: %w", err)
	}

	// Links keep secrets (the LAN token, the sender address) in the
	// fragment; read those like query values.
	q := linkValues(u)
	token := q.Get("token")
	if token == "" {
		token = q.Get("t")
	}
	s := q.Get("s")
	backend := q.Get("backend")
	if backend != "" {
		if bu, err := url.Parse(backend); err == nil {
			if token == "" {
				token = bu.Query().Get("token")
				if token == "" {
					token = bu.Query().Get("t")
				}
			}
			if s == "" {
				s = bu.Query().Get("s")
			}
			bu.RawQuery = ""
			bu.Fragment = ""
			backend = bu.String()
		}
	}

	if backend == "" {
		backend = u.Scheme + "://" + u.Host
	}
	if idx := strings.Index(backend, "?"); idx != -1 {
		if bVals, err := url.ParseQuery(backend[idx+1:]); err == nil {
			if token == "" {
				token = bVals.Get("token")
				if token == "" {
					token = bVals.Get("t")
				}
			}
			if s == "" {
				s = bVals.Get("s")
			}
		}
		backend = backend[:idx]
	}
	backend = strings.TrimRight(backend, "/")

	if token == "" {
		if localParam := q.Get("local"); localParam != "" {
			if lu, err := url.Parse(localParam); err == nil {
				token = lu.Query().Get("token")
				if token == "" {
					token = lu.Query().Get("t")
				}
				if token == "" {
					token = lu.Query().Get("s")
				}
			}
		}
	}
	bearerToken := token
	if bearerToken == "" {
		bearerToken = s
	}

	k := extractKeyFromURL(u)
	if k == "" {
		k = q.Get("k")
		if strings.HasPrefix(k, "k=") {
			k = k[2:]
		}
	}
	if k == "" && len(keyOverride) > 0 && keyOverride[0] != "" {
		k = keyOverride[0]
	}

	var keyBytes []byte
	if k != "" {
		var err error
		keyBytes, err = decodeKey(k)
		if err != nil {
			return err
		}
		if len(keyBytes) != 32 {
			return fmt.Errorf("invalid encryption key length: expected 32 bytes, got %d", len(keyBytes))
		}
	}
	buildAuthQuery := func() string {
		q := url.Values{}
		if s != "" {
			q.Set("s", s)
		}
		if token != "" {
			q.Set("token", token)
		}
		enc := q.Encode()
		if enc != "" {
			return "?" + enc
		}
		return ""
	}
	authQuery := buildAuthQuery()

	fetchMeta := func() (server.FileMeta, error) {
		var meta server.FileMeta
		metaURL := backend + "/api/meta" + authQuery
		reqMeta, err := http.NewRequest(http.MethodGet, metaURL, nil)
		if err != nil {
			return meta, fmt.Errorf("failed to create metadata request: %w", err)
		}
		if token != "" {
			reqMeta.Header.Set("X-Beam-Token", token)
		}
		if bearerToken != "" {
			reqMeta.Header.Set("Authorization", "Bearer "+bearerToken)
		}
		respMeta, err := http.DefaultClient.Do(reqMeta)
		if err != nil {
			return meta, fmt.Errorf("failed to fetch metadata: %w", err)
		}
		defer respMeta.Body.Close()
		if respMeta.StatusCode != http.StatusOK {
			return meta, fmt.Errorf("metadata request failed: HTTP %d", respMeta.StatusCode)
		}
		err = json.NewDecoder(respMeta.Body).Decode(&meta)
		io.Copy(io.Discard, respMeta.Body)
		if err != nil {
			return meta, fmt.Errorf("failed to parse metadata: %w", err)
		}
		return meta, nil
	}

	fmt.Printf("  %s\n", dimStr("Fetching metadata..."))
	meta, err := fetchMeta()
	if err != nil {
		return err
	}

	ui.PrintFileMeta(meta.Name, meta.Size)

	fmt.Printf("  %s\n", dimStr("Starting download..."))
	downloadURL := backend + "/api/download" + authQuery
	reqDL, err := http.NewRequest(http.MethodGet, downloadURL, nil)
	if err != nil {
		return fmt.Errorf("failed to create download request: %w", err)
	}
	if token != "" {
		reqDL.Header.Set("X-Beam-Token", token)
	}
	if bearerToken != "" {
		reqDL.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	respDL, err := http.DefaultClient.Do(reqDL)
	if err != nil {
		return fmt.Errorf("failed to start download: %w", err)
	}
	defer respDL.Body.Close()
	if respDL.StatusCode != http.StatusOK && respDL.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("download request failed: HTTP %d", respDL.StatusCode)
	}

	var r io.Reader = respDL.Body
	var dec *relay.DecryptingReader
	if len(keyBytes) == 32 {
		var errDec error
		if meta.Frames == relay.FrameFormatBound {
			dec, errDec = relay.NewBoundDecryptingReader(respDL.Body, keyBytes, 0)
		} else {
			dec, errDec = relay.NewDecryptingReader(respDL.Body, keyBytes)
		}
		r = dec
		if errDec != nil {
			return fmt.Errorf("failed to initialize decryptor: %w", errDec)
		}
		fmt.Printf("  %s\n", greenStr("End-to-End Encryption Enabled"))
	}

	cleanBase := server.SanitizeFilename(meta.Name, "download.bin")
	outName := "received_" + cleanBase
	outFile, err := os.Create(outName)
	if err != nil {
		return fmt.Errorf("failed to create output file: %w", err)
	}
	defer outFile.Close()

	start := time.Now()
	totalWritten := int64(0)
	hasher := sha256.New()
	buf := make([]byte, 64*1024)
	for {
		n, errRead := r.Read(buf)
		if n > 0 {
			hasher.Write(buf[:n])
			nWrite, errWrite := outFile.Write(buf[:n])
			if errWrite != nil {
				return fmt.Errorf("write error: %w", errWrite)
			}
			totalWritten += int64(nWrite)

			fmt.Printf("\r  %s  %s / %s  %s",
				ui.FormatPercentage(totalWritten, meta.Size),
				ui.FormatBytes(totalWritten),
				ui.FormatBytes(meta.Size),
				ui.FormatSpeed(totalWritten, time.Since(start)),
			)
		}
		if errRead != nil {
			if errRead == io.EOF {
				break
			}
			return fmt.Errorf("read error: %w", errRead)
		}
	}

	// The relay's closing frame carries the sender's digest; the LAN server
	// reports it in /api/meta once its background hash is done.
	var expected string
	if dec != nil && dec.Digest() != nil {
		expected = hex.EncodeToString(dec.Digest())
	} else if dec == nil {
		expected = meta.SHA256
		if expected == "" {
			if again, errMeta := fetchMeta(); errMeta == nil {
				expected = again.SHA256
			}
		}
	}
	got := hex.EncodeToString(hasher.Sum(nil))
	if expected != "" && !strings.EqualFold(expected, got) {
		return fmt.Errorf("SHA-256 mismatch: %s differs from the sender's file (got %s, sender has %s)", outName, got, expected)
	}

	if meta.Kind == bundle.Kind {
		outFile.Close()
		dir, names, errX := extractPhotoBundle(outName)
		if errX != nil {
			return fmt.Errorf("unpack photos: %w", errX)
		}
		fmt.Printf("\n\n  ✅ Saved %d photos to %s\n", len(names), dir)
	} else {
		fmt.Printf("\n\n  ✅ Saved to %s\n", outName)
	}
	if expected != "" {
		fmt.Printf("  %s\n", greenStr("SHA-256 matches the sender's file"))
	} else {
		fmt.Printf("  %s\n", dimStr("SHA-256 not checked (the sender did not send one)"))
	}
	return nil
}

var errFastModeNoWebRTC = errors.New("fast mode: WebRTC skipped")

func printFastModeWarning() {
	fmt.Printf("\n  %s\n", redStr("FAST MODE · NOT PRIVATE"))
	fmt.Printf("  %s\n", redStr("The relay service can see this file. Use it only for files you would be fine posting publicly."))
	fmt.Printf("  %s\n\n", dimStr("Leave out --fast for end-to-end encryption."))
}

// relayFrameFormat is the encrypted frame format the relay client sends,
// advertised to receivers in the session metadata.
func relayFrameFormat(c *relay.Client) int {
	if c.Digest != nil && len(c.Key) == 32 {
		return relay.FrameFormatBound
	}
	return 1
}

// extractPhotoBundle splits a received photo bundle into a folder next to
// it, one file per photo, and removes the bundle file.
func extractPhotoBundle(bundlePath string) (string, []string, error) {
	dir := strings.TrimSuffix(bundlePath, filepath.Ext(bundlePath))
	if dir == bundlePath {
		// The folder takes the bundle's name, so move the bundle aside.
		moved := bundlePath + ".beamphotos"
		if err := os.Rename(bundlePath, moved); err != nil {
			return "", nil, err
		}
		bundlePath = moved
	}
	f, err := os.Open(bundlePath)
	if err != nil {
		return "", nil, err
	}
	defer f.Close()
	br := bufio.NewReader(f)
	manifest, _, err := bundle.ParseHeader(br)
	if err != nil {
		return "", nil, err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", nil, err
	}
	var names []string
	for _, p := range manifest.Photos {
		name := server.SanitizeFilename(p.Name, "photo")
		target := filepath.Join(dir, name)
		for n := 2; ; n++ {
			if _, err := os.Stat(target); errors.Is(err, os.ErrNotExist) {
				break
			}
			ext := filepath.Ext(name)
			target = filepath.Join(dir, fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(name, ext), n, ext))
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err != nil {
			return "", nil, err
		}
		_, errCopy := io.CopyN(out, br, p.Size)
		errClose := out.Close()
		if errCopy != nil {
			return "", nil, fmt.Errorf("%s: %w", p.Name, errCopy)
		}
		if errClose != nil {
			return "", nil, errClose
		}
		names = append(names, filepath.Base(target))
	}
	f.Close()
	if err := os.Remove(bundlePath); err != nil {
		return dir, names, err
	}
	return dir, names, nil
}

// runSendPaths sends one file, or several photos (or a folder of photos)
// joined into one bundle.
func runSendPaths(paths []string, iceServers []webrtc.ICEServer, discoveryTimeout time.Duration) {
	single := len(paths) == 1
	if single {
		if info, err := os.Stat(paths[0]); err == nil && info.IsDir() {
			single = false
		}
	}
	if single {
		runSend(paths[0], iceServers, discoveryTimeout)
		return
	}
	src, err := photoBundleSource(paths)
	if err != nil {
		fmt.Fprintf(os.Stderr, "beam: %v\n", err)
		os.Exit(1)
	}
	sendSource = src
	runSend(src.Key, iceServers, discoveryTimeout)
}

// photoBundleSource checks that paths (files or folders) hold only photos
// and returns them as one stream.
func photoBundleSource(paths []string) (*server.Source, error) {
	files, err := bundle.ExpandPaths(paths)
	if err != nil {
		return nil, err
	}
	b, err := bundle.New(files)
	if err != nil {
		return nil, err
	}
	return &server.Source{
		Key:   "beam-photos:" + b.DisplayName(),
		Name:  b.DisplayName(),
		Size:  b.Size(),
		MIME:  bundle.MIME,
		Kind:  bundle.Kind,
		Count: b.Count(),
		Open: func() (io.ReadSeekCloser, error) {
			return b.Open()
		},
	}, nil
}

// sendSource, when set, is a photo bundle served in place of one file; its
// Key stands in for the file path everywhere a path is passed around.
var sendSource *server.Source

// openSendFile opens what beam send is sending: the bundle stream when path
// is its key, otherwise the file.
func openSendFile(path string) (io.ReadSeekCloser, error) {
	if sendSource != nil && path == sendSource.Key {
		return sendSource.Open()
	}
	return os.Open(path)
}

func sendSourceKind() string {
	if sendSource != nil {
		return sendSource.Kind
	}
	return ""
}

func sendSourceCount() int {
	if sendSource != nil {
		return sendSource.Count
	}
	return 0
}

// uploadFileSingleRequest sends the file from offset in one request, for a
// relay that does not take chunks.
func uploadFileSingleRequest(ctx context.Context, client *relay.Client, filePath string, offset int64) error {
	f, err := openSendFile(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	if offset > 0 {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return fmt.Errorf("seek file to offset %d: %w", offset, err)
		}
	}
	return client.UploadReaderAtOffset(ctx, f, offset)
}

// uploadFileChunked sends the file from offset to the relay in numbered
// chunks, keeping several in flight while the link allows it. The receiver
// sees the bytes as each chunk is confirmed instead of only at the end.
func uploadFileChunked(ctx context.Context, client *relay.Client, filePath string, offset int64) error {
	f, err := openSendFile(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	if offset > 0 {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return fmt.Errorf("seek file to offset %d: %w", offset, err)
		}
	}
	stats, err := client.UploadChunkedAtOffset(ctx, f, offset, nil)
	if err == nil && stats.Resends > 0 {
		fmt.Printf("  %s\n", dimStr(fmt.Sprintf("(relay: %d chunks, %d resent)", stats.Chunks, stats.Resends)))
	}
	return err
}

// reregisterRelay registers a new relay session for a sender whose session
// the relay no longer knows, and publishes the sender's state to it again.
func reregisterRelay(ctx context.Context, client *relay.Client, pushState func() error) (string, error) {
	wakeCtx, cancel := context.WithTimeout(ctx, relayWakeBudget)
	defer cancel()
	backoff := relay.BackoffConfig{BaseDelay: time.Second, MaxDelay: 8 * time.Second, Factor: 2}
	id, err := client.RegisterWithRetry(wakeCtx, relayAttemptTimeout, backoff)
	if err != nil {
		return "", err
	}
	if err := pushState(); err != nil {
		return "", err
	}
	return id, nil
}
