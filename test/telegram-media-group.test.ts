import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { validateWorkerEventResponse } from "../src/protocol/types.js";

const photos = Array.from({ length: 10 }, (_, i) => ({ url: `https://images.example.com/photo-${i}.png` }));
const album = { type: "mediaGroup", media: photos.slice(0, 2), text: "两张图" };

it("accepts mixed photos and videos, and albums of either files or audio", async () => {
  const gateway = setup();
  try {
    for (const [media, expected] of [
      [[{ fileId: "PHOTO", text: "Cover" }, { fileId: "VIDEO", mediaType: "video" }], ["photo", "video"]],
      [[{ fileId: "DOC1", mediaType: "file" }, { fileId: "DOC2", mediaType: "file" }], ["document", "document"]],
      [[{ fileId: "AUDIO1", mediaType: "audio" }, { fileId: "AUDIO2", mediaType: "audio" }], ["audio", "audio"]],
    ]) {
      const response = await gateway.push({ type: "mediaGroup", media });
      expect(response.status).toBe(200);
      expect(JSON.parse(String(gateway.calls.at(-1)?.body)).media.map((item: { type: string }) => item.type)).toEqual(expected);
    }
    expect((await gateway.push({ type: "mediaGroup", media: [{ fileId: "PHOTO" }, { fileId: "DOC", mediaType: "file" }] })).status).toBe(400);
  } finally { gateway.close(); }
});

function setup(fetchAlbum?: (init?: RequestInit) => Response | Promise<Response>, mediaDir?: string) {
  const calls: Array<{ method: string; body: RequestInit["body"] }> = [];
  const gateway = createGatewayApp({
    config: loadConfig({ DB_PATH: ":memory:", MASTER_KEY: "fixture", ADMIN_SECRET: "fixture", MEDIA_DIR: mediaDir }),
    fetchImpl: async (url, init) => {
      expect(String(url)).toMatch(/^https:\/\/api\.telegram\.org\//);
      const method = String(url).split("/").at(-1)!;
      const body = init?.body;
      calls.push({ method, body });
      if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: 99 } });
      expect(method).toBe("sendMediaGroup");
      if (fetchAlbum) return fetchAlbum(init);
      const request = new Request(url, init);
      const media = typeof body === "string"
        ? (await request.json()).media
        : JSON.parse(String((await request.formData()).get("media")));
      return Response.json({ ok: true, result: media.map((_: unknown, index: number) => ({ message_id: index + 1 })) });
    },
  });
  gateway.repo.upsertBot({ id: "tg", platform: "telegram", credentials: { botToken: "fixture-token", webhookSecret: "fixture-secret" } });
  const { apiToken } = gateway.repo.createWorker({ id: "worker", name: "Worker" });
  const { apiToken: otherToken } = gateway.repo.createWorker({ id: "other", name: "Other Worker" });
  gateway.repo.upsertGrant({ botId: "tg", workerId: "worker", allowedScenes: ["group"], allowProactive: true, proactiveScenes: ["group"] });
  const headers = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };
  const push = (message: unknown, botId = "tg") => gateway.app.request(`/v1/bots/${botId}/messages`, {
    method: "POST", headers,
    body: JSON.stringify({ scene: "group", targetId: "-67890", ...(botId === "tg" ? { threadId: 52 } : {}), message }),
  });
  const reply = (token: string, key: string, message: unknown) => gateway.app.request("/v1/replies", {
    method: "POST", headers: { ...headers, "idempotency-key": key },
    body: JSON.stringify({ replyToken: token, message }),
  });
  const replyToken = (maxMessages: number) => gateway.replySigner.sign({
    v: 1, sessionId: "album-session", botId: "tg", platform: "telegram", workerId: "worker", scene: "group",
    conversationId: "-67890", senderId: "1", replyToMessageId: "81", threadId: 52, exp: Date.now() + 60_000, maxMessages,
  });
  const upload = async (data: Uint8Array<ArrayBuffer>, token = apiToken, contentType = "image/png") => {
    const response = await gateway.app.request("/v1/media", {
      method: "POST", body: data,
      headers: { authorization: `Bearer ${token}`, "content-type": contentType, "x-file-name": "photo.png" },
    });
    expect(response.status).toBe(201);
    return await response.json() as { mediaId: string };
  };
  const close = () => { gateway.dispose(); gateway.db.close(); };
  return { ...gateway, calls, push, reply, replyToken, upload, otherToken, close };
}

