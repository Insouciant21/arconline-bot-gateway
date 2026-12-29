# Bot Gateway

A lightweight, business-agnostic multi-platform Bot Gateway built with Node.js, Hono, SQLite (`node:sqlite`), and Astro + React.

It decouples **chat platform bots** (QQ Official Bot, Telegram Bot, and future platforms) from **backend workers / services** (Cloudflare Workers, self-hosted HTTP APIs, notification scripts) using a hub-and-spoke **Bots ↔ Visibility Matrix ↔ Workers** model.

## Architecture

- **Bots (Platform Adapters)**: Handle platform webhook verification, token management, message delivery, and media upload.
  - **QQ Official Bot** (`qq`): Ed25519 signature verification, OpCode 13 validation challenge, C2C & Group `@Bot` (`C2C_MESSAGE_CREATE`, `GROUP_AT_MESSAGE_CREATE`), AccessToken caching, `msg_seq` serialization, signed media URL upload with `file_data` and `fallbackText` degradation.
  - **Telegram Bot** (`telegram`): `X-Telegram-Bot-Api-Secret-Token` verification, Private & Group chats, `/cmd@BotName` normalization, multipart `sendPhoto`/`sendDocument`, one-click `setWebhook` & `setMyCommands` synchronization.
- **Workers (Providers)**: Independent HTTP services with zero platform-specific code.
  - Expose a single inbound endpoint verified by `X-Gateway-Signature` (`v1=HMAC-SHA256(secret, "${timestamp}.${rawBody}")`) supporting `X-Gateway-Action: ping` (health + command manifest discovery) and `X-Gateway-Action: event`.
  - Reply synchronously (`200 { action: "reply" }`), defer long jobs (`202 { action: "defer", pendingNotice }`), or ignore (`204`).
  - Push async replies (`POST /v1/replies`) or proactive notifications (`POST /v1/bots/:botId/messages`) authenticated by per-worker Bearer tokens with `Idempotency-Key` deduplication (plus ephemeral media uploads via `POST /v1/media`).
- **Grants (N:M Visibility & Routing Matrix)**: Control which Bots can invoke which Workers (command prefixes, top-level aliases, `default`/`exclusive` fallback, allowed scenes, priority arbitration) and which Workers may proactively push messages via which Bots.

## Admin Console Auth

- **Self-hosted password mode**: Set `ADMIN_SECRET` and leave `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` empty.
- **Cloudflare Access mode**: Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` (and optionally `ACCESS_ALLOWED_EMAILS`). Password login (`/admin/login`) is disabled (404), every `/admin` and `/admin/*` route verifies the RS256 Access JWT via JWKS (503 on JWKS outage, 403 on email deny), and CSRF origin checks remain enforced on mutations.

## Development

```bash
pnpm install
pnpm run typecheck
pnpm test
pnpm run build
```

## Deployment (Docker Compose)

1. Copy `.env.example` to `.env` and fill in `PUBLIC_BASE_URL`, `MASTER_KEY`, and either `ADMIN_SECRET` or `ACCESS_*`.
2. Run:

```bash
docker compose up -d --build
```

3. Expose the gateway over HTTPS (reverse proxy to `127.0.0.1:8787`). Protect `/admin` and `/admin/*` with Cloudflare Access when using Access mode, while leaving `/health`, `/webhooks/*`, `/v1/*`, and `/media/*` reachable directly.
