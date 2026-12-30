package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

type repository struct {
	db       *sql.DB
	gcm      cipher.AEAD
	replyKey string
}

//go:embed schema.sql
var databaseSchema string

type qqCredentials struct {
	AppID               string   `json:"appId"`
	ClientSecret        string   `json:"clientSecret"`
	ExtendedReplyGroups []string `json:"extendedReplyGroups,omitempty"`
	UseWebSocket        bool     `json:"useWebSocket,omitempty"`
	WebSocketIntents    int64    `json:"webSocketIntents,omitempty"`
}

type workerIdentity struct {
	id, tokenHash, createdAt string
}

func openRepository(path, masterKey string) (*repository, error) {
	dsn := url.URL{Scheme: "file", RawQuery: "_pragma=busy_timeout(2000)&_pragma=foreign_keys(1)"}
	if path == ":memory:" {
		dsn.Opaque = ":memory:"
	} else {
		absolute, err := filepath.Abs(path)
		if err != nil {
			return nil, err
		}
		if err := os.MkdirAll(filepath.Dir(absolute), 0700); err != nil {
			return nil, err
		}
		dsn.Path = absolute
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
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := migrateDatabase(db); err != nil {
		db.Close()
		return nil, err
	}
	if err := initRequestHistory(db); err != nil {
		db.Close()
		return nil, err
	}
	return &repository{db: db, gcm: gcm, replyKey: masterKey}, nil
}

func migrateDatabase(db *sql.DB) error {
	if _, err := db.Exec(databaseSchema); err != nil {
		return err
	}
	for _, migration := range []struct{ table, column, definition string }{
		{"grants", "allow_manage", "INTEGER NOT NULL DEFAULT 0"},
		{"callback_routes", "thread_id", "INTEGER"},
		{"callback_routes", "message_id", "TEXT"},
		{"workers", "previous_signing_secret_enc", "TEXT"},
		{"workers", "previous_signing_until", "INTEGER NOT NULL DEFAULT 0"},
		{"reply_sessions", "has_delivered", "INTEGER NOT NULL DEFAULT 0"},
		{"reply_sessions", "stream_json", "TEXT"},
	} {
		var count int
		if err := db.QueryRow("SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?", migration.table, migration.column).Scan(&count); err != nil {
			return err
		}
		if count == 0 {
			if _, err := db.Exec("ALTER TABLE " + migration.table + " ADD COLUMN " + migration.column + " " + migration.definition); err != nil {
				return err
			}
		}
	}
	return nil
}

func (r *repository) worker(ctx context.Context, bearer string) (workerIdentity, error) {
	digest := sha256.Sum256([]byte(bearer))
	worker := workerIdentity{tokenHash: hex.EncodeToString(digest[:])}
	err := r.db.QueryRowContext(ctx, `SELECT id, created_at FROM workers WHERE api_token_hash = ? AND enabled = 1`, worker.tokenHash).Scan(&worker.id, &worker.createdAt)
	return worker, err
}

func (r *repository) credentials(encrypted string) (qqCredentials, error) {
	var creds qqCredentials
	plain, err := r.decrypt(encrypted)
	if err != nil || json.Unmarshal(plain, &creds) != nil || creds.AppID == "" || creds.ClientSecret == "" {
		return creds, errors.New("invalid QQ bot credentials")
	}
	return creds, nil
}

func (r *repository) decrypt(encrypted string) ([]byte, error) {
	// Node stores the nonce and authentication tag separately from the ciphertext.
	parts := strings.Split(encrypted, ".")
	invalid := errors.New("invalid encrypted credentials")
	if len(parts) != 3 {
		return nil, invalid
	}
	nonce, nonceErr := base64.RawURLEncoding.DecodeString(parts[0])
	tag, tagErr := base64.RawURLEncoding.DecodeString(parts[1])
	ciphertext, dataErr := base64.RawURLEncoding.DecodeString(parts[2])
	if nonceErr != nil || tagErr != nil || dataErr != nil || len(nonce) != r.gcm.NonceSize() || len(tag) != r.gcm.Overhead() {
		return nil, invalid
	}
	plain, err := r.gcm.Open(nil, nonce, append(ciphertext, tag...), nil)
	if err != nil {
		return nil, invalid
	}
	return plain, nil
}
