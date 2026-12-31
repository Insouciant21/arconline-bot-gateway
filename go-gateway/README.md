# Go 网关

Go 后端提供 QQ 和 Telegram 的出入站、[Worker Protocol v1](../docs/protocol-v1.md) 和 Astro 管理台。运行时通过 `net/http` 提供 API 与静态文件，使用 `modernc.org/sqlite` 读写现有 SQLite 数据库。

本地构建见 [快速开始](../README.md#快速开始)。从仓库根目录运行时，管理台默认读取 `dist/admin-ui`，可通过 `ADMIN_UI_DIR` 覆盖。默认监听 `0.0.0.0:8787`，本地调试可设 `HOST=127.0.0.1`。Docker 镜像已包含管理台产物。

## 部署与回滚

每个网关实例独占自己的 SQLite 数据和临时媒体目录。切换时沿用原来的 `.env`、`./data` 和宿主机端口，保持 `MASTER_KEY` 和已配置的 `MEDIA_SIGNING_KEY` 一致。

1. 给当前容器使用的 Go 镜像打独立的回滚标签。使用 SQLite CLI 的 `.backup` 将 `./data/gateway.db` 备份到只有管理员可读的位置。
2. 构建新镜像，再用 Compose 重建容器。Compose 会为旧实例留出停止和处理在途投递的时间。
3. 检查 `/health`、登录管理台并确认已有 Bot、Worker、Grant 和请求历史可读。用授权的测试会话验证两个平台的收发。

```bash
docker compose build gateway
docker compose up -d --no-build --wait gateway
```

回滚时将 `GATEWAY_ROLLBACK_IMAGE` 设为发布前保存的镜像标签，用该镜像重建服务并继续读取当前数据库，以保留切换后写入的投递状态和请求历史。

```bash
docker image tag "${GATEWAY_ROLLBACK_IMAGE:?请设置回滚镜像标签}" bot-gateway:local
docker compose up -d --no-build --force-recreate --wait gateway
```

临时 `mediaId` 随进程重启失效，切换前已上传但还未发送的文件需要重新上传。
