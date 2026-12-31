# Bot Gateway Protocol v1 规范与 Worker 接入指南

本文档定义 **Bot Gateway** 与后端 **Worker（能力提供方）** 之间的双向 HTTP 通信协议。任何语言、任何运行环境（Cloudflare Workers、Node.js、Python、Go、定时脚本）只要按此协议实现，即可无缝接入网关下的 QQ、Telegram 及未来扩展的聊天平台。

---

## 1. 通信总览

```text
用户消息 ──► 平台 Webhook ──► Bot Gateway
                                 │
              (1) 入站事件        │  POST <worker.endpointUrl>
              HMAC-SHA256 签名    │  X-Gateway-Action: event | ping
                                 ▼
                              Worker
                                 │
              ├─ 同步快回复: HTTP 200 { action: "reply", messages: [...] }
              ├─ 静默忽略:   HTTP 204 或 200 { action: "ignore" }
              └─ 异步长任务: HTTP 202 { action: "defer", pendingNotice?: {...} }
                                 │
              (2) 可选上传图片    │  POST /v1/media   (Bearer <apiToken>)
              (3) 异步回调回复    │  POST /v1/replies (Bearer <apiToken> + replyToken + Idempotency-Key)
                                 ▼
                            Bot Gateway ──► 平台 OpenAPI ──► 用户
```

- **纯主动推送型服务**（如监控告警、博客评论通知、定时日报）可以不配置 `endpointUrl`，直接持有 `apiToken` 调用 `GET /v1/bots`、`POST /v1/media` 和 `POST /v1/bots/:botId/messages`。

---

## 2. 双向鉴权规范

### 2.1 Gateway → Worker（入站 HMAC-SHA256）

网关发往 `<worker.endpointUrl>` 的所有请求均为 `POST`，`Content-Type: application/json; charset=utf-8`，并携带以下请求头：

| Header | 说明 |
| --- | --- |
| `X-Gateway-Action` | `ping` 或 `event` |
| `X-Gateway-Timestamp` | Unix 秒级时间戳（十进制整数字符串） |
| `X-Gateway-Delivery-Id` | 投递幂等 ID（`event` 对应平台事件 ID，如 QQ `event_id` 或 `tg:<update_id>`） |
| `X-Gateway-Signature` | `v1=<hex(HMAC-SHA256(signingSecret, "${timestamp}.${rawBody}"))>` |
| `X-Gateway-Signature-Next` | 签名密钥过渡期间存在，格式相同，以新密钥计算 |
| `traceparent` | 可选 W3C Trace Context 头（`00-<32位hex traceId>-<16位hex spanId>-01`），携带当前事件分发所在的 trace 上下文；Worker 可不处理，网关签发 replyToken 时也已内嵌 `traceId` 与 `parentSpanId`，回调 `/v1/replies` 会自动归入原链路 |

Go 管理台编辑 Worker 时可选择保留旧签名 30 分钟，管理 API `PATCH /admin/workers/:id` 可用 `signingOverlapSeconds` 指定 0–86400 秒。过渡期间常规签名头沿用旧密钥，Worker 可用新密钥验证 `X-Gateway-Signature-Next`，过渡结束后新密钥接管常规签名头。两个签名使用同一时间戳及原始请求体，原有时间窗口及投递去重规则适用于两种签名。需立即撤销旧密钥时使用 0 秒。

**Worker 侧必须执行的校验**：
1. 校验 `X-Gateway-Timestamp` 为合法整数且 `|nowSec - ts| <= 300`（±5 分钟防重放）；
2. 用原始请求体字符串 `rawBody` 按 `${timestamp}.${rawBody}` 计算 HMAC-SHA256 十六进制小写摘要，以**恒定时间比较**验证 `v1=<hex>`。
3. 若 Worker 部署在 Cloudflare Access 后方，仅需在 Access Public path overrides 中放行该单入口路径（例如 `/api/bot/gateway`），由 Worker 内部完成 HMAC 验签。

### 2.2 Worker → Gateway（出站 Bearer + 短期 `replyToken`）

- 所有 `/v1/*` 请求必须携带 `Authorization: Bearer <apiToken>`（在管理台创建 Worker 或轮换 Token 时一次性生成，网关仅存 SHA-256 哈希）。
- 调用 `POST /v1/replies` 时，还必须携带入站事件中的签名 `reply.token`（`rpl_...`）。以 `reply.expiresAt` 为准，QQ 单聊和群聊消息从平台消息时间算起最多 60 分钟，其余场景默认 5 分钟。
  - 网关强制校验 `replyToken` 签名、未过期、所属 `workerId` 与当前 Bearer Token 一致，且 `(botId, workerId)` 授权未被吊销。
- **安全建议（防 SSRF）**：Worker 回调 `/v1/replies` 时应始终使用自己环境变量中固定的 `BOT_GATEWAY_URL` 拼接 `/v1/replies`，不要盲信请求体里的 `reply.endpoint` 向未知主机发送 `apiToken`。

---

## 3. 入站协议（Gateway → Worker）

### 3.1 健康探测与能力发现：`X-Gateway-Action: ping`

管理员在控制台点击「探测 / 同步」或调用 `POST /admin/workers/:id/ping` 时，网关发送：

```json
{
  "version": 1,
  "type": "ping",
  "workerId": "demo-service",
  "timestamp": "2026-12-29T08:15:00.000Z"
}
```

Worker 返回 `HTTP 200` 合法 JSON：

- **声明指令清单（推荐）**：网关会解析并缓存 `manifest`，用于自动生成路由表、`/help` 与 Telegram `/` 菜单：

```json
{
  "ok": true,
  "name": "Demo Service",
  "description": "示例子站业务服务",
  "manifest": {
    "namespace": "demo",
    "commands": [
      {
        "name": "bind",
        "aliases": ["/bind"],
        "description": "绑定当前账号",
        "usage": "/bind <绑定码>",
        "scenes": ["c2c"]
      },
      {
        "name": "report",
        "aliases": ["/report"],
        "description": "生成并发送最新报告图片",
        "usage": "/report [image|text]",
        "scenes": ["c2c", "group"]
      }
    ]
  }
}
```

- **仅健康检查**：如果返回 `{"ok": true}`（不含 `manifest` 和 `commands` 字段），网关会**保留此前已缓存的 Manifest** 而不会将其清空；如果返回非 200、非法 JSON 或 `{"ok": false}` 则视为探测失败。

**深链启动参数（仅限 Telegram `/start <payload>`；QQ `/start` 始终由网关直接回复帮助菜单）**：
- 无参数的 `/start`（以及 `/help`）仍然由网关直接回复动态帮助菜单（Worker 前缀下的 `<前缀>` 或 `<前缀> help` 同理回复该服务的子命令帮助）。
- **`/help` 与 `<前缀> help` 的展示格式**（仅网关本地帮助，不经过 Worker 回复）：
  - **Telegram**：使用 Markdown 渲染为 HTML（`**粗体标题**`、`` `命令用法` `` 行内代码、`- ` 列表）；超长菜单按 4096 UTF-16 单位自动拆成多段发送（首段引用原消息、后续段不重复引用；最多 4 段，超长先去掉描述文字精简，仍超长则提示按服务前缀查询详细指令）。
  - **QQ（仅 `c2c` 单聊和 `group` 群聊）**：发送原生 Markdown（`msg_type: 2`），使用加粗标题和 `- ` 列表（QQ 官方语法清单不含行内代码反引号，因此命令不套反引号）。Worker 的 `name`/`description`/`usage` 会先归一化为纯文本再嵌入（如 `<绑定码>` → `「绑定码」`、`[a|b]` → `（a｜b）`、剥离 `http(s)://` 前缀，命令名中的 `_` 原样保留），Worker 自填内容不会注入 Markdown 语法。`channel`/`channelDm` 仍发纯文本 `msg_type: 0`。
  - **QQ 纯文本回退**：当原生 Markdown 因明确的 QQ 业务错误码被拒绝（`40034011`/`40034124`/`50055` 无效 Markdown、`50042` 列表超限、`40034012`/`50056` 未开通原生 Markdown 权限、`40034028`/`304003` URL 未报备），网关会在 `directReply` 内用**同一个 `msg_id` 和 `msg_seq`** 自动补发一次纯文本版本（最多一次，不占用新的 `msg_seq`）。超时、网络错误、5xx、202 审核中、内容违规/审核拦截、去重、被动回复额度超限、限流、超长等错误**绝不触发回退重发**，避免重复投递或绕过平台审核。
  - **Worker 书写建议（非强制校验）**：建议在 manifest 中将 `command.usage` 和 `command.description` 写为简短纯文本，避免链接和 Markdown 标记；网关在 `/help` 中始终按纯文本展示这些字段（不承诺保留 Worker 自定义的 Markdown 排版）。管理台「路由模拟」的 `gatewayReply` 返回未做平台符号替换的纯文本预览。
