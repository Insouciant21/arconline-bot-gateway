# Bot Gateway

轻量级、业务无关的多平台机器人网关（Go + SQLite + Astro / React）。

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
     - **QQ Official Bot（`qq`）** 支持 Webhook 和 WebSocket、单聊与全量群聊事件、频道与频道私信。可发 Markdown 和图文卡片、显示输入状态、流式回复、处理按钮点击、管理图片素材及群成员。媒体支持官方分片上传。
     - **Telegram Bot（`telegram`）** 支持私聊、群聊、频道帖、消息编辑和按钮回调。可下载入站附件、用 `fileId` 重发，以及发送照片、视频、文档或音频组。管理台可同步 Webhook 与命令菜单。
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
       - `disabled` 禁用入站，已授权的主动推送和平台动作仍可用。
     - **`commandPrefix`**：可选前缀覆盖（如 `/demo`、`/ops`）；留空时沿用 Worker Manifest 声明的 `namespace`。
     - **`exposeAliases`**：是否同时暴露 Worker 声明的顶层命令别名（如 `/status`）；设为 `false` 可强制只走前缀（如 `/ops status`），彻底避免多 Worker 命令撞名。
     - **`allowedScenes`** 设定允许入站和管理的场景，与 Worker Manifest 命令级 `scenes` 取交集。场景包括 `c2c`、`group`、`channel` 和 QQ 专用的 `channelDm`。
     - **`allowProactive` & `proactiveScenes`**：是否允许该 Worker 借此 Bot 主动推送消息及允许推送的场景。
     - **`allowManage`** 对应管理台的「允许平台管理」，默认关闭。开启后 Worker 可在授权场景撤回、编辑或管理会话，并可管理 QQ Bot 的 Markdown 素材。
     - **`priority`**：整数 `0–10000`（越小越优先，默认 `100`），用于同场景命令冲突或默认/独占仲裁。
   - 网关会自动根据当前 Bot 与场景下**实际生效的胜出路由**动态拼接 `/help`（和 `/start`）菜单，并在管理台的「指令表」中按场景预览与提示冲突。

---

## 快速开始

### 本地开发

要求 Go 1.26+、Node.js 26+ 和 pnpm 12+。Node.js 用于构建 Astro 管理台。

```bash
pnpm install
pnpm run build:web
go -C go-gateway build -o ../dist/bot-gateway .
# 从仓库根目录运行，先在环境中设置 MASTER_KEY 和管理台认证配置。
./dist/bot-gateway
```

运行 `pnpm typecheck` 和 `pnpm test` 检查管理台，运行 `go -C go-gateway test ./...` 验证网关。使用 `mise` 时先运行 `mise install`，再使用 `mise run build` 构建两者，或用 `mise run test` 运行两套测试。

### Docker Compose 部署

```bash
cp .env.example .env
chmod 600 .env
# 编辑 .env（见下方「环境变量」与「管理后台认证」）
docker compose up -d --build
```

默认将容器内 `8787` 映射到宿主机 `127.0.0.1:${GATEWAY_HTTP_PORT:-8787}`，数据持久化在 `./data/gateway.db`，临时媒体缓存位于 `./data/media-cache`（启动时自动清理异常退出的残留文件）。

