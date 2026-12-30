# Go 版 QQ 文件投递

这是 Go 迁移第一阶段。服务以只读模式打开 TypeScript 网关创建的 SQLite 数据库。Worker 使用现有 Bearer token，私聊和群聊的主动发送遵循各自的 Grant。

| 路径 | 用途 |
| --- | --- |
| `GET /health` | 检查 HTTP 服务 |
| `POST /v1/media` | 上传文件并取得仅当前 Worker 可用的 `mediaId` |
| `POST /v1/bots/{botId}/messages` | 用 `mediaId` 或公开 HTTPS URL 发送 QQ 文件，支持 `text` 和 `fileName` |

每个进程最多同时中转两份文件，单文件最多同时上传四个分片。外链文件最多 100 MiB，下载时边写磁盘边计算 QQ 所需的校验值。COS PUT 按分片读盘，失败后从原偏移重新读。合并只生成 `file_info`，网关重新检查 Worker、机器人凭据及 Grant 后再发消息。发送响应无法确认时返回 `502 DELIVERY_UNKNOWN`。

支持 `message.type=media` 和 `mediaType=file`。带有效 `Idempotency-Key` 的请求返回 `501 IDEMPOTENCY_UNSUPPORTED`。幂等、被动回复、其他 QQ 消息类型、`fallbackText`、`extraBody`、Telegram、管理台和监控仍由 TypeScript 服务提供。

## 本地运行

需要 Go 1.26 或更新版本。在环境中设置 `MASTER_KEY`，使用测试 SQLite 数据库和测试机器人凭据。

```bash
cd go-gateway
DB_PATH=/path/to/gateway-fixture.db MEDIA_DIR=/path/to/media-scratch go run .
```

默认监听 `127.0.0.1:8789`，可用 `HOST` 和 `PORT` 覆盖。上传缓存默认 50 MiB 单文件、512 MiB 总量、5 分钟 TTL，对应环境变量为 `MEDIA_MAX_BYTES`、`MEDIA_MAX_TOTAL_BYTES`、`MEDIA_TTL_MS`。服务的媒体 ID 在本进程内有效。

发送示例

```bash
curl -fsS http://127.0.0.1:8789/v1/bots/qq-bot/messages \
  -H "Authorization: Bearer $WORKER_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"scene":"group","targetId":"group-openid","message":{"type":"media","mediaType":"file","media":{"url":"https://example.com/archive.zip"}}}'
```

同机对照方法与结果见 [性能记录](../docs/performance.md#go-qq-文件投递验证)。
