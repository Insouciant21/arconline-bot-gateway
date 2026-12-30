import { createHash, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { deriveEd25519Keys } from "../src/crypto/qq-ed25519.js";
import type { CanonicalEventEnvelope } from "../src/protocol/types.js";

const qqSecret = "fixture-qq-secret";
const tgSecret = "fixture-tg-secret";
const channelId = "-1000000012345";
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);

interface UpstreamRequest {
  url: URL;
  body: Record<string, unknown>;
  init: RequestInit;
}

function harness(upstream: (request: UpstreamRequest) => Response | Promise<Response>, openQqSocket?: (url: string) => WebSocket) {
  const config = loadConfig({ DB_PATH: ":memory:", MASTER_KEY: "fixture", ADMIN_SECRET: "fixture",
    PUBLIC_BASE_URL: "https://gateway.example.com", MARKDOWN_IMAGE_HOST_TOKEN: "fixture-image-token" });
  const events: Array<{ worker: string; envelope: CanonicalEventEnvelope }> = [];
  const tasks: Promise<void>[] = [];
  const calls: UpstreamRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.host === "worker.example.com") {
      events.push({ worker: url.pathname.slice(1), envelope: JSON.parse(String(init.body)) });
      return Response.json({ action: "defer" }, { status: 202 });
    }
    if (url.pathname === "/app/getAppAccessToken") return Response.json({ access_token: "fixture-qq-token" });
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    calls.push({ url, body, init });
    return upstream({ url, body, init });
  };
  const gateway = createGatewayApp({ config, fetchImpl, scheduleBackground: (task) => { tasks.push(task); }, openQqSocket });
  gateway.repo.upsertBot({ id: "qq", platform: "qq", credentials: { appId: "fixture-qq-id", clientSecret: qqSecret, extendedReplyGroups: ["grp1"] } });
  gateway.repo.upsertBot({ id: "tg", platform: "telegram", credentials: { botToken: "fixture-tg-token", webhookSecret: tgSecret } });
  const tokens = new Map(["owner", "other"].map((id) => [id, gateway.repo.createWorker({ id, name: id,
    endpointUrl: `https://worker.example.com/${id}`, manifest: { commands: [], events: ["interaction.created", "message.edited", "conversation.updated"] } }).apiToken]));
  const headers = (worker: string) => ({ authorization: `Bearer ${tokens.get(worker)}`, "content-type": "application/json" });
  const grant = (botId: string, workerId = "owner", allowManage = false, allowProactive = true) => gateway.repo.upsertGrant({ botId, workerId,
    inboundMode: "default", allowedScenes: botId === "qq" ? ["c2c", "group", "channel", "channelDm"] : ["c2c", "group", "channel"],
    priority: workerId === "owner" ? 100 : 1, allowManage, allowProactive, proactiveScenes: ["c2c", "group", "channel"] });
  const flush = async () => { while (tasks.length) await Promise.all(tasks.splice(0)); };
  async function qqEvent(payload: Record<string, unknown>) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ op: 0, ...payload });
    const { privateKey } = deriveEd25519Keys(qqSecret);
    const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
    const res = await gateway.app.request("/webhooks/qq/qq", { method: "POST", body,
      headers: { "x-signature-ed25519": signature, "x-signature-timestamp": timestamp } });
    expect(res.status).toBe(200);
    await flush();
  }
  async function tgEvent(payload: Record<string, unknown>) {
    const res = await gateway.app.request("/webhooks/telegram/tg", {
      method: "POST", headers: { "x-telegram-bot-api-secret-token": tgSecret }, body: JSON.stringify(payload),
    });
    expect(res.status).toBe(200);
    await flush();
  }
  const post = (path: string, body: unknown, worker = "owner", key?: string) => gateway.app.request(path, {
    method: "POST", headers: { ...headers(worker), ...(key ? { "idempotency-key": key } : {}) }, body: JSON.stringify(body),
  });
  const reply = (message: unknown, replyToken = events.at(-1)?.envelope.reply.token, delivery?: "private", key?: string) =>
    post("/v1/replies", { replyToken, message, delivery }, "owner", key);
  const action = (bot: string, body: unknown, worker = "owner", key?: string) => post(`/v1/bots/${bot}/actions`, body, worker, key);
  async function upload(worker = "owner") {
    const res = await gateway.app.request("/v1/media", { method: "POST", body: png,
      headers: { ...headers(worker), "content-type": "image/png", "x-file-name": "chart.png" } });
    expect(res.status).toBe(201);
    return (await res.json() as { mediaId: string }).mediaId;
  }
  const close = () => { gateway.dispose(); gateway.db.close(); };
  return { ...gateway, config, fetchImpl, events, calls, grant, flush, qqEvent, tgEvent, reply, post, action, upload, close };
}

