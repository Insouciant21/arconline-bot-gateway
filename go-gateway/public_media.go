package main

import (
	"io"
	"net/http"
	"strconv"
	"time"
)

func (g *gateway) mediaURL(mediaID string) string {
	token := signToken(g.signingKey, "media", mediaToken{
		MediaID: mediaID, ExpiresAt: time.Now().Add(g.media.ttl).UnixMilli(),
	})
	return g.publicBase + "/media/" + token
}

func (g *gateway) serveMedia(w http.ResponseWriter, r *http.Request) {
	var p mediaToken
	if !verifyToken(g.signingKey, "media", r.PathValue("token"), &p) ||
		!signedMediaID.MatchString(p.MediaID) || p.ExpiresAt <= time.Now().UnixMilli() {
		tagCode(r.Context(), "MEDIA_TOKEN_INVALID", "")
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Invalid or expired media token"})
		return
	}
	source, err := g.media.openMedia("", p.MediaID, true)
	if err != nil {
		tagCode(r.Context(), "MEDIA_NOT_FOUND", "")
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Media expired or not found"})
		return
	}
	defer source.close()
	contextSpan(r.Context()).update(func(record *requestRecord) {
		record.MediaType, record.MediaBytes, record.WorkerID = source.contentType, source.size, source.workerID
	})
	w.Header().Set("Content-Type", source.contentType)
	w.Header().Set("Content-Length", strconv.FormatInt(source.size, 10))
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = io.CopyN(w, source.file, source.size)
	}
}
