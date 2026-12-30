import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";
import { QqApiClient } from "../src/qq/client.js";
import { QqTokenManager } from "../src/qq/token.js";

const ADMIN_AUTH = { authorization: "Bearer test-admin-secret", "content-type": "application/json" };

function testConfig(): GatewayConfig {
  return {
    port: 8787,
    host: "127.0.0.1",
    publicBaseUrl: "https://bot.example.com",
    adminSecret: "test-admin-secret",
    masterKey: "test-master-key-0123456789",
    mediaSigningKey: "test-media-signing-key-0123456789",
    dbPath: ":memory:",
    mediaDir: null,
    mediaTtlMs: 300_000,
    mediaMaxBytes: 50 * 1024 * 1024,
    workerTimeoutMs: 5_000,
    allowPrivateWorkerUrls: false,
  };
}

const MD5_10M_BYTES = 10_002_432;

async function consumeCosPut(init?: RequestInit): Promise<Uint8Array> {
  const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
  expect(new Headers(init?.headers).get("content-length")).toBe(String(bytes.byteLength));
  return bytes;
}

it("cancels an unbounded download when it crosses the byte limit", async () => {
  const cancel = vi.fn();
  const fetchImpl = async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(Uint8Array.of(1, 2, 3)); },
    cancel,
  }));
  const client = new QqApiClient(new QqTokenManager(fetchImpl), fetchImpl);
  await expect(client.downloadMediaFile("https://cdn.example.com/large.zip", 4)).rejects.toMatchObject({
    retryable: false,
    deliveryState: "rejected",
  });
  expect(cancel).toHaveBeenCalledOnce();
});

it("limits active external transfers across bots and closes staged files after prepare errors", async () => {
  const finishPrepare = Promise.withResolvers<void>();
  const downloads: string[] = [];
  let prepares = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("https://cdn.example.com/")) {
      downloads.push(url);
      return new Response(Uint8Array.of(1, 2, 3));
    }
    if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
    if (url.endsWith("/upload_prepare")) {
      prepares++;
      await finishPrepare.promise;
      return Response.json({});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
  const stage = vi.spyOn(QqApiClient.prototype, "downloadMediaFile");
  const h = createGatewayApp({ config: testConfig(), fetchImpl });
  const { apiToken } = h.repo.createWorker({ id: "w", name: "Worker" });
  const requests = ["qq1", "qq2", "qq3"].map((id) => {
    h.repo.upsertBot({ id, platform: "qq", credentials: { appId: id, clientSecret: "fixture" } });
    h.repo.upsertGrant({ botId: id, workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });
    return h.app.request(`http://localhost/v1/bots/${id}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        scene: "c2c", targetId: "u1",
        message: { type: "media", mediaType: "file", media: { url: `https://cdn.example.com/${id}.zip` } },
      }),
    });
  });
  try {
    await vi.waitFor(() => expect(prepares).toBe(2));
    expect(downloads).toHaveLength(2);
    finishPrepare.resolve();
    const responses = await Promise.all(requests);
    expect(responses.map(({ status }) => status)).toEqual([503, 503, 503]);
    expect(downloads).toHaveLength(3);
    const files = await Promise.all(stage.mock.results.map(({ value }) => value));
    expect(files.map(({ file }) => file.fd)).toEqual([-1, -1, -1]);
  } finally {
    finishPrepare.resolve();
    await Promise.allSettled(requests);
    stage.mockRestore();
    h.dispose();
    h.db.close();
  }
});

