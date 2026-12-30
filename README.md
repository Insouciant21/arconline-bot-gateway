# Bot Gateway

轻量级、业务无关的多平台机器人网关（Node.js + Hono + `node:sqlite` + Astro / React）。

它采用类似 **Magpie** 的星型枢纽模型，将前端的**聊天平台机器人（Bots）**与后端的**业务子站 / 服务（Workers）**彻底解耦，通过网关内部的 **N:M 可见性与路由策略矩阵（Grants）** 建立按需授权关系：

```text
 [聊天平台]                       [Bot Gateway]                       [后端 Workers / 子站]
 ──────────                      ───────────────                      ─────────────────────
 QQ Official Bot (C2C / 群) ◄─┐ ┌─────────────────────────┐       ┌─► Cloudflare Workers
 Telegram Bot (私聊 / 群)   ◄─┼─┤  Bots (平台适配器层)     │       │
 未来平台 (Discord / 飞书…) ◄─┘ │           ↕             ├─ v1 ──┼─► 自托管 HTTP 服务
                                │  Grants (N:M 可见性矩阵) │       │
                                │           ↕             │       └─► 定时脚本 / 告警推送
                                │  Workers (能力提供方)    │
                                └─────────────────────────┘
```

- **固定出口 IP 复用**：QQ 开放平台等需要出口 IP 白名单，无固定 IP 的 Cloudflare Workers 只需对接本网关即可收发消息和图片。
- **业务零侵入**：网关不保存任何具体子站的业务表或命令逻辑；接入新子站无需修改或重编网关。
- **统一协议、跨平台复用**：一个 Worker 实现一次 [Protocol v1](docs/protocol-v1.md)，即可同时被 QQ、Telegram 以及未来新增的聊天平台调用。

## 文档索引

- [Protocol v1 通信协议与 Worker 接入指南](docs/protocol-v1.md) — 入站 HMAC 签名、`ping` Manifest 发现、`event` 同步/异步回复、`/v1/*` 出站 API、错误码与可直接复制的接入模板。
- [平台适配器与扩展开发指南](docs/adapters.md) — QQ / Telegram 平台差异对照，以及新增 Discord / 飞书等 `ChannelAdapter` 的开发清单。

---

## 核心概念

1. **Bots（平台入口）**
   - 对应各个聊天平台的机器人账号，凭据使用 `MASTER_KEY` 以 AES-256-GCM 加密存库。
   - 统一 Webhook 入口为 `POST /webhooks/:platform/:botId`：
     - **QQ Official Bot（`qq`）**：Ed25519 验签、`op=13` 校验挑战、24h 幂等去重、AccessToken 缓存与 401 自动重试；支持私聊（`C2C_MESSAGE_CREATE`）和群聊 `@Bot`（`GROUP_AT_MESSAGE_CREATE`）；支持原生 Markdown、建议回复 `suggestPrompts`、互动召回 `isWakeup`、`extraBody` 透传、`event.raw` 透传；媒体支持 `image`/`video`/`voice`/`file` 及官方**分片上传**（大文件/ZIP 直传腾讯云 COS 预签名 URL，小图优先签名 URL 拉取/小体积 `file_data`，超软限自动降级文件卡片），上传失败可降级 `fallbackText`。
     - **Telegram Bot（`telegram`）**：恒定时间校验 `X-Telegram-Bot-Api-Secret-Token`，支持私聊（`private`）与群聊（`group` / `supergroup`），自动识别并过滤发往其他 `@BotUsername` 的指令。支持 `multipart` `sendPhoto` / `sendDocument`，也支持用 `mediaGroup` 将 2～10 张图片发成一个原生相册。管理台支持一键调用 `setWebhook` 与 `setMyCommands`。
2. **Workers（能力提供方）**
   - 任意 HTTP 服务或仅主动推送的客户端，网关不限制运行环境。
   - 每个 Worker 拥有独立的两把凭据：
     - **`signingSecret`**：网关调用 Worker 入站接口（`POST <endpointUrl>`）时的 HMAC-SHA256 签名密钥；
     - **`apiToken`**：Worker 调用网关出站接口（`/v1/*`）时的 Bearer Token（网关仅存 SHA-256 哈希，创建或轮换时仅展示一次）。
   - 支持纯主动推送型 Worker（`endpointUrl` 留空即可）。