it("sends ten URLs in one JSON call, with a caption and every Telegram message ID", async () => {
  const gateway = setup();
  try {
    const response = await gateway.push({ ...album, media: photos, extraBody: {
      disable_notification: true, chat_id: "untrusted-chat", message_thread_id: 9999, media: [], reply_parameters: { message_id: 9999 },
    } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, messageId: "1", messageIds: photos.map((_, i) => String(i + 1)) });
    expect(gateway.calls.map((call) => call.method)).toEqual(["sendMediaGroup"]);
    expect(JSON.parse(String(gateway.calls[0].body))).toEqual({
      chat_id: "-67890", message_thread_id: 52, disable_notification: true,
      media: photos.map(({ url }, i) => ({ type: "photo", media: url, ...(i === 0 ? { caption: album.text } : {}) })),
    });
    const monitor = await gateway.app.request("/admin/requests?kind=platform", {
      headers: { authorization: "Bearer fixture" },
    });
    expect(await monitor.json()).toMatchObject({ count: 1, records: [{
      operation: "sendMessage (mediaGroup)", outcome: "ok", platform: "telegram", workerId: "worker",
    }] });

    for (const media of [[], photos.slice(0, 1), [...photos, photos[0]], [photos[0], { url: "http://images.example.com/insecure.png" }]]) {
      expect((await gateway.push({ ...album, media })).status).toBe(400);
    }
    expect((await gateway.push({ ...album, text: "字".repeat(1025) })).status).toBe(400);
    expect(gateway.calls).toHaveLength(1);
  } finally {
    gateway.close();
  }
});

it("combines a private disk-cached photo and URL in multipart without bypassing media ownership", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-album-test-"));
  let form: FormData | undefined;
  const gateway = setup(async (init) => {
    const request = new Request("https://fixture.example.com", init);
    const body = await request.arrayBuffer();
    expect(new Headers(init?.headers).get("content-length")).toBe(String(body.byteLength));
    form = await new Response(body, { headers: request.headers }).formData();
    return Response.json({ ok: true, result: [{ message_id: 1 }, { message_id: 2 }] });
  }, directory);
  try {
    const bytes = Uint8Array.of(10, 20, 30, 40);
    const photo = await gateway.upload(bytes);
    const foreign = await gateway.upload(bytes, gateway.otherToken);
    const document = await gateway.upload(bytes, undefined, "application/zip");
    expect((await gateway.push({ ...album, media: [photo, foreign] })).status).toBe(422);
    expect((await gateway.push({ ...album, media: [photo, document] })).status).toBe(422);
    expect(gateway.calls).toHaveLength(0);

    const response = await gateway.push({ ...album, media: [photo, photos[1]], extraBody: {
      album_photo_0: "ignored", disable_notification: true,
    } });
    expect(response.status).toBe(200);
    expect(gateway.calls).toHaveLength(1);
    expect(form?.getAll("album_photo_0")).toHaveLength(1);
    expect(form?.get("message_thread_id")).toBe("52");
    expect(form?.get("disable_notification")).toBe("true");
    expect(JSON.parse(String(form?.get("media")))).toEqual([
      { type: "photo", media: "attach://album_photo_0", caption: album.text },
      { type: "photo", media: photos[1].url },
    ]);
    const attachment = form?.get("album_photo_0") as File;
    expect(attachment.name).toBe("photo.png");
    expect(attachment.type).toBe("image/png");
    expect(new Uint8Array(await attachment.arrayBuffer())).toEqual(bytes);
  } finally {
    gateway.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("streams disk attachments for concurrent sends after the cache entry expires", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-album-readers-"));
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let sends = 0;
  const gateway = setup(async (init) => {
    await (sends++ === 0 ? first.promise : second.promise);
    const request = new Request("https://fixture.example.com", init);
    const part = (await request.formData()).get("album_photo_0") as File;
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes);
    return Response.json({ ok: true, result: [{ message_id: 1 }, { message_id: 2 }] });
  }, directory);
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const requests: Promise<Response>[] = [];
  try {
    const photo = await gateway.upload(bytes);
    const message = { ...album, media: [photo, photos[1]] };
    requests.push(gateway.push(message), gateway.push(message));
    await vi.waitFor(() => expect(sends).toBe(2));
    gateway.mediaStore.pruneExpired(Date.now() + 600_000);
    expect(await gateway.mediaStore.getForWorker(photo.mediaId, "worker")).toBeNull();
    expect(await readdir(directory)).toEqual([]);

    first.resolve();
    expect((await requests[0]).status).toBe(200);

    second.resolve();
    expect((await requests[1]).status).toBe(200);
  } finally {
    first.resolve();
    second.resolve();
    await Promise.allSettled(requests);
    gateway.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("counts each photo against reply quota and deduplicates concurrent album replies", async () => {
  const gateway = setup();
  try {
    const token = gateway.replyToken(3);
    const result = await Promise.all([gateway.reply(token, "album", album), gateway.reply(token, "album", album)]);
    for (const response of result) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, seq: 1, messageId: "1", messageIds: ["1", "2"] });
    }
    expect(gateway.calls).toHaveLength(1);
    expect(JSON.parse(String(gateway.calls[0].body))).toMatchObject({
      message_thread_id: 52, reply_parameters: { message_id: 81, allow_sending_without_reply: true },
    });
    expect(await (await gateway.reply(token, "text", { type: "text", text: "done" })).json()).toMatchObject({ seq: 3 });
    expect((await gateway.reply(token, "over-quota", album)).status).toBe(429);
    expect(gateway.calls).toHaveLength(2);
  } finally {
    gateway.close();
  }
});

