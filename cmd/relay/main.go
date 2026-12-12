package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/beamshare/beam/internal/relay"
)

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}

	relayServer := relay.NewServer()
	httpServer := newRelayHTTPServer(":"+port, relayServer)

	fmt.Printf("Relay server listening on :%s\n", port)
	serverErr := make(chan error, 1)
	go func() {
		serverErr <- httpServer.ListenAndServe()
	}()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(signals)

	select {
	case err := <-serverErr:
		relayServer.Stop()
		if err == http.ErrServerClosed {
			return
		}
		fmt.Fprintf(os.Stderr, "Error: %v\n", err)
		os.Exit(1)
	case sig := <-signals:
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		shutdownErr := httpServer.Shutdown(shutdownCtx)
		cancel()
		relayServer.Stop()
		if shutdownErr != nil {
			_ = httpServer.Close()
			fmt.Fprintf(os.Stderr, "Error during shutdown after %s: %v\n", sig, shutdownErr)
			os.Exit(1)
		}
		fmt.Printf("Relay server stopped after %s\n", sig)
	}
}

func newRelayHTTPServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
}
