# 平台适配器与扩展开发指南

Bot Gateway 通过 `ChannelAdapter` 接口屏蔽不同聊天平台的 Webhook 协议、鉴权方式与发信 API，让后端 Workers 完全无需感知聊天平台细节。

---

## 1. 内置平台能力对照

| 能力 | QQ Official Bot (`qq`) | Telegram Bot (`telegram`) |
| --- | --- | --- |
| Webhook 入口 | `POST /webhooks/qq/:botId` | `POST /webhooks/telegram/:botId` |
| 入站验签 | Ed25519（`X-Signature-Ed25519` + ±5min 时间戳）+ `op=13` 挑战 | `X-Telegram-Bot-Api-Secret-Token` 恒定时间比对 |
| 支持场景 | `c2c`（`C2C_MESSAGE_CREATE`）、`group`（`GROUP_AT_MESSAGE_CREATE`） | `c2c`（`private`）、`group`（`group` / `supergroup`） |
| 原始消息透传 | `event.raw` = 原始 `d`（含 `msg_elements` 引用原文、`ark_data`、`nudge`，仅剥除 `message_scene.ext` 的 `auth_token`）；`text` 为空的纯引用/媒体消息走 `default`/`exclusive` | `event.raw` = 原始 `message`（含 `entities` 超链接、`reply_to_message`、视频/语音/贴纸 `file_id`）；纯视频/语音/贴纸/动图消息放行，入群/置顶等纯服务事件仍忽略 |
| 群聊触发 | `@Bot`（仅当 `mentions` 标记 `is_you` 确认是机器人自身时剥离开头 `<@!...>`，保留用户主动 `@` 其他成员的前缀与正文内容） | `/cmd`、`/cmd@Bot`、`@Bot /cmd`（忽略 `@其他Bot` 与 `/cmd@其他Bot`；忽略无文本/附件的服务消息；匿名管理员发言以 `sender.kind="chat"` 标识） |
| 单消息回复上限 | 单聊 `4`（平台 C2C 限制）、群聊 `5`（`ReplyCoordinator` 串行递增 `msg_seq`） | `20`（网关侧单消息额度保护，非平台硬限制；通过 `reply_parameters` 回复原消息） |
| 文本增强 | 原生 Markdown（`format: "markdown"` → `msg_type=2` + `markdown.content`，不传 `content`）；单聊 `suggestPrompts`（`suggest_prompt`，1~3 条 ≤20 字）；单聊主动召回 `isWakeup`（`is_wakeup=true`，30 天 4 周期各 1 条，与 `msg_id` 互斥，被动回复与媒体降级不携带） | `format: "markdown"` 目前按纯文本发送；`suggestPrompts` 与 `isWakeup` 忽略（`isWakeup` 主动推送在非 QQ C2C 上返回 400） |
| 媒体发送 | `image`/`video`/`voice`/`file` → `/files` 上传拿 `file_info` → `/messages`（`msg_type=7`）。小图（≤5MiB）先试 `/media/:token` URL 拉取（≤1MiB 再兜底 base64 `file_data`）；文件（ZIP 等）或 >5MiB 媒体直接走官方分片上传（`upload_prepare` → COS PUT → `upload_part_finish` → 带 `upload_id` 合并 `/files`），不受跨境 URL 拉取/base64 限制；图片 >20MiB / 视频 >30MiB / 语音 >20MiB 自动降级 `file_type=4` 文件卡片。仅上传失败（未发消息）才降级 `fallbackText` | `sendPhoto`/`sendVideo`/`sendVoice`/`sendDocument`（`multipart/form-data` 或 URL 拉取）；说明超 1024 字符自动拆发后续文本（部分成功返回 `partial: true`）；支持 `extraBody` 透传 |
| 照片相册 | — | `mediaGroup` → `sendMediaGroup`。2～10 张图片可混合使用 HTTPS 直链和网关上传的 `mediaId`。异步和主动发送响应包含 `messageIds`。 |
| 远程配置同步 | 需在 QQ 开放平台后台手动填写回调 URL 与 IP 白名单 | 管理台「同步 TG」一键调用 `setWebhook` + `setMyCommands` |
| 凭据结构 | `{ appId, clientSecret }` | `{ botToken, webhookSecret, botUsername? }` |

---

## 2. 新增平台适配器（如 Discord / 飞书）

只需实现 `src/adapters/types.ts` 中定义的 `ChannelAdapter` 接口：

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
