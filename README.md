# ArcOnline QQ Bot Gateway

独立的固定 IP QQ Bot Webhook 网关，支持多 Bot ↔ 多 `arconline-ext` 实例共享路由与 B50 查询推送。

## 功能

- **Webhook 接入**：支持 `POST /qq/webhook/:botId`，内置 Ed25519 验签、时间戳防重放校验与 OpCode 13 URL 校验。
- **管理控制台**：内置 Astro + React 管理的 `/admin` 控制台（支持 **Cloudflare Access** JWT 鉴权，或未配置 Access 时的 `ADMIN_SECRET` + SQLite 可撤销 `HttpOnly` 会话 Cookie），支持管理多 Bot、自动读取 `userCode` 注册实例、切换出图模式（`custom` / `official` / `text`）、测试连通性与查看/解绑绑定关系。
- **多对多路由**：支持注册多个 QQ Bot 与多个 `arconline-ext` 实例，通过 `/bind <UserCode>:<绑定码>` 绑定到对应实例。
- **实时查分**：收到 `/b50` 后调用对应实例的 `/api/bot/sync`。提交和轮询任务时携带 `X-B50-Ready: 1`，文本模式拿到本次成绩即可回复，图片模式等所选图片就绪。同一实例的并发请求共享轮询，各自计时。旧版 Workers 或任务成功但缺图时仍请求 `/api/bot/b50`，同步失败或超时回退最近一次缓存快照。
- **图片推送**：支持 Workers 预渲染的 5×10 自定义 B50 海报或官方 B50 图片，URL 拉取失败时通过 `file_data` 直传。
- **短效图片代理**：通过 HMAC 签名 `GET /qq/media/:token`（5 分钟有效）中转 R2 私有缓存图片，无需公开 R2 桶。

## 本地运行

```bash
pnpm install
cp .env.example .env
pnpm typecheck
pnpm test
pnpm build
```

## Docker 部署

```bash
cp .env.example .env
# 填写 MASTER_KEY、PUBLIC_BASE_URL，以及认证配置（见下文「管理后台认证」）等变量并 chmod 600 .env
docker compose up -d --build
```

## 管理后台认证

`/admin` 提供两种互斥的认证方式，**不会自动回退**：配置了 `ACCESS_TEAM_DOMAIN` 和 `ACCESS_AUD` 即进入 Cloudflare Access 模式（此时 `ADMIN_SECRET` 可选，密码登录接口 `/admin/login` 直接返回 404，也不接受 `Bearer ADMIN_SECRET` 或 `gw_admin_session` Cookie 绕过 Access）。两个变量都不配置时保持原有的 `ADMIN_SECRET` 模式（此时 `ADMIN_SECRET` 必填）。`ACCESS_ALLOWED_EMAILS` 留空表示不在网关内额外过滤邮箱（仍由 Cloudflare Access 应用策略把关）；填写了非空内容则必须是合法的逗号分隔邮箱列表，否则进程拒绝启动。

### Cloudflare Access 模式（推荐）

1. 在 Cloudflare Zero Trust → Access → Applications 中新建 **Self-hosted** 应用：
   - Domain / Destinations 覆盖你的网关域名下的 `/admin` 与 `/admin/*`（例如 `bot-gw.example.com/admin` 和 `bot-gw.example.com/admin/*`）。
   - **不要把 `/qq/webhook/*`、`/qq/media/*`、`/health` 放进 Access 应用**，QQ 回调验签和短效签名图片 URL 需要公网直接访问。
   - 添加允许指定邮箱的 Allow 策略，Session Duration 按需设置（如 `24h`）。
   - 若同一 team 下已登录其他 Access 应用（例如面板应用），浏览器在 team 域名上有 SSO 会话，访问本网关 `/admin` 时会自动完成重定向登录而无需重复输入凭据；但两个应用的 `CF_Authorization` Cookie 与 `aud` 各自独立，本网关会用自己的 `ACCESS_AUD` 单独验签。
2. 在 `.env` 中配置（`PUBLIC_BASE_URL` 必须与浏览器访问网关的 https 域名一致）：
   - `PUBLIC_BASE_URL=https://bot-gw.example.com`
   - `ACCESS_TEAM_DOMAIN=https://team.cloudflareaccess.com`（你的 Zero Trust Team Domain，https origin）
   - `ACCESS_AUD=<application-aud-tag>`（该 Access 应用的 Application Audience Tag）
   - `ACCESS_ALLOWED_EMAILS=<可选，逗号分隔邮箱>`（Gateway 进程内对 JWT `email` claim 再做一次白名单校验）
3. 执行 `docker compose up -d --build` 重新构建并重启容器。`.env` 通过 Compose `env_file` 注入容器，无需修改 `compose.yaml`。

安全行为：
- 所有 `/admin`、`/admin/*` 页面、静态资源与 API 在 Gateway 内都强制校验 `Cf-Access-Jwt-Assertion` 请求头（若存在则优先且不回退 Cookie）或 `CF_Authorization` Cookie 的 RS256 签名（从 `<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` 拉取并缓存 JWKS）、`iss`、`aud`、`exp`、`iat`、`nbf` 及可选邮箱白名单。
- 未登录访问 `/admin` 返回 `302` 到 Access 登录地址；未登录调用 `/admin/*` API 返回 `401`（附带 `loginUrl`），前端自动跳转登录并把回跳地址修正为 `/admin`。非白名单邮箱返回 `403 ACCESS_FORBIDDEN` 且不循环重定向（页面提供“退出并切换账号”）。
- 写操作（非 GET/HEAD）仍强制检查同源 `Origin` / `Sec-Fetch-Site`（防 CSRF）。点“退出”跳转 `<origin>/cdn-cgi/access/logout` 清除应用域 Cookie。
- 配置了任一 `ACCESS_TEAM_DOMAIN` 或 `ACCESS_AUD` 但值非法（或非 https）时进程**拒绝启动**，避免误回退到弱认证。
- 当 `Cf-Access-Jwt-Assertion` 请求头存在（哪怕为空字符串）时绝不回退到 `CF_Authorization` Cookie。
- 当无法连接 Cloudflare Access JWKS 服务（网络超时/5xx）时返回 `503`（页面显示稍后刷新提示，API 返回 `ACCESS_UNAVAILABLE`），不会反复重定向到 Access 造成登录循环。部分自托管/反代场景下若 Access 未在边缘剥离伪造头，请确保流量经过 Cloudflare 橙云代理与 Access 应用。

### `ADMIN_SECRET` 模式（默认自托管）

不设置 `ACCESS_TEAM_DOMAIN` 与 `ACCESS_AUD` 时，与之前完全一致：`POST /admin/login` 提交 `{"secret":"..."}` 获取 `gw_admin_session` Cookie（12h，SQLite 存储哈希），或使用 `Authorization: Bearer <ADMIN_SECRET>`。
