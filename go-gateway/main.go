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
	"sync"
	"syscall"
	"time"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		client := http.Client{Timeout: 4 * time.Second}
		res, err := client.Get("http://127.0.0.1:" + envOr("PORT", "8787") + "/health")
		if err != nil {
			os.Exit(1)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusOK {
			os.Exit(1)
		}
		return
	}
	if err := run(newQQClient()); err != nil {
		log.Fatal(err)
	}
}

func run(qq *qqClient) error {
	dbPath := envOr("DB_PATH", "./data/gateway.db")
	masterKey := envOr("MASTER_KEY", "")
	if masterKey == "" {
		return errors.New("MASTER_KEY is required")
	}
	access, err := loadAccessAuth(qq.api)
	if err != nil {
		return err
	}
	if access == nil && envOr("ADMIN_SECRET", "") == "" {
		return errors.New("ADMIN_SECRET is required unless Cloudflare Access is configured")
	}
	if _, err := loadMarkdownImageHost(); err != nil {
		return err
	}
	mediaDir := envOr("MEDIA_DIR", filepath.Join(filepath.Dir(dbPath), "media-cache"))
	store, err := newMediaStore(mediaDir, positiveEnv("MEDIA_MAX_BYTES", 50<<20),
		positiveEnv("MEDIA_MAX_TOTAL_BYTES", 512<<20), durationEnv("MEDIA_TTL_MS", 5*time.Minute))
	if err != nil {
		return err
	}
	defer store.close()
	repo, err := openRepository(dbPath, masterKey)
	if err != nil {
		return err
	}
	defer repo.db.Close()
	g := newGatewayService(repo, store, qq)
	g.admin.access = access
	g.alerts, err = newGatewayAlerts(qq.api, repo.db)
	if err != nil {
		return err
	}
	g.monitor.alerts = g.alerts
	sigCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithCancel(sigCtx)
	defer cancel()
	listener, err := net.Listen("tcp", net.JoinHostPort(envOr("HOST", "0.0.0.0"), envOr("PORT", "8787")))
	if err != nil {
		return err
	}
	defer listener.Close()
	if err := store.reclaimOrphans(); err != nil {
		return err
	}
	var maintenance sync.WaitGroup
	maintenance.Go(func() { store.prunePeriodically(ctx) })
	maintenance.Go(func() { repo.pruneState(ctx) })
	maintenance.Go(func() { g.monitor.run(ctx) })
	maintenance.Go(func() { g.runQQSockets(ctx) })
	maintenance.Go(func() { g.runWorkerHealth(ctx) })
	maintenance.Go(func() { g.runWorkerAlerts(ctx) })
	maintenance.Go(func() { g.alerts.run(ctx) })
	maintenance.Go(func() {
		tick := time.NewTicker(time.Minute)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-tick.C:
				g.replies.pruneNoticeState(now)
				retryCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
				_ = g.flushReplyStates(retryCtx)
				_ = g.flushDeliveryResults(retryCtx)
				cancel()
			}
		}
	})
	server := &http.Server{Handler: g.routes(), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 2 * time.Minute, IdleTimeout: time.Minute}
	log.Printf("Go bot gateway listening on %s", listener.Addr())
	err = g.serveUntilCanceled(ctx, server, listener)
	cancel()
	maintenance.Wait()
	flushCtx, flushCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer flushCancel()
	deliveryErr := errors.Join(g.flushReplyStates(flushCtx), g.flushDeliveryResults(flushCtx))
	g.monitor.flush(flushCtx)
	return errors.Join(err, deliveryErr)
}

func (g *gateway) serveUntilCanceled(ctx context.Context, server *http.Server, listener net.Listener) error {
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	var err error
	select {
	case err = <-done:
	case <-ctx.Done():
	}
	g.tasks.startDrain()
	close(g.stopNotices)
	deadline, cancel := context.WithTimeout(context.Background(), 6*time.Minute+30*time.Second)
	defer cancel()
	if shutdownErr := server.Shutdown(deadline); shutdownErr != nil {
		_ = server.Close()
		return shutdownErr
	}
	idle := make(chan struct{})
	go func() {
		g.tasks.workers.Wait()
		close(idle)
	}()
	select {
	case <-idle:
		return err
	case <-deadline.Done():
		return errors.New("gateway background tasks did not drain before shutdown")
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

func durationEnv(name string, fallback time.Duration) time.Duration {
	value := positiveEnv(name, fallback.Milliseconds())
	if value > int64((1<<63-1)/time.Millisecond) {
		return fallback
	}
	return time.Duration(value) * time.Millisecond
}