it("uses the QQ group message ID and one sequence for both reply destinations", async () => {
  const h = harness(() => Response.json({ id: "sent", ext_info: { ref_idx: "reference" } }));
  try {
    h.grant("qq");
    const timestamp = new Date(Date.now() - 30_000).toISOString();
    const d = { id: "group-message", author: { member_openid: "u1" }, group_openid: "grp1", content: "hello", timestamp };
    await h.qqEvent({ t: "GROUP_MESSAGE_CREATE", id: "event-1", d });
    await h.qqEvent({ t: "GROUP_AT_MESSAGE_CREATE", id: "event-2", d });
    expect(h.events).toHaveLength(1);
    expect(h.events[0].envelope.reply.maxMessages).toBe(50);
    expect(Date.parse(h.events[0].envelope.reply.expiresAt)).toBe(Date.parse(timestamp) + 60 * 60_000);
    const card = { type: "card", title: "Title", description: "Description", url: "https://example.com", imageUrl: "https://example.com/image.png" };
    const results = await Promise.all([h.reply(card), h.reply({ type: "text", text: "Private reply" }, undefined, "private")]);
    for (const result of results) expect(await result.json()).toMatchObject({ referenceId: "reference" });
    expect(h.calls.map(({ url, body }) => [url.pathname, body.msg_id, body.msg_seq])).toEqual([
      ["/v2/groups/grp1/messages", "group-message", 1], ["/v2/users/u1/messages", "group-message", 2],
    ]);
    expect(h.calls[0].body).toMatchObject({ msg_type: 8, card: { type: "tuwen", content: { pic_url: card.imageUrl } } });
    h.repo.upsertGrant({ botId: "qq", workerId: "owner", inboundMode: "default", allowedScenes: ["group"] });
    expect((await h.reply(card, undefined, "private")).status).toBe(403);
  } finally { h.close(); }
});

it("persists QQ stream IDs and sequence numbers across a gateway restart", async () => {
  const h = harness(({ url }) => url.pathname.endsWith("/stream_messages") ? Response.json({ id: "stream-id" }) : new Response(null, { status: 204 }));
  let restarted: ReturnType<typeof createGatewayApp> | undefined;
  try {
    h.grant("qq");
    await h.qqEvent({ t: "C2C_MESSAGE_CREATE", d: { id: "c2c-message", author: { user_openid: "u1" }, content: "hello" } });
    const payload = h.replySigner.verify(h.events[0].envelope.reply.token)!;
    const typing = await h.reply({ type: "typing", durationSeconds: 30 });
    expect(typing.status).toBe(200);
    expect(h.replyCoordinator.hasReplied(payload.sessionId)).toBe(false);
    expect(h.calls[0].body).toMatchObject({ msg_type: 6, input_notify: { input_type: 1, input_second: 30 }, msg_seq: 1 });
    expect((await h.reply({ type: "stream", index: 1, text: "gap" })).status).toBe(409);
    const start = { type: "stream", index: 0, text: "Hello" };
    expect(await (await h.reply(start, undefined, undefined, "frame-0")).json()).toMatchObject({ seq: 2, messageId: "stream-id" });
    expect((await h.reply(start, undefined, undefined, "frame-0")).status).toBe(200);
    expect(h.calls).toHaveLength(2);
    h.dispose();
    restarted = createGatewayApp({ config: h.config, db: h.db, fetchImpl: h.fetchImpl });
    const bot = restarted.repo.getBot("qq")!;
    const state = await restarted.replyCoordinator.sendReply(bot, payload, { type: "stream", index: 1, text: "Hello again", final: true });
    expect(state.seq).toBe(2);
    expect(h.calls[2].body).toMatchObject({ input_state: 10, index: 1, msg_seq: 2, stream_msg_id: "stream-id", content_raw: "Hello again" });
    await expect(restarted.replyCoordinator.sendReply(bot, payload, { type: "stream", index: 2, text: "Closed" })).rejects.toThrow(/stream state/);
  } finally { restarted?.dispose(); h.close(); }
});