升级时沿用现有 `.env` 和 SQLite 数据库。部署及镜像回滚见 [Go 网关运行说明](go-gateway/README.md#部署与回滚)。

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
| `MARKDOWN_IMAGE_HOST_URL` | 否 | `https://media.moeblue.top` | Markdown 公网图片上传服务的 HTTPS origin |
| `MARKDOWN_IMAGE_HOST_TOKEN` | 否 | 空 | 启用图床上传，使用具有 `uploads:delegate` 或 `assets:upload` 权限的 API Token |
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

Go 网关默认每 5 分钟对已启用且有 Endpoint 的 Worker 做一次签名探测，管理台显示最近状态。可用 `WORKER_HEALTH_INTERVAL_MS` 调整间隔（最短 30 秒，设为 `0` 停止定时探测）。自动探测只检查健康状态；「探测 / 同步」也会同步 Manifest。

- 在管理台「可见性」中将内置「网关告警」Worker 与 QQ 或 Telegram Bot 配对，开启主动推送并指定接收会话（支持在对话框生成 `/bind_alerts <配对码>` 于目标私聊/群聊发送确认，也可手动填写 QQ `user_openid` / `group_openid` 或 Telegram 数字 `chat.id`）。每个 Bot 可设置一个私聊或群聊。Worker 连续三次巡检失败时发送故障通知，恢复后通知收到故障消息的会话。关闭推送、停用规则或移除配对即可停止通知，发送结果可在「监控」中查询。
- 设置 `GATEWAY_METRICS_TOKEN` 开启 Prometheus `GET /metrics`，采集器用 `Authorization: Bearer <token>` 请求。指标包含请求阶段、耗时、SQLite 队列与写入失败量、QQ WebSocket 和 Worker 状态。请求阶段指标按类型、平台及结果聚合。
- 设置 `GATEWAY_ALERT_WEBHOOK_URL` 通过公网 HTTPS 接收 JSON 故障与恢复通知，可配 `GATEWAY_ALERT_WEBHOOK_TOKEN`。通知覆盖 QQ WebSocket 断连、Worker 持续探测或投递失败、平台 HTTP 401 及 SQLite 监控写入失败。接收方应把 `kind`、`target`、`state`、`code` 用于告警关联，网关会对未确认的通知短暂退避重发。

管理台「监控」默认查询最近 24 小时，可按时间、平台、Bot、Worker、方向、结果和操作（如 `POST /v1/replies` 或 `sendMessage (image)`）筛选。顶部同时给出当前筛选的整体 P50/P95，以及按「网关入口 / 消息路由 / 调用 Worker / 平台投递」拆分的 P50/P95 卡片（卡片不受「方向」筛选影响，点击即可切换方向筛选）。点击请求 ID 可查看 Webhook 验证、消息路由、Worker 响应和平台投递的时间线，包含相对链路起点偏移和横条、各阶段耗时标签。使用已签发回复令牌的异步回调带有自己的 `X-Request-Id`，也会出现在原消息的时间线里。入口耗时计到响应就绪，各后台调用计到操作结束。

监控记录批量写入 `DB_PATH` 指定的 SQLite 数据库。Compose 将其保存在挂载的 `./data` 目录，重启和重建容器后可以继续查询历史。最多保留 7 天和 50,000 条操作记录，每页返回最多 100 条。已写入的进行中记录会在重启后标为「已中断」。历史仅向通过后台认证的管理员开放，字段包括脱敏路由和操作、Bot/Worker ID、错误码与平台错误码、平台状态码、QQ `platformTraceId`、场景、耗时、消息或媒体计数、媒体大小/MIME/投递路径 `mediaPath`/回退原因 `mediaFallback`、分片数与上传并发度、重试次数，以及 `timings` 分阶段耗时（毫秒，仅记录本次请求实际经过的阶段，包含会话锁等待 `session_lock`、传输并发等待 `transfer_wait`、URL 直传尝试 `gateway_url`/`direct_url`/`base64`、外链下载 `download_external`、分片上传各步 `upload_prepare`/`upload_parts`/`cos_put`/`upload_part_finish`/`upload_merge`、发送消息 `send_message`、重试退避 `retry_wait`、Worker HTTP `worker_http` 及 Telegram `tg_<方法名>` 等；阶段间存在嵌套或并行累计时不可直接相加）。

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
   - 订阅 `C2C_MESSAGE_CREATE`（私聊），并按需订阅 `GROUP_AT_MESSAGE_CREATE`（群聊 `@Bot`）、`GROUP_MESSAGE_CREATE`（全量群消息）、`INTERACTION_CREATE`（按钮点击）及会话事件。全量群消息需要平台授权。
4. 使用 QQ 频道时，可在 Bot 设置中启用 WebSocket。默认 Intents 为 `1073741824`，接收公域频道 `@Bot` 消息。私信与其他订阅按 QQ 平台授权填写 Intents。
5. 在「可见性策略」中为 Worker 授权所需场景。群主或管理员是机器人开发者时，可在 Bot 设置中填入该群 OpenID，启用每条消息 50 次回复额度。群管理和频道操作还受 QQ 侧权限限制。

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
5. 点击该 Bot 行的 **「同步 TG」**（或调用 `POST /admin/bots/:id/sync`）。网关会注册 Webhook 并更新命令菜单。已有 Bot 升级后也需同步一次，Telegram 才会按新的订阅投递编辑、频道帖和按钮回调。频道发帖和管理需要对应的 Bot 权限。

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
| `POST /v1/media/inbound` | `Bearer <workerApiToken>` + `replyToken` | 下载签名事件中的 Telegram 附件 |
| `POST /v1/replies` | `Bearer <workerApiToken>` + `replyToken` | 异步回调被动回复（支持 `Idempotency-Key`） |
| `POST /v1/bots/:botId/messages` | `Bearer <workerApiToken>` + Grant 校验 | 向授权 Bot 主动推送消息（支持 `Idempotency-Key`） |
| `POST /v1/bots/:botId/actions` | `Bearer <workerApiToken>` + `allowManage` | 消息、会话与 Markdown 素材管理 |
| `GET /admin` & `/admin/*` | Cloudflare Access JWT 或 `ADMIN_SECRET` | 管理控制台页面与管理 API |
