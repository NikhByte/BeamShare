package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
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

	"github.com/beamshare/beam/internal/mdns"
	"github.com/beamshare/beam/internal/p2p"
	"github.com/beamshare/beam/internal/relay"
	"github.com/beamshare/beam/internal/server"
	"github.com/beamshare/beam/internal/signaling"
	"github.com/beamshare/beam/internal/ui"
	"github.com/pion/webrtc/v3"
)

const version = "0.4.0"

var (
	activeChannels       []*webrtc.DataChannel
	channelsMu           sync.Mutex
	liveFinished         bool
	relayURL             string
	receiverURL          string
	keyFlag              string
	liveBufferSize       int = 10 * 1024 * 1024 // 10MB
	parsedTurnServers    []string
	parsedTurnUsername   string
	parsedTurnCredential string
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

func (pc *pauseController) WaitIfPaused() bool {
	pc.mu.Lock()
	defer pc.mu.Unlock()
	for pc.paused && !pc.closed {
		pc.cond.Wait()
	}
	return !pc.closed
}

func main() {
	relayURL = os.Getenv("BEAM_RELAY_URL")
	receiverURL = os.Getenv("BEAM_RECEIVER_URL")

	// Parse args to extract --relay if present
	var newArgs []string
	for i := 0; i < len(os.Args); i++ {
		arg := os.Args[i]
		if arg == "--relay" && i+1 < len(os.Args) {
			relayURL = os.Args[i+1]
			i++ // skip next
		} else if strings.HasPrefix(arg, "--relay=") {
			relayURL = strings.TrimPrefix(arg, "--relay=")
		} else if (arg == "--receiver" || arg == "--receiver-url") && i+1 < len(os.Args) {
			receiverURL = os.Args[i+1]
			i++ // skip next
		} else if strings.HasPrefix(arg, "--receiver=") {
			receiverURL = strings.TrimPrefix(arg, "--receiver=")
		} else if strings.HasPrefix(arg, "--receiver-url=") {
			receiverURL = strings.TrimPrefix(arg, "--receiver-url=")
		} else {
			newArgs = append(newArgs, arg)
		}
	}
	os.Args = newArgs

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
		runSend(args[1], iceServers, discoveryTimeout)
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
			runSend(cmd, iceServers, discoveryTimeout)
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

	parsedTurnServers = turnServers
	parsedTurnUsername = turnUsername
	parsedTurnCredential = turnCredential

	return cleanArgs, iceServers, discoveryTimeout
}

func runSend(filePath string, iceServers []webrtc.ICEServer, discoveryTimeout time.Duration) {
	var isLive bool
	var fileName string
	var fileSize int64
	var fileInfo os.FileInfo

	if filePath == "" {
		isLive = true
		fileName = "stdin.txt"
		fileSize = -1
	} else {
		absPath, err := filepath.Abs(filePath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "beam: %v\n", err)
			os.Exit(1)
		}
		fileInfo, err = os.Stat(absPath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "beam: file not found: %s\n", absPath)
			os.Exit(1)
		}
		fileName = fileInfo.Name()
		fileSize = fileInfo.Size()
		filePath = absPath
	}

	// ── Network Probe ─────────────────────────────────────────────────────────
	if relayURL == "none" || relayURL == "disabled" {
		relayURL = ""
	} else if relayURL == "" {
		fmt.Printf("  %s\n", dimStr("Probing network environment..."))
		stunServer := "stun.l.google.com:19302"
		for _, srv := range iceServers {
			if len(srv.URLs) > 0 {
				for _, u := range srv.URLs {
					if scheme, hostPort, err := signaling.ParseICEURL(u); err == nil && (scheme == "stun" || scheme == "stuns") {
						stunServer = hostPort
						break
					}
				}
			}
		}

		// Check if we are behind a NAT
		isBehindNAT := signaling.CheckNAT(stunServer, server.GetLocalIP())
		if isBehindNAT {
			relayURL = "https://beamshare.onrender.com"
			fmt.Printf("  %s\n", dimStr("NAT detected: automatic relay enabled"))
		} else {
			fmt.Printf("  %s\n", dimStr("Local network: direct peer-to-peer available"))
		}
	}

	// ── Banner + file metadata ────────────────────────────────────────────────
	ui.PrintBanner()
	ui.PrintFileMeta(fileName, fileSize)

	// ── HTTP server ───────────────────────────────────────────────────────────
	srv, err := server.New(filePath, liveBufferSize)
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

	var relClient *relay.Client
	var relSessionID string
	var relKey []byte
	var relKeyStr string
	if relayURL != "" {
		fmt.Printf("  %s\n", dimStr("Connecting to relay..."))
		relClient = relay.NewClient(relayURL)

		relKey = make([]byte, 32)
		rand.Read(relKey)
		relClient.Key = relKey
		relKeyStr = base64.URLEncoding.EncodeToString(relKey)

		regCtx, regCancel := context.WithTimeout(mainCtx, 10*time.Second)
		var err error
		relSessionID, err = relClient.Register(regCtx)
		regCancel()
		if err != nil {
			fmt.Fprintf(os.Stderr, "  warn: Relay connection failed (%v)\n", err)
			relClient = nil
		}
	}

	// ── Phase 3: WebRTC signaling session ─────────────────────────────────────
	fmt.Printf("  %s\n", dimStr("Setting up WebRTC session…"))
	streamSender := p2p.NewStreamSender()
	session, err := signaling.NewSession(iceServers, discoveryTimeout)
	if err != nil {
		fmt.Fprintf(os.Stderr, "  warn: WebRTC unavailable (%v) — HTTP-only mode\n", err)
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), discoveryTimeout+2*time.Second)
		defer cancel()
		_, offerErr := session.CreateOffer(ctx)
		if offerErr != nil {
			fmt.Fprintf(os.Stderr, "  warn: WebRTC offer failed (%v)\n", offerErr)
			session.Close()
			session = nil
		} else {
			if relClient != nil {
				// We need to convert candidates to map[string]interface{}
				var mCands []map[string]interface{}
				for _, c := range session.GetCandidates() {
					mCands = append(mCands, map[string]interface{}{
						"candidate":     c.Candidate,
						"sdpMid":        c.SDPMid,
						"sdpMLineIndex": c.SDPMLineIndex,
					})
				}
				var mIceServers []map[string]interface{}
				for _, srv := range iceServers {
					mIceServers = append(mIceServers, map[string]interface{}{
						"urls":       srv.URLs,
						"username":   srv.Username,
						"credential": srv.Credential,
					})
				}

				pushCtx, pushCancel := context.WithTimeout(mainCtx, 10*time.Second)
				errPush := relClient.PushState(pushCtx, session.RawOffer(), mCands, map[string]interface{}{
					"name": fileName,
					"size": fileSize,
					"mime": "application/octet-stream",
				}, mIceServers)
				pushCancel()
				if errPush != nil {
					fmt.Fprintf(os.Stderr, "  warn: Relay PushState failed (%v)\n", errPush)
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
							session.ProvideAnswer(cmd.Answer)
						} else if cmd.Action == "download" {
							if cmd.Offset > 0 {
								fmt.Printf("\n  [Relay] Bridge active! Resuming transfer from offset %d...\n", cmd.Offset)
							} else {
								fmt.Println("\n  [Relay] Bridge active! Streaming data via relay...")
							}
							if isLive {
								r := srv.NewLiveStreamReader(mainCtx, cmd.Offset)
								err = relClient.UploadReaderAtOffset(mainCtx, r, cmd.Offset)
								r.Close()
							} else {
								err = relClient.UploadDataAtOffset(mainCtx, filePath, cmd.Offset)
							}
							if err != nil {
								if mainCtx.Err() == nil {
									fmt.Printf("  Error uploading via relay: %v\n", err)
								}
							} else {
								fmt.Println("  ✅ Relay Transfer Complete!")
							}
						} else if cmd.Action == "upload" {
							sanitizedFilename := sanitizeFilename(cmd.Filename)
							fmt.Printf("\n  [Relay] Bridge active! Receiving HTTP Upload from relay (%s)...\n", sanitizedFilename)
							rc, err := relClient.DownloadData()
							if err != nil {
								fmt.Printf("  Error downloading from relay: %v\n", err)
								continue
							}

							cleanBase := server.SanitizeFilename(cmd.Filename, "upload.bin")
							outName := "received_" + cleanBase
							outFile, err := os.Create(outName)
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
								srv.UpdateSharedFile(outName, cleanBase, copied)
							}
						}
					}
				}()
			}

			// Register /api/signal/* routes on the server's mux wrapped with auth middleware.
			signalMux := http.NewServeMux()
			session.RegisterHandlers(signalMux)
			srv.Mux().Handle("/api/signal/", srv.AuthMiddleware(signalMux))

			session.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
				if state == webrtc.ICEConnectionStateFailed {
					fmt.Println("\n  [WebRTC] ICE connection failed. Switching to bridge...")
				}
			})

			// Hook up data channel handler
			session.OnOpen = func(dc *webrtc.DataChannel) {
				pauseCtrl := newPauseController()
				var (
					streamMu     sync.Mutex
					streamCancel context.CancelFunc
				)

				dc.OnClose(func() {
					pauseCtrl.Close()
					streamMu.Lock()
					if streamCancel != nil {
						streamCancel()
						streamCancel = nil
					}
					streamMu.Unlock()
				})

				// Upload state variables for incoming files from receiver
				var (
					uploadFile *os.File
					uploadName string
					uploadSize int64
					uploaded   int64
					uploadStat time.Time
				)
				var isStreaming atomic.Bool

				var senderMu sync.Mutex
				var activeCancel context.CancelFunc

				dc.OnClose(func() {
					senderMu.Lock()
					if activeCancel != nil {
						activeCancel()
						activeCancel = nil
					}
					senderMu.Unlock()
				})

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
								uploadName = "received_" + cleanBase
								uploadSize = size
								uploaded = 0
								uploadStat = time.Now()

								var errCreate error
								uploadFile, errCreate = os.OpenFile(uploadName, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0600)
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
								srv.UpdateSharedFile(uploadName, filepath.Base(uploadName), uploaded)
								uploadFile = nil
							}
						} else if strings.HasPrefix(dataStr, "OFFSET:") {
							if isLive {
								return
							}
							if !isStreaming.CompareAndSwap(false, true) {
								return
							}
							parts := strings.SplitN(dataStr, ":", 2)
							var offset int64
							if len(parts) == 2 {
								offset, _ = strconv.ParseInt(parts[1], 10, 64)
							}
							streamMu.Lock()
							if streamCancel != nil {
								streamCancel()
							}
							var streamCtx context.Context
							streamCtx, streamCancel = context.WithCancel(mainCtx)
							streamMu.Unlock()

							// File sender goroutine (Direct-to-Disk + Backpressure + Pause/Resume Flow Control)
							go func(ctx context.Context, reqOffset int64) {
								defer isStreaming.Store(false)
								fmt.Println("\n  [P2P] Direct P2P tunnel established! Streaming file...")
								file, err := os.Open(filePath)
								if err != nil {
									fmt.Printf("  Error opening file: %v\n", err)
									return
								}
								defer file.Close()
								defer pauseCtrl.Close()

								if reqOffset > 0 {
									_, err = file.Seek(reqOffset, io.SeekStart)
									if err != nil {
										fmt.Printf("  Error seeking file: %v\n", err)
										return
									}
								}

								select {
								case <-ctx.Done():
									return
								default:
								}

								// Send META header
								metaHeader := fmt.Sprintf("META:%s:%d", fileName, fileSize)
								if errSend := dc.SendText(metaHeader); errSend != nil {
									fmt.Printf("  Error sending meta header: %v\n", errSend)
									return
								}

								bufferedAmountLowChan := make(chan struct{}, 1)
								dc.OnBufferedAmountLow(func() {
									select {
									case bufferedAmountLowChan <- struct{}{}:
									default:
									}
								})

								waitForBufferLow := func(targetThreshold uint64) error {
									dc.SetBufferedAmountLowThreshold(targetThreshold)
									if uint64(dc.BufferedAmount()) <= targetThreshold {
										return nil
									}
									ticker := time.NewTicker(20 * time.Millisecond)
									defer ticker.Stop()

									for {
										if dc.ReadyState() != webrtc.DataChannelStateOpen {
											return fmt.Errorf("data channel is no longer open")
										}
										if uint64(dc.BufferedAmount()) <= targetThreshold {
											return nil
										}
										select {
										case <-ctx.Done():
											return ctx.Err()
										case <-bufferedAmountLowChan:
											if uint64(dc.BufferedAmount()) <= targetThreshold {
												return nil
											}
										case <-ticker.C:
											if uint64(dc.BufferedAmount()) <= targetThreshold {
												return nil
											}
										}
									}
								}

								buffer := make([]byte, 32*1024) // 32KB chunk size
								totalSent := reqOffset
								start := time.Now()

								for {
									select {
									case <-ctx.Done():
										return
									default:
									}

									// Backpressure check: wait if buffered amount > 1MB
									if dc.BufferedAmount() > 1024*1024 {
										if errWait := waitForBufferLow(512 * 1024); errWait != nil {
											if ctx.Err() != nil {
												return
											}
											fmt.Printf("\n  Error waiting for buffer drain: %v\n", errWait)
											return
										}
									}

									if !pauseCtrl.WaitIfPaused() {
										return
									}

									n, errRead := file.Read(buffer)
									if n > 0 {
										select {
										case <-ctx.Done():
											return
										default:
										}

										// Isolated heap slice allocation per chunk send
										chunk := make([]byte, n)
										copy(chunk, buffer[:n])
										errSend := dc.Send(chunk)
										if errSend != nil {
											fmt.Printf("\n  Error sending chunk: %v\n", errSend)
											return
										}
										totalSent += int64(n)
										fmt.Printf("\r  📤 Sending P2P: %s (%s/%s)",
											ui.FormatPercentage(totalSent, fileSize),
											ui.FormatBytes(totalSent),
											ui.FormatBytes(fileSize),
										)
									}
									if errRead != nil {
										break
									}
								}

								// Wait for buffer to clear before sending EOF
								if dc.BufferedAmount() > 0 {
									if errWait := waitForBufferLow(0); errWait != nil {
										if ctx.Err() != nil {
											return
										}
										fmt.Printf("\n  Error waiting for buffer drain: %v\n", errWait)
										return
									}
								}

								if ctx.Err() != nil {
									return
								}

								dc.SendText("EOF")

								elapsed := time.Since(start)
								sentInSession := totalSent - reqOffset
								fmt.Printf("\n  ✅ P2P Transfer Complete! Sent %s in %.1fs (avg %s)\n",
									ui.FormatBytes(sentInSession),
									elapsed.Seconds(),
									ui.FormatSpeed(sentInSession, elapsed),
								)
							}(streamCtx, offset)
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
					activeChannels = append(activeChannels, dc)
					channelsMu.Unlock()
					fmt.Println("\n  [P2P] Receiver subscribed to live log stream!")
				} else {
					// We wait for OFFSET message before starting the stream.
				}
			}
		}
	}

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

	localURL := srv.LocalURL()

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
	ui.PrintDiscovery(localURL, mdnsName)

	if relClient != nil {
		baseHost := relayURL
		if receiverURL != "" {
			baseHost = receiverURL
		}
		baseHost = strings.TrimRight(baseHost, "/")

		relayDisplayURL := fmt.Sprintf("%s/?s=%s&local=%s", baseHost, relSessionID, url.QueryEscape(localURL))
		if receiverURL != "" {
			relayDisplayURL += "&backend=" + url.QueryEscape(relayURL)
		}
		relayDisplayURL += "#k=" + relKeyStr
		fmt.Printf("    %s    (global relay)\n", relayDisplayURL)
	} else if receiverURL != "" {
		baseHost := strings.TrimRight(receiverURL, "/")
		localDisplayURL := fmt.Sprintf("%s/?backend=%s&s=%s", baseHost, url.QueryEscape(localURL), srv.Token())
		fmt.Printf("    %s    (custom receiver)\n", localDisplayURL)
	}

	// ── Print QR ─────────────────────────────────────────────────────────────
	var qrURL string
	if relClient != nil {
		baseHost := relayURL
		if receiverURL != "" {
			baseHost = receiverURL
		}
		baseHost = strings.TrimRight(baseHost, "/")

		qrURL = fmt.Sprintf("%s/?s=%s&local=%s", baseHost, relSessionID, url.QueryEscape(localURL))
		if receiverURL != "" {
			qrURL += "&backend=" + url.QueryEscape(relayURL)
		}
		if session != nil {
			qrURL += fmt.Sprintf("&mode=webrtc&sdp=%s&timeout=%d", session.CompressedOffer(), discoveryTimeout.Milliseconds())
			if len(parsedTurnServers) > 0 {
				qrURL += "&turn_server=" + url.QueryEscape(strings.Join(parsedTurnServers, ","))
				if parsedTurnUsername != "" {
					qrURL += "&turn_username=" + url.QueryEscape(parsedTurnUsername)
				}
				if parsedTurnCredential != "" {
					qrURL += "&turn_credential=" + url.QueryEscape(parsedTurnCredential)
				}
			}
		}
		qrURL += "#k=" + relKeyStr
	} else {
		if receiverURL != "" {
			baseHost := strings.TrimRight(receiverURL, "/")
			qrURL = fmt.Sprintf("%s/?backend=%s&s=%s", baseHost, url.QueryEscape(localURL), srv.Token())
			if session != nil {
				qrURL += fmt.Sprintf("&mode=webrtc&sdp=%s&timeout=%d", session.CompressedOffer(), discoveryTimeout.Milliseconds())
				if len(parsedTurnServers) > 0 {
					qrURL += "&turn_server=" + url.QueryEscape(strings.Join(parsedTurnServers, ","))
					if parsedTurnUsername != "" {
						qrURL += "&turn_username=" + url.QueryEscape(parsedTurnUsername)
					}
					if parsedTurnCredential != "" {
						qrURL += "&turn_credential=" + url.QueryEscape(parsedTurnCredential)
					}
				}
			}
		} else {
			qrURL = localURL
			if session != nil {
				if strings.Contains(qrURL, "?") {
					qrURL += fmt.Sprintf("&mode=webrtc&sdp=%s&timeout=%d", session.CompressedOffer(), discoveryTimeout.Milliseconds())
				} else {
					qrURL += fmt.Sprintf("/?mode=webrtc&sdp=%s&timeout=%d", session.CompressedOffer(), discoveryTimeout.Milliseconds())
				}
				if len(parsedTurnServers) > 0 {
					qrURL += "&turn_server=" + url.QueryEscape(strings.Join(parsedTurnServers, ","))
					if parsedTurnUsername != "" {
						qrURL += "&turn_username=" + url.QueryEscape(parsedTurnUsername)
					}
					if parsedTurnCredential != "" {
						qrURL += "&turn_credential=" + url.QueryEscape(parsedTurnCredential)
					}
				}
			}
		}
	}
	ui.PrintQR(qrURL)

	// ── Connection mode summary ───────────────────────────────────────────────
	if isLive {
		fmt.Printf("  Live Stream: %s\n", greenStr("active"))
	}
	if relClient != nil {
		fmt.Printf("  Global Relay : %s\n", greenStr("active"))
	}
	if session != nil {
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
		streamSender.Stop()
		mainCancel()
		broadcaster.Stop()
		if session != nil {
			session.Close()
		}
		os.Exit(0)
	}()

	if err := srv.Serve(); err != nil {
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

  Unstoppable P2P file transfer — even on restricted Wi-Fi.

  USAGE:
    beam send <file>     Share a file — prints URL + QR, opens WebRTC tunnel
    beam <file>          Shorthand for 'beam send <file>'
    beam [piped stdin]   Live Terminal Piping mode (Phase 5)
    beam receive <code>  Download a file from an active Beam sender or relay session
    beam version         Print version information
    beam help            Show this help message

  EXAMPLES:
    beam send report.pdf
    beam notes.txt
    cat logs.txt | beam   (Phase 5 — Live Pipe)
    beam --stun-server stun:my-stun.com:3478 send my-file.txt
    beam --turn-server turn:my-turn.com:3478 --turn-username user --turn-credential pass send file.zip

  OPTIONS:
    --stun-server      Custom STUN server URL (can be specified multiple times)
    --turn-server      Custom TURN server URL (can be specified multiple times)
    --turn-username    TURN server username for authentication
    --turn-credential  TURN server credential/password for authentication

    --discovery-timeout Custom ICE gathering timeout in seconds (default 10, max 60)

  HOW IT WORKS:
    Phase 1  Local HTTP server + embedded Gaze web UI
    Phase 2  mDNS broadcast (<hostname>.local) + real QR code
    Phase 3  WebRTC offer baked into QR → optical handshake → P2P tunnel
    Phase 4  64KB chunked streaming + Direct-to-Disk API (large files)
    Phase 5  Live terminal piping with local log visualizer

  Version: %s
`, version)
}

func dimStr(s string) string   { return "\033[2m" + s + "\033[0m" }
func greenStr(s string) string { return "\033[32m" + s + "\033[0m" }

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

func runReceive(code string) {
	err := downloadFile(code)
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
	if !strings.HasPrefix(code, "http://") && !strings.HasPrefix(code, "https://") {
		code = "http://" + code
	}
	u, err := url.Parse(code)
	if err != nil {
		return fmt.Errorf("invalid code/URL: %w", err)
	}

	backend := u.Query().Get("backend")
	if backend == "" {
		backend = u.Scheme + "://" + u.Host
	}
	if idx := strings.Index(backend, "?"); idx != -1 {
		backend = backend[:idx]
	}
	backend = strings.TrimRight(backend, "/")

	s := u.Query().Get("s")
	token := u.Query().Get("token")
	if token == "" {
		token = u.Query().Get("t")
	}
	if token == "" {
		if localParam := u.Query().Get("local"); localParam != "" {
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
	if token == "" {
		if backendParam := u.Query().Get("backend"); backendParam != "" {
			if bu, err := url.Parse(backendParam); err == nil {
				token = bu.Query().Get("token")
				if token == "" {
					token = bu.Query().Get("t")
				}
				if token == "" {
					token = bu.Query().Get("s")
				}
			}
		}
	}

	k := extractKeyFromURL(u)
	if k == "" {
		k = u.Query().Get("k")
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

	metaURL := backend + "/api/meta"
	var metaQueryParams []string
	if s != "" {
		metaQueryParams = append(metaQueryParams, "s="+url.QueryEscape(s))
	}
	if token != "" {
		metaQueryParams = append(metaQueryParams, "token="+url.QueryEscape(token))
	}
	if len(metaQueryParams) > 0 {
		metaURL += "?" + strings.Join(metaQueryParams, "&")
	}

	fmt.Printf("  %s\n", dimStr("Fetching metadata..."))
	reqMeta, err := http.NewRequest(http.MethodGet, metaURL, nil)
	if err != nil {
		return fmt.Errorf("failed to create metadata request: %w", err)
	}
	if token != "" {
		reqMeta.Header.Set("Authorization", "Bearer "+token)
	}
	respMeta, err := http.DefaultClient.Do(reqMeta)
	if err != nil {
		return fmt.Errorf("failed to fetch metadata: %w", err)
	}
	defer respMeta.Body.Close()
	if respMeta.StatusCode != http.StatusOK {
		return fmt.Errorf("metadata request failed: HTTP %d", respMeta.StatusCode)
	}

	var meta server.FileMeta
	if err := json.NewDecoder(respMeta.Body).Decode(&meta); err != nil {
		return fmt.Errorf("failed to parse metadata: %w", err)
	}

	ui.PrintFileMeta(meta.Name, meta.Size)

	downloadURL := backend + "/api/download"
	var dlQueryParams []string
	if s != "" {
		dlQueryParams = append(dlQueryParams, "s="+url.QueryEscape(s))
	}
	if token != "" {
		dlQueryParams = append(dlQueryParams, "token="+url.QueryEscape(token))
	}
	if len(dlQueryParams) > 0 {
		downloadURL += "?" + strings.Join(dlQueryParams, "&")
	}

	fmt.Printf("  %s\n", dimStr("Starting download..."))
	reqDL, err := http.NewRequest(http.MethodGet, downloadURL, nil)
	if err != nil {
		return fmt.Errorf("failed to create download request: %w", err)
	}
	if token != "" {
		reqDL.Header.Set("Authorization", "Bearer "+token)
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
	if len(keyBytes) == 32 {
		var errDec error
		r, errDec = relay.NewDecryptingReader(respDL.Body, keyBytes)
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
	buf := make([]byte, 64*1024)
	for {
		n, errRead := r.Read(buf)
		if n > 0 {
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

	fmt.Printf("\n\n  ✅ Saved to %s\n", outName)
	return nil
}

// sanitizeFilename cleans and strips directory path components from a filename, ensuring
// cross-platform safety across both Unix and Windows path separators.
func sanitizeFilename(rawFilename string) string {
	// Normalize Windows backslashes to forward slashes for cross-platform handling
	normalized := strings.ReplaceAll(rawFilename, "\\", "/")
	cleanBase := filepath.Base(filepath.Clean(normalized))
	cleanBase = strings.Trim(cleanBase, "\x00./\\")
	if cleanBase == "" || cleanBase == "." || cleanBase == ".." {
		cleanBase = "upload.bin"
	}
	return cleanBase
}

// verifyPathInOutputDir verifies that targetPath resides strictly within outputDir without path traversal.
func verifyPathInOutputDir(targetPath, outputDir string) bool {
	absOutput, err := filepath.Abs(outputDir)
	if err != nil {
		return false
	}
	absTarget, err := filepath.Abs(targetPath)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absOutput, absTarget)
	if err != nil {
		return false
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || strings.HasPrefix(rel, "../") || strings.HasPrefix(rel, "..\\") || filepath.IsAbs(rel) {
		return false
	}
	return true
}