it("keeps a dispatched QQ stream frame reserved when saving its result fails", async () => {
  const h = harness(({ url }) => Response.json({ id: url.pathname.endsWith("/stream_messages") ? "stream-id" : "sent" }));
  let restarted: ReturnType<typeof createGatewayApp> | undefined;
  try {
    h.grant("qq");
    await h.qqEvent({ t: "C2C_MESSAGE_CREATE", d: { id: "c2c-message", author: { user_openid: "u1" }, content: "hello" } });
    const token = h.events[0].envelope.reply.token;
    const frame = { type: "stream", index: 0, text: "Hello" };
    const save = h.repo.recordReplySessionSent.bind(h.repo);
    vi.spyOn(h.repo, "recordReplySessionSent")
      .mockImplementationOnce(() => { throw new Error("fixture reservation failure"); })
      .mockImplementationOnce(save)
      .mockImplementationOnce(() => { throw new Error("fixture result failure"); });

    expect((await h.reply(frame, token, undefined, "frame-0")).status).toBe(503);
    expect(h.calls).toHaveLength(0);
    const uncertain = await h.reply(frame, token, undefined, "frame-0");
    expect(uncertain.status).toBe(502);
    expect(await uncertain.json()).toMatchObject({ code: "DELIVERY_UNKNOWN", retryable: false });
    expect((await h.reply(frame, token, undefined, "frame-0")).status).toBe(502);
    expect((await h.reply(frame, token)).status).toBe(409);
    expect(h.calls).toHaveLength(1);

    h.dispose();
    restarted = createGatewayApp({ config: h.config, db: h.db, fetchImpl: h.fetchImpl });
    const reply = await restarted.replyCoordinator.sendReply(restarted.repo.getBot("qq")!, restarted.replySigner.verify(token)!, { type: "text", text: "Continued" });
    expect(reply.seq).toBe(2);
    expect(h.calls[1].body).toMatchObject({ msg_seq: 2 });
  } finally { restarted?.dispose(); h.close(); }
});

it("acks a QQ button once, restores its Worker data, and uses the outer event ID for replies", async () => {
  const h = harness(({ url, init }) => url.pathname.startsWith("/interactions/") && init.method === "PUT"
    ? new Response(null, { status: 204 }) : Response.json({ id: "sent" }));
  try {
    h.grant("qq");
    h.grant("qq", "other");
    const push = await h.post("/v1/bots/qq/messages", { scene: "group", targetId: "grp1", message: {
      type: "text", format: "markdown", text: "Click", extraBody: { keyboard: { content: { rows: [{ buttons: [{ action: { type: 1, data: "approve:42" } }] }] } } },
    } });
    expect(push.status).toBe(200);
    const key = (h.calls[0].body as any).keyboard.content.rows[0].buttons[0].action.data;
    const d = { id: "interaction", type: 11, group_openid: "grp1", group_member_openid: "member1", data: { resolved: { button_data: key, button_id: "approve" } } };
    await h.qqEvent({ t: "INTERACTION_CREATE", id: "INTERACTION_CREATE:interaction", d });
    await h.qqEvent({ t: "INTERACTION_CREATE", id: "redelivery", d });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ worker: "owner", envelope: { event: { type: "interaction.created", interaction: { data: "approve:42", buttonId: "approve" } } } });
    expect(h.calls[1].url.pathname).toBe("/interactions/interaction");
    expect(await (await h.reply({ type: "text", text: "Done" })).json()).toMatchObject({ ok: true });
    expect(h.calls[2].body).toMatchObject({ event_id: "INTERACTION_CREATE:interaction" });
    expect(h.calls[2].body).not.toHaveProperty("msg_id");
    await h.qqEvent({ t: "GROUP_JOIN_REQUEST", id: "join1", d: { group_openid: "grp1", member_openid: "m1", join_request_id: "application1" } });
    expect(h.events.at(-1)?.envelope.reply.canReply).toBe(false);
    expect((await h.reply({ type: "text", text: "No reply" }, h.events.at(-1)?.envelope.reply.token)).status).toBe(403);
  } finally { h.close(); }
});

