package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strings"
	"time"
)

var imageUploadPath = regexp.MustCompile(`^/api/v1/uploads/[^/]+$`)

type markdownImageHost struct {
	origin, token string
}

func loadMarkdownImageHost() (markdownImageHost, error) {
	token := envOr("MARKDOWN_IMAGE_HOST_TOKEN", "")
	if token == "" {
		return markdownImageHost{}, nil
	}
	origin, err := url.Parse(envOr("MARKDOWN_IMAGE_HOST_URL", "https://media.moeblue.top"))
	if err != nil || origin.Scheme != "https" || origin.Hostname() == "" || origin.User != nil ||
		!oneOf(origin.Path, "", "/") || origin.RawQuery != "" || origin.Fragment != "" || origin.ForceQuery {
		return markdownImageHost{}, errors.New("MARKDOWN_IMAGE_HOST_URL must be an HTTPS origin")
	}
	return markdownImageHost{origin: "https://" + origin.Host, token: token}, nil
}

func imageFormat(mime string, header []byte) (extension string, signature bool) {
	switch mime {
	case "image/png":
		return ".png", bytes.HasPrefix(header, []byte{0x89, 'P', 'N', 'G', 0xd, 0xa, 0x1a, 0xa})
	case "image/jpeg":
		return ".jpg", bytes.HasPrefix(header, []byte{0xff, 0xd8, 0xff})
	case "image/gif":
		return ".gif", bytes.HasPrefix(header, []byte("GIF87a")) || bytes.HasPrefix(header, []byte("GIF89a"))
	case "image/webp":
		return ".webp", len(header) >= 12 && string(header[:4]) == "RIFF" && string(header[8:12]) == "WEBP"
	default:
		return "", false
	}
}

func (g *gateway) uploadMarkdownImage(ctx context.Context, worker workerIdentity, cred qqCredentials, action wireObject) apiResponse {
	external := action.text("destination") == "imageHost"
	if external && g.imageHost.token == "" {
		return rejected("The Markdown image host is not configured", false).response("qq")
	}
	source, err := g.media.open(worker.id, action.text("mediaId"))
	if err != nil {
		return actionFailed("Image not found or expired")
	}
	defer source.close()
	var header [12]byte
	n, err := source.file.ReadAt(header[:], 0)
	ext, valid := imageFormat(source.contentType, header[:n])
	if ext == "" {
		return errorResult(415, "UNSUPPORTED_MEDIA_TYPE", "Unsupported media type: "+source.contentType)
	}
	limit := int64(10 << 20)
	if external {
		limit = 50 << 20
	}
	if source.size > limit {
		return errorResult(413, "MEDIA_TOO_LARGE", fmt.Sprintf("Image exceeds %d MiB", limit>>20))
	}
	if !valid || err != nil && err != io.EOF {
		return actionFailed("Image bytes do not match the declared Content-Type")
	}
	name := path.Base(strings.ReplaceAll(source.name, "\\", "/"))
	if source.name == "" {
		name = "image"
	}
	actual := path.Ext(name)
	if !strings.EqualFold(ext, actual) && !(ext == ".jpg" && strings.EqualFold(actual, ".jpeg")) {
		name = strings.TrimSuffix(name, actual)
		if name == "" {
			name = "image"
		}
		name += ext
	}
	if external {
		return g.uploadHostImage(ctx, source, name)
	}
	return g.uploadQQImage(ctx, cred, source, name)
}

