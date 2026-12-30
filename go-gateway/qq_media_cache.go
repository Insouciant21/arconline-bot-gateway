package main

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"io"
	"strconv"
	"sync"
	"time"
)

const (
	qqFileInfoExpiredCode = 304080 // QQ rejects an expired file_info handle (distinct from quota 40093002).
	qqFileInfoLongTTL     = 7 * 24 * time.Hour
	qqFileInfoMaxCached   = 7 * 24 * time.Hour
)

type qqMediaCacheKey struct {
	appID    string
	scene    string // c2c and group upload endpoints are not interchangeable on QQ
	fileType int
	md5      string
	size     int64
}

func (k qqMediaCacheKey) string() string {
	return k.appID + ":" + k.scene + ":" + strconv.Itoa(k.fileType) + ":" + k.md5 + ":" + strconv.FormatInt(k.size, 10)
}

func mediaMD5(source fileSource) (string, error) {
	hasher := md5.New()
	n, err := io.Copy(hasher, io.NewSectionReader(source.file, 0, source.size))
	if err != nil || n != source.size {
		return "", errMediaTooLarge
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

// fileInfoTTL applies a safety margin to QQ's ttl (seconds; 0 means long-lived) so handles are refreshed before expiry.
func fileInfoTTL(ttlSeconds int64) time.Duration {
	if ttlSeconds <= 0 {
		return qqFileInfoLongTTL
	}
	ttl := time.Duration(ttlSeconds) * time.Second
	margin := min(ttl/10, 5*time.Minute)
	if margin < time.Second {
		margin = min(ttl/4, time.Second)
	}
	return min(ttl-margin, qqFileInfoMaxCached)
}

func (g *gateway) cachedQQFileInfo(key qqMediaCacheKey) (string, bool) {
	if g.repo == nil || g.repo.db == nil {
		return "", false
	}
	var info string
	err := g.repo.db.QueryRow("SELECT file_info FROM qq_media_files WHERE cache_key = ? AND expires_at > ?",
		key.string(), time.Now().UnixMilli()).Scan(&info)
	return info, err == nil && info != ""
}

func (g *gateway) storeQQFileInfo(key qqMediaCacheKey, info string, ttlSeconds int64) {
	if g.repo == nil || g.repo.db == nil || info == "" {
		return
	}
	ttl := fileInfoTTL(ttlSeconds)
	if ttl < 15*time.Second {
		return
	}
	now := time.Now()
	_, _ = g.repo.db.Exec(`INSERT INTO qq_media_files (cache_key, file_info, expires_at, created_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(cache_key) DO UPDATE SET file_info = excluded.file_info, expires_at = excluded.expires_at`,
		key.string(), info, now.Add(ttl).UnixMilli(), now.UnixMilli())
}

func (g *gateway) evictQQFileInfo(key qqMediaCacheKey) {
	if g.repo == nil || g.repo.db == nil {
		return
	}
	_, _ = g.repo.db.Exec("DELETE FROM qq_media_files WHERE cache_key = ?", key.string())
}

// mediaInFlight deduplicates concurrent uploads for the same content+scene so lock-external
// preuploads and in-lock sends share one QQ upload instead of uploading twice.
type mediaUploadResult struct {
	handle    qqFileHandle
	fromCache bool
	failure   apiResponse
}

type mediaInFlightEntry struct {
	done   chan struct{}
	result mediaUploadResult
}

type mediaInFlight struct {
	mu      sync.Mutex
	pending map[string]*mediaInFlightEntry
}

func (m *mediaInFlight) getOrUpload(ctx context.Context, key string, upload func() mediaUploadResult) mediaUploadResult {
	// At most one shared wait (plus our own upload attempt if the shared attempt failed with a transient error).
	for attempt := 0; attempt < 2; attempt++ {
		m.mu.Lock()
		if m.pending == nil {
			m.pending = make(map[string]*mediaInFlightEntry)
		}
		if entry, ok := m.pending[key]; ok {
			m.mu.Unlock()
			select {
			case <-entry.done:
				res := entry.result
				if attempt == 0 && res.failure.status != 0 && (res.failure.retryable || res.failure.unknown) && ctx.Err() == nil {
					continue // Leader failed transiently; try uploading ourselves once.
				}
				if res.handle.info != "" {
					res.fromCache = true
				}
				return res
			case <-ctx.Done():
				return mediaUploadResult{failure: rejected("Media upload did not finish before its deadline", true).response("qq")}
			}
		}
		entry := &mediaInFlightEntry{done: make(chan struct{})}
		m.pending[key] = entry
		m.mu.Unlock()

		res := upload()

		m.mu.Lock()
		entry.result = res
		delete(m.pending, key)
		close(entry.done)
		m.mu.Unlock()
		return res
	}
	// Fallback direct upload if loop exits unexpectedly.
	res := upload()
	return res
}
