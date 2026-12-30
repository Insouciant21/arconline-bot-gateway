import type { OutboundMessage, Platform } from "../protocol/types.js";

export function bindCallbackButtons(message: OutboundMessage, platform: Platform, bind: (data: string) => string): OutboundMessage {
  if (!("extraBody" in message)) return message;
  const extra = message.extraBody;
  return { ...message, extraBody: bindCallbackMarkup(extra, platform, bind) };
}

export function bindCallbackMarkup(extra: Record<string, unknown> | undefined, platform: Platform, bind: (data: string) => string) {
  const markupKey = platform === "qq" ? "keyboard" : "reply_markup";
  const markup = extra?.[markupKey];
  if (!markup || typeof markup !== "object" || Array.isArray(markup)) return extra;

  const cloned = structuredClone(markup) as {
    inline_keyboard?: Array<Array<{ callback_data?: unknown }>>;
    content?: { rows?: Array<{ buttons?: Array<{ action?: { type?: number; data?: unknown } }> }> };
  };
  if (platform === "telegram" && Array.isArray(cloned.inline_keyboard)) {
    for (const row of cloned.inline_keyboard) {
      if (!Array.isArray(row)) continue;
      for (const button of row) {
        if (typeof button?.callback_data !== "string") continue;
        const size = Buffer.byteLength(button.callback_data);
        if (size < 1 || size > 64) throw new Error("Telegram callback_data must be 1–64 bytes");
        button.callback_data = bind(button.callback_data);
      }
    }
  }
  if (platform === "qq" && Array.isArray(cloned.content?.rows)) {
    for (const row of cloned.content.rows) {
      if (!Array.isArray(row?.buttons)) continue;
      for (const button of row.buttons) {
        if (button?.action?.type === 1 && typeof button.action.data === "string") button.action.data = bind(button.action.data);
      }
    }
  }
  return { ...extra, [markupKey]: cloned };
}