- 带参数的 `/start <payload>`（如 `https://t.me/<bot>?start=<payload>` 或群聊 `?startgroup=<payload>`）：网关按 Worker Manifest 中的可选字段 **`startPrefixes: ["arc", ...]`** 匹配。规则：`<payload>` 以 `<prefix>_` 或 `<prefix>-` 开头（如 `arc_token123`），且该 Worker 在当前 Bot 与当前场景下存在生效的 Grant、启用了 `endpointUrl`。
  - 若多个前缀都能匹配，优先选择**最长前缀**（避免 `blog` 与 `blog_auth` 歧义），其次按 Grant `priority`。
  - 匹配成功时投递给该 Worker：`command = { "name": "start", "args": [...], "rawArgs": "<payload>", "matchedRoute": "/start" }`。
  - **场景与命令约束**：若 Worker Manifest 显式声明了 `name: "start"` 且其 `scenes` 不包含当前场景（例如 `start.scenes = ["c2c"]` 仅限私聊绑定），则群聊深链同样不会触发该 Worker，而是回退为本地帮助菜单（帮助回复也会携带原消息的 `threadId` 留在原话题内）。
  - **寻址格式严格校验**：仅对 `/start` 或格式合法的 `/start@<username>`（`@` 后 3–32 位字母/数字/下划线）匹配深链；畸形地址（如 `/start@`）只回本地帮助。
  - **安全隔离**：如果没有匹配的 `startPrefixes`（或全部候选均被场景限制排除），网关**不会**把深链参数交给 `default`/`exclusive` 兜底 Worker（避免绑定 token 泄漏给无关服务），而是回复普通帮助菜单。同样地，当用户「引用/回复」一条 `/start <payload>` 消息时，`event.raw.reply_to_message`（含嵌套引用链）里的深链参数文本与实体也只会对拥有该前缀授权的接收 Worker 透传，对其他 Worker 会被剥除。仅配置 `startPrefixes` 且深链在当前场景可用的 Worker 在路由诊断中视为有可用入口，不会误报 `NO_EFFECTIVE_ROUTES`。
  - `startPrefixes` 元素须匹配 `/^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$/`（大小写敏感匹配；符合 Telegram 深链参数字符集 `[A-Za-z0-9_-]`）。

**`manifest` 字段约束**：
- `namespace` 与每个 `commands[].name` 须满足 `/^[a-z0-9][a-z0-9_-]{0,31}$/`（注意：若希望命令同时出现在 Telegram `/` 菜单中，建议仅使用 `[a-z0-9_]`，不含连字符 `-`）。
- `commands[].scenes` 可选，可包含 `c2c`、`group`、`channel` 和 `channelDm`。省略时跟随 Grant 的 `allowedScenes`。显式提供时必须是非空合法场景数组，`ping` 返回无效 Manifest 时网关保留上一份有效缓存。
- `events` 可按需声明 `["message.edited", "interaction.created", "conversation.updated", "message.reaction"]` 中的事件。例如 `"manifest": { "commands": [], "events": ["conversation.updated"] }`。普通 `message.created` 继续按命令和兜底策略路由。
- 网关会在顶层别名、前缀调用和兜底调用上统一强制执行 `scenes` 场景限制：
  - 前缀调用（如 `/demo bind`）同样支持使用声明的子命令别名（如 `/demo <alias>`），但 Worker 收到的 `event.command.name` 始终是规范化后的主命令名（`bind`），且别名与主命令名共享同一 `scenes` 限制；
  - 当 Grant 关闭 `exposeAliases` 时，即使该 Worker 是 `default` / `exclusive` 兜底，也不会通过兜底重新暴露隐藏的顶层命令（隐藏命令只能走 `commandPrefix` + 子命令触发）。
- `GET /admin/bots/:id/routes` 额外返回 `warnings` 数组：当 `inboundMode: "commands"` 的 Grant 因缺少前缀且关闭别名（或无可暴露别名）而不产生任何可用路由时，返回 `code: "NO_EFFECTIVE_ROUTES"` 诊断提示（不阻止保存，允许先建授权后补 Manifest）。
- Go 管理台 Bot 卡片的「更多」菜单提供「路由模拟」和「测试发送」。`POST /admin/bots/:id/simulate-route` 接收 `{ "scene": "c2c", "text": "/demo help" }`，返回预计的 Worker 或网关回复，无实际投递。`POST /admin/bots/:id/test-send` 另需 `targetId`，可选 Telegram `threadId`，执行真实的纯文本主动发送。两者都使用管理台鉴权。

### 3.2 聊天事件投递：`X-Gateway-Action: event`

```json
{
  "version": 1,
  "deliveryId": "qq_msg_id_123",
  "timestamp": "2026-12-29T08:15:00.000Z",
  "bot": {
    "id": "qq-main",
    "platform": "qq"
  },
  "event": {
    "type": "message.created",
    "scene": "c2c",
    "messageId": "qq_msg_id_123",
    "sender": {
      "id": "user_openid_xxx",
      "name": "可选显示名",
      "username": "可选用户名"
    },
    "conversation": {
      "id": "user_openid_xxx"
    },
    "text": "/report text",
    "command": {
      "name": "report",
      "args": ["text"],
      "rawArgs": "text",
      "matchedRoute": "/report"
    },
    "attachments": [
      { "type": "image", "url": "https://...", "mimeType": "image/jpeg", "size": 1024, "width": 800, "height": 600 }
    ],
    "replyTo": { "refMsgIdx": "REFIDX_xxx", "msgIdx": "REFIDX_yyy" }
  },
  "reply": {
    "endpoint": "https://bot.example.com/v1/replies",
    "token": "rpl_eyJ...",
    "expiresAt": "2026-12-29T09:15:00.000Z",
    "maxMessages": 4
  }
}
```

