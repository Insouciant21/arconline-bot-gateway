import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createGatewayApp } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";

const MiB = 1024 * 1024;
const size = 13 * MiB;
const concurrency = 6;
const rounds = 3;
const p95 = (values) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
const rounded = (value) => Number(value.toFixed(2));

if (process.send) {
  const config = loadConfig({
    DB_PATH: ":memory:", MEDIA_DIR: process.argv[2], ADMIN_SECRET: "benchmark", MASTER_KEY: "benchmark",
  });
  const { app, repo, mediaStore } = createGatewayApp({
    config,
    fetchImpl: () => { throw new Error("Unexpected external request during benchmark"); },
  });
  const { apiToken } = repo.createWorker({ id: "benchmark-worker", name: "Benchmark" });
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  process.on("message", (message) => {
    if (message.mediaIds) {
      process.send(message.mediaIds.map((mediaId) => mediaStore.signDownloadToken(mediaId)));
    } else {
      process.send({
        gatewayPeakRssMiB: rounded(process.resourceUsage().maxRSS / 1024),
        eventLoopP95Ms: rounded(delay.percentile(95) / 1e6),
        eventLoopMaxMs: rounded(delay.max / 1e6),
      });
    }
  });
  serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, ({ port }) => process.send({ port, apiToken }));
} else {
  const directory = await mkdtemp(join(tmpdir(), "bot-gateway-media-bench-"));
  const child = fork(fileURLToPath(import.meta.url), [directory]);
  const exit = once(child, "exit");
  const receive = () => Promise.race([
    once(child, "message").then(([message]) => message),
    exit.then(([status]) => { throw new Error(`Benchmark server exited: ${status}`); }),
  ]);
  try {
    const { port, apiToken } = await receive();
    const url = `http://127.0.0.1:${port}`;
    const sample = Buffer.alloc(size, 0x61);
    const times = { upload: [], head: [], download: [], health: [] };
    const measure = async (key, operation) => {
      const started = performance.now();
      const value = await operation();
      times[key].push(performance.now() - started);
      return value;
    };
    const run = async () => {
      for (let round = 0; round < rounds; round++) {
        const mediaIds = await Promise.all(Array.from({ length: concurrency }, () => measure("upload", async () => {
          const response = await fetch(`${url}/v1/media`, {
            method: "POST", body: sample,
            headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/zip" },
          });
          assert.equal(response.status, 201);
          const result = await response.json();
          assert.equal(result.size, size);
          return result.mediaId;
        })));
        child.send({ mediaIds });
        const tokens = await receive();
        await Promise.all(tokens.map((token) => measure("head", async () => {
          const response = await fetch(`${url}/media/${token}`, { method: "HEAD" });
          assert.equal(response.status, 200);
          assert.equal(Number(response.headers.get("content-length")), size);
        })));
        await Promise.all(tokens.map((token) => measure("download", async () => {
          const response = await fetch(`${url}/media/${token}`);
          assert.equal(response.status, 200);
          let length = 0;
          for await (const chunk of response.body) length += chunk.byteLength;
          assert.equal(length, size);
        })));
      }
    };
    let done = false;
    const probe = async () => {
      while (!done) {
        await measure("health", async () => assert.equal((await (await fetch(`${url}/health`)).json()).ok, true));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await Promise.all([run().finally(() => { done = true; }), probe()]);
    child.send({ stats: true });
    console.log(JSON.stringify({
      sizeMiB: size / MiB, concurrency, rounds, healthSamples: times.health.length,
      ...Object.fromEntries(Object.entries(times).map(([key, values]) => [`${key}P95Ms`, rounded(p95(values))])),
      ...await receive(),
    }));
  } finally {
    child.kill();
    await exit;
    await rm(directory, { recursive: true, force: true });
  }
}
