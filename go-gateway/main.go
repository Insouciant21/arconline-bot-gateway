package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func main() {
	if err := run(newQQClient()); err != nil {
		log.Fatal(err)
	}
}

func run(qq *qqClient) error {
	dbPath := strings.TrimSpace(os.Getenv("DB_PATH"))
	masterKey := strings.TrimSpace(os.Getenv("MASTER_KEY"))
	if dbPath == "" || masterKey == "" {
		return errors.New("DB_PATH and MASTER_KEY are required")
	}
	mediaDir := envOr("MEDIA_DIR", filepath.Dir(dbPath))
	store, err := newMediaStore(mediaDir, positiveEnv("MEDIA_MAX_BYTES", 50<<20),
		positiveEnv("MEDIA_MAX_TOTAL_BYTES", 512<<20), time.Duration(positiveEnv("MEDIA_TTL_MS", 300000))*time.Millisecond)
	if err != nil {
		return err
	}
	defer store.close()
	repo, err := openRepository(dbPath, masterKey)
	if err != nil {
		return err
	}
	defer repo.db.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go store.prunePeriodically(ctx)
	listener, err := net.Listen("tcp", net.JoinHostPort(envOr("HOST", "127.0.0.1"), envOr("PORT", "8789")))
	if err != nil {
		return err
	}
	server := &http.Server{Handler: newGateway(repo, store, qq), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 2 * time.Minute, IdleTimeout: time.Minute}
	log.Printf("Go QQ file gateway listening on %s", listener.Addr())
	return serveUntilCanceled(ctx, server, listener)
}

func serveUntilCanceled(ctx context.Context, server *http.Server, listener net.Listener) error {
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		deadline, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := server.Shutdown(deadline); err != nil {
			server.Close()
			return err
		}
		return nil
	}
}

func envOr(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

func positiveEnv(name string, fallback int64) int64 {
	if value, err := strconv.ParseInt(os.Getenv(name), 10, 53); err == nil && value > 0 {
		return value
	}
	return fallback
}