**字段说明**：
- `bot.platform`：`"qq"` 或 `"telegram"`（未来可扩展）。
- `event.scene` 支持 `c2c`（私聊）、`group`（群聊）、`channel`（频道）和 `channelDm`（QQ 频道私信）。
- `event.conversation.id` 是出站所用的会话 ID。QQ 对应 `user_openid`、`group_openid`、子频道 `channel_id` 或私信会话 `guild_id`。Telegram 各场景都使用 `chat.id`。
- `event.conversation.threadId`（可选，仅 Telegram）：当消息来自开启了话题模式（Forum）的超级群话题或开启了话题模式的私聊（`is_topic_message: true`）时，包含 `message_thread_id`。网关回复（同步、`/v1/replies` 异步回调、长任务 `pendingNotice`）会自动携带该 `threadId`，将回复发回原话题。
- `event.sender.id`：平台内稳定发送者标识（QQ `user_openid` / `member_openid`，Telegram `from.id`）。
- `event.command`：
  - 命中前缀（如 `/demo report text`）时：`name = "report"`，`args = ["text"]`，`rawArgs = "text"`，`matchedRoute = "/demo"`；
  - 命中别名（如 `/report text`）时：`name = "report"`，`args = ["text"]`，`rawArgs = "text"`，`matchedRoute = "/report"`；
  - 命中 `default` / `exclusive` 兜底且非 `/` 开头文本时：`command = null`（Worker 直接读 `event.text`）。
- `reply.maxMessages` 是本次被动回复的额度。QQ 单聊为 4 条，群聊默认为 5 条，已配置扩展额度的群为 50 条，Telegram 为 20 条。实际发送的普通 `pendingNotice`、媒体组内每项和 Telegram Markdown 的每段都占用额度。
- `event.text`：QQ 单聊取平台正文；QQ 群聊仅在平台 `mentions` 标记 `is_you: true` 确认是机器人自身时剥离开头的 `@机器人` 前缀，**正文中或开头用户 `@` 的其他成员（如 `<@member_openid>`）都会保留**（群场景 `mentions` 非空时其结构见 `event.mentions`）。
- `mentions`（可选）：消息中明确 `@` 的其他用户列表（QQ 群聊场景由平台 `mentions` 提供，已排除机器人自身）。
- `replyTo`（可选）：QQ 消息上下文索引（`refMsgIdx` 为被引用消息索引，`msgIdx` 为当前消息索引；注意非引用消息也可能带有 `msgIdx`，判断是否引用回复请看 `refMsgIdx` 或 `raw.message_type === 103`）。
- `raw`（可选但默认提供）：**平台原始消息对象透传**，供需要完整平台字段的 Worker 直接使用，无需网关逐个包装字段：
  - **QQ**：原始 `payload.d`（含 `msg_elements` 引用/嵌套消息原文、`ark_data`、`nudge`、`message_type`、`mentions`、完整 `attachments` 等）。唯一处理：`message_scene.ext` 中形如 `auth_token=...` 的平台鉴权令牌项会被剥除（防止泄露平台上下文令牌），`msg_idx`/`ref_msg_idx` 等其他项原样保留。
  - **Telegram** 透传原始 `message`、`channel_post` 或对应编辑对象，包含实体、引用和媒体字段。带参数的 `/start <payload>` 在编辑事件中会被脱敏。在 `reply_to_message`（含嵌套引用）中，只有匹配 `startPrefixes` 授权的 Worker 会收到深链参数。
- **非文本内容路由**：当消息只有视频/语音/贴纸/文件/纯引用（`text` 为空）时，无法匹配命令路由，会直接投递给当前场景 `default`/`exclusive` Worker（`command: null`）；若当前场景只有 `commands` 授权则安静忽略（不向群里发「未识别指令」提示）。TG 的入群/退群/改群名/置顶等纯管理服务事件仍然忽略。

#### 编辑、按钮点击与会话事件

- Telegram 的 `edited_message` 和 `edited_channel_post` 投递为 `message.edited`，保留原消息 ID。QQ 好友、群成员、进退群与推送设置等事件投递为 `conversation.updated`。Worker 可用 `event.platformEvent` 区分平台事件名。
- Go 网关把 Telegram `my_chat_member` 和 `chat_join_request` 投递为 `conversation.updated`，把 `message_reaction` 投递为 `message.reaction`。这三种事件的 `reply.canReply` 均为 `false`。匹配对应 Manifest `events` 的 Worker 可用 `event.raw` 读取原始事件对象。对已有 Telegram Bot 执行「同步 TG」以更新 Webhook 订阅。Telegram 要求 Bot 有相应权限才会发送加群申请和回应事件。
- 按钮点击投递为 `interaction.created`，`event.interaction` 包含 `id`、`data` 和可选的 QQ `buttonId`。网关为聊天消息内的 Telegram `reply_markup.inline_keyboard[].callback_data` 和 QQ 自定义 `keyboard` 中 `action.type = 1` 的 `action.data` 保存 7 天的 SQLite 路由，收到点击后把原数据交回发出按钮的 Worker。Telegram `callback_data` 须为 1～64 字节。Telegram Bot 的回调需携带关联的聊天消息。
- 无专属路由的事件匹配当前场景中声明了该事件的 Worker，受 Grant 优先级和独占规则约束。专属路由过期或授权被撤销时，网关丢弃该回调。
- 当 `reply.canReply === false` 时，该事件只用于通知或操作 API。收到过期 QQ 消息时也会标记此字段。

### 3.3 Worker 的三种合法响应

网关请求默认超时为 `WORKER_TIMEOUT_MS`（15 秒）。Worker 应尽快返回以下三种响应之一：

1. **同步快回复（HTTP `200`）** — 适合耗时短的命令，无需反调出站 API：
   ```json
   {
     "action": "reply",
     "messages": [
       { "type": "text", "text": "绑定成功！" }
     ]
   }
   ```
   `messages` 至少包含一条消息，媒体组按组内条目数校验 `reply.maxMessages`。网关按数组顺序发送。QQ 群消息可在响应根字段指定 `"delivery": "private"`。

2. **异步长任务（HTTP `202`）** — 适合需要数秒到数分钟的后台任务（如 Cloudflare Workflows、渲染、爬虫、LLM）：
   ```json
   {
     "action": "defer",
     "pendingNotice": {
       "delayMs": 2500,
       "message": { "type": "text", "text": "正在处理，请稍候…" }
     }
   }
   ```
   - `pendingNotice` 可选；`delayMs` 会被钳制在 `250..30000` 毫秒。
   - **提前取消与有序排号**：如果 Worker 在 `delayMs` 之内已经通过 `POST /v1/replies` 发回正式回复，网关自动取消 `pendingNotice`；如果 `pendingNotice` 已发出（占用 `msg_seq=1`），随后到达的正式回复会在同一会话串行队列中自动分配 `msg_seq=2`，不会乱序或撞号。
   - **连接中断保护**：如果 Worker 已先通过 `POST /v1/replies` 成功发回消息，随后原始入站 HTTP 连接才出错，网关不会重复发送“服务暂时不可用”。

3. **静默忽略（HTTP `204` 或 `200 {"action":"ignore"}`）** — 不向用户发送任何消息。

Telegram 按钮回调的 HTTP `200` 响应可以附带 `callbackAnswer`。例如 `{ "action": "ignore", "callbackAnswer": { "text": "已收藏", "showAlert": false } }`。`text` 最多 200 个字符，默认显示 Toast，`showAlert: true` 显示弹窗。网关最多等待两秒，超过时限、未匹配 Worker 或未收到反馈文本时会发送空应答。每次点击只调用一次 `answerCallbackQuery`，晚到的普通回复仍按原流程处理。

---

## 4. 通用消息结构（`OutboundMessage`）

适用于同步 `reply.messages`、`pendingNotice.message`、`POST /v1/replies` 与 `POST /v1/bots/:botId/messages`：

### 文本消息（纯文本 / Markdown）

```json
{
  "type": "text",
  "text": "**今日报告** 已生成：\n- 指标 A：+12%\n- 指标 B：持平",
  "format": "markdown",
  "suggestPrompts": ["展开详情", "换个口径统计"],
  "isWakeup": false
}
```