3. **Grants（Bot ↔ Worker 可见性与路由矩阵）**
   - 未授权的 Worker 对 Bot **默认不可见**（不会出现在该 Bot 的 `/help` 中，也无法被用户触发或主动推消息）。
   - 每条 `(botId, workerId)` 授权独立控制：
     - **`inboundMode`**：
       - `commands`（推荐）：按前缀和别名路由；
       - `default`：参与指令路由，同时作为当前场景未命中任何指令时的兜底 Worker；
       - `exclusive`：独占当前场景（同场景中优先级最高的 `exclusive` 生效，其余 Worker 在该场景被完全屏蔽）；
       - `disabled`：禁止入站，仅允许出站主动推送。
     - **`commandPrefix`**：可选前缀覆盖（如 `/demo`、`/ops`）；留空时沿用 Worker Manifest 声明的 `namespace`。
     - **`exposeAliases`**：是否同时暴露 Worker 声明的顶层命令别名（如 `/status`）；设为 `false` 可强制只走前缀（如 `/ops status`），彻底避免多 Worker 命令撞名。
     - **`allowedScenes`**：入站允许场景（`c2c` / `group`），与 Worker Manifest 命令级 `scenes` 取交集生效（包括前缀调用和兜底调用）。
     - **`allowProactive` & `proactiveScenes`**：是否允许该 Worker 借此 Bot 主动推送消息及允许推送的场景。
     - **`priority`**：整数 `0–10000`（越小越优先，默认 `100`），用于同场景命令冲突或默认/独占仲裁。
   - 网关会自动根据当前 Bot 与场景下**实际生效的胜出路由**动态拼接 `/help`（和 `/start`）菜单，并在管理台的「指令表」中按场景预览与提示冲突。

---

## 快速开始

### 本地开发

要求 Node.js 26+ 与 pnpm 12+（仓库提供 `mise.toml` 与 `.node-version`）：

```bash
pnpm install
cp .env.example .env
# 编辑 .env 填写 MASTER_KEY、ADMIN_SECRET 等
pnpm run typecheck
pnpm test
pnpm run build
pnpm start
```

### Docker Compose 部署

```bash
cp .env.example .env
chmod 600 .env
# 编辑 .env（见下方「环境变量」与「管理后台认证」）
docker compose up -d --build
```

默认将容器内 `8787` 映射到宿主机 `127.0.0.1:${GATEWAY_HTTP_PORT:-8787}`，数据持久化在 `./data/gateway.db`，临时媒体缓存位于 `./data/media-cache`（启动时自动清理异常退出的残留文件）。

---

## 环境变量参考

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `MASTER_KEY` | 是 | — | AES-256-GCM 主密钥，用于加密存储 Bot 凭据和 Worker `signingSecret` |
| `PUBLIC_BASE_URL` | 推荐 | 空 | 网关公网 HTTPS 源站（如 `https://bot.example.com`），用于签发 QQ 媒体拉图短链、Telegram `setWebhook` 与 Access 跳转 |
| `ADMIN_SECRET` | 密码模式必填 | 空 | 管理台口令；**启用 Cloudflare Access 模式后可省略且不再生效** |
| `ACCESS_TEAM_DOMAIN` | Access 模式必填 | 空 | Zero Trust 团队域名（如 `https://your-team.cloudflareaccess.com`），须为纯 `https://` origin |
| `ACCESS_AUD` | Access 模式必填 | 空 | Access 应用 AUD Tag（多个用英文逗号分隔） |
| `ACCESS_ALLOWED_EMAILS` | 否 | 空 | 可选邮箱白名单（逗号分隔）；留空表示不额外过滤（仍由 Access 策略把关），填了非空值则必须全为合法邮箱 |
| `MEDIA_SIGNING_KEY` | 否 | 同 `MASTER_KEY` | 用于签发 `replyToken` 与 `/media/:token` 的独立 HMAC 密钥 |
| `PORT` / `HOST` | 否 | `8787` / `0.0.0.0` | 服务监听端口与地址 |
| `GATEWAY_HTTP_PORT` | 否 | `8787` | `compose.yaml` 映射到的宿主机 `127.0.0.1` 端口 |
| `DB_PATH` | 否 | `./data/gateway.db` | SQLite 数据库文件路径（测试可传 `:memory:`） |
| `MEDIA_DIR` | 否 | `<dirname(DB_PATH)>/media-cache` | 临时媒体缓存目录 |
| `MEDIA_TTL_MS` | 否 | `300000`（5 分钟） | `/v1/media` 上传媒体的过期时间（毫秒） |
| `MEDIA_MAX_BYTES` | 否 | `52428800`（50 MiB） | 单次媒体上传体积上限（字节），支持视频/音频等媒体 |
| `MEDIA_MAX_TOTAL_BYTES` | 否 | `536870912`（512 MiB） | 临时媒体总缓存池上限（字节），满时按最旧优先淘汰 |
| `WORKER_TIMEOUT_MS` | 否 | `15000`（15 秒） | 网关请求 Worker `ping` / `event` 的超时时间（毫秒） |
| `ALLOW_PRIVATE_WORKER_URLS` | 否 | `false` | 默认仅允许公网 `https://` Worker URL 防 SSRF；设为 `true` 时允许内网 / `http://` Worker |

