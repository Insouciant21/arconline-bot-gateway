package main

import (
	"cmp"
	"context"
	"crypto/md5"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"hash"
	"io"
	"net/http"
	"net/url"
	"slices"
	"sync"
	"sync/atomic"
	"time"
)

const qqHashPrefixBytes = 10_002_432

type qqPart struct {
	Index     *int            `json:"index"`
	URL       string          `json:"presigned_url"`
	BlockSize json.RawMessage `json:"block_size"`
}

type uploadPart struct {
	index        int
	url          string
	offset, size int64
}

func planParts(prepare qqResponse, size int64) ([]uploadPart, *deliveryError) {
	if prepare.UploadID == "" || len(prepare.Parts) == 0 {
		return nil, rejected("QQ upload_prepare response is missing its upload ID or parts", true)
	}
	for _, part := range prepare.Parts {
		if part.Index == nil {
			return nil, rejected("QQ upload manifest has a missing part index", false)
		}
	}
	slices.SortFunc(prepare.Parts, func(a, b qqPart) int { return cmp.Compare(*a.Index, *b.Index) })
	base := *prepare.Parts[0].Index
	if base != 0 && base != 1 {
		return nil, rejected("QQ upload manifest must start at index 0 or 1", false)
	}

	blockSize := positiveQQInt(prepare.BlockSize, 5<<20)
	parts := make([]uploadPart, 0, len(prepare.Parts))
	var offset int64
	for i, part := range prepare.Parts {
		if *part.Index != base+i || offset >= size {
			return nil, rejected("QQ upload manifest contains invalid part indices or sizes", false)
		}
		u, err := url.Parse(part.URL)
		if err != nil || u.Scheme != "https" || !publicURL(u) {
			return nil, rejected("QQ upload manifest contains an invalid COS URL", false)
		}
		length := min(size-offset, positiveQQInt(part.BlockSize, blockSize))
		parts = append(parts, uploadPart{index: *part.Index, url: part.URL, offset: offset, size: length})
		offset += length
	}
	if offset != size {
		return nil, rejected("QQ upload manifest does not cover the full file", false)
	}
	return parts, nil
}

type fileDigests struct {
	md5, sha1, prefixMD5 string
}

type qqFileHasher struct {
	md5, sha1, prefixMD5 hash.Hash
	prefixRemaining      int
}

func newQQFileHasher() *qqFileHasher {
	// These are checksums required by QQ's file protocol.
	return &qqFileHasher{md5.New(), sha1.New(), md5.New(), qqHashPrefixBytes}
}

func (h *qqFileHasher) Write(data []byte) (int, error) {
	_, _ = h.md5.Write(data)
	_, _ = h.sha1.Write(data)
	if h.prefixRemaining > 0 {
		prefix := min(len(data), h.prefixRemaining)
		_, _ = h.prefixMD5.Write(data[:prefix])
		h.prefixRemaining -= prefix
	}
	return len(data), nil
}

func (h *qqFileHasher) sum() fileDigests {
	return fileDigests{
		md5: hex.EncodeToString(h.md5.Sum(nil)), sha1: hex.EncodeToString(h.sha1.Sum(nil)),
		prefixMD5: hex.EncodeToString(h.prefixMD5.Sum(nil)),
	}
}

func (q *qqClient) upload(ctx context.Context, creds qqCredentials, base, name string, source fileSource, fileType int) (string, *deliveryError) {
	info, _, failure := q.uploadWithTTL(ctx, creds, base, name, source, fileType)
	return info, failure
}