it("validates Worker ownership and different upload credentials for QQ and the image host", async () => {
  const digest = createHash("md5").update(png).digest("hex");
  const h = harness(({ url, body, init }) => {
    if (url.pathname.endsWith("/prepare")) {
      expect(body).toMatchObject({ file_name: "chart.png", md5: digest, file_size: png.length });
      return Response.json({ upload_id: "file-upload", presigned_url: "https://fixture.cos.ap-guangzhou.myqcloud.com/image" });
    }
    if (url.hostname.endsWith(".myqcloud.com")) {
      expect(new Headers(init.headers).has("authorization")).toBe(false);
      expect(init.body).toEqual(Buffer.from(png));
      return new Response(null, { headers: { etag: `"${digest}"` } });
    }
    if (url.pathname.endsWith("/complete")) return Response.json({ image_id: "image1", url: "qqbot-media://image/v1/fixture" });
    const auth = new Headers(init.headers).get("authorization");
    if (url.pathname === "/api/v1/uploads") {
      expect(auth).toBe("Bearer fixture-image-token");
      expect(body).toMatchObject({ filename: "chart.png", mimeType: "image/png", sizeBytes: png.length });
      return Response.json({ data: { status: "PENDING", uploadToken: "upload-grant", uploadUrl: "https://media.moeblue.top/api/v1/uploads/upload-1" } }, { status: 201 });
    }
    expect(auth).toBe("Bearer upload-grant");
    expect(init.method).toBe("PUT");
    return Response.json({ data: { id: "image-asset", publicUrl: "https://media.moeblue.top/i/fixture.png" } });
  });
  try {
    h.grant("qq", "owner", true);
    h.grant("qq", "other", true);
    const mediaId = await h.upload();
    const request = { action: "uploadMarkdownImage", destination: "qq", mediaId };
    expect((await h.action("qq", request, "other")).status).toBe(422);
    expect(h.calls).toHaveLength(0);
    expect(await (await h.action("qq", request)).json()).toEqual({ ok: true, data: { image_id: "image1", url: "qqbot-media://image/v1/fixture" } });
    expect(await (await h.action("qq", { ...request, destination: "imageHost" })).json()).toMatchObject({ ok: true, data: { assetId: "image-asset", publicUrl: "https://media.moeblue.top/i/fixture.png" } });
  } finally { h.close(); }
});

it("gates QQ moderation and maps documented group operations to their API paths", async () => {
  const h = harness(({ init }) => init.method === "GET" ? Response.json({ members: [], next_cursor: "more" }) : new Response(null, { status: 204 }));
  try {
    h.grant("qq");
    const target = { scene: "group", targetId: "grp1" };
    expect((await h.action("qq", { ...target, action: "groupMembers" })).status).toBe(403);
    h.grant("qq", "owner", true);
    expect(await (await h.action("qq", { ...target, action: "groupMembers", cursor: "a+/b" })).json()).toMatchObject({ data: { next_cursor: "more" } });
    expect((await h.action("qq", { ...target, action: "decideGroupJoinRequest", memberId: "m1", decision: "approve", requestId: "request1" })).status).toBe(200);
    expect((await h.action("qq", { ...target, action: "setGroupMute", memberId: "m1", operation: "del" })).status).toBe(200);
    expect((await h.action("qq", { ...target, action: "deleteMessages", messageIds: ["message1"] })).status).toBe(200);
    expect(h.calls.map(({ url, init }) => `${init.method} ${url.pathname}${url.search}`)).toEqual([
      "GET /v2/groups/grp1/members?cursor=a%2B%2Fb", "POST /v2/groups/grp1/approval_join_request/m1",
      "POST /v2/groups/grp1/restrict_chat_setting", "DELETE /v2/groups/grp1/messages/message1",
    ]);
    expect(h.calls[2].body).toEqual({ members: [{ op: "del", member_openid: "m1", mute_expire_at: "" }] });
  } finally { h.close(); }
});

