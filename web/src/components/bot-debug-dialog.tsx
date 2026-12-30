import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eDialog } from "@m3e/react/dialog";
import { M3eDropdown } from "@m3e/react/dropdown";
import { M3eOption } from "@m3e/react/option";
import { M3eTextField } from "@m3e/react/text-field";
import { M3eTextarea } from "@m3e/react/textarea";
import { apiFetch, SCENE_LABELS, scenesForPlatform, type BotItem, type Scene } from "@/lib/api";

export type BotDebugMode = "simulate-route" | "test-send";

interface Simulation {
  code: string;
  workerId?: string;
  workerName?: string;
  command?: { name: string; rawArgs: string; matchedRoute: string } | null;
  gatewayReply?: string;
}

const routeMessages: Record<string, string> = {
  ROUTE_BOT_HELP: "网关返回 Bot 帮助",
  ROUTE_WORKER_HELP: "网关返回 Worker 帮助",
  ROUTE_NO_WORKER: "没有命中的 Worker",
  ROUTE_ALIAS_HIDDEN: "当前授权未开放指令别名",
  ROUTE_COMMAND_SCENE_FORBIDDEN: "该指令未在当前场景开放",
  ROUTE_IGNORED: "Telegram 按当前 Bot 的用户名规则忽略该消息",
};

export function BotDebugDialog({ bot, mode, onClose }: { bot: BotItem; mode: BotDebugMode; onClose: () => void }) {
  const [open, setOpen] = React.useState(true);
  const [scene, setScene] = React.useState<Scene>("c2c");
  const [targetId, setTargetId] = React.useState("");
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [output, setOutput] = React.useState("");
  const [error, setError] = React.useState("");
  const submitting = React.useRef(false);
  const sending = mode === "test-send";
  const title = sending ? "测试发送" : "路由模拟";
  const scenes = scenesForPlatform(bot.platform);
  const canSubmit = bot.enabled && Boolean(text.trim()) && (!sending || Boolean(targetId.trim()));

  async function run() {
    if (!canSubmit || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    setOutput("");
    const path = `/admin/bots/${encodeURIComponent(bot.id)}/${mode}`;
    try {
      if (sending) {
        const data = await apiFetch<{ messageId?: string }>(path, {
          method: "POST",
          body: JSON.stringify({ scene, text, targetId: targetId.trim() }),
        });
        setOutput(data.messageId ? `发送成功，消息 ID ${data.messageId}` : "发送成功");
      } else {
        const data = await apiFetch<Simulation>(path, {
          method: "POST",
          body: JSON.stringify({ scene, text }),
        });
        const detail = data.workerId ? `命中 ${data.workerName || data.workerId}` : (routeMessages[data.code] ?? data.code);
        const command = data.command ? `指令 /${data.command.name}${data.command.rawArgs ? ` ${data.command.rawArgs}` : ""}（路由 ${data.command.matchedRoute}）` : "";
        setOutput([detail, command, data.gatewayReply].filter(Boolean).join("\n\n"));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : `${title}失败`);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <M3eDialog open={open} dismissible={!busy} disableClose={busy} onClosed={onClose}>
      <span slot="header">{title} · {bot.label || bot.id}</span>
      <div className="gw-dialog-body gw-form-grid">
        <M3eDropdown label="会话场景" value={scene} disabled={busy} onChange={(e) => {
          const value = (e.currentTarget as unknown as { value: Scene }).value;
          if (scenes.includes(value)) setScene(value);
        }}>
          {scenes.map((value) => <M3eOption key={value} value={value}>{SCENE_LABELS[value]}</M3eOption>)}
        </M3eDropdown>
        {sending ? (
          <M3eTextField label="目标会话 ID" required disabled={busy} value={targetId}
            onInput={(e) => setTargetId((e.currentTarget as unknown as { value: string }).value)} />
        ) : null}
        <M3eTextarea label={sending ? "要发送的消息" : "模拟入站文本"} rows={3} maxLength={4096} required disabled={busy}
          value={text} onInput={(e) => setText((e.currentTarget as unknown as { value: string }).value)} />
        {output ? <div className="gw-debug-output" role="status">{output}</div> : null}
        {error ? <div className="gw-debug-output" role="alert">{error}</div> : null}
      </div>
      <M3eButton slot="actions" variant="text" disabled={busy} onClick={() => setOpen(false)}>关闭</M3eButton>
      <M3eButton slot="actions" variant="filled" loading={busy} disabled={busy || !canSubmit} onClick={() => void run()}>
        {sending ? "发送到会话" : "模拟路由"}
      </M3eButton>
    </M3eDialog>
  );
}
