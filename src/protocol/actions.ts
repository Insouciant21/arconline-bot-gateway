import { TELEGRAM_CAPTION_LIMIT, VALID_SCENES, validateExtraBody, validateOutboundMessage, type OutboundMediaMessage, type Scene } from "./types.js";

export type ActionTarget = { scene: Scene; targetId: string };
type MessageTarget = ActionTarget & { messageId: string };
type GroupTarget = ActionTarget & { scene: "group" };

export type PlatformAction =
  | (ActionTarget & { action: "deleteMessages"; messageIds: string[] })
  | (MessageTarget & { action: "pin" | "unpin"; silent?: true })
  | (MessageTarget & { action: "editText" | "editCaption"; text: string; extraBody?: Record<string, unknown> })
  | (MessageTarget & { action: "editKeyboard"; extraBody?: Record<string, unknown> })
  | (MessageTarget & { action: "editMedia"; message: OutboundMediaMessage })
  | (ActionTarget & { action: "forward" | "copy"; source: ActionTarget; messageIds: string[]; threadId?: number })
  | (GroupTarget & { action: "groupMembers" | "groupJoinRequests"; cursor?: string; limit?: number })
  | (GroupTarget & { action: "groupMember"; memberId: string })
  | (GroupTarget & { action: "groupMuteStatus" })
  | (GroupTarget & { action: "setGroupMute"; memberId: string; operation: "add" | "update" | "del"; until?: string })
  | (GroupTarget & { action: "decideGroupJoinRequest"; memberId: string; decision: "approve" | "decline"; requestId: string; reason?: string })
  | (ActionTarget & { scene: "channelDm"; action: "openChannelDm"; userId: string })
  | { action: "uploadMarkdownImage"; mediaId: string; destination: "qq" | "imageHost" }
  | { action: "listMarkdownImages"; cursor?: string }
  | { action: "deleteMarkdownImage"; imageId: string };

function record(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
}

function id(raw: unknown): string | null {
  const value = typeof raw === "number" && Number.isSafeInteger(raw) ? String(raw) : raw;
  return typeof value === "string" && /^[A-Za-z0-9@_-][A-Za-z0-9_.!+=:@-]{0,255}$/.test(value) ? value : null;
}

function target(raw: unknown): ActionTarget | null {
  const body = record(raw);
  const scene = body?.scene as Scene;
  const targetId = id(body?.targetId);
  return targetId && VALID_SCENES.has(scene) ? { scene, targetId } : null;
}

export function validatePlatformAction(raw: unknown): PlatformAction | null {
  const body = record(raw);
  if (!body) return null;
  const action = body.action;
  const cursor = body.cursor;
  if (cursor !== undefined && (typeof cursor !== "string" || cursor.length > 1024)) return null;
  if (action === "listMarkdownImages") return { action, ...(cursor ? { cursor } : {}) };
  if (action === "deleteMarkdownImage") {
    const imageId = id(body.imageId);
    return imageId ? { action, imageId } : null;
  }
  if (action === "uploadMarkdownImage") {
    const { destination, mediaId } = body;
    return (destination === "qq" || destination === "imageHost") && typeof mediaId === "string" && /^med_[a-f0-9]{32}$/.test(mediaId)
      ? { action, destination, mediaId } : null;
  }
  const chat = target(body);
  if (!chat) return null;
  if (action === "deleteMessages" || action === "forward" || action === "copy") {
    if (!Array.isArray(body.messageIds) || !body.messageIds.length || body.messageIds.length > 100) return null;
    const messageIds = body.messageIds.map(id);
    if (!messageIds.every((item): item is string => item !== null) || new Set(messageIds).size !== messageIds.length) return null;
    if (action === "deleteMessages") return { ...chat, action, messageIds };
    const source = target(body.source);
    const threadId = body.threadId;
    if (!source || (threadId !== undefined && (typeof threadId !== "number" || !Number.isSafeInteger(threadId) || threadId <= 0))) return null;
    return { ...chat, action, source, messageIds, ...(threadId ? { threadId } : {}) };
  }
  if (action === "openChannelDm") {
    const userId = id(body.userId);
    return chat.scene === "channelDm" && userId ? { ...chat, scene: "channelDm", action, userId } : null;
  }
  if (chat.scene === "group") {
    const group = { ...chat, scene: "group" as const };
    if (action === "groupMembers" || action === "groupJoinRequests") {
      const limit = body.limit;
      if (limit !== undefined && (action !== "groupJoinRequests" || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50)) return null;
      return { ...group, action, ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) };
    }
    if (action === "groupMuteStatus") return { ...group, action };
    const memberId = id(body.memberId);
    if (action === "groupMember") return memberId ? { ...group, action, memberId } : null;
    if (action === "setGroupMute") {
      const { operation, until } = body;
      if (!memberId || (operation !== "add" && operation !== "update" && operation !== "del")) return null;
      if (operation === "del") return until === undefined ? { ...group, action, memberId, operation } : null;
      const expiry = typeof until === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(until) ? Date.parse(until) : NaN;
      return Number.isFinite(expiry) ? { ...group, action, memberId, operation, until: new Date(expiry).toISOString() } : null;
    }
    if (action === "decideGroupJoinRequest") {
      const { decision, reason, requestId } = body;
      if (!memberId || (decision !== "approve" && decision !== "decline") ||
        typeof requestId !== "string" || !/^[A-Za-z0-9_+=/-]{1,512}$/.test(requestId) ||
        (reason !== undefined && (decision !== "decline" || typeof reason !== "string" || reason.length > 400))) return null;
      return { ...group, action, memberId, decision, requestId, ...(reason ? { reason } : {}) };
    }
  }
  const messageId = id(body.messageId);
  if (!messageId) return null;
  const message = { ...chat, messageId };
  if (action === "pin" || action === "unpin") {
    return body.silent === undefined || typeof body.silent === "boolean" ? { ...message, action, ...(body.silent === true ? { silent: true } : {}) } : null;
  }
  if (action === "editMedia") {
    const replacement = validateOutboundMessage(body.message);
    return replacement?.type === "media" && ["image", "video", "animation", "audio", "file"].includes(replacement.mediaType) &&
      (!replacement.text || Array.from(replacement.text).length <= TELEGRAM_CAPTION_LIMIT) ? { ...message, action, message: replacement } : null;
  }
  const extraBody = validateExtraBody(body.extraBody);
  if (extraBody === null) return null;
  if (action === "editKeyboard") return { ...message, action, ...(extraBody ? { extraBody } : {}) };
  if (action === "editText" || action === "editCaption") {
    const text = body.text;
    const max = action === "editText" ? 4096 : TELEGRAM_CAPTION_LIMIT;
    if (typeof text !== "string" || text.length > 2 * max || Array.from(text).length > max || (action === "editText" && !text.trim())) return null;
    return { ...message, action, text, ...(extraBody ? { extraBody } : {}) };
  }
  return null;
}