func (g *gateway) uploadQQImage(ctx context.Context, cred qqCredentials, source fileSource, name string) apiResponse {
	hash := newQQFileHasher()
	if _, err := io.Copy(hash, io.NewSectionReader(source.file, 0, source.size)); err != nil {
		return actionFailed("Image could not be read")
	}
	digest := hash.sum()
	prepared, failure := g.qq.post(ctx, cred, "/v2/media-images/prepare",
		map[string]any{"file_name": name, "file_size": source.size, "content_type": source.contentType,
			"md5": digest.md5, "sha1": digest.sha1}, false, qqTimeout)
	if failure != nil {
		return failure.response("qq")
	}
	var raw struct {
		URL string `json:"presigned_url"`
	}
	_ = json.Unmarshal(prepared.Raw, &raw)
	u, err := url.Parse(raw.URL)
	if prepared.UploadID == "" || err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" || !strings.HasSuffix(strings.ToLower(u.Hostname()), ".myqcloud.com") {
		return actionFailed("QQ returned an invalid image upload session")
	}
	deadline, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(deadline, http.MethodPut, u.String(), io.NewSectionReader(source.file, 0, source.size))
	if err != nil {
		return actionFailed("QQ image upload failed")
	}
	req.Header.Set("Content-Type", source.contentType)
	req.ContentLength = source.size
	resp, err := g.qq.api.Do(req)
	if err != nil {
		return actionFailed("QQ image upload failed")
	}
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return actionFailed(fmt.Sprintf("QQ image upload failed (HTTP %d)", resp.StatusCode))
	}
	if !strings.EqualFold(strings.Trim(resp.Header.Get("ETag"), "\""), digest.md5) {
		return actionFailed("QQ image upload returned an invalid ETag")
	}
	result, failure := g.qq.post(ctx, cred, "/v2/media-images/complete",
		map[string]any{"upload_id": prepared.UploadID, "md5": digest.md5}, false, qqTimeout)
	if failure != nil {
		return failure.response("qq")
	}
	return actionResult(result.Raw)
}

type imageHostAsset struct {
	ID        string `json:"id"`
	PublicURL string `json:"publicUrl"`
}

func imageHostResult(asset imageHostAsset) apiResponse {
	u := normalizedHTTPS(asset.PublicURL)
	if u == "" || asset.ID == "" {
		return actionFailed("Image host did not return a public image URL")
	}
	return actionResult(map[string]string{"assetId": asset.ID, "publicUrl": u})
}

func (g *gateway) uploadHostImage(ctx context.Context, source fileSource, name string) apiResponse {
	hash := sha256.New()
	if _, err := io.Copy(hash, io.NewSectionReader(source.file, 0, source.size)); err != nil {
		return actionFailed("Image could not be read")
	}
	body, _ := json.Marshal(map[string]any{"filename": name, "mimeType": source.contentType, "sizeBytes": source.size,
		"sha256": hex.EncodeToString(hash.Sum(nil))})
	var session struct {
		Data struct {
			Status      string         `json:"status"`
			Asset       imageHostAsset `json:"asset"`
			UploadURL   string         `json:"uploadUrl"`
			UploadToken string         `json:"uploadToken"`
		} `json:"data"`
	}
	host := g.imageHost
	if err := g.imageHostRequest(ctx, http.MethodPost, host.origin+"/api/v1/uploads", host.token, "application/json",
		bytes.NewReader(body), int64(len(body)), &session); err != nil {
		return actionFailed(err.Error())
	}
	if session.Data.Status == "COMPLETED" {
		return imageHostResult(session.Data.Asset)
	}
	u, err := url.Parse(session.Data.UploadURL)
	if err != nil || u.User != nil || u.Scheme+"://"+u.Host != host.origin || !imageUploadPath.MatchString(u.EscapedPath()) || session.Data.UploadToken == "" {
		return actionFailed("Image host returned an invalid upload session")
	}
	var uploaded struct {
		Data imageHostAsset `json:"data"`
	}
	if err := g.imageHostRequest(ctx, http.MethodPut, u.String(), session.Data.UploadToken, source.contentType,
		io.NewSectionReader(source.file, 0, source.size), source.size, &uploaded); err != nil {
		return actionFailed(err.Error())
	}
	return imageHostResult(uploaded.Data)
}

func (g *gateway) imageHostRequest(ctx context.Context, method, endpoint, token, mime string, body io.Reader, size int64, result any) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return errors.New("Image host request failed")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", mime)
	req.ContentLength = size
	resp, err := g.qq.api.Do(req)
	if err != nil {
		return errors.New("Image host request failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("Image host request failed (HTTP %d)", resp.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(result); err != nil {
		return errors.New("Image host returned an invalid response")
	}
	return nil
}
