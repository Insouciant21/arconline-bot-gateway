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
	var prepare qqResponse
	var failure *deliveryError
	stopPrepare := timeStage(ctx, "upload_prepare")
	enterSpan(ctx, "upload_prepare", map[string]any{"file.type": fileType, "media.bytes": source.size}, func(sctx context.Context, s *requestSpan) {
		prepare, failure = q.post(sctx, creds, base+"/upload_prepare", map[string]any{
			"file_type": fileType, "file_size": fmt.Sprint(source.size), "file_name": name,
			"md5": digests.md5, "sha1": digests.sha1, "md5_10m": digests.prefixMD5,
		}, true, qqTimeout)
		if s != nil {
			s.setAttributes(map[string]any{"qq.upload.part_count": len(prepare.Parts), "qq.upload.concurrency": prepare.UploadConf.Concurrency})
			if prepare.TraceID != "" {
				s.update(func(r *requestRecord) { r.PlatformTraceID = prepare.TraceID })
			}
		}
	})
	stopPrepare()
	if failure != nil {
		return "", 0, failure
	}
	parts, failure := planParts(prepare, source.size)
	if failure != nil {
		return "", 0, failure
	}
	conf := prepare.UploadConf
	delay := time.Duration(min(max(positiveQQInt(conf.Delay, 1), 1), 10)) * time.Second
	limit := time.Duration(min(positiveQQInt(conf.Timeout, 120), 240)) * time.Second
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()

	partCtx, stopParts := context.WithCancel(ctx)
	defer stopParts()
	concurrency := min(int64(len(parts)), 4, positiveQQInt(conf.Concurrency, 1))
	timingSpan(ctx).update(func(r *requestRecord) {
		r.UploadParts = len(parts)
		r.UploadConcurrency = int(concurrency)
	})
	// Official qqbot-agent-sdk model: concurrency limits whole "PUT + part_finish" slots; each part
	// is confirmed via upload_part_finish before its worker picks up the next part.
	var (
		wg        sync.WaitGroup
		failOnce  sync.Once
		nextIndex atomic.Int64
		partError *deliveryError
	)
	stopPartsUpload := timeStage(ctx, "upload_parts")
	for range concurrency {
		wg.Go(func() {
			for partCtx.Err() == nil {
				i := nextIndex.Add(1) - 1
				if i >= int64(len(parts)) {
					return
				}
				err := q.uploadPart(partCtx, creds, base, prepare.UploadID, source, parts[i], delay)
				if err != nil {
					failOnce.Do(func() {
						partError = err
						stopParts()
					})
					return
				}
			}
		})
	}
	wg.Wait()
	stopPartsUpload()
	if partError != nil {
		return "", 0, partError
	}
	stopMerge := timeStage(ctx, "upload_merge")
	defer stopMerge()
	var fileInfo string
	var lastMergeTTL int64
	enterSpan(ctx, "upload_merge", map[string]any{"file.type": fileType}, func(sctx context.Context, s *requestSpan) {
		failure = retryUpload(sctx, delay, func() *deliveryError {
			merged, mergeFailure := q.post(sctx, creds, base+"/files", map[string]any{
				"file_type": fileType, "file_name": name, "upload_id": prepare.UploadID, "srv_send_msg": false,
			}, true, time.Minute)
			if mergeFailure == nil && merged.FileInfo == "" {
				return &deliveryError{message: "QQ file upload did not return file_info", retryable: true, traceID: merged.TraceID, upstreamStatus: merged.HTTPStatus}
			}
			fileInfo = merged.FileInfo
			lastMergeTTL = merged.TTLSeconds()
			return mergeFailure
		})
	})
	if failure != nil {
		return "", 0, failure
	}
	return fileInfo, lastMergeTTL, nil
}

func (q *qqClient) uploadPart(ctx context.Context, creds qqCredentials, base, uploadID string, source fileSource, part uploadPart, delay time.Duration) (failure *deliveryError) {
	partAttrs := map[string]any{"qq.part.index": part.index, "qq.part.bytes": part.size}
	enterSpan(ctx, fmt.Sprintf("part %d", part.index), partAttrs, func(partSpanCtx context.Context, s *requestSpan) {
		failure = q.uploadPartSteps(partSpanCtx, creds, base, uploadID, source, part, delay)
	})
	return failure
}

func (q *qqClient) uploadPartSteps(ctx context.Context, creds qqCredentials, base, uploadID string, source fileSource, part uploadPart, delay time.Duration) *deliveryError {
	var digest string
	failure := retryUpload(ctx, delay, func() *deliveryError {
		stopCOS := timeStage(ctx, "cos_put")
		var failure *deliveryError
		enterSpan(ctx, "cos_put", map[string]any{"qq.part.index": part.index, "qq.part.bytes": part.size}, func(sctx context.Context, s *requestSpan) {
			digest, failure = q.putCOS(sctx, source, part)
		})
		stopCOS()
		return failure
	})
	if failure != nil {
		return failure
	}
	// upload_part_finish drives server-side BDH ingestion: 40093001 retries until retry_timeout.
	enterSpan(ctx, "upload_part_finish", map[string]any{"qq.part.index": part.index, "qq.part.bytes": part.size}, func(sctx context.Context, s *requestSpan) {
		failure = retryPartFinish(sctx, delay, func() *deliveryError {
			stopFinish := timeStage(ctx, "upload_part_finish")
			_, failure := q.post(sctx, creds, base+"/upload_part_finish", map[string]any{
				"upload_id": uploadID, "part_index": part.index, "block_size": fmt.Sprint(part.size), "md5": digest,
			}, true, qqTimeout)
			stopFinish()
			return failure
		})
	})
	return failure
}

const qqPartFinishRetryableCode = 40093001

func retryPartFinish(ctx context.Context, delay time.Duration, step func() *deliveryError) *deliveryError {
	otherAttempts := 0
	first := true
	var last *deliveryError
	for ctx.Err() == nil {
		if !first {
			timingSpan(ctx).update(func(r *requestRecord) { r.Retries++ })
			wait := delay
			if last != nil && last.platformCode != qqPartFinishRetryableCode {
				wait = delay * time.Duration(otherAttempts)
			}
			if last != nil {
				wait = max(wait, time.Duration(min(last.retryAfter, 240))*time.Second)
			}
			timer := time.NewTimer(wait)
			started := time.Now()
			select {
			case <-timer.C:
				addTiming(ctx, "retry_wait", time.Since(started))
			case <-ctx.Done():
				timer.Stop()
				addTiming(ctx, "retry_wait", time.Since(started))
				return last
			}
		}
		first = false
		last = step()
		if last == nil {
			return nil
		}
		if last.platformCode == qqPartFinishRetryableCode {
			// BDH part ingestion pending/transient: retry at QQ's interval until retry_timeout (ctx deadline).
			continue
		}
		otherAttempts++
		if !last.retryable || otherAttempts >= 4 {
			return last
		}
	}
	if last != nil {
		return last
	}
	return rejected("QQ upload deadline exceeded", true)
}

func retryUpload(ctx context.Context, delay time.Duration, step func() *deliveryError) *deliveryError {
	failure := rejected("QQ upload deadline exceeded", true)
	for attempt := range 4 {
		if ctx.Err() != nil {
			return failure
		}
		if attempt > 0 {
			timingSpan(ctx).update(func(r *requestRecord) { r.Retries++ })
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