func (q *qqClient) uploadWithTTL(ctx context.Context, creds qqCredentials, base, name string, source fileSource, fileType int) (string, int64, *deliveryError) {
	if source.size <= 0 || source.size > 200<<20 {
		return "", 0, rejected("QQ requires a nonempty file of at most 200 MiB", false)
	}
	digests := source.digests
	stopHash := timeStage(ctx, "hash_media")
	if digests.md5 == "" {
		hashes := newQQFileHasher()
		n, err := io.Copy(hashes, io.NewSectionReader(source.file, 0, source.size))
		if err != nil || n != source.size {
			return "", 0, rejected("Could not read complete media file", true)
		}
		digests = hashes.sum()
	}
	stopHash()
	stopPrepare := timeStage(ctx, "upload_prepare")
	prepare, failure := q.post(ctx, creds, base+"/upload_prepare", map[string]any{
		"file_type": fileType, "file_size": fmt.Sprint(source.size), "file_name": name,
		"md5": digests.md5, "sha1": digests.sha1, "md5_10m": digests.prefixMD5,
	}, true, qqTimeout)
	stopPrepare()
	if failure != nil {
		return "", 0, failure
	}
	parts, failure := planParts(prepare, source.size)
	if failure != nil {
		return "", 0, failure
	}
	conf := prepare.UploadConf
	delay := time.Duration(min(positiveQQInt(conf.Delay, 1), 6)) * 500 * time.Millisecond
	limit := time.Duration(min(positiveQQInt(conf.Timeout, 120), 240)) * time.Second
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()

	partCtx, stopParts := context.WithCancel(ctx)
	defer stopParts()
	concurrency := min(int64(len(parts)), 4, positiveQQInt(conf.Concurrency, 1))
	// upload_part_finish is only a completion report per part (10 QPS limit, no ordering requirement).
	// Run it in its own bounded pool so slow QQ-side confirmation latency overlaps later COS PUTs,
	// while actual COS transfers still respect the server-provided concurrency.
	finishWorkers := int(min(int64(len(parts)), 4))
	contextSpan(ctx).update(func(r *requestRecord) {
		r.UploadParts = len(parts)
		r.UploadConcurrency = int(concurrency)
	})
	// Stage timings accumulate per-part elapsed work, so overlapped sums can exceed wall-clock upload_parts.
	var (
		putWG     sync.WaitGroup
		finishWG  sync.WaitGroup
		failOnce  sync.Once
		nextIndex atomic.Int64
		partError *deliveryError
		finished  atomic.Int64
	)
	finishJobs := make(chan finishedQQPart)
	limiter := newQQRateLimiter(4, 125*time.Millisecond) // burst 4, sustained 8/s below QQ's 10 QPS limit
	failPart := func(failure *deliveryError) {
		failOnce.Do(func() {
			partError = failure
			stopParts()
		})
	}
	for range finishWorkers {
		finishWG.Go(func() {
			for job := range finishJobs {
				if partCtx.Err() != nil {
					return
				}
				if failure := q.finishUploadPart(partCtx, limiter, creds, base, prepare.UploadID, job, delay); failure != nil {
					failPart(failure)
					return
				}
				finished.Add(1)
			}
		})
	}
	stopPartsUpload := timeStage(ctx, "upload_parts")
	for range concurrency {
		putWG.Go(func() {
			for partCtx.Err() == nil {
				i := nextIndex.Add(1) - 1
				if i >= int64(len(parts)) {
					return
				}
				part := parts[i]
				var digest string
				failure := retryUpload(partCtx, delay, func() *deliveryError {
					stopCOS := timeStage(partCtx, "cos_put")
					var failure *deliveryError
					digest, failure = q.putCOS(partCtx, source, part)
					stopCOS()
					return failure
				})
				if failure != nil {
					failPart(failure)
					return
				}
				select {
				case finishJobs <- finishedQQPart{index: part.index, size: part.size, md5: digest}:
				case <-partCtx.Done():
					return
				}
			}
		})
	}
	putWG.Wait()
	close(finishJobs)
	finishWG.Wait()
	stopPartsUpload()
	if partError != nil {
		return "", 0, partError
	}
	if ctx.Err() != nil || finished.Load() != int64(len(parts)) {
		return "", 0, rejected("QQ chunked upload did not confirm every part before merge", true)
	}
	stopMerge := timeStage(ctx, "upload_merge")
	defer stopMerge()
	var fileInfo string
	var lastMergeTTL int64
	failure = retryUpload(ctx, delay, func() *deliveryError {
		merged, failure := q.post(ctx, creds, base+"/files", map[string]any{
			"file_type": fileType, "file_name": name, "upload_id": prepare.UploadID, "srv_send_msg": false,
		}, true, time.Minute)
		if failure == nil && merged.FileInfo == "" {
			return &deliveryError{message: "QQ file upload did not return file_info", retryable: true, traceID: merged.TraceID, upstreamStatus: merged.HTTPStatus}
		}
		fileInfo = merged.FileInfo
		lastMergeTTL = merged.TTLSeconds()
		return failure
	})
	if failure != nil {
		return "", 0, failure
	}
	return fileInfo, lastMergeTTL, nil
}