---

## 管理后台认证与反向代理

管理台「监控」默认查询最近 24 小时，可按时间、平台、Bot、Worker、方向和结果筛选。点击请求 ID 可查看 Webhook 验证、消息路由、Worker 响应和平台投递的时间线。使用已签发回复令牌的异步回调带有自己的 `X-Request-Id`，也会出现在原消息的时间线里。入口耗时计到响应就绪，各后台调用计到操作结束。

监控记录批量写入 `DB_PATH` 指定的 SQLite 数据库。Compose 将其保存在挂载的 `./data` 目录，重启和重建容器后可以继续查询历史。最多保留 7 天和 50,000 条操作记录，每页返回最多 100 条。已写入的进行中记录会在重启后标为「已中断」。历史仅向通过后台认证的管理员开放，字段包括脱敏路由和操作、Bot/Worker ID、错误码、场景、耗时、消息或媒体计数及送达状态。

`/admin` 提供两种**互斥**的认证模式（配置不完整时启动即报错，绝不静默降级）：

### 1. Cloudflare Access 模式（生产推荐）

同时配置 `ACCESS_TEAM_DOMAIN` 和 `ACCESS_AUD` 即进入 Access 模式：
- 密码登录接口 `POST /admin/login` 固定返回 `404`，不再接受 `Bearer ADMIN_SECRET` 或 `gw_admin_session` Cookie；
- 所有 `/admin` 和 `/admin/*` 请求均由网关进程内使用 JWKS 验证 RS256 JWT（优先校验 `Cf-Access-Jwt-Assertion`，若该头存在哪怕为空也绝不回退 Cookie）；
- 邮箱不在白名单时返回 `403 ACCESS_FORBIDDEN`（不循环跳转）；JWKS 网络故障时返回 `503 ACCESS_UNAVAILABLE`（不循环跳转）；所有修改请求强制同源 CSRF 校验。

在 Cloudflare Zero Trust → Access 中新建 **Self-hosted** 应用时：
- **Destinations 仅填写**：`bot.example.com/admin` 和 `bot.example.com/admin/*`；
- **不要保护** `/health`、`/webhooks/*`、`/v1/*`、`/media/*`（这些路径由平台签名、Worker Token 或短期媒体签名独立保护）。
- 若你在同一团队域下还有其他站（如业务面板），复用同一个 Zero Trust 团队与策略即可实现浏览器免密 SSO 互通。

### 2. 自托管密码模式

留空 `ACCESS_TEAM_DOMAIN` 和 `ACCESS_AUD`，填写 `ADMIN_SECRET`：
- 登录 `POST /admin/login` 签发 `HttpOnly; SameSite=Strict` 的 12 小时可撤销数据库会话 Cookie（带按 IP 失败限流），也支持 `Authorization: Bearer <ADMIN_SECRET>` 自动化调用 `/admin/*` API。

### Caddy 反向代理参考（Cloudflare Origin CA + AOP）

```caddyfile
bot.example.com {
    tls /etc/caddy/origin/bot.example.com.crt /etc/caddy/origin/bot.example.com.key {
        client_auth {
            mode require_and_verify
            trust_pool file {
                pem_file /etc/caddy/origin/aop-ca.crt
            }
        }
    }
    reverse_proxy 127.0.0.1:8787
}
```

