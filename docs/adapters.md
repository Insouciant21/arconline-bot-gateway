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
| 文本增强 | 原生 Markdown（`format: "markdown"` → `msg_type=2` + `markdown.content`，不传 `content`）；单聊 `suggestPrompts`（`suggest_prompt`，1~3 条 ≤20 字）；单聊主动召回 `isWakeup`（`is_wakeup=true`，30 天 4 周期各 1 条，与 `msg_id` 互斥，被动回复与媒体降级不携带） | `format: "markdown"` 目前按纯文本发送；`suggestPrompts` 与 `isWakeup` 忽略（`isWakeup` 主动推送在非 QQ C2C 上返回 400） |
| 媒体发送 | `image`/`video`/`voice`/`file` → `/files` 上传拿 `file_info` → `/messages`（`msg_type=7`）。小图（≤5MiB）先试 `/media/:token` URL 拉取（≤1MiB 再兜底 base64 `file_data`）；文件（ZIP 等）或 >5MiB 媒体直接走官方分片上传（`upload_prepare` → COS PUT → `upload_part_finish` → 带 `upload_id` 合并 `/files`），不受跨境 URL 拉取/base64 限制；图片 >20MiB / 视频 >30MiB / 语音 >20MiB 自动降级 `file_type=4` 文件卡片。仅上传失败（未发消息）才降级 `fallbackText` | `sendPhoto`/`sendVideo`/`sendVoice`/`sendDocument`（`multipart/form-data` 或 URL 拉取）；说明超 1024 字符自动拆发后续文本（部分成功返回 `partial: true`）；支持 `extraBody` 透传 |
| 卡片、输入与流式回复 | 单聊和群聊图文卡片，单聊输入状态和流式被动回复 | 私聊和群聊输入状态 |
| 媒体组和附件 | QQ Markdown 素材上传、分页和删除。也可经配置的图床上传公网图片 | 照片和视频混排、同类文档或音频组，支持 HTTPS、`mediaId` 和 `fileId`。附件可由网关代为下载 |
| 消息与会话管理 | 撤回、群成员查询、禁言、入群审批和创建频道私信会话 | 撤回、编辑、置顶、取消置顶、转发和复制 |
| 远程配置同步 | 需在 QQ 开放平台后台手动填写回调 URL 与 IP 白名单 | 管理台「同步 TG」一键调用 `setWebhook` + `setMyCommands` |
| 凭据结构 | `{ appId, clientSecret, extendedReplyGroups?, useWebSocket?, webSocketIntents? }` | `{ botToken, webhookSecret, botUsername? }` |

QQ 官方机器人公开接口可接收聊天记录，原生合并转发发送接口尚未公开。群管理、频道和私信按 Bot 的平台授权生效。Worker 调用格式见 [Protocol v1](protocol-v1.md)。

---

## 2. 新增平台适配器（如 Discord / 飞书）

Go 版在 [`gateway.go`](../go-gateway/gateway.go) 注册 HTTP 路由。新平台需要接入 [`inbound.go`](../go-gateway/inbound.go) 的 Webhook 验证和事件归一化、[`worker_routes.go`](../go-gateway/worker_routes.go) 的出站投递，以及管理台的凭据、场景和动作校验。可参照 `qq_inbound.go`、`qq_outbound.go`、`telegram_inbound.go` 和 `telegram_outbound.go`。

保留用于回滚的 TypeScript 版通过 `src/adapters/types.ts` 的 `ChannelAdapter` 接口扩展平台。

```ts
export interface ChannelAdapter {
  readonly platform: Platform;
  readonly maxReplyMessages: number;

  // 创建/编辑 Bot 时校验并规范化凭据；编辑时可复用 existing 中的未填密钥
  validateCredentials(raw: unknown, existing?: BotCredentials): BotCredentials;

  // 验签、处理平台握手挑战，并产出标准化的 NormalizedInboundMessage（或仅返回 ack）
  handleWebhook(bot: BotRecord, req: Request, nowSeconds: () => number): Promise<AdapterWebhookResult>;

  // 将标准 OutboundMessage 翻译为平台发信/传图 API，支持 fallbackText 降级
  sendMessage(
    bot: BotRecord,
    target: DeliveryTarget,
    message: OutboundMessage,
    ctx: AdapterSendContext,
  ): Promise<AdapterSendResult>;

  // 可选：将 Webhook 地址和当前可见指令菜单同步到平台（供 POST /admin/bots/:id/sync 调用）
  syncPlatformConfig?(
    bot: BotRecord,
    options: { publicBaseUrl: string | null; commands: PlatformCommandEntry[] },
  ): Promise<{ webhookSynced: boolean; commandsSynced: number; detail?: string }>;
}
```

### 接入检查清单

1. **类型注册**：在 `src/protocol/types.ts` 扩展 `Platform` 联合类型、`VALID_PLATFORMS` 和平台凭据接口，并在 `src/db/repositories.ts` 的 `toBotPublicView` 中只暴露非敏感元数据（绝不返回 token / secret）。
2. **实现适配器**：新建 `src/adapters/<platform>.ts` 实现 `ChannelAdapter`，并在 `src/app.ts` 中通过 `adapters.register(...)` 注册。
3. **管理台表单**：在 `web/src/components/admin-app.tsx` 的新增/编辑 Bot 弹窗中补充对应平台选项与凭据输入项（编辑时留空保持原密钥不变）。
4. **测试覆盖**：在 `test/gateway.test.ts` 中覆盖 Webhook 验签失败（401）、事件去重、文本与媒体发送、以及通过同一套 Grants 矩阵路由到 Worker 的端到端测试。
