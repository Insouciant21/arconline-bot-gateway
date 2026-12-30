import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createGatewayApp } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";

const MiB = 1024 * 1024;
const photoCount = 10;
const photoSize = 8 * MiB;
const concurrency = 4;
const rounds = 5;
const botId = "benchmark-telegram";
const rounded = (value) => Number(value.toFixed(2));

if (process.send) {
  const [, , mediaDir, telegramBase] = process.argv;
  const gateway = createGatewayApp({
    config: loadConfig({
      DB_PATH: ":memory:", MEDIA_DIR: mediaDir, MASTER_KEY: "benchmark", ADMIN_SECRET: "benchmark",
    }),
    fetchImpl: (url, init) => fetch(new URL(new URL(url).pathname, telegramBase), init),
  });
  gateway.repo.upsertBot({
    id: botId, platform: "telegram", credentials: { botToken: "fixture-token", webhookSecret: "fixture-secret" },
  });
  const { apiToken } = gateway.repo.createWorker({ id: "benchmark-worker", name: "Benchmark" });
  gateway.repo.upsertGrant({ botId, workerId: "benchmark-worker", allowProactive: true, proactiveScenes: ["group"] });
  const delay = monitorEventLoopDelay({ resolution: 5 });
  process.on("message", (message) => {
    if (message === "start") {
      delay.enable();
      process.send({ ready: true });
    } else {
      process.send({ peakRssMiB: rounded(process.resourceUsage().maxRSS / 1024), eventLoopP95Ms: rounded(delay.percentile(95) / 1e6) });
    }
  });
  serve({ fetch: gateway.app.fetch, hostname: "127.0.0.1", port: 0 }, ({ port }) => process.send({ port, apiToken }));
} else {
  const directory = await mkdtemp(join(tmpdir(), "gateway-telegram-bench-"));
  const photos = Array.from({ length: photoCount }, (_, i) => ({ message_id: i + 1 }));
  const fakeTelegram = createServer(async (request, response) => {
    let bytes = 0;
    for await (const chunk of request) bytes += chunk.length;
    if (!request.url?.endsWith("/sendMediaGroup") || !request.headers["content-type"]?.startsWith("multipart/form-data;") ||
      bytes < photoCount * photoSize || bytes !== Number(request.headers["content-length"])) {
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error_code: 400 }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: photos }));
  });
  fakeTelegram.listen(0, "127.0.0.1");
  await once(fakeTelegram, "listening");
  const child = fork(fileURLToPath(import.meta.url), [directory, `http://127.0.0.1:${fakeTelegram.address().port}`]);
  const exit = once(child, "exit");
  const receive = () => Promise.race([
    once(child, "message").then(([message]) => message),
    exit.then(([status]) => { throw new Error(`Benchmark gateway exited: ${status}`); }),
  ]);
  try {
    const { port, apiToken } = await receive();
    const gatewayUrl = `http://127.0.0.1:${port}`;
    const authorization = `Bearer ${apiToken}`;
    const sample = Buffer.alloc(photoSize, 0x61);
    const media = [];
    for (let i = 0; i < photoCount; i++) {
      const response = await fetch(`${gatewayUrl}/v1/media`, {
        method: "POST", body: sample, headers: { authorization, "content-type": "image/png" },
      });
      assert.equal(response.status, 201);
      media.push({ mediaId: (await response.json()).mediaId });
    }

    child.send("start");
    await receive();
    const body = JSON.stringify({ scene: "group", targetId: "-12345", message: { type: "mediaGroup", media } });
    const durations = [];
    for (let round = 0; round < rounds; round++) {
      await Promise.all(Array.from({ length: concurrency }, async () => {
        const start = performance.now();
        const response = await fetch(`${gatewayUrl}/v1/bots/${botId}/messages`, {
          method: "POST", body, headers: { authorization, "content-type": "application/json" },
        });
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).messageIds, photos.map(({ message_id }) => String(message_id)));
        durations.push(performance.now() - start);
      }));
    }
    durations.sort((a, b) => a - b);
    child.send("stats");
    console.log(JSON.stringify({
      photosPerAlbum: photoCount, photoMiB: photoSize / MiB, concurrency, rounds,
      deliveryP95Ms: rounded(durations[Math.ceil(durations.length * 0.95) - 1]), ...await receive(),
    }));
  } finally {
    child.kill();
    await exit;
    fakeTelegram.close();
    await rm(directory, { recursive: true, force: true });
  }
}