---

## 平台接入步骤

### QQ Official Bot

1. 在 `/admin` 点击「新增 Bot」，平台选择 **QQ Official Bot**，填写 `id`、`AppID`、`ClientSecret`。
2. 复制该 Bot 行的 Webhook 地址：`https://<你的域名>/webhooks/qq/<botId>`。
3. 在 QQ 开放平台：
   - 将服务器出口 IP 加入 **IP 白名单**；
   - 填写上述 Webhook 回调地址（保存时平台会发送 `op=13` 挑战，网关自动完成 Ed25519 签名验证）；
   - 订阅 `C2C_MESSAGE_CREATE`（私聊）以及按需订阅 `GROUP_AT_MESSAGE_CREATE`（群聊 `@Bot`）。
4. 在「可见性策略」中为该 Bot 授权对应 Worker 即可使用。

### Telegram Bot

1. 通过 `@BotFather` 创建机器人获取 `Bot Token` 与用户名（如 `my_example_bot`）。
2. 在 `/admin` 点击「新增 Bot」，平台选择 **Telegram Bot**，填写：
   - `Bot Token`
   - `Webhook Secret Token`（8–256 位随机字符串，仅含 `A-Za-z0-9_-`）
   - `Bot Username`（可选，用于群聊中正确识别 `/cmd@Bot` 或 `@Bot /cmd`；留空时点击「同步 TG」会通过 `getMe` 自动回填）
3. **群聊消息可见性（Privacy Mode）**：Telegram 机器人默认开启 **Privacy Mode**，在群里只会收到**明确发给它的命令**（如 `/cmd@Bot`）、**回复给机器人的消息**以及平台判定符合投递条件的通用命令，**收不到普通闲聊文本**（注意：前置 `@Bot` 的普通文本并不保证在 Privacy Mode 下被平台投递；网关收到消息后支持解析 `/cmd@Bot`、`@Bot /cmd` 等格式，但前提是 Telegram 已将该消息推送给 Bot）。如果需要群里的 `default` / `exclusive` Worker 接收自然语言消息：
   - 在 `@BotFather` 用 `/setprivacy` 设为 `Disable`，或把机器人设为群管理员；
   - 修改 Privacy Mode 后，若群里仍收不到普通消息，请将机器人**移出群后重新拉入群**（Telegram 客户端会缓存群权限）。
4. 在「可见性策略」中配置好该 Bot 可见的 Workers。
5. 点击该 Bot 行的 **「同步 TG」**（或调用 `POST /admin/bots/:id/sync`），网关会自动向 Telegram 注册 Webhook（`https://<你的域名>/webhooks/telegram/<botId>` + `secret_token`），按私聊/群聊各自可见的指令分别写入 `/` 菜单，并在返回结果中报告 Privacy Mode 状态。每次增删授权或 Worker 指令变更后可再次点击同步。

---

## 路由与端点一览

| 路径 | 鉴权方式 | 用途 |
| --- | --- | --- |
| `GET /health` | 公开 | 健康检查 |
| `POST /webhooks/qq/:botId` | QQ Ed25519 签名 | QQ Official Bot Webhook 回调（含 `op=13`） |
| `POST /webhooks/telegram/:botId` | `X-Telegram-Bot-Api-Secret-Token` | Telegram Bot Webhook 回调 |
| `GET / HEAD /media/:token` | HMAC 短期签名 Token | 供平台拉取 `/v1/media` 暂存的媒体文件 |
| `GET /v1/bots` | `Bearer <workerApiToken>` | 查询当前 Worker 可见的 Bot 与推送权限 |
| `POST /v1/media` | `Bearer <workerApiToken>` | 流式上传短期媒体二进制，换取 `mediaId` |
| `POST /v1/replies` | `Bearer <workerApiToken>` + `replyToken` | 异步回调被动回复（支持 `Idempotency-Key`） |
| `POST /v1/bots/:botId/messages` | `Bearer <workerApiToken>` + Grant 校验 | 向授权 Bot 主动推送消息（支持 `Idempotency-Key`） |
| `GET /admin` & `/admin/*` | Cloudflare Access JWT 或 `ADMIN_SECRET` | 管理控制台页面与管理 API |