describe("QQ chunked media upload (upload_prepare -> COS PUT -> upload_part_finish -> merge)", () => {
  it("uploads a 13 MiB disk-cached ZIP with exact slices and hashes after cache eviction", async () => {
    const prepareBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const finishBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const putCalls: Array<{ url: string; body: Uint8Array; headers: Headers }> = [];
    const mergeBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const sentMessages: Array<Record<string, unknown>> = [];

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://cos.accelerate.myqcloud.com/")) {
        expect(init?.method).toBe("PUT");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBeNull(); // Must NOT forward QQ access token to COS!
        putCalls.push({ url, body: await consumeCosPut(init), headers });
        // Make first PUT of part 1 fail once with 503 to verify retry works
        const partNumber = new URL(url).searchParams.get("partNumber");
        if (partNumber === "2" && putCalls.filter((c) => c.url === url).length === 1) {
          return new Response("COS temporary error", { status: 503 });
        }
        return new Response("", { status: 200 });
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.startsWith("https://api.bot.qq.com/")) {
        const path = new URL(url).pathname;
        if (path.endsWith("/upload_prepare")) {
          prepareBodies.push({ path, body });
          h.mediaStore.pruneExpired(Infinity);
          expect(await readdir(mediaDir)).toEqual([]);
          return Response.json({
            upload_id: "UPLOAD_ZIP_1",
            block_size: String(5 * 1024 * 1024),
            // Deliberately return out of order to verify index sorting
            parts: [
              { index: 2, presigned_url: "https://cos.accelerate.myqcloud.com/put?partNumber=3&sign=z", block_size: String(5 * 1024 * 1024) },
              { index: 0, presigned_url: "https://cos.accelerate.myqcloud.com/put?partNumber=1&sign=x", block_size: String(5 * 1024 * 1024) },
              { index: 1, presigned_url: "https://cos.accelerate.myqcloud.com/put?partNumber=2&sign=y", block_size: String(5 * 1024 * 1024) },
            ],
            upload_config: { concurrency: 2, retry_timeout: 30, retry_delay: 1 },
          });
        }
        if (path.endsWith("/upload_part_finish")) {
          finishBodies.push({ path, body });
          return Response.json({});
        }
        if (path.endsWith("/files")) {
          mergeBodies.push({ path, body });
          if (body.url) throw new Error("URL pull must NOT be used for chunked uploads");
          return Response.json({ file_info: "FI_CHUNKED_ZIP", ttl: 300 });
        }
        if (path.endsWith("/messages")) {
          sentMessages.push({ path, ...body });
          return Response.json({ id: "msg-zip-1" });
        }
      }
      throw new Error(`Unexpected fetch: ${url} `);
    }) as typeof fetch;

    const mediaDir = await mkdtemp(join(tmpdir(), "gateway-qq-cache-test-"));
    const h = createGatewayApp({ config: { ...testConfig(), mediaDir }, fetchImpl });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["group"] });

      // Build 13 MiB deterministic non-periodic PRNG data so distinct 5MiB slices can never be swapped without failing assertions
      const total = 13 * 1024 * 1024;
      const data = new Uint8Array(total);
      let seed = 0x12345678;
      for (let i = 0; i < total; i++) {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        data[i] = (t ^ (t >>> 14)) & 0xff;
      }
      const upRes = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/zip", "x-file-name": "part1.zip" },
        body: data,
      });
      expect(upRes.status).toBe(201);
      const { mediaId } = await upRes.json() as { mediaId: string };

      const res = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "zip-13mb" },
        body: JSON.stringify({
          scene: "group",
          targetId: "grp-1",
          message: { type: "media", mediaType: "file", media: { mediaId }, text: "第 1 卷", fallbackText: "压缩包发送失败" },
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, messageId: "msg-zip-1" });

      // 1. prepare on group endpoint with exact hashes
      expect(prepareBodies).toHaveLength(1);
      expect(prepareBodies[0]!.path).toBe("/v2/groups/grp-1/upload_prepare");
      const expectedMd5 = createHash("md5").update(data).digest("hex");
      const expectedSha1 = createHash("sha1").update(data).digest("hex");
      const expected10m = createHash("md5").update(data.subarray(0, MD5_10M_BYTES)).digest("hex");
      expect(prepareBodies[0]!.body).toMatchObject({
        file_type: 4,
        file_size: String(total),
        file_name: "part1.zip",
        md5: expectedMd5,
        sha1: expectedSha1,
        md5_10m: expected10m,
      });

      // 2. COS PUT slices: partNumber=1 gets first 5MiB, =2 second 5MiB (retried once -> 2 calls), =3 remaining 3MiB
      expect(putCalls).toHaveLength(4); // part1 once, part2 twice (1 retry), part3 once
      const firstPut1 = putCalls.find((c) => c.url.includes("partNumber=1"))!;
      const puts2 = putCalls.filter((c) => c.url.includes("partNumber=2"));
      const put3 = putCalls.find((c) => c.url.includes("partNumber=3"))!;
      expect(Buffer.from(firstPut1.body).equals(Buffer.from(data.subarray(0, 5 * 1024 * 1024)))).toBe(true);
      for (const p2 of puts2) {
        expect(Buffer.from(p2.body).equals(Buffer.from(data.subarray(5 * 1024 * 1024, 10 * 1024 * 1024)))).toBe(true);
      }
      expect(Buffer.from(put3.body).equals(Buffer.from(data.subarray(10 * 1024 * 1024)))).toBe(true);

      // 3. upload_part_finish called once per part with exact slice md5
      expect(finishBodies).toHaveLength(3);
      const byIndex = new Map(finishBodies.map((f) => [f.body.part_index as number, f.body]));
      expect(finishBodies.map((f) => f.path)).toEqual([
        "/v2/groups/grp-1/upload_part_finish",
        "/v2/groups/grp-1/upload_part_finish",
        "/v2/groups/grp-1/upload_part_finish",
      ]);
      expect(byIndex.get(0)).toMatchObject({
        upload_id: "UPLOAD_ZIP_1", part_index: 0, block_size: String(5 * 1024 * 1024),
        md5: createHash("md5").update(data.subarray(0, 5 * 1024 * 1024)).digest("hex"),
      });
      expect(byIndex.get(1)).toMatchObject({
        upload_id: "UPLOAD_ZIP_1", part_index: 1, block_size: String(5 * 1024 * 1024),
        md5: createHash("md5").update(data.subarray(5 * 1024 * 1024, 10 * 1024 * 1024)).digest("hex"),
      });
      expect(byIndex.get(2)).toMatchObject({
        upload_id: "UPLOAD_ZIP_1", part_index: 2, block_size: String(3 * 1024 * 1024),
        md5: createHash("md5").update(data.subarray(10 * 1024 * 1024)).digest("hex"),
      });

      // 4. Merge via /files with upload_id and srv_send_msg=false
      expect(mergeBodies).toHaveLength(1);
      expect(mergeBodies[0]!.path).toBe("/v2/groups/grp-1/files");
      expect(mergeBodies[0]!.body).toEqual({
        file_type: 4, srv_send_msg: false, file_name: "part1.zip", upload_id: "UPLOAD_ZIP_1",
      });

      // 5. Send msg_type=7
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]).toMatchObject({
        path: "/v2/groups/grp-1/messages",
        msg_type: 7,
        content: "第 1 卷",
        media: { file_info: "FI_CHUNKED_ZIP" },
      });
    } finally {
      h.dispose();
      h.db.close();
      await rm(mediaDir, { recursive: true, force: true });
    }
  });

  it("downgrades oversized image (>20MB) to file_type=4 and delivers even without fallbackText after 3MB video URL pull fails", async () => {
    const prepareTypes: number[] = [];
    const puts: number[] = [];
    const remoteUrlsSentToQq: string[] = [];

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://cos.accelerate.myqcloud.com/")) {
        puts.push((await consumeCosPut(init)).byteLength);
        return new Response("", { status: 200 });
      }
      if (url === "https://cdn.example.com/big.mp4") {
        return new Response(new Uint8Array(8 * 1024 * 1024), { headers: { "content-type": "video/mp4" } });
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes("api.bot.qq.com")) {
        if (url.endsWith("/upload_prepare")) {
          prepareTypes.push(body.file_type as number);
          return Response.json({
            upload_id: "U" + prepareTypes.length,
            block_size: String(5 * 1024 * 1024),
            parts: [{ index: 0, presigned_url: "https://cos.accelerate.myqcloud.com/1", block_size: String(body.file_size) }],
          });
        }
        if (url.endsWith("/upload_part_finish")) return Response.json({});
        if (url.endsWith("/files")) {
          if (body.url) remoteUrlsSentToQq.push(body.url as string);
          return Response.json({ file_info: "FI_X" });
        }
        if (url.endsWith("/messages")) return Response.json({ id: "m-" + prepareTypes.length });
      }
      throw new Error("unexpected " + url);
    }) as typeof fetch;

    const h = createGatewayApp({ config: testConfig(), fetchImpl });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });

      // 21MB image -> soft limit 20MB -> file_type 4
      const bigImg = new Uint8Array(21 * 1024 * 1024);
      const up = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "image/png", "x-file-name": "huge.png" },
        body: bigImg,
      });
      const { mediaId } = await up.json() as { mediaId: string };
      const r1 = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ scene: "c2c", targetId: "u1", message: { type: "media", mediaType: "image", media: { mediaId } } }),
      });
      expect(r1.status).toBe(200);

      // 8MB video via public URL -> fetched by gateway, chunked uploaded with file_type=2, NOT handed to QQ url pull
      const r2 = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ scene: "c2c", targetId: "u1", message: { type: "media", mediaType: "video", media: { url: "https://cdn.example.com/big.mp4" } } }),
      });
      expect(r2.status).toBe(200);

      expect(prepareTypes).toEqual([4, 2]);
      expect(remoteUrlsSentToQq).toHaveLength(0);
      expect(puts.reduce((a, b) => a + b, 0)).toBe(21 * 1024 * 1024 + 8 * 1024 * 1024);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("upload-stage chunked failure on passive reply never consumes msg_seq nor caches under Idempotency-Key: same key retries to msg_seq=1", async () => {
    let failFinish = true;
    const sentBodies: Array<Record<string, unknown>> = [];

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://cos.accelerate.myqcloud.com/")) {
        await consumeCosPut(init);
        return new Response("", { status: 200 });
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/upload_prepare")) {
        return Response.json({
          upload_id: "U_FAIL_TEST",
          block_size: String(5 * 1024 * 1024),
          parts: [{ index: 0, presigned_url: "https://cos.accelerate.myqcloud.com/p0", block_size: String(body.file_size) }],
        });
      }
      if (url.endsWith("/upload_part_finish")) {
        // Simulate business error HTTP 400 with err_code 40093001 (official retryable BDH channel error)
        if (failFinish) return Response.json({ err_code: 40093001, message: "BDH channel error" }, { status: 400 });
        return Response.json({});
      }
      if (url.endsWith("/files")) return Response.json({ file_info: "FI_OK" });
      if (url.endsWith("/messages")) {
        sentBodies.push(body);
        return Response.json({ id: `msg-${sentBodies.length}` });
      }
      throw new Error("unexpected " + url);
    }) as typeof fetch;

    const h = createGatewayApp({ config: testConfig(), fetchImpl });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });

      const up = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/zip", "x-file-name": "a.zip" },
        body: new Uint8Array(6 * 1024 * 1024),
      });
      const { mediaId } = await up.json() as { mediaId: string };

      const replyToken = h.replySigner.sign({
        v: 1, sessionId: "qq:session-retry-1", botId: "qq", platform: "qq", workerId: "w", scene: "c2c",
        conversationId: "u1", senderId: "u1", replyToMessageId: "orig-msg-1",
        exp: Date.now() + 60_000, maxMessages: 4,
      });
      const push = () => h.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "retry-zip-reply-1" },
        body: JSON.stringify({
          replyToken,
          message: { type: "media", mediaType: "file", media: { mediaId } },
        }),
      });

      const r1 = await push();
      expect(r1.status).toBe(503);
      expect(await r1.json()).toMatchObject({ code: "DELIVERY_RETRYABLE", retryable: true, deliveryState: "rejected", platformCode: 40093001 });
      expect(sentBodies).toHaveLength(0); // Upload failed before /messages -> NO message sent, NO msg_seq consumed

      failFinish = false;
      const r2 = await push(); // SAME Idempotency-Key, same replyToken
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ ok: true, seq: 1, messageId: "msg-1" });
      expect(sentBodies).toHaveLength(1);
      expect(sentBodies[0]).toMatchObject({ msg_type: 7, msg_id: "orig-msg-1", msg_seq: 1 });
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("terminal quota error 40093002 returns non-retryable rejection and triggers fallbackText on reply", async () => {
    const sentMessages: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.includes("api.bot.qq.com")) {
        if (url.endsWith("/upload_prepare")) {
          return Response.json({ err_code: 40093002, message: "超过今天发送文件容量上限" }, { status: 400 });
        }
        if (url.endsWith("/messages")) {
          sentMessages.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
          return Response.json({ id: "fallback-ok" });
        }
      }
      throw new Error("unexpected " + url);
    }) as typeof fetch;

    const h = createGatewayApp({ config: testConfig(), fetchImpl });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });

      const up = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/zip", "x-file-name": "a.zip" },
        body: new Uint8Array(2 * 1024 * 1024),
      });
      const { mediaId } = await up.json() as { mediaId: string };

      // Without fallbackText: 422 DELIVERY_REJECTED, retryable=false, not cached
      const r1 = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "quota-1" },
        body: JSON.stringify({ scene: "c2c", targetId: "u1", message: { type: "media", mediaType: "file", media: { mediaId } } }),
      });
      expect(r1.status).toBe(422);
      expect(await r1.json()).toMatchObject({ code: "DELIVERY_REJECTED", retryable: false, deliveryState: "rejected", platformCode: 40093002 });
      expect(sentMessages).toHaveLength(0);

      // With fallbackText on a reply (use inline token via repo signer for simplicity via /v1/replies)
      const now = Date.now();
      const replyToken = h.replySigner.sign({
        v: 1, sessionId: "s-fb-1", botId: "qq", platform: "qq", workerId: "w", scene: "c2c",
        conversationId: "u1", senderId: "u1", replyToMessageId: "qmsg1",
        exp: now + 60_000, maxMessages: 4,
      });
      const r2 = await h.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          replyToken,
          message: { type: "media", mediaType: "file", media: { mediaId }, fallbackText: "今日大文件额度已用完，请稍后再试" },
        }),
      });
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ ok: true, fallbackUsed: true });
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]).toMatchObject({ msg_type: 0, content: "今日大文件额度已用完，请稍后再试" });
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