type finishedQQPart struct {
	index int
	size  int64
	md5   string
}

// qqRateLimiter spaces request starts at the configured interval after an initial burst of 1, without new dependencies.
type qqRateLimiter struct {
	mu       sync.Mutex
	next     time.Time
	interval time.Duration
}

func newQQRateLimiter(burst int, interval time.Duration) *qqRateLimiter {
	return &qqRateLimiter{next: time.Now().Add(-time.Duration(burst-1) * interval), interval: interval}
}

func (l *qqRateLimiter) wait(ctx context.Context) error {
	l.mu.Lock()
	now := time.Now()
	at := l.next
	if at.Before(now) {
		at = now
	}
	l.next = at.Add(l.interval)
	l.mu.Unlock()
	if d := time.Until(at); d > 0 {
		timer := time.NewTimer(d)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return ctx.Err()
}

func (q *qqClient) finishUploadPart(ctx context.Context, limiter *qqRateLimiter, creds qqCredentials, base, uploadID string, part finishedQQPart, delay time.Duration) *deliveryError {
	return retryUpload(ctx, delay, func() *deliveryError {
		stopFinish := timeStage(ctx, "upload_part_finish")
		failure := rejected("QQ part finish cancelled", true)
		if err := limiter.wait(ctx); err == nil {
			_, failure = q.post(ctx, creds, base+"/upload_part_finish", map[string]any{
				"upload_id": uploadID, "part_index": part.index, "block_size": fmt.Sprint(part.size), "md5": part.md5,
			}, true, qqTimeout)
		}
		stopFinish()
		return failure
	})
}

func retryUpload(ctx context.Context, delay time.Duration, step func() *deliveryError) *deliveryError {
	failure := rejected("QQ upload deadline exceeded", true)
	for attempt := range 4 {
		if ctx.Err() != nil {
			return failure
		}
		if attempt > 0 {
			contextSpan(ctx).update(func(r *requestRecord) { r.Retries++ })
			wait := delay * time.Duration(attempt)
			wait = max(wait, time.Duration(min(failure.retryAfter, 240))*time.Second)
			timer := time.NewTimer(wait)
			started := time.Now()
			select {
			case <-timer.C:
				addTiming(ctx, "retry_wait", time.Since(started))
			case <-ctx.Done():
				timer.Stop()
				addTiming(ctx, "retry_wait", time.Since(started))
				return failure
			}
		}
		failure = step()
		if failure == nil || !failure.retryable {
			return failure
		}
	}
	return failure
}

// The transport can finish reading the request after Do returns an early response.
// Serialize Close and Read so the digest only covers bytes from this attempt.
type cosBody struct {
	mu     sync.Mutex
	reader *io.SectionReader
	digest hash.Hash
	read   int64
	closed bool
}

func (b *cosBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return 0, io.EOF
	}
	n, err := b.reader.Read(p)
	b.digest.Write(p[:n])
	b.read += int64(n)
	return n, err
}

func (b *cosBody) Close() error {
	b.mu.Lock()
	b.closed = true
	b.mu.Unlock()
	return nil
}

func (q *qqClient) putCOS(ctx context.Context, source fileSource, part uploadPart) (string, *deliveryError) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	body := &cosBody{reader: io.NewSectionReader(source.file, part.offset, part.size), digest: md5.New()}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, part.url, body)
	if err != nil {
		return "", rejected("Invalid COS upload request", false)
	}
	req.ContentLength = part.size
	res, err := q.api.Do(req)
	_ = body.Close()
	if err != nil {
		return "", rejected("COS part upload failed or timed out", true)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
	_ = res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return "", &deliveryError{message: fmt.Sprintf("COS part upload failed (HTTP %d)", res.StatusCode), retryable: true, upstreamStatus: res.StatusCode}
	}
	if body.read != part.size {
		return "", rejected("COS responded before the full part was read", true)
	}
	return hex.EncodeToString(body.digest.Sum(nil)), nil
}