- `text`：必填，不能为空白。
- `extraBody`（可选，纯对象，JSON 序列化后 UTF-8 ≤32 KiB）：**平台原生字段透传**。网关会把它浅合并进发往平台的发消息请求体，用于传递网关尚未内置建模的平台原生参数：
  - **QQ**（合入 `/messages` JSON）：例如 `keyboard`（内嵌键盘模板或自定义布局）、`message_reference`（引用展示 `{ "message_id": "REFIDX_..." }`）等。
  - **Telegram**（合入方法参数 JSON 或 multipart）支持 `parse_mode`（`"HTML"` / `"MarkdownV2"`）、`entities`、`reply_markup`、`link_preview_options`、`disable_notification`、`protect_content` 等。
  - **安全边界（网关保留字段不可被覆盖）**：为保护配额、去重和防越权，网关强制忽略/覆盖 `extraBody` 中的路由与载荷字段——QQ 忽略 `msg_type`/`content`/`markdown`/`media`/`msg_id`/`msg_seq`/`event_id`/`is_wakeup`/`suggest_prompt`；TG 忽略 `chat_id`/`text`/`caption`/`photo`/`video`/`voice`/`document`/`message_thread_id`/`reply_parameters` 等。当出站本身就是被动回复（带 `replyToMessageId`/`msg_id`）时始终按当前消息回复。
- `format`：可选，`"plain"`（默认）或 `"markdown"`。
  - **QQ**（群聊与单聊均支持原生 Markdown，无需模板 ID）：`"markdown"` 时以 `msg_type: 2` + `markdown: { content: text }` 发送（官方规定传 `markdown` 时 `content` 留空，网关会自动处理）；`"plain"` 或省略时以 `msg_type: 0` 纯文本发送。Markdown 语法与内容安全仍由 QQ 平台审核，语法非法或含不支持链接会被平台明确拒绝。
  - **Telegram（Go 网关）**：`markdown` 以安全的 Telegram HTML 渲染，支持标题、粗体、斜体、删除线、代码、列表、引用和公开 HTTP(S) 链接。图片显示替代文本。每段可见文本最多 4096 个 UTF-16 单位，原始 HTML 最多 32 KiB。无法放入单段的超长链接保留链接文字。按钮和引用显示在首段。主动传入 `extraBody.parse_mode` 或 `entities` 时使用原生格式，由 Worker 控制长度。长消息返回按发送顺序排列的 `messageIds`。后续分段失败会返回已确认的 ID 和 `partial: true`，相同 `Idempotency-Key` 重放该结果。
- `suggestPrompts`（可选，仅 QQ 单聊文本/Markdown 生效）：1~3 条自动建议回复文本，每条非空且不超过 20 个字（码点）。网关映射为官方 `suggest_prompt: [{ "text": "..." }]`；点击后用户端会直接发送该建议文本。注意网关入口会对所有出站消息做**统一格式校验**（格式非法在任何场景都返回 `400 INVALID_MESSAGE` / `INVALID_PAYLOAD`），格式合法但用于群聊、Telegram 或其他不支持的场景时会自动忽略、不下发。
- `verifyImageResources: true` 在 QQ Markdown 中启用 `force_verify_image_resource`。QQ 素材链接可写为 `![说明 #800px #400px](qqbot-media://image/v1/…)`。
- `isWakeup`（可选，仅 QQ 单聊**主动消息**生效）：设为 `true` 时映射为官方互动召回消息 `is_wakeup: true`——用户主动与机器人对话后 30 天内分 4 个周期（当天、1~3 天、3~7 天、7~30 天）各可下发 1 条召回消息，不受普通主动消息开关限制。
  - 仅限 `POST /v1/bots/:botId/messages` 主动推送且 `scene: "c2c"` 的 QQ Bot；在该主动推送 API 中向其他平台或群场景传 `isWakeup: true` 会返回 `400 INVALID_PAYLOAD`（被动回复接口 `/v1/replies` 与 `pendingNotice` 中的 `isWakeup` 会被安全忽略，不会报错也不会下发）。
  - 被动回复（`msg_id` 存在）永远不会携带 `is_wakeup`（与官方 `msg_id`/`event_id` 互斥规则一致）；媒体上传失败的 `fallbackText` 降级消息也**不会**携带 `is_wakeup`，避免意外消耗 30 天召回配额。
  - 每个周期上限与触达资格由 QQ 平台判定，超出周期次数会返回平台明确错误（如 `40034122` 召回已达上限）。

### Telegram 投票（Go 网关）

在回复或主动推送的 `message` 里传入 `type: "poll"`、`question`（1～300 字符）和 `options`（1～12 个字符串，各 1～100 字符）。可选 `anonymous`、`multipleAnswers` 和 `extraBody`。提供从 0 开始的 `correctOptionIds` 数组时发送测验投票。成功返回 `messageId` 和 `pollId`。

### 媒体消息（图片 / 文件）

```json
{
  "type": "media",
  "mediaType": "image",
  "media": { "mediaId": "med_0123456789abcdef0123456789abcdef" },
  "text": "可选附带说明文字",
  "fallbackText": "可选降级纯文本（不带 extraBody）。QQ：仅媒体上传本身失败（尚未发送任何消息）时降级发送，发媒体消息本身返回超时/5xx/限流/202审核中等错误时绝不追加；Telegram：平台明确 4xx 拒绝媒体参数（如语音编码不受支持）且非 403/429/超时/5xx 时降级发送",
  "fileName": "可选文件名（如 report.png）"
}
```