describe("QQ chunked upload regression hardening (Round 2 fixes)", () => {
  function makeHarness(fetchImpl: typeof fetch) {
    const h = createGatewayApp({ config: testConfig(), fetchImpl });
    return h;
  }

  async function setupWorkerAndMedia(h: ReturnType<typeof makeHarness>, bytes: number, contentType = "application/zip", fileName = "archive.zip") {
    await h.app.request("http://localhost/admin/bots", {
      method: "POST",
      headers: ADMIN_AUTH,
      body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
    });
    const wRes = await h.app.request("http://localhost/admin/workers", {
      method: "POST",
      headers: ADMIN_AUTH,
      body: JSON.stringify({ id: "w", name: "W" }),
    });
    const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
    h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });
    const up = await h.app.request("http://localhost/v1/media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": contentType, "x-file-name": fileName },
      body: new Uint8Array(bytes),
    });
    const { mediaId } = await up.json() as { mediaId: string };
    return { token, mediaId };
  }

  function makeReplyToken(h: ReturnType<typeof makeHarness>, sessionId: string, replyToMessageId = "m1") {
    return h.replySigner.sign({
      v: 1, sessionId, botId: "qq", platform: "qq", workerId: "w", scene: "c2c",
      conversationId: "u1", senderId: "u1", replyToMessageId,
      exp: Date.now() + 60_000, maxMessages: 4,
    });
  }

  it("P1 regression: HTTP 206 Partial Content from media.url is rejected before upload_prepare and never delivered or cached", async () => {
    let prepareCalls = 0;
    let messageCalls = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url === "https://cdn.example.com/partial.zip") {
        return new Response(new Uint8Array(5 * 1024 * 1024), {
          status: 206,
          headers: {
            "content-type": "application/zip",
            "content-length": String(5 * 1024 * 1024),
            "content-range": `bytes 0-${5 * 1024 * 1024 - 1}/${13 * 1024 * 1024}`,
          },
        });
      }
      if (url.includes("api.bot.qq.com")) {
        if (url.endsWith("/upload_prepare")) {
          prepareCalls++;
          return Response.json({ upload_id: "X", parts: [{ index: 0, presigned_url: "https://cos.accelerate.myqcloud.com/0" }] });
        }
        if (url.endsWith("/messages")) {
          messageCalls++;
          return Response.json({ id: "m-should-not-happen" });
        }
      }
      throw new Error("unexpected " + url);
    }) as typeof fetch;

    const h = makeHarness(fetchImpl);
    try {
      const { token } = await setupWorkerAndMedia(h, 16);
      const replyToken = makeReplyToken(h, "s-partial-1");
      const send = () => h.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "partial-206-key" },
        body: JSON.stringify({
          replyToken,
          message: { type: "media", mediaType: "file", media: { url: "https://cdn.example.com/partial.zip" } },
        }),
      });

      const r1 = await send();
      expect(r1.status).toBe(422); // terminal rejection of partial response (retryable: false)
      expect(await r1.json()).toMatchObject({ code: "DELIVERY_REJECTED", retryable: false, deliveryState: "rejected" });
      expect(prepareCalls).toBe(0); // upload_prepare NEVER started on partial download
      expect(messageCalls).toBe(0);

      // Repeat same Idempotency-Key: still fails (not cached as success), still zero uploads/messages
      const r2 = await send();
      expect(r2.status).toBe(422);
      expect(prepareCalls).toBe(0);
      expect(messageCalls).toBe(0);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("P2 regression: non-contiguous duplicate indices [0,0,2] or incomplete part list [0,1] are rejected before any COS PUT", async () => {
    const scenarios = [
      [{ index: 0 }, { index: 0 }, { index: 2 }], // duplicate index 0
      [{ index: 0 }, { index: 1 }],               // only 10MiB parts for a 13MiB file (doesn't cover file)
    ];
    for (const indices of scenarios) {
      let putCalls = 0;
      let finishCalls = 0;
      let mergeCalls = 0;
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
        if (url.startsWith("https://cos.accelerate.myqcloud.com/")) {
          putCalls++;
          return new Response("", { status: 200 });
        }
        if (url.endsWith("/upload_prepare")) {
          return Response.json({
            upload_id: "U_BAD",
            block_size: String(5 * 1024 * 1024),
            parts: indices.map((x) => ({
              index: x.index,
              presigned_url: "https://cos.accelerate.myqcloud.com/p" + x.index,
              block_size: String(5 * 1024 * 1024),
            })),
          });
        }
        if (url.endsWith("/upload_part_finish")) { finishCalls++; return Response.json({}); }
        if (url.endsWith("/files")) {
          mergeCalls++;
          return Response.json({ file_info: "FI_SHOULD_NOT_HAPPEN" });
        }
        if (url.endsWith("/messages")) return Response.json({ id: "m1" });
        throw new Error("unexpected " + url);
      }) as unknown as typeof fetch;

      const h = makeHarness(fetchImpl);
      try {
        const { token, mediaId } = await setupWorkerAndMedia(h, 13 * 1024 * 1024);
        const r = await h.app.request("http://localhost/v1/bots/qq/messages", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ scene: "c2c", targetId: "u1", message: { type: "media", mediaType: "file", media: { mediaId } } }),
        });
        expect(r.status).toBe(422);
        expect(await r.json()).toMatchObject({ code: "DELIVERY_REJECTED", retryable: false });
        expect(putCalls).toBe(0);
        expect(finishCalls).toBe(0);
        expect(mergeCalls).toBe(0);
      } finally {
        h.dispose();
        h.db.close();
      }
    }
  });

  it("P2 regression: URL-pull terminal error 40093002 is not masked by chunked transport errors, and still triggers fallbackText", async () => {
    const sentMessages: Array<Record<string, unknown>> = [];
    let chunkedAttempts = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/files")) {
        if (body.url) {
          return Response.json({ err_code: 40093002, message: "超过今天发送文件容量上限" }, { status: 400 });
        }
        return Response.json({ file_info: "FI_UNEXPECTED" });
      }
      if (url.endsWith("/upload_prepare")) {
        chunkedAttempts++;
        return Response.json({ err_code: 40093001, message: "BDH channel error" }, { status: 400 });
      }
      if (url.endsWith("/messages")) {
        sentMessages.push(body);
        return Response.json({ id: "fb-msg-1" });
      }
      throw new Error("unexpected " + url);
    }) as typeof fetch;

    const h = makeHarness(fetchImpl);
    try {
      const { token, mediaId } = await setupWorkerAndMedia(h, 64 * 1024, "image/png", "small.png");

      // 1. Active push without fallbackText -> must stay 422 non-retryable 40093002 (NOT 503 40093001 from chunked)
      const r1 = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c", targetId: "u1",
          message: { type: "media", mediaType: "image", media: { mediaId } },
        }),
      });
      expect(r1.status).toBe(422);
      expect(await r1.json()).toMatchObject({ code: "DELIVERY_REJECTED", retryable: false, platformCode: 40093002 });
      expect(chunkedAttempts).toBe(0); // Never attempted chunked upload after terminal daily-quota error

      // 2. Reply with fallbackText -> fallbackText sent cleanly
      const replyToken = makeReplyToken(h, "s-quota-fb");
      const r2 = await h.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          replyToken,
          message: { type: "media", mediaType: "image", media: { mediaId }, fallbackText: "今日额度已达上限" },
        }),
      });
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ ok: true, fallbackUsed: true });
      expect(sentMessages).toEqual([expect.objectContaining({ msg_type: 0, content: "今日额度已达上限" })]);
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