it("delivers Telegram channel posts and edits, then downloads only the event's signed attachment", async () => {
  const h = harness(({ url, init }) => {
    if (url.pathname.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "photos/image.png" } });
    if (url.pathname.endsWith("/sendPhoto")) return Response.json({ ok: true, result: { message_id: 8 } });
    expect(url.pathname).toBe("/file/botfixture-tg-token/photos/image.png");
    expect(init.redirect).toBe("error");
    return new Response(png);
  });
  try {
    h.grant("tg");
    h.grant("tg", "other");
    const message = { message_id: 7, chat: { id: Number(channelId), title: "News", type: "channel" }, photo: [
      { file_id: "small", width: 80, height: 80 }, { file_id: "photo_file", width: 800, height: 800 },
    ] };
    await h.tgEvent({ update_id: 1, channel_post: message });
    await h.tgEvent({ update_id: 2, edited_channel_post: { ...message, caption: "/start arc_private-token" } });
    expect(h.events[0].envelope.event).toMatchObject({ scene: "channel", sender: { kind: "chat" }, attachments: [{ type: "image", fileId: "photo_file" }] });
    expect(h.events[1].envelope.event).toMatchObject({ type: "message.edited", text: "/start", command: null });
    expect(h.events[1].envelope.event.raw).not.toHaveProperty("caption");
    expect(h.replySigner.verify(h.events[1].envelope.reply.token)?.sessionId)
      .not.toBe(h.replySigner.verify(h.events[0].envelope.reply.token)?.sessionId);
    const download = { replyToken: h.events[0].envelope.reply.token, fileId: "photo_file" };
    expect((await h.post("/v1/media/inbound", download)).status).toBe(403);
    expect((await h.post("/v1/media/inbound", { ...download, fileId: "small" }, "other")).status).toBe(403);
    const response = await h.post("/v1/media/inbound", download, "other");
    expect(response.status).toBe(200);
    expect(await response.bytes()).toEqual(png);
    expect(response.headers.has("location")).toBe(false);
    expect((await h.post("/v1/replies", { ...download, message: { type: "media", mediaType: "image", media: { fileId: "photo_file" } } }, "other")).status).toBe(200);
    expect(h.calls.at(-1)?.body).toMatchObject({ photo: "photo_file", chat_id: channelId });
    h.repo.upsertGrant({ botId: "tg", workerId: "other", enabled: false });
    expect((await h.post("/v1/media/inbound", download, "other")).status).toBe(403);
  } finally { h.close(); }
});

it("rejects an oversized Telegram inbound file before downloading its bytes", async () => {
  const h = harness(({ url }) => {
    expect(url.pathname.endsWith("/getFile")).toBe(true);
    return Response.json({ ok: true, result: { file_path: "documents/file", file_size: 20 * 1024 * 1024 + 1 } });
  });
  try {
    h.grant("tg");
    await h.tgEvent({ update_id: 1, message: { message_id: 7, chat: { id: 123, type: "private" },
      from: { id: 123 }, document: { file_id: "document" } } });
    const response = await h.post("/v1/media/inbound", { replyToken: h.events[0].envelope.reply.token, fileId: "document" });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: "MEDIA_TOO_LARGE" });
    expect(h.calls).toHaveLength(1);
  } finally { h.close(); }
});

