package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path"
	"strings"
	"time"
)

const maxExternalMedia = 100 << 20

var (
	errPublicMediaURL = errors.New("media URL must point to a public HTTP(S) host without credentials")
	errMediaRedirect  = errors.New("too many media URL redirects")
	reservedNetworks  = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("192.0.0.0/24"),
		netip.MustParsePrefix("198.18.0.0/15"),
		netip.MustParsePrefix("240.0.0.0/4"),
		netip.MustParsePrefix("2001::/32"),
		netip.MustParsePrefix("2002::/16"),
	}
	globalIPv6 = netip.MustParsePrefix("2000::/3")
)

func publicAddress(addr netip.Addr) bool {
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.Zone() != "" || (addr.Is6() && !globalIPv6.Contains(addr)) {
		return false
	}
	for _, prefix := range reservedNetworks {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

func publicURL(u *url.URL) bool {
	if u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if addr, err := netip.ParseAddr(host); err == nil {
		return publicAddress(addr)
	}
	return strings.Contains(host, ".") && !strings.HasSuffix(host, ".localhost") &&
		!strings.HasSuffix(host, ".local") && !strings.HasSuffix(host, ".internal")
}

func dialPublic(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	// Use the checked IP for the connection, including after a redirect.
	dialer := net.Dialer{Timeout: 10 * time.Second}
	lastErr := errPublicMediaURL
	for _, addr := range addresses {
		if !publicAddress(addr) {
			continue
		}
		conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(addr.String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

func newQQClient() *qqClient {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = dialPublic
	transport.MaxIdleConnsPerHost = 8
	return &qqClient{
		api: &http.Client{
			Transport: transport,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		public: &http.Client{
			Transport: transport,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				if len(via) > 3 {
					return errMediaRedirect
				}
				if !publicURL(req.URL) {
					return errPublicMediaURL
				}
				return nil
			},
		},
	}
}

func (q *qqClient) download(ctx context.Context, u *url.URL, dir string) (fileSource, *deliveryError) {
	if !publicURL(u) {
		return fileSource{}, rejected(errPublicMediaURL.Error(), false)
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return fileSource{}, rejected("Invalid media URL", false)
	}
	res, err := q.public.Do(req)
	if err != nil {
		switch {
		case errors.Is(err, errPublicMediaURL):
			return fileSource{}, rejected(errPublicMediaURL.Error(), false)
		case errors.Is(err, errMediaRedirect):
			return fileSource{}, rejected(errMediaRedirect.Error(), false)
		default:
			return fileSource{}, rejected("Could not download media URL", true)
		}
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.Header.Get("Content-Range") != "" {
		retryable := res.StatusCode >= 500 || res.StatusCode == 429 || res.StatusCode == 408
		return fileSource{}, rejected(fmt.Sprintf("Expected a complete media download (HTTP %d)", res.StatusCode), retryable)
	}
	if encoding := strings.TrimSpace(res.Header.Get("Content-Encoding")); encoding != "" && !strings.EqualFold(encoding, "identity") {
		return fileSource{}, rejected("Unsupported media response encoding", false)
	}
	if res.ContentLength > maxExternalMedia {
		return fileSource{}, rejected("Media exceeds 100 MiB size limit", false)
	}
	file, err := os.CreateTemp(dir, "qq-external-")
	if err != nil {
		return fileSource{}, rejected("Could not create media staging file", true)
	}
	source := fileSource{file: file}
	if os.Remove(file.Name()) != nil {
		source.path = file.Name()
	}
	hashes := newQQFileHasher()
	source.size, err = pipeMedia(file, io.TeeReader(res.Body, hashes), maxExternalMedia)
	if err != nil || (res.ContentLength > 0 && source.size != res.ContentLength) {
		source.close()
		switch {
		case errors.Is(err, errMediaTooLarge):
			return fileSource{}, rejected("Media exceeds 100 MiB size limit", false)
		case errors.Is(err, errEmptyMedia):
			return fileSource{}, rejected("Empty media URL body", false)
		default:
			return fileSource{}, rejected("Could not stage complete media download", true)
		}
	}
	source.name = strings.NewReplacer("\r", "", "\n", "", "\"", "").Replace(path.Base(res.Request.URL.Path))
	if source.name == "/" || source.name == "." {
		source.name = ""
	}
	contentType, _, _ := strings.Cut(res.Header.Get("Content-Type"), ";")
	source.contentType = strings.ToLower(strings.TrimSpace(contentType))
	source.digests = hashes.sum()
	return source, nil
}
