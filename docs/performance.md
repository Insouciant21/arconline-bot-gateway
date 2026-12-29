# 磁盘媒体缓存性能

优化前，`POST /v1/media` 在内存中收齐分块，合并成一个 Buffer，再同步写盘。`GET` 和 `HEAD /media/:token` 都会同步读取整份文件。并发传输时，这些操作会抬高网关 RSS 并阻塞事件循环。

磁盘模式现在边接收边写入，上传成功后才登记缓存；超限和中断会删除未完成的文件。`GET` 使用带背压的文件流；`HEAD` 校验文件存在后直接返回元数据。QQ 和 Telegram 仍可按需异步读取完整 Buffer。

## 同一环境对照

Linux、Node.js v26.15.1、真实回环 HTTP、临时磁盘缓存。每次启动独立的网关进程，依次做 3 批 `POST`、`HEAD` 和 `GET`，每批并发 6 个 13 MiB 文件；期间每约 10 ms 发送 `/health` 请求。下表取 5 次独立运行的中位数，基线为 `63bb0f5`。

| 指标 | 基线 | 流式磁盘缓存 |
| --- | ---: | ---: |
| 网关进程峰值 RSS | 303.04 MiB | 156.31 MiB |
| 网关事件循环延迟 P95 | 14.93 ms | 6.03 ms |
| 上传 P95 | 232.94 ms | 210.73 ms |
| HEAD P95 | 30.94 ms | 5.21 ms |
| 下载 P95 | 118.66 ms | 101.51 ms |
| 并发 `/health` P95 | 51.44 ms | 51.21 ms |

复现时先编译网关。对照旧提交可将同一脚本复制到该版本的 `scripts/`，用对应版本的 `dist/` 运行。

```bash
pnpm exec tsc -p tsconfig.json
for trial in 1 2 3 4 5; do node scripts/bench-media.mjs; done
```

结果反映本地网关的磁盘缓存和 HTTP 开销。QQ COS、Telegram 和远端 Worker 的网络及服务处理时间在压测范围之外。
