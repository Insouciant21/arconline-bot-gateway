# 磁盘媒体缓存性能

优化前，`POST /v1/media` 在内存中收齐分块，合并成一个 Buffer，再同步写盘。`GET` 和 `HEAD /media/:token` 都会同步读取整份文件。并发传输时，这些操作会抬高网关 RSS 并阻塞事件循环。

磁盘模式现在边接收边写入，上传成功后才登记缓存。超限和中断会删除未完成的文件。`GET` 使用带背压的文件流，`HEAD` 校验文件存在后直接返回元数据。QQ 投递按需异步读取完整 Buffer。

## 同一环境对照

Linux、Node.js v26.15.1、真实回环 HTTP、临时磁盘缓存。每次启动独立的网关进程，依次做 3 批 `POST`、`HEAD` 和 `GET`，每批并发 6 个 13 MiB 文件。每次 `/health` 请求结束后等待 10 ms 再采样。下表取 5 次独立运行的中位数，基线为 `63bb0f5`。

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

## Telegram 附件投递

Telegram 的单附件和照片相册使用流式 multipart。有缓存文件时，网关按 256 KiB 分块读取，发送完成后关闭文件句柄。缓存条目在发送期间过期时，已打开的句柄仍可读完文件。相册的图片类型和大小在发送前校验。

Linux、Node.js v26.15.1、临时磁盘缓存。先上传 10 张 8 MiB 的测试图片，再用真实回环 HTTP 向 Telegram 替身投递 5 批相册，每批并发 4 个相册。基线 `c9b6cbd` 与优化版分别启动独立进程交替运行，取各 5 次运行的中位数。

| 指标 | 基线 | 流式 Telegram 投递 |
| --- | ---: | ---: |
| 网关进程峰值 RSS | 929.96 MiB | 177.76 MiB |
| 网关事件循环延迟 P95 | 33.78 ms | 6.72 ms |
| 相册投递 P95 | 593.37 ms | 328.80 ms |

```bash
pnpm exec tsc -p tsconfig.json
for trial in 1 2 3 4 5; do node scripts/bench-telegram-media.mjs; done
```

投递耗时包含网关处理和回环 HTTP 传输。生产环境的 Telegram 网络延迟和限流会影响实际耗时。

## Go QQ 文件投递验证

基线是已流式化的 TypeScript `11d5b20`。两版使用同一份由 TypeScript 创建的 SQLite 数据、回环 HTTP 和 QQ/COS 替身。测试机为 WSL2 x86-64、Ryzen 9 7940HX，运行 Node.js 26.15.1 与 Go 1.27.5。每次启动独立进程，cgroup 内存上限为 256 MiB。每批并发中转两份 50 MiB 外链文件，每次发送 24 条，每版分别启动 3 次并交替运行。表中取各指标的中位数。

| ext4 临时目录 | TypeScript | Go |
| --- | ---: | ---: |
| 空闲 RSS | 81.2 MiB | 15.4 MiB |
| 进程峰值 RSS | 168.4 MiB | 20.9 MiB |
| cgroup 内存峰值（含页缓存） | 219.1 MiB | 144.6 MiB |
| 外链下载 P95 | 2,152.4 ms | 1,962.0 ms |
| 分片上传及合并 P95 | 213.1 ms | 170.3 ms |
| 端到端发送 P95 | 2,534.3 ms | 2,123.3 ms |
| OOM 次数 | 0 | 0 |

ext4 试验的尾延迟主要发生在下载写盘阶段。将临时目录移到 tmpfs 后，两版 cgroup 的 I/O 等待均为 0，TypeScript 发送 P95 为 600.7 ms，Go 为 286.1 ms。Go 在下载写盘时计算全量 MD5、SHA-1 和前缀 MD5，省掉上传前的一次整文件读取。改动前 Go 在同样的 tmpfs 试验中发送 P95 为 309.3 ms。

上表测量的是 Go 文件投递原型和完整 TypeScript 网关。两版均使用模拟上游。

## 完整 Go 网关复测

把上面的 ext4 对照在完整 Go 后端上重跑。TypeScript 基线为 `b1ed40b`，两版都启用 SQLite 请求监控。每版独立启动 3 次并交替运行，每次并发两路、共发送 24 份 50 MiB 外链文件。上游为回环 HTTP 上的 QQ/COS 替身，cgroup 内存上限为 256 MiB。下表取三次运行的中位数。

| 指标 | TypeScript | Go |
| --- | ---: | ---: |
| 空闲 RSS | 81.9 MiB | 19.4 MiB |
| 进程峰值 RSS | 167.8 MiB | 25.5 MiB |
| cgroup 内存峰值（含页缓存） | 220.4 MiB | 146.9 MiB |
| 分片上传及合并 P95 | 275.0 ms | 192.8 ms |
| 端到端发送 P95 | 2,602.5 ms | 2,438.3 ms |
| OOM 次数 | 0 | 0 |

完整 Go 网关的 cgroup 峰值降低 73.5 MiB（33.3%）。三次运行的端到端 P95 受磁盘 I/O 波动影响。该负载使用 QQ 模拟文件投递，生产网络延迟和真实平台流量需在 VPS 切换后测量。
