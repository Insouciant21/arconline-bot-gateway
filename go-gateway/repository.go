package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

type repository struct {
	db  *sql.DB
	gcm cipher.AEAD
}

type qqCredentials struct {
	AppID        string `json:"appId"`
	ClientSecret string `json:"clientSecret"`
}

type workerIdentity struct {
	id, tokenHash string
}

type qqRoute struct {
	encrypted, updatedAt string
	scenes               []string
}

func openRepository(path, masterKey string) (*repository, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	key := sha256.Sum256([]byte(masterKey))
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&_pragma=busy_timeout(2000)"}
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	return &repository{db: db, gcm: gcm}, nil
}

func (r *repository) worker(ctx context.Context, bearer string) (workerIdentity, error) {
	digest := sha256.Sum256([]byte(bearer))
	worker := workerIdentity{tokenHash: hex.EncodeToString(digest[:])}
	err := r.db.QueryRowContext(ctx, `SELECT id FROM workers WHERE api_token_hash = ? AND enabled = 1`, worker.tokenHash).Scan(&worker.id)
	return worker, err
}

func (r *repository) qqRoute(ctx context.Context, worker workerIdentity, botID string) (qqRoute, error) {
	var route qqRoute
	var grantJSON sql.NullString
	err := r.db.QueryRowContext(ctx, `SELECT b.credentials_enc, b.updated_at, g.proactive_scenes_json FROM bots b
		LEFT JOIN workers w ON w.id = ? AND w.api_token_hash = ? AND w.enabled = 1
		LEFT JOIN grants g ON g.bot_id = b.id AND g.worker_id = w.id AND g.enabled = 1 AND g.allow_proactive = 1
		WHERE b.id = ? AND b.platform = 'qq' AND b.enabled = 1`, worker.id, worker.tokenHash, botID).
		Scan(&route.encrypted, &route.updatedAt, &grantJSON)
	if err == nil && grantJSON.Valid {
		var values []any
		route.scenes = []string{}
		if json.Unmarshal([]byte(grantJSON.String), &values) != nil || values == nil {
			// Match the TypeScript repository's default for legacy non-array values.
			route.scenes = []string{"c2c"}
		}
		for _, value := range values {
			if scene, ok := value.(string); ok && (scene == "group" || scene == "c2c") {
				route.scenes = append(route.scenes, scene)
			}
		}
	}
	return route, err
}

func (r *repository) credentials(encrypted string) (qqCredentials, error) {
	var creds qqCredentials
	// Node stores the nonce and authentication tag separately from the ciphertext.
	parts := strings.Split(encrypted, ".")
	invalid := errors.New("invalid QQ bot credentials")
	if len(parts) != 3 {
		return creds, invalid
	}
	nonce, nonceErr := base64.RawURLEncoding.DecodeString(parts[0])
	tag, tagErr := base64.RawURLEncoding.DecodeString(parts[1])
	ciphertext, dataErr := base64.RawURLEncoding.DecodeString(parts[2])
	if nonceErr != nil || tagErr != nil || dataErr != nil || len(nonce) != r.gcm.NonceSize() || len(tag) != r.gcm.Overhead() {
		return creds, invalid
	}
	plain, err := r.gcm.Open(nil, nonce, append(ciphertext, tag...), nil)
	if err != nil || json.Unmarshal(plain, &creds) != nil || creds.AppID == "" || creds.ClientSecret == "" {
		return creds, invalid
	}
	return creds, nil
}