- `mediaType` 可为 `image`、`video`、`voice` 或 `file`。Telegram 还接受 `audio`（`sendAudio`）、`animation`（`sendAnimation`）、`sticker`（`sendSticker`）和 `videoNote`（`sendVideoNote`）。
  - **Telegram**：`image` → `sendPhoto`（字段 `photo`）；`video` → `sendVideo`（字段 `video`，可经 `extraBody` 传 `duration`/`width`/`height`/`supports_streaming`）。**官方大小限制**：用 `mediaId` 上传走 `multipart/form-data` 时图片最大 10MB、视频/文件最大 50MB；用 `media.url` 让 Telegram 服务器拉取 URL 时图片最大 5MB、视频/文件最大 20MB（超过请用 `mediaId` 上传）；`voice` → `sendVoice`（字段 `voice`，需 opus/ogg、mp3 或 m4a 音频，可经 `extraBody` 传 `duration`）；`file` → `sendDocument`（字段 `document`）。`text` ≤1024 字符作为 `caption`（可用 `extraBody.caption_entities` 传格式化实体），超长拆成后续文本。`extraBody` 在 URL 模式下合入 JSON，在 `mediaId` 上传模式下合入 `multipart/form-data`（对象/数组自动 `JSON.stringify`，布尔/数字转字符串）。视频自定义封面可在 `extraBody.cover` 传已有的 Telegram `file_id` 或 HTTP URL 字符串（官方 `cover` 参数支持字符串引用）；通过 `attach://...` 额外上传本地缩略图文件（如 `thumbnail` 文件上传）未建模，普通缩略图由平台自动生成。
  - **QQ**：官方富媒体统一流程（先 `/files` 上传拿 `file_info`（`srv_send_msg=false`），再 `/messages` 以 `msg_type=7` + `media: { file_info }` 发送）：
    - `image` → `file_type: 1`（支持 png/jpg/gif/webp/bmp，直接展示图片，平台软限 20MB）；
    - `video` → `file_type: 2`（支持 mp4，显示视频封面可播放，平台软限 30MB）；
    - `voice` → `file_type: 3`（支持 silk/mp3/wav/ogg，显示为语音条，平台软限 20MB）；
    - `file` → `file_type: 4`（任意文件卡片，200MB）。
    - `extraBody` 合入发消息 `/messages` 请求体（例如 `keyboard`、`message_reference`）。
    - **QQ 上传方式（内置官方分片上传，彻底规避跨境 URL 拉取与 base64 限制）**：获取 `file_info` 全部在网关侧以 `srv_send_msg=false` 完成，拿到 `file_info` 后才调 `/messages`（`msg_type=7`）发消息。Worker 传 `mediaId`（经 `/v1/media` 上传）或公网 `media.url` 时按类型与大小自动选择通道：
      - **分片上传（`upload_prepare` → COS 预签名 PUT → `upload_part_finish` → `/files` 携带 `upload_id` 合并）**：适用于 `mediaType: "file"`（如 ZIP 分卷包）、大于 `5MiB` 的文件、语音/视频大文件，以及 URL 拉取/直传失败后的回退。分片接口严格按当前场景使用单聊 `/v2/users/{openid}/...` 或群聊 `/v2/groups/{openid}/...`（单群不混用）。预签名 COS PUT 不携带 QQ Token，并发严格受 `upload_config.concurrency`（上限 4）控制；按官方 `qqbot-agent-sdk` 模型，每个并发槽位内串行执行「COS PUT → `upload_part_finish`」，分片确认成功后才领取下一分片。`upload_part_finish` 的 `40093001`（BDH 分片转存中/异常可重试）按 `upload_config.retry_delay`（默认 1s，夹在 1–10s）固定间隔持续重试直至 `upload_config.retry_timeout` 预算耗尽（不重复 PUT 该分片），其他可重试错误最多重试 3 次；任一分片最终失败或超时即取消剩余上传并绝不合并。
      - **URL 拉取**（`/files` 传 URL）：仅用于 `≤5MiB` 的图片。使用网关自签短链 `/media/:token`（传 `mediaId` 且配置了 `PUBLIC_BASE_URL`）时，若 URL 拉取失败，`>1MiB` 回退分片上传、`≤1MiB` 回退 `file_data`（终态业务拒绝如 `40093002` 直接原样抛出）。使用 Worker 传入的外部 `media.url` 时，QQ 拉取的临时网络/超时/5xx/429 失败会按既有契约返回 `503` 供同 `Idempotency-Key` 重试；仅当 QQ 以非额度类明确 4xx 拒绝拉取该 URL 时，才由网关下载后走分片上传。
      - **`file_data` base64 直传**：仅用于 `≤1MiB` 的小图片/语音（规避 QQ 内部代理对超过约 1.5MB base64 报 `850012` 的实测问题）；遇 `850012` 自动转分片上传。遇到明确的终态业务拒绝（如 `40093002` 日额度上限、`850031` 超硬限、`850019` 格式不支持）时，网关不会盲目换通道重试同一无效载荷（外部图片 `media.url` 遇到非额度类 4xx 仍可由网关下载后用分片上传重试一次，若分片阶段仍报 `850019`/`40093002` 等终态错误，未提供 `fallbackText` 时返回 `422 DELIVERY_REJECTED`，提供且降级文本发送成功时返回 `200` 并带 `fallbackUsed: true`）。
      - **大小与降级规则**：`mediaType: "image"` 超过 20MiB、`"video"` 超过 30MiB、`"voice"` 超过 20MiB 时，按官方「超过软限制降级为文件类型上传」规则以 `file_type=4` 文件卡片发送。硬上限 200MB（`media.url` 由网关下载中转时分片下载内存保护上限为 100MB）。Worker 传入的初始 `media.url` 必须是公网 **`https:`** 直链（协议 v1 入口仅接受 `https:`）；网关下载时最多跟随 3 跳重定向（每跳需为公网 `http(s)` 且非内网/环回/链路本地地址，拒绝带内嵌凭据的 URL），并**拒绝 `206 Partial Content` / `Content-Range` 部分响应**（防止把只返回首块的源站响应当作完整 ZIP 发送残缺文件）。
      - **媒体句柄缓存与并发预上传**：对 Worker 通过 `/v1/media` 上传到网关的 `mediaId`（非外部 URL）且在私聊/群聊（`c2c`/`group`）场景发送的媒体，网关会按 `(Bot AppID, 会话类型, file_type, 文件 MD5, 文件大小)` 将 QQ 返回的 `file_info` 缓存在 SQLite（`qq_media_files` 表）中。缓存有效期遵循 QQ 返回的 `ttl`（扣除安全余量上限 7 天；`ttl=0` 按 7 天保守缓存，未返回 `ttl` 按 24h 处理；小于 15 秒的短有效期不缓存）。命中缓存时跳过上传直接发消息（监控中 `mediaPath` 显示为 `cache`）；若使用缓存句柄发消息被 QQ 明确拒绝为 `304080`（`file_info` 句柄过期），网关会自动清除该缓存、重新上传一次并用**同一个 `msg_seq`** 重发一次（其他如超时/5xx/配额 `40093002` 错误绝不触发缓存重传，避免重复投递）。Worker 通过 `replyToken` 异步回复本地媒体时，网关会在获取会话互斥锁之前先并行预上传 `file_info`（只读鉴权与额度预检通过后才预上传，`srv_send_msg=false` 不实际向用户发消息；预上传记录为 `prepareMedia (image)` 等操作并归入同一请求链路），会话锁内只负责串行发送 `/messages` 以严格保持消息顺序。
      - **失败语义与重试**：分片上传全程处于消息发送前的准备阶段（未向用户投递任何消息），因此上传失败绝不占用 `msg_seq`、绝不写 `unknown` 幂等缓存。`40093001`（BDH 通道异常）/`850027`/`850012` 及网络/超时/5xx/429 返回 `503 DELIVERY_RETRYABLE`（Worker 可用**同一 `Idempotency-Key`** 安全重试）；`40093002`（当日文件容量上限）、`850019`（格式不支持）、`850031`（超 200MB 硬限）等明确业务拒绝返回 `422 DELIVERY_REJECTED`（`retryable: false`，不再自动重试）。带 `fallbackText` 时上传阶段失败仍会降级发送纯文本；一旦 `file_info` 已拿到并进入 `/messages` 发消息阶段，任何超时/5xx/429/202 审核都不会追加 `fallbackText`（防重复发送）。