it("checks Telegram action scenes, returns skipped transfers, and binds edited buttons to their message", async () => {
  const h = harness(({ url }) => {
    if (url.pathname.endsWith("/getChat")) return Response.json({ ok: true, result: { id: Number(channelId), type: "channel" } });
    if (url.pathname.endsWith("/copyMessages")) return Response.json({ ok: true, result: [{ message_id: 11 }] });
    return Response.json({ ok: true, result: true });
  });
  try {
    h.grant("tg", "owner", true);
    h.grant("tg", "other");
    const target = { scene: "channel", targetId: channelId };
    const denied = await h.action("tg", { ...target, scene: "group", action: "deleteMessages", messageIds: [4] });
    expect(denied.status).toBe(422);
    expect(h.calls.map(({ url }) => url.pathname.split("/").at(-1))).toEqual(["getChat"]);
    const copy = { ...target, action: "copy", source: { scene: "group", targetId: "-123" }, messageIds: [7, 4] };
    const response = await h.action("tg", copy, "owner", "copy-1");
    expect(await response.json()).toEqual({ ok: true, data: { messageIds: ["11"], partial: true } });
    expect(h.calls.at(-1)?.body).toEqual({ chat_id: channelId, from_chat_id: "-123", message_ids: [4, 7] });
    await h.action("tg", copy, "owner", "copy-1");
    expect(h.calls.filter(({ url }) => url.pathname.endsWith("/copyMessages"))).toHaveLength(1);
    const edit = { scene: "group", targetId: "-123", action: "editKeyboard", messageId: 4,
      extraBody: { message_id: 50, reply_markup: { inline_keyboard: [[{ text: "Go", callback_data: "edit:4" }]] } } };
    expect((await h.action("tg", edit)).status).toBe(200);
    expect(h.calls.at(-1)?.body).toMatchObject({ message_id: 4, chat_id: "-123" });
    const key = (h.calls.at(-1)?.body as any).reply_markup.inline_keyboard[0][0].callback_data;
    const callback = (id: string, message_id: number) => ({ id, data: key, from: { id: 7 }, message: {
      message_id, chat: { id: -123, type: "supergroup" }, message_thread_id: 8, is_topic_message: true,
    } });
    await h.tgEvent({ update_id: 1, callback_query: callback("first", 4) });
    await h.tgEvent({ update_id: 2, callback_query: callback("first", 4) });
    await h.tgEvent({ update_id: 3, callback_query: callback("other-message", 9) });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ worker: "owner", envelope: { event: { interaction: { data: "edit:4" }, conversation: { threadId: 8 } } } });
    expect(h.calls.filter(({ url }) => url.pathname.endsWith("/answerCallbackQuery"))).toHaveLength(2);
    h.repo.upsertGrant({ botId: "tg", workerId: "owner", enabled: false });
    await h.tgEvent({ update_id: 4, callback_query: callback("revoked", 4) });
    expect(h.events).toHaveLength(1);
  } finally { h.close(); }
});

class FixtureSocket extends EventTarget {
  readyState = WebSocket.OPEN;
  frames: Array<{ op: number; d: unknown }> = [];
  send(frame: string) { this.frames.push(JSON.parse(frame)); }
  close() {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
  }
  receive(frame: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })); }
}

it("joins the QQ gateway, handles channel replies, resumes, and closes when the bot is disabled", async () => {
  const sockets: FixtureSocket[] = [];
  const h = harness(({ url }) => url.pathname === "/gateway"
    ? Response.json({ url: "wss://api.bot.qq.com/websocket/" }) : Response.json({ id: "reply" }), () => {
    const socket = new FixtureSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  });
  try {
    h.grant("qq");
    h.repo.updateBot("qq", { credentials: { appId: "fixture-qq-id", clientSecret: qqSecret, useWebSocket: true } });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0].receive({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(sockets[0].frames[0]).toEqual({ op: 2, d: { token: "QQBot fixture-qq-token", intents: 1 << 30, shard: [0, 1] } });
    sockets[0].receive({ op: 0, s: 1, t: "READY", d: { session_id: "abc", user: { id: "qq-user" } } });
    sockets[0].receive({ op: 0, s: 2, t: "AT_MESSAGE_CREATE", d: { id: "channel-message", channel_id: "channel1",
      content: "<@!qq-user> hello", mentions: [{ id: "qq-user" }], author: { id: "u1" } } });
    await h.flush();
    expect(h.events[0].envelope.event).toMatchObject({ scene: "channel", text: "hello" });
    expect((await h.reply({ type: "text", text: "Channel reply" })).status).toBe(200);
    expect(h.calls.at(-1)?.url.pathname).toBe("/channels/channel1/messages");
    expect(h.calls.at(-1)?.body).toEqual({ content: "Channel reply", msg_id: "channel-message" });
    sockets[0].receive({ op: 7 });
    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 2500 });
    sockets[1].receive({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(sockets[1].frames[0]).toMatchObject({ op: 6, d: { session_id: "abc", seq: 2 } });
    h.repo.updateBot("qq", { enabled: false });
    expect(sockets[1].readyState).toBe(WebSocket.CLOSED);
  } finally { h.close(); }
});
