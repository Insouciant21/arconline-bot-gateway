# 平台适配器与扩展开发指南

Bot Gateway 将不同聊天平台的 Webhook 协议、鉴权和发信 API 统一为 Worker Protocol v1。

---

## 1. 内置平台能力对照

| 能力 | QQ Official Bot (`qq`) | Telegram Bot (`telegram`) |
| --- | --- | --- |
| 入站传输 | `POST /webhooks/qq/:botId` 或 Bot 配置启用 WebSocket，支持心跳、重连和会话恢复 | `POST /webhooks/telegram/:botId` |
| 入站验签 | Ed25519（`X-Signature-Ed25519` + ±5min 时间戳）+ `op=13` 挑战 | `X-Telegram-Bot-Api-Secret-Token` 恒定时间比对 |
| 支持场景 | `c2c`、`group`、`channel`、`channelDm` | `c2c`、`group`、`channel` |
| 接收事件 | 单聊、群聊 `@Bot` / 全量群消息、频道消息与私信、按钮回调和会话事件。聊天记录原文从 `event.raw.msg_elements` 获取 | 私聊、群聊、频道帖、消息编辑和按钮回调。消息和编辑的原始对象通过 `event.raw` 投递 |
| 群聊触发 | 取决于平台订阅与可见性，正文保留对其他成员的 `@` | `/cmd`、`/cmd@Bot`、`@Bot /cmd`。普通消息的可见性受 Privacy Mode 影响 |
| 回复窗口和额度 | 单聊、群聊消息均为 60 分钟。单聊 4 条，群聊默认 5 条，配置扩展额度的群 50 条。群内和转私聊共用额度 | 5 分钟、20 条（网关额度），使用 `reply_parameters` 回复原消息 |
| 文本增强 | 原生 Markdown（`format: "markdown"` → `msg_type=2` + `markdown.content`，不传 `content`）；网关本地 `/help` 与 `<前缀> help` 在单聊/群聊自动以原生 Markdown 发送，遇明确 Markdown/权限/URL 拒绝码时用同一 `msg_seq` 回退纯文本；单聊 `suggestPrompts`（`suggest_prompt`，1~3 条 ≤20 字）；单聊主动召回 `isWakeup`（`is_wakeup=true`，30 天 4 周期各 1 条，与 `msg_id` 互斥，被动回复与媒体降级不携带） | `format: "markdown"` 由网关渲染为 HTML（`parse_mode=HTML`）并自动按长度拆条；网关本地 `/help` 与 `<前缀> help` 使用 Markdown（粗体标题 + 行内代码命令 + 列表）；`suggestPrompts` 与 `isWakeup` 忽略（`isWakeup` 主动推送在非 QQ C2C 上返回 400） |
| 媒体发送 | `image`/`video`/`voice`/`file` → `/files` 上传拿 `file_info` → `/messages`（`msg_type=7`）。小图（≤5MiB）先试 `/media/:token` URL 拉取（≤1MiB 再兜底 base64 `file_data`）；文件（ZIP 等）或 >5MiB 媒体直接走官方分片上传（`upload_prepare` → COS PUT → `upload_part_finish` → 带 `upload_id` 合并 `/files`），不受跨境 URL 拉取/base64 限制；图片 >20MiB / 视频 >30MiB / 语音 >20MiB 自动降级 `file_type=4` 文件卡片。仅上传失败（未发消息）才降级 `fallbackText` | `sendPhoto`/`sendVideo`/`sendVoice`/`sendDocument`（`multipart/form-data` 或 URL 拉取）；说明超 1024 字符自动拆发后续文本（部分成功返回 `partial: true`）；支持 `extraBody` 透传 |
| 卡片、输入与流式回复 | 单聊和群聊图文卡片，单聊输入状态和流式被动回复 | 私聊和群聊输入状态 |
| 媒体组和附件 | QQ Markdown 素材上传、分页和删除。也可经配置的图床上传公网图片 | 照片和视频混排、同类文档或音频组，支持 HTTPS、`mediaId` 和 `fileId`。附件可由网关代为下载 |
| 消息与会话管理 | 撤回、群成员查询、禁言、入群审批和创建频道私信会话 | 撤回、编辑、置顶、取消置顶、转发和复制 |
| 远程配置同步 | 需在 QQ 开放平台后台手动填写回调 URL 与 IP 白名单。管理台「同步 QQ」一键通过 `GET/POST/PUT /v2/panels` 同步 `c2c`/`group` 全局指令面板（仅覆盖备注为 `bot-gateway` 的托管面板，不动用户自建或指定对象面板；含 `/help` 与不超过 14 字符的胜出命令别名/前缀，点击填入输入框后由网关处理） | 管理台「同步 TG」一键调用 `setWebhook` + `setMyCommands` |
| 凭据结构 | `{ appId, clientSecret, extendedReplyGroups?, useWebSocket?, webSocketIntents? }` | `{ botToken, webhookSecret, botUsername? }` |

QQ 官方机器人公开接口可接收聊天记录，原生合并转发发送接口尚未公开。群管理、频道和私信按 Bot 的平台授权生效。Worker 调用格式见 [Protocol v1](protocol-v1.md)。

---

## 2. 新增平台适配器（如 Discord / 飞书）

1. 在 [`platform.go`](../go-gateway/platform.go) 的 `registerPlatforms` 注册 `platformAdapter`。参考 [`qq_inbound.go`](../go-gateway/qq_inbound.go) 和 [`telegram_inbound.go`](../go-gateway/telegram_inbound.go) 实现 Webhook 验证与事件归一化，使用 [`inbound.go`](../go-gateway/inbound.go) 的通用入站流程接入去重和路由。
2. 参考 [`qq_outbound.go`](../go-gateway/qq_outbound.go) 和 [`telegram_outbound.go`](../go-gateway/telegram_outbound.go) 实现出站投递。通过 [`worker_routes.go`](../go-gateway/worker_routes.go) 和 [`replies.go`](../go-gateway/replies.go) 接入现有的授权、回复额度和幂等处理。
3. 在 [`admin_bots.go`](../go-gateway/admin_bots.go) 接入凭据校验，并在 [`admin-dialogs.tsx`](../web/src/components/admin-dialogs.tsx) 增加平台选项和凭据表单。管理台公开视图只返回非敏感元数据。
4. 在 `go-gateway/` 中用模拟平台 API 和 Worker 测试 Webhook 验签、事件去重、Grant 路由、文本和媒体投递。使用 `go -C go-gateway test ./...` 运行验证。