- `media` 支持以下来源。
  - `{ "mediaId": "med_..." }`：先通过 `POST /v1/media` 上传后返回的临时媒体 ID（推荐，无需暴露公网图床）；
  - `{ "url": "https://..." }`：公网 `https://` 直链（协议 v1 入口仅接受 `https:`；QQ 大文件/视频/语音/文件类型会先由网关下载再分片上传至 COS，因此需确保该 URL 从网关服务器可访问且返回完整 `200` 响应）。
  - `{ "fileId": "telegram_file_id" }`：使用同一个 Telegram Bot 已收到或发送的文件 ID 直接重发。
  - [Telegram 视频便笺](https://core.telegram.org/bots/api#sendvideonote)须使用 `mediaId` 或 `fileId`。传 `media.url` 会返回 `422 DELIVERY_REJECTED`，即使提供了 `fallbackText`。
- **QQ 与 Telegram 的 `fallbackText` 差异**：QQ 只在媒体**准备阶段**（`/files` URL 拉取 / base64 直传，或 `upload_prepare` / COS PUT / `upload_part_finish` / 分片合并 `/files` 分片上传，均保持 `srv_send_msg=false`，确定没有任何消息发给用户）失败时发送 `fallbackText`；一旦进入 `/messages` 发媒体消息阶段，任何超时、5xx、429 或 202 异步审核结果都会原样向上抛出，绝不追加 `fallbackText`。Telegram 在 `sendPhoto`/`sendDocument` 返回明确的非 403/429 `4xx` 参数错误（如图片尺寸非法 `PHOTO_INVALID_DIMENSIONS`）时会补发 `fallbackText`，但在超时、5xx、429 或 403（机器人被封禁/踢出）时不会补发。
- **Telegram 长说明行为**：当 `text` 超过 Telegram 1024 字符的 caption 上限时，网关先发图片再补发一条纯文本；若图片已成功送达但补发长文本失败，网关返回 `200 { "ok": true, "messageId": "...", "partial": true }`（不触发 `fallbackText`，也不会让同 `Idempotency-Key` 重试重发图片）。
- 平台明确拒绝媒体且符合降级条件时，网关可发 `fallbackText`。发送阶段超时、5xx 或 429 时，返回结构化的 `deliveryState`（见 5.7）。

### Telegram 媒体组

```json
{
  "type": "mediaGroup",
  "media": [
    { "mediaId": "med_0123456789abcdef0123456789abcdef" },
    { "mediaType": "video", "fileId": "existing_telegram_video" }
  ],
  "text": "相册说明",
  "extraBody": { "disable_notification": true }
}
```

- `media` 按展示顺序提供 2～10 项，来源支持 `mediaId`、HTTPS 直链和 Telegram `fileId`。默认 `mediaType` 为 `image`，照片和 `video` 可以混排，`file` 和 `audio` 分别成组。通过 `mediaId` 上传时，单张照片上限 10 MiB，其余每项上限 50 MiB。 [Telegram Bot API](https://core.telegram.org/bots/api#sendmediagroup)
- 顶层 `text` 用作首项的说明，组内每项可单独提供 `text`，各限 1024 字符。`extraBody` 可传 `disable_notification`、`protect_content` 等整组参数。
- 异步回复和主动推送成功时返回 `messageIds`，`messageId` 是首项 ID。异步回复的 `seq` 是首项回复序号。组内每项都占额度，额度不足时整组拒绝。发送状态未知时整组预留额度，带 `Idempotency-Key` 的异步或主动请求用同键重放可查询已缓存的结果。
- `mediaGroup` 用于 Telegram Bot。对 QQ Bot 调用异步或主动出站时返回 `422 DELIVERY_REJECTED`。

### QQ 图文卡片与输入状态

- `{ "type": "card", "title": "今日报告", "description": "报告已更新", "url": "https://example.com/report", "imageUrl": "https://example.com/cover.png" }` 适用于 QQ 单聊和群聊。标题和摘要分别限 50 和 200 字符，两条链接须为不超过 1024 字符的 HTTPS 地址。
- `{ "type": "typing", "durationSeconds": 10 }` 适用于 QQ 单聊、Telegram 私聊和群聊。QQ 的持续时长可设为 1～60 秒，默认 10 秒，被动发送时占用一条回复额度。Telegram 使用平台持续时长，异步输入状态不占用回复额度。

---

## 5. 出站 API（Worker → Gateway，`/v1/*`）

所有接口均需携带 `Authorization: Bearer <apiToken>`。

### 5.1 查询可见 Bots：`GET /v1/bots`

仅返回当前 Worker 被授权且处于启用状态的 Bot 列表：

```json
{
  "bots": [
    {
      "id": "qq-main",
      "platform": "qq",
      "label": "主力 QQ Bot",
      "inboundMode": "commands",
      "allowedScenes": ["c2c", "group"],
      "allowProactive": true,
      "allowManage": true,
      "proactiveScenes": ["c2c"]
    }
  ]
}
```

### 5.2 上传临时媒体：`POST /v1/media`

将原始二进制流直接作为 HTTP Body 发送：

- **Headers**：
  - `Content-Type`（必填）：允许所有常见非脚本类媒体 MIME —— `image/*`（不含 `image/svg+xml`）、`video/*`、`audio/*`（如 `video/mp4`、`audio/ogg`、`audio/mpeg`、`audio/wav`），以及 `application/pdf`、`text/plain`、`application/json`、`application/octet-stream`、常见 Office 文档与压缩包 MIME。其他类型（如 `text/html`、`image/svg+xml`、`application/javascript` 等可在 `/media/:token` 直链触发脚本执行的类型）返回 `415 UNSUPPORTED_MEDIA_TYPE`。
  - `X-File-Name`（可选）：建议文件名。
- **限制**：默认单文件上限 `50 MiB`（可用环境变量 `MEDIA_MAX_BYTES` 调整，超限返回 `413 MEDIA_TOO_LARGE`），总缓存池上限默认 `512 MiB`（可用 `MEDIA_MAX_TOTAL_BYTES` 调整，写满时按最旧文件淘汰），默认有效期 `5 分钟`（`MEDIA_TTL_MS` 可调）；`mediaId` 与上传它的 `workerId` 强绑定，其他 Worker 不可引用。
- **响应（`201 Created`）**：

```json
{
  "mediaId": "med_9a1b2c3d...",
  "contentType": "image/png",
  "size": 148290,
  "expiresAt": "2026-12-29T08:20:00.000Z"
}
```

### 5.3 发送异步被动回复：`POST /v1/replies`

- **Headers**：
  - `Content-Type: application/json`
  - `Idempotency-Key`（强烈建议）：`^[A-Za-z0-9._:-]{1,128}$`，24 小时内去重（同时保护并发在途请求与已完成重试，防止 Workflow 重试发重消息）。
  - **投递结果未知的幂等保护**：当平台返回网络超时/5xx 等 `deliveryState: "unknown"` 错误时，网关会**把该失败结果也记录在该 `Idempotency-Key` 下**。后续携带同一 `Idempotency-Key` 重试会返回相同的失败响应而**不会再次调用平台 API**（防止第一条实际已送达时发重）。只有平台明确拒绝（`deliveryState: "rejected"`，确认未送达）或Worker换用新的 `Idempotency-Key` 时才可能发起新投递。
- **Body**：

```json
{
  "replyToken": "rpl_eyJ...",
  "message": {
    "type": "media",
    "mediaType": "image",
    "media": { "mediaId": "med_9a1b2c3d..." },
    "text": "最新报告已生成",
    "fallbackText": "纯文本报告降级内容"
  }
}
```

- **响应（`200 OK`）**：

```json
{
  "ok": true,
  "seq": 2,
  "messageId": "platform_msg_id",
  "fallbackUsed": false,
  "partial": false
}
```

- QQ 群消息可在请求根字段指定 `"delivery": "private"`，目标由签名事件绑定为原发言人。Grant 须同时允许 `group` 和 `c2c`，平台要求发言人已与 Bot 建立好友关系。群内和私聊回复共用原群消息的额度与序号。
- QQ 出站响应可能包含 `referenceId`，可供后续消息的 `extraBody.message_reference.message_id` 使用。

#### QQ 单聊流式回复

收到 QQ 单聊消息后，用同一个 `replyToken` 逐次调用 `POST /v1/replies`。从 `index: 0` 开始，每帧成功后再发下一帧，`format` 默认为 `markdown`，也可全程用 `plain`。

```json
{
  "replyToken": "rpl_eyJ...",
  "message": { "type": "stream", "index": 1, "text": "正在生成。\n这是完整结果。", "final": true }
}
```

每帧的 `text` 是截至该帧的完整正文，保留此前已展示的前缀。最后一帧设置 `final: true`。首帧占用一条回复额度，后续帧沿用同一个消息 ID 和 `seq`。每帧使用自己的 `Idempotency-Key`。若发送结果未知，网关保留该序号，后续帧会返回 `409 STREAM_CONFLICT`。

### 5.4 主动推送消息：`POST /v1/bots/:botId/messages`

需要该 `(botId, workerId)` 授权开启 `allowProactive = true` 且目标 `scene` 在 `proactiveScenes` 中。支持 `Idempotency-Key`。

- **Body**：

```json
{
  "scene": "c2c",
  "targetId": "user_openid_or_tg_chat_id",
  "threadId": 42,
  "message": {
    "type": "text",
    "text": "[Alert] 备份任务已完成"
  }
}
```

- `threadId`（可选，仅 Telegram）：要推送到的 Forum 话题 `message_thread_id`（正整数）。不传时推送到会话默认位置。

- **响应（`200 OK`）**：`{ "ok": true, "messageId": "..." }`。Telegram 相册另带 `messageIds` 数组。

### 5.5 平台动作 `POST /v1/bots/:botId/actions`

需要在 Grant 中开启 `allowManage`。会话操作须属于 `allowedScenes`，Telegram 转发和复制还要求源会话也在 `allowedScenes` 中，目标同时在开启了 `allowProactive` 的 `proactiveScenes` 中。Telegram 会校验群组和频道类型，支持数字聊天 ID 和平台接受的 `@username`。

```json
{
  "action": "copy",
  "scene": "group",
  "targetId": "-1000000000001",
  "source": { "scene": "channel", "targetId": "@example_channel" },
  "messageIds": ["11", "12"],
  "threadId": 42
}
```

| 平台 | `action` | 字段 |
| --- | --- | --- |
| QQ / Telegram | `deleteMessages` | `scene`、`targetId`、`messageIds`。QQ 单次 1 条，Telegram 单次 1～100 条 |
| Telegram | `pin` / `unpin` | `scene`、`targetId`、`messageId`。`pin` 可加 `silent: true` |
| Telegram | `editText` / `editCaption` / `editKeyboard` | `scene`、`targetId`、`messageId`、可选 `extraBody`。前两者还需 `text`，清除键盘可省略 `extraBody` |
| Telegram | `editMedia` | `scene`、`targetId`、`messageId`、`message`（媒体消息，支持照片、视频、动画、音频和文档） |
| Telegram | `forward` / `copy` | 目标 `scene` / `targetId`、`source` 会话、1～100 个 `messageIds`，可选目标 `threadId` |
| Telegram | `setMessageReaction` | `scene`、`targetId`、`messageId`，提供 `emoji` 或 `customEmojiId` 设置一个回应，两者都省略时清除回应。可选 `isBig` |
| Telegram | `getChatMember` / `groupMember` | `scene`、`targetId`、`memberId`。`groupMember` 限群聊 |
| Telegram | `banChatMember` / `unbanChatMember` | 群聊或频道、`targetId`、`memberId`。封禁可传 RFC 3339 `until` 和 `revokeMessages`。解封仅作用于已封禁成员 |
| Telegram | `setGroupMute` | 适用于超级群内的普通成员。传 `targetId`、`memberId` 和 `operation`（`add` / `update` / `del`）。增加或更新时传 30 秒至 366 天内的 RFC 3339 `until`。`del` 清除该成员的单独限制，恢复群默认权限 |
| Telegram | `approveChatJoinRequest` / `declineChatJoinRequest` | 群聊或频道、`targetId`、申请者的 `memberId`（入站 `event.sender.id`） |
| QQ | `groupMembers` / `groupJoinRequests` | `scene: "group"`、`targetId`、可选 `cursor`，申请列表另可传 `limit`（1～50） |
| QQ | `groupMember` / `groupMuteStatus` | `scene: "group"`、`targetId`，查单个成员时加 `memberId` |
| QQ | `setGroupMute` | `scene: "group"`、`targetId`、`memberId`、`operation`（`add` / `update` / `del`），增加或更新时还需 30 天以内的 RFC 3339 到期时间 `until` |
| QQ | `decideGroupJoinRequest` | `scene: "group"`、`targetId`、`memberId`、`requestId`、`decision`（`approve` / `decline`），拒绝时可加 `reason` |
| QQ | `openChannelDm` | `scene: "channelDm"`、源频道 ID `targetId`、`userId`。返回的 `guild_id` 是后续收发私信的会话 ID |

成功响应为 `{ "ok": true, "data": ... }`。QQ 查询可用返回的 `next_cursor` 翻页。Telegram 编辑返回 `data.messageId`，转发或复制返回 `data.messageIds`，当平台跳过部分消息时同时返回 `data.partial: true`。有副作用的动作可携带 `Idempotency-Key`。实际操作还受平台 Bot 权限和消息时效约束。

#### QQ Markdown 图片管理

先通过 `POST /v1/media` 上传图片，再传同一个 Worker 获得的 `mediaId`。

```json
{
  "action": "uploadMarkdownImage",
  "destination": "qq",
  "mediaId": "med_0123456789abcdef0123456789abcdef"
}
```

- `destination: "qq"` 上传到当前 QQ Bot 的素材库，返回 `data.image_id` 和 Markdown 可用的 `data.url`（`qqbot-media://`）。`listMarkdownImages` 可加 `cursor`，`deleteMarkdownImage` 传 `imageId`。素材链接与 Bot 绑定。
- `destination: "imageHost"` 使用环境变量配置的图床，默认服务为 `media.moeblue.top`。返回 `data.assetId` 和 `data.publicUrl`。上传走图床的会话及短期令牌接口，按文件哈希复用已入库的图片。公网素材通过图床现有后台管理。
- 支持 PNG、JPEG、GIF 和 WebP，网关会校验二进制文件头。QQ 素材上限 10 MiB，图床上限 50 MiB，两者都受网关临时媒体上传额度约束。

### 5.6 下载入站附件 `POST /v1/media/inbound`

传入 `{ "replyToken": "rpl_eyJ...", "fileId": "..." }`，其中 `fileId` 取自同一事件的 `event.attachments[].fileId`。网关校验 Worker、Bot、场景和令牌有效期，成功后返回 `application/octet-stream` 二进制流。Telegram Bot Token 留在网关服务端，云端 Bot API 下载上限为 20 MiB。Go 网关也支持 QQ 公网附件，上限 100 MiB。QQ 附件的 URL 由入站事件签发，Worker 用同样的 `fileId` 请求即可。

### 5.7 常见错误码

| HTTP | `code` | 含义与建议处理 |
| --- | --- | --- |
| `400` | `INVALID_JSON` / `INVALID_MESSAGE` / `INVALID_PAYLOAD` / `INVALID_ACTION` / `INVALID_IDEMPOTENCY_KEY` | 请求体或幂等键格式非法，勿原样重试 |
| `401` | `UNAUTHORIZED` / `INVALID_REPLY_TOKEN` | `apiToken` 无效或 `replyToken` 签名失效/过期（终态，停止重试） |
| `403` | `FORBIDDEN` / `GRANT_REVOKED` / `SCENE_FORBIDDEN` | 无权操作该 Bot、场景或 `replyToken` 不属于此 Worker（终态） |
| `404` | `BOT_NOT_FOUND` / `BOT_UNAVAILABLE` | 目标 Bot 不存在或已禁用（终态） |
| `409` | `IDEMPOTENCY_CONFLICT` | 同一 `Idempotency-Key` 被复用于不同的操作或载荷 |
| `409` | `STREAM_CONFLICT` | 流式分片序号、格式或流状态不匹配 |
| `413` / `415` | `MEDIA_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` | 媒体超限或 MIME 不支持 |
| `429` | `REPLY_LIMIT_EXCEEDED` | 超过该条消息的被动回复条数上限（终态） |
| `422` | `DELIVERY_REJECTED` / `DELIVERY_FAILED` | **平台明确拒绝投递或本地未发出即失败**（用户拒收 `40054013`、群未开主动消息 `40034105`、无好友关系 `40054004`、非群成员 `40034101`、每日 1000 条上限 `40034145/40034146`、媒体不存在等）。**终态，严禁原样重试**；响应体含 `retryable: false`、`deliveryState: "rejected"` |
| `502` | `DELIVERY_UNKNOWN` | **投递结果未知**（消息发送阶段的网络超时/连接中断、响应体读取失败或为空、HTTP 5xx 或 QQ `50000000~59999999` 经网关 2 次退避重试仍失败、QQ `201/202` 异步审核 `304023/304024` 等）：消息可能已到达平台。**一律 `retryable: false`、`deliveryState: "unknown"`**。若请求携带 `Idempotency-Key`，网关会缓存该结果，同键重放只会原样返回此 502 而不会重新调用平台。**切勿更换幂等键盲目重发**（被动回复场景下，网关已为结果未知的发送推进并持久化 `msg_seq`，避免后续回复撞号） |
| `503` | `DELIVERY_RETRYABLE` | **确定未发出、可安全用原幂等键重试的临时失败**：仅当 `deliveryState: "rejected"` 且 `retryable: true` 时出现——包括平台 `429` 限流（含 `retryAfter` 秒数，Telegram 取 `parameters.retry_after`），以及 QQ 媒体 `/files` **上传阶段**的超时或 5xx（上传 `srv_send_msg=false`，尚未调用 `/messages` 发消息，确定零投递）。网关**不会缓存**此类失败，Worker 按 `retryAfter` 或指数退避+抖动等待后，使用**同一个 `Idempotency-Key` 与原载荷**重试即会真正重新投递 |

**平台错误响应示例**（顶层 `code` 仍可区分，同时提供结构化的 `retryable` / `deliveryState` / `platformCode`）：

```json
{
  "ok": false,
  "code": "DELIVERY_REJECTED",
  "error": "QQ OpenAPI /v2/users/.../messages rejected (400, err_code=40054013): 用户拒收消息",
  "platform": "qq",
  "platformCode": 40054013,
  "retryable": false,
  "deliveryState": "rejected"
}
```

**停机保护**：网关收到 `SIGTERM`/`SIGINT`（如 Docker 更新重启）时，会立即停止接收新 Webhook 并返回 `503 + Retry-After: 10`（由 QQ/Telegram 平台稍后重推），同时等待已接收的后台任务在超时时间内完成投递后再关闭数据库与清理会话。`replyToken` 对应的 `msg_seq` 序号已持久化到 SQLite，进程重启后继续使用未过期 token 回复不会与重启前已发出的序号撞号。

---

## 6. 最小接入示例

### 示例 A：Cloudflare Worker 交互服务（Web Crypto，零依赖）

```ts
async function verifyGatewaySignature(secret: string, req: Request, rawBody: string): Promise<boolean> {
  const ts = req.headers.get("x-gateway-timestamp") ?? "";
  const sig = req.headers.get("x-gateway-signature") ?? "";
  if (!/^\d{1,20}$/.test(ts) || !sig.startsWith("v1=")) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 300) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${rawBody}`));
  const expected = "v1=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(sig)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export async function handleBotGateway(request: Request, env: { BOT_GATEWAY_SIGNING_SECRET: string }) {
  const rawBody = await request.text();
  if (!(await verifyGatewaySignature(env.BOT_GATEWAY_SIGNING_SECRET, request, rawBody))) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const action = request.headers.get("x-gateway-action");
  if (action === "ping") {
    return Response.json({
      ok: true,
      name: "MyService",
      description: "示例子站服务",
      manifest: {
        namespace: "demo",
        commands: [
          { name: "status", aliases: ["/status"], description: "查看服务状态", scenes: ["c2c", "group"] },
        ],
      },
    });
  }

  const envelope = JSON.parse(rawBody);
  if (envelope.event?.command?.name === "status") {
    return Response.json({
      action: "reply",
      messages: [{ type: "text", text: `服务运行正常（来自 ${envelope.bot.platform} / ${envelope.bot.id}）` }],
    });
  }
  return new Response(null, { status: 204 });
}
```

### 示例 B：纯主动推送脚本（发图 + 文本通知）

```bash
# 1. 上传图片换取 mediaId
MEDIA_ID=$(curl -fsS -X POST "https://bot.example.com/v1/media" \
  -H "Authorization: Bearer ${BOT_GATEWAY_API_TOKEN}" \
  -H "Content-Type: image/png" \
  -H "X-File-Name: report.png" \
  --data-binary @./report.png | jq -r '.mediaId')