it.each([[{ ok: true, result: [{ message_id: 1 }] }], [{}]])(
  "caches an incomplete upstream result as unknown delivery and reserves the whole album quota (%j)",
  async (body) => {
    const gateway = setup(() => Response.json(body));
    try {
      const token = gateway.replyToken(2);
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await gateway.reply(token, "incomplete-album", album);
        expect(response.status).toBe(502);
        expect(await response.json()).toMatchObject({ code: "DELIVERY_UNKNOWN", deliveryState: "unknown" });
      }
      expect((await gateway.reply(token, "another", { type: "text", text: "next" })).status).toBe(429);
      expect(gateway.calls).toHaveLength(1);
    } finally {
      gateway.close();
    }
  },
);

it("enforces photo counts in synchronous Worker responses and rejects album delivery through QQ", async () => {
  const result = { action: "reply", messages: [album, { type: "text", text: "done" }] };
  expect(validateWorkerEventResponse(200, result, 3)).toMatchObject(result);
  expect(validateWorkerEventResponse(200, result, 2)).toBeNull();

  const gateway = setup();
  try {
    gateway.repo.upsertBot({ id: "qq", platform: "qq", credentials: { appId: "fixture-app", clientSecret: "fixture-secret" } });
    gateway.repo.upsertGrant({ botId: "qq", workerId: "worker", allowProactive: true, proactiveScenes: ["group"] });
    const response = await gateway.push(album, "qq");
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ platform: "qq", code: "DELIVERY_REJECTED" });
    expect(gateway.calls).toHaveLength(0);
  } finally {
    gateway.close();
  }
});

it.each([{ scene: "c2c", maxMessages: 4 }, { scene: "group", maxMessages: 5 }] as const)(
  "rejects QQ $scene album replies without counting their photos against quota",
  async ({ scene, maxMessages }) => {
    const gateway = setup();
    try {
      const sessionId = `qq-album-${scene}`;
      gateway.repo.upsertBot({ id: "qq", platform: "qq", credentials: { appId: "fixture-app", clientSecret: "fixture-secret" } });
      gateway.repo.upsertGrant({ botId: "qq", workerId: "worker", allowedScenes: [scene] });
      const token = gateway.replySigner.sign({
        v: 1, sessionId, botId: "qq", platform: "qq", workerId: "worker", scene,
        conversationId: "qq-fixture-chat", senderId: "1", replyToMessageId: "81", exp: Date.now() + 60_000, maxMessages,
      });

      const response = await gateway.reply(token, "qq-album", { ...album, media: photos.slice(0, maxMessages + 1) });
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ platform: "qq", code: "DELIVERY_REJECTED", deliveryState: "rejected" });
      expect(gateway.repo.getReplySessionState(sessionId)).toBeNull();
      expect(gateway.calls).toHaveLength(0);
    } finally {
      gateway.close();
    }
  },
);
