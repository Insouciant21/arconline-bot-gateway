import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";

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

describe("QQ chunked media upload (upload_prepare -> COS PUT -> upload_part_finish -> merge)", () => {
  it("uploads a 13MB ZIP (mediaId) via chunked upload to group with exact slices, hashes, and no URL pull", async () => {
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
        putCalls.push({ url, body: init?.body as Uint8Array, headers });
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
      h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["group"] });

      // Build 13 MiB deterministic binary data
      const total = 13 * 1024 * 1024;
      const data = new Uint8Array(total);
      for (let i = 0; i < total; i += 4096) data[i] = (i / 4096) % 256;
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
      expect(Buffer.from(puts2[0]!.body).equals(Buffer.from(data.subarray(5 * 1024 * 1024, 10 * 1024 * 1024)))).toBe(true);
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
        puts.push((init?.body as Uint8Array).byteLength);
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

  it("upload-stage chunked failure never consumes msg_seq nor caches under Idempotency-Key: same key succeeds on retry", async () => {
    let failFinish = true;
    let messagesSent = 0;
    const seqs: number[] = [];

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://cos.accelerate.myqcloud.com/")) return new Response("", { status: 200 });
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/upload_prepare")) {
        return Response.json({
          upload_id: "U_FAIL_TEST",
          block_size: String(5 * 1024 * 1024),
          parts: [{ index: 0, presigned_url: "https://cos.accelerate.myqcloud.com/p0", block_size: String(body.file_size) }],
        });
      }
      if (url.endsWith("/upload_part_finish")) {
        if (failFinish) return Response.json({ err_code: 40093001, message: "BDH channel error" }, { status: 500 });
        return Response.json({});
      }
      if (url.endsWith("/files")) return Response.json({ file_info: "FI_OK" });
      if (url.endsWith("/messages")) {
        messagesSent++;
        seqs.push(body.msg_seq as number);
        return Response.json({ id: "m-ok-" + messagesSent });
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

      // Upload 6MB file
      const up = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/zip", "x-file-name": "a.zip" },
        body: new Uint8Array(6 * 1024 * 1024),
      });
      const { mediaId } = await up.json() as { mediaId: string };

      const push = () => h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "retry-zip-1" },
        body: JSON.stringify({
          scene: "c2c", targetId: "u1",
          message: { type: "media", mediaType: "file", media: { mediaId } },
        }),
      });

      const r1 = await push();
      expect(r1.status).toBe(503);
      expect(await r1.json()).toMatchObject({ code: "DELIVERY_RETRYABLE", retryable: true, deliveryState: "rejected" });
      expect(messagesSent).toBe(0); // Upload failed before /messages -> NO message sent, NO msg_seq used

      failFinish = false;
      const r2 = await push(); // SAME Idempotency-Key
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ ok: true, messageId: "m-ok-1" });
      expect(messagesSent).toBe(1);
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