# 2. 通过已授权的 Bot 推送给目标用户
curl -fsS -X POST "https://bot.example.com/v1/bots/tg-main/messages" \
  -H "Authorization: Bearer ${BOT_GATEWAY_API_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: daily-report-$(date +%F)" \
  -d "{\"scene\":\"c2c\",\"targetId\":\"123456789\",\"message\":{\"type\":\"media\",\"mediaType\":\"image\",\"media\":{\"mediaId\":\"${MEDIA_ID}\"},\"text\":\"每日报告已生成\",\"fallbackText\":\"每日报告已生成（图片发送失败）\"}}"
```

### 监控 Trace 模型（OpenTelemetry / Cloudflare Traces 风格）

- **Trace / Span 关系**：每个 Span 的 `id`（`spanId`）与 `traceId` 创建后不再被改写，子 span 通过 `parentId` 指向父 span `id`；跨进程调用（网关 → Worker → `/v1/replies`）通过 `replyToken` 携带的 `traceId` + `parentSpanId`（以及可选的 W3C `traceparent` 请求头）把回复请求归入原 `traceId` 并挂到对应父 span 下。已创建的祖先/兄弟 span 不会被回溯改写 `traceId`；跨 trace 的额外关联记录于 `links` 中，查询链路时后端同时拉取 `parentId` 关联的子树，保证链路完整。
- **Span 种类**：`incoming`（网关 HTTP / WebSocket 入口）、`routing`（消息路由）、`worker`（调用 Worker）、`platform`（平台投递/准备），以及细粒度的 `stage` 子 span（如 `upload_prepare`、每个分片的 `part N` 下的 `cos_put` 和 `upload_part_finish`、`upload_merge`、`gateway_url`、`base64`、`chunked_upload`、`download_external`、`send_message`）。`stage` span 拥有各自独立的起止时间，瀑布图能直接呈现并行重叠关系，不再只依赖累加 `timings`。顶层 span 仍保留聚合的 `timings` 字段以兼容旧视图。
- **结构化属性与事件**：`attributes` 只接受字符串、数字、布尔标量，使用点分键名（如 `http.request.method`、`http.response.status_code`、`media.bytes`、`media.path`、`cache.hit`），单 Span 属性总量上限 16KB（超限裁剪并记录 `gateway.warning.type: span_attributes_limit_exceeded`）；`events` 记录带相对偏移毫秒（`offsetMs`）的离散事件（如 `cache.hit`、`media.fallback`、`session.lock.acquired`），单 Span 最多 64 条。
- **查询参数**（`/admin/requests`）：
  - 传 `requestId`（span ID 或 trace ID，支持 36 位 UUID 或 32 位 hex）返回整条链路的全部 span（含跨 `traceId` 通过 `parentId` 挂载的后代）。
  - 默认（Spans 视图）只返回顶层业务 span 并计算其 P50/P95 与 `byKind`（`incoming`/`routing`/`worker`/`platform`），细粒度 `stage` 可通过 `kind=stage` 显式筛选。
  - 传 `view=traces` 返回 Cloudflare 风格的「Traces 列表」：每个 `trace_id` 一行摘要（根操作名、整条链路墙钟耗时、span 数、错误数、是否发生降级），默认过滤纯巡检 `POST ping`，`includePings=1` 可查看全部。
- **头采样**：环境变量 `TRACE_SAMPLE_RATE`（0–1，默认 1）控制入口 span 的头采样率；未命中的请求业务逻辑正常执行，但不记录 span。
