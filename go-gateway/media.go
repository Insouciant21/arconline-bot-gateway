package main

import (
	"container/list"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

var (
	errMediaTooLarge = errors.New("media exceeds the byte limit")
	errEmptyMedia    = errors.New("empty media body")
	errMissingMedia  = errors.New("media not found or expired")
	mimePattern      = regexp.MustCompile(`^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$`)
	unsafeFileName   = regexp.MustCompile(`[^a-zA-Z0-9._-]`)
	legacyMediaFile  = regexp.MustCompile(`^med_[a-f0-9]{32}$`)
	staleMediaDir    = regexp.MustCompile(`^gateway-go-media-[0-9]{1,10}$`)
)

type mediaEntry struct {
	id, workerID, contentType, name string
	size                            int64
	expiresAt                       time.Time
}

type fileSource struct {
	file                              *os.File
	size                              int64
	name, contentType, path, workerID string
	digests                           fileDigests
}

func (s fileSource) close() {
	_ = s.file.Close()
	if s.path != "" {
		_ = os.Remove(s.path)
	}
}

type mediaStore struct {
	dir      string
	maxBytes int64
	maxTotal int64
	ttl      time.Duration
	mu       sync.Mutex
	entries  map[string]*list.Element
	order    list.List
	total    int64
}

func newMediaStore(parent string, maxBytes, maxTotal int64, ttl time.Duration) (*mediaStore, error) {
	if err := os.MkdirAll(parent, 0700); err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp(parent, "gateway-go-media-")
	if err != nil {
		return nil, err
	}
	return &mediaStore{dir: dir, maxBytes: min(maxBytes, maxTotal), maxTotal: maxTotal, ttl: ttl, entries: make(map[string]*list.Element)}, nil
}

func (s *mediaStore) close() { _ = os.RemoveAll(s.dir) }

func (s *mediaStore) reclaimOrphans() error {
	parent := filepath.Dir(s.dir)
	current := filepath.Base(s.dir)
	entries, err := os.ReadDir(parent)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		path := filepath.Join(parent, name)
		switch {
		case name != current && entry.IsDir() && staleMediaDir.MatchString(name):
			err = os.RemoveAll(path)
		case entry.Type().IsRegular() && legacyMediaFile.MatchString(name):
			err = os.Remove(path)
		default:
			continue
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

func mediaContentType(raw string) (string, bool) {
	value, _, _ := strings.Cut(strings.ToLower(raw), ";")
	value = strings.TrimSpace(value)
	if !mimePattern.MatchString(value) {
		return value, false
	}
	major, minor, _ := strings.Cut(value, "/")
	if (major == "image" || major == "video" || major == "audio") && minor != "svg+xml" {
		return value, true
	}
	return value, slices.Contains([]string{
		"application/pdf", "text/plain", "application/json", "application/octet-stream", "application/zip",
		"application/x-zip-compressed", "application/gzip", "application/x-tar", "application/x-7z-compressed",
		"application/x-rar-compressed", "application/vnd.rar", "application/msword", "application/vnd.ms-excel",
		"application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	}, value)
}

func pipeMedia(dst *os.File, src io.Reader, maxBytes int64) (int64, error) {
	n, err := io.Copy(dst, io.LimitReader(src, maxBytes+1))
	if n > maxBytes {
		return 0, errMediaTooLarge
	}
	if err == nil && n == 0 {
		return 0, errEmptyMedia
	}
	return n, err
}

func (s *mediaStore) put(workerID, contentType, name string, body io.Reader) (mediaEntry, error) {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return mediaEntry{}, err
	}
	id := "med_" + hex.EncodeToString(random[:])
	path := filepath.Join(s.dir, id)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return mediaEntry{}, err
	}
	size, err := pipeMedia(file, body, s.maxBytes)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(path)
		return mediaEntry{}, err
	}
	name = unsafeFileName.ReplaceAllString(strings.TrimSpace(name), "_")
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	s.prune(now)
	for s.total > s.maxTotal-size {
		s.remove(s.order.Front())
	}
	entry := mediaEntry{id: id, workerID: workerID, contentType: contentType, name: name[:min(100, len(name))], size: size, expiresAt: now.Add(s.ttl)}
	s.entries[id] = s.order.PushBack(entry)
	s.total += size
	return entry, nil
}

func (s *mediaStore) open(workerID, id string) (fileSource, error) {
	return s.openMedia(workerID, id, false)
}

func (s *mediaStore) openMedia(workerID, id string, public bool) (fileSource, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.prune(time.Now())
	element := s.entries[id]
	if element == nil || (!public && element.Value.(mediaEntry).workerID != workerID) {
		return fileSource{}, errMissingMedia
	}
	entry := element.Value.(mediaEntry)
	file, err := os.Open(filepath.Join(s.dir, id))
	if errors.Is(err, os.ErrNotExist) {
		s.remove(element)
		return fileSource{}, errMissingMedia
	}
	return fileSource{file: file, size: entry.size, name: entry.name, contentType: entry.contentType, workerID: entry.workerID}, err
}

func (s *mediaStore) remove(element *list.Element) {
	entry := s.order.Remove(element).(mediaEntry)
	delete(s.entries, entry.id)
	s.total -= entry.size
	_ = os.Remove(filepath.Join(s.dir, entry.id))
}

func (s *mediaStore) prune(now time.Time) {
	for e := s.order.Front(); e != nil && !e.Value.(mediaEntry).expiresAt.After(now); e = s.order.Front() {
		s.remove(e)
	}
}

func (s *mediaStore) prunePeriodically(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			s.mu.Lock()
			s.prune(now)
			s.mu.Unlock()
		}
	}
}