describe("PR #29 non-blocking review polish", () => {
  it("accepts gzip-encoded remote bodies where compressed Content-Length differs from decompressed byte length", async () => {
    const original = Buffer.alloc(6 * 1024 * 1024, 65); // 6MiB of 'A' compresses to ~6KB
    const compressed = gzipSync(original);
    expect(compressed.byteLength).toBeLessThan(50_000);

    let putTotalBytes = 0;
    let mergedSize: string | undefined;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url === "https://cdn.example.com/blob.mp4") {
        // Return decompressed body (as Node fetch would after decoding) while header still says compressed size
        return new Response(original, {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "content-encoding": "gzip",
            "content-length": String(compressed.byteLength),
          },
        });
      }
      if (url.startsWith("https://cos.accelerate.myqcloud.com/")) {
        putTotalBytes += (await consumeCosPut(init)).byteLength;
        return new Response("", { status: 200 });
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/upload_prepare")) {
        expect(body.file_size).toBe(String(original.byteLength));
        const size = Number(body.file_size);
        const parts = [];
        for (let off = 0, idx = 0; off < size; off += 5 * 1024 * 1024, idx++) {
          parts.push({ index: idx, presigned_url: `https://cos.accelerate.myqcloud.com/p${idx}`, block_size: String(Math.min(5 * 1024 * 1024, size - off)) });
        }
        return Response.json({ upload_id: "UGZIP", parts });
      }
      if (url.endsWith("/upload_part_finish")) return Response.json({});
      if (url.endsWith("/files")) { mergedSize = String(body.file_size ?? "ok"); return Response.json({ file_info: "FI_GZ" }); }
      if (url.endsWith("/messages")) return Response.json({ id: "m-gz" });
      throw new Error("unexpected " + url);
    }) as typeof fetch;

    const h = createGatewayApp({ config: testConfig(), fetchImpl });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST", headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST", headers: ADMIN_AUTH, body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });

      const r = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c", targetId: "u1",
          message: { type: "media", mediaType: "video", media: { url: "https://cdn.example.com/blob.mp4" } },
        }),
      });
      expect(r.status).toBe(200);
      expect(putTotalBytes).toBe(original.byteLength);
      expect(mergedSize).toBe("ok");
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("signed URL pull failure with HTTP 400 err_code 40093007 falls back to chunked upload and succeeds", async () => {
    let chunkedPrepares = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://cos.accelerate.myqcloud.com/")) {
        await consumeCosPut(init);
        return new Response("", { status: 200 });
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/files")) {
        if (body.url) return Response.json({ err_code: 40093007, message: "富媒体文件下载失败" }, { status: 400 });
        return Response.json({ file_info: "FI_FROM_CHUNK" });
      }
      if (url.endsWith("/upload_prepare")) {
        chunkedPrepares++;
        return Response.json({
          upload_id: "U40093007",
          parts: [{ index: 0, presigned_url: "https://cos.accelerate.myqcloud.com/p0", block_size: String(body.file_size) }],
        });
      }
      if (url.endsWith("/upload_part_finish")) return Response.json({});
      if (url.endsWith("/messages")) return Response.json({ id: "m-chunk-ok" });
      throw new Error("unexpected " + url);
    }) as typeof fetch;

    const h = createGatewayApp({ config: testConfig(), fetchImpl });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST", headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST", headers: ADMIN_AUTH, body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });

      const up = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "image/png", "x-file-name": "p.png" },
        body: new Uint8Array(2 * 1024 * 1024), // 2MiB image (>1MiB and <=5MiB): URL pull fails with 40093007 -> chunked directly
      });
      const { mediaId } = await up.json() as { mediaId: string };

      const r = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c", targetId: "u1",
          message: { type: "media", mediaType: "image", media: { mediaId } },
        }),
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ok: true, messageId: "m-chunk-ok" });
      expect(chunkedPrepares).toBe(1);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("supports live QQ 1-based part indices [1, 2] (even out of order) and rejects invalid starting base [2, 3]", async () => {
    const finishPartIndices: number[] = [];
    const putSizes: number[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://cos.accelerate.myqcloud.com/")) {
        putSizes.push((await consumeCosPut(init)).byteLength);
        return new Response("", { status: 200 });
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/upload_prepare")) {
        return Response.json({
          upload_id: "U_ONE_BASED",
          block_size: String(10 * 1024 * 1024),
          // Live QQ OpenAPI returns 1-based indices (out-of-order here to verify sorting too)
          parts: [
            { index: 2, presigned_url: "https://cos.accelerate.myqcloud.com/p2", block_size: String(3 * 1024 * 1024) },
            { index: 1, presigned_url: "https://cos.accelerate.myqcloud.com/p1", block_size: String(10 * 1024 * 1024) },
          ],
          upload_config: { concurrency: 1, retry_timeout: 300, retry_delay: 1 },
        });
      }
      if (url.endsWith("/upload_part_finish")) {
        finishPartIndices.push(body.part_index as number);
        return Response.json({});
      }
      if (url.endsWith("/files")) return Response.json({ file_info: "FI_1BASED" });
      if (url.endsWith("/messages")) return Response.json({ id: "m-1based" });
      throw new Error("unexpected " + url);
    }) as typeof fetch;

    const h = createGatewayApp({ config: testConfig(), fetchImpl });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST", headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST", headers: ADMIN_AUTH, body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });

      const up = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/zip", "x-file-name": "live1based.zip" },
        body: new Uint8Array(13 * 1024 * 1024),
      });
      const { mediaId } = await up.json() as { mediaId: string };

      const r = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c", targetId: "u1",
          message: { type: "media", mediaType: "file", media: { mediaId } },
        }),
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ok: true, messageId: "m-1based" });
      expect(putSizes).toEqual([10 * 1024 * 1024, 3 * 1024 * 1024]);
      expect(finishPartIndices).toEqual([1, 2]);
    } finally {
      h.dispose();
      h.db.close();
    }

    // Invalid base index [2, 3] must still be rejected before any COS PUT
    let badPutCalls = 0;
    const badFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://cos.accelerate.myqcloud.com/")) { badPutCalls++; return new Response("", { status: 200 }); }
      if (url.endsWith("/upload_prepare")) {
        return Response.json({
          upload_id: "U_BAD_BASE",
          block_size: String(5 * 1024 * 1024),
          parts: [
            { index: 2, presigned_url: "https://cos.accelerate.myqcloud.com/p2", block_size: String(5 * 1024 * 1024) },
            { index: 3, presigned_url: "https://cos.accelerate.myqcloud.com/p3", block_size: String(5 * 1024 * 1024) },
          ],
        });
      }
      throw new Error("unexpected " + url);
    }) as typeof fetch;
    const h2 = createGatewayApp({ config: testConfig(), fetchImpl: badFetch });
    try {
      await h2.app.request("http://localhost/admin/bots", {
        method: "POST", headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h2.app.request("http://localhost/admin/workers", {
        method: "POST", headers: ADMIN_AUTH, body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h2.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });
      const up = await h2.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/zip", "x-file-name": "bad.zip" },
        body: new Uint8Array(10 * 1024 * 1024),
      });
      const { mediaId } = await up.json() as { mediaId: string };
      const r = await h2.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ scene: "c2c", targetId: "u1", message: { type: "media", mediaType: "file", media: { mediaId } } }),
      });
      expect(r.status).toBe(422);
      expect(badPutCalls).toBe(0);
    } finally {
      h2.dispose();
      h2.db.close();
    }
  });

  it("retries upload_part_finish and merge on HTTP 500 err_code=850012 ('large file upload, bdh need retry') and delivers without fallbackText", async () => {
    let finishAttempts = 0;
    let mergeAttempts = 0;
    const sentMessages: Array<Record<string, unknown>> = [];

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://cos.accelerate.myqcloud.com/")) {
        await consumeCosPut(init);
        return new Response("", { status: 200 });
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/upload_prepare")) {
        return Response.json({
          upload_id: "U_BDH_RETRY",
          block_size: String(10 * 1024 * 1024),
          parts: [{ index: 1, presigned_url: "https://cos.accelerate.myqcloud.com/p1", block_size: String(body.file_size) }],
          upload_config: { concurrency: 1, retry_timeout: 300, retry_delay: 1 },
        });
      }
      if (url.endsWith("/upload_part_finish")) {
        finishAttempts++;
        if (finishAttempts === 1) {
          return Response.json(
            { message: "large file upload, bdh need retry", code: 850012, err_code: 850012 },
            { status: 500 },
          );
        }
        return Response.json({});
      }
      if (url.endsWith("/files")) {
        mergeAttempts++;
        if (mergeAttempts === 1) {
          return Response.json(
            { message: "large file upload, bdh need retry", code: 850012, err_code: 850012 },
            { status: 500 },
          );
        }
        return Response.json({ file_info: "FI_RECOVERED" });
      }
      if (url.endsWith("/messages")) {
        sentMessages.push(body);
        return Response.json({ id: "m-recovered" });
      }
      throw new Error("unexpected " + url);
    }) as typeof fetch;

    const h = createGatewayApp({ config: testConfig(), fetchImpl });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST", headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST", headers: ADMIN_AUTH, body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });

      const up = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/zip", "x-file-name": "retry.zip" },
        body: new Uint8Array(6 * 1024 * 1024),
      });
      const { mediaId } = await up.json() as { mediaId: string };

      const r = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c", targetId: "u1",
          message: { type: "media", mediaType: "file", media: { mediaId }, fallbackText: "should-not-fallback" },
        }),
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ok: true, messageId: "m-recovered" });
      expect(finishAttempts).toBe(2);
      expect(mergeAttempts).toBe(2);
      expect(sentMessages).toEqual([expect.objectContaining({ msg_type: 7, media: { file_info: "FI_RECOVERED" } })]);
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});
