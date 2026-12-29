import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCallout } from "@m3e/react/callout";
import { M3eFilterChip, M3eFilterChipSet } from "@m3e/react/chips";
import { M3eDialog, type M3eDialogElement } from "@m3e/react/dialog";
import { M3eDropdown } from "@m3e/react/dropdown";
import { M3eIcon } from "@m3e/react/icon";
import { M3eLoadingIndicator } from "@m3e/react/loading-indicator";
import { M3eNumberField } from "@m3e/react/number-field";
import { M3eOption } from "@m3e/react/option";
import { M3eSecret, M3eSecretToggle } from "@m3e/react/secret";
import { M3eButtonSegment, M3eSegmentedButton } from "@m3e/react/segmented-button";
import { M3eSwitch } from "@m3e/react/switch";
import { M3eTextField } from "@m3e/react/text-field";
import {
  apiFetch,
  copyToClipboard,
  MODE_DESCRIPTIONS,
  MODE_ICONS,
  MODE_LABELS,
  notify,
  SCENE_LABELS,
  type BotItem,
  type GrantItem,
  type InboundMode,
  type Platform,
  type RoutingPreview,
  type Scene,
  type WorkerItem,
} from "@/lib/api";

export interface RevealedSecretPayload {
  title: string;
  workerId: string;
  apiToken: string;
  signingSecret?: string;
}

export interface ConfirmDialogState {
  title: string;
  description: string;
  actionLabel: string;
  onConfirm: () => Promise<void>;
}

const ALL_MODES: readonly InboundMode[] = ["commands", "default", "exclusive", "disabled"];

function GuardedDialog(props: React.ComponentPropsWithoutRef<typeof M3eDialog>) {
  const ref = React.useRef<M3eDialogElement>(null);

  React.useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    // Chromium can send a non-cancelable cancel on repeated Escape. M3e only
    // prevents the cancel event, so also lock the underlying modal itself.
    void host.updateComplete.then(() => {
      const dialog = host.shadowRoot?.querySelector("dialog");
      if (host.disableClose) dialog?.setAttribute("closedby", "none");
      else dialog?.removeAttribute("closedby");
    });
  }, [props.disableClose]);

  return <M3eDialog {...props} ref={ref} />;
}

function useAnimatedClose(onClose: () => void) {
  const [open, setOpen] = React.useState(true);
  const closedRef = React.useRef(false);

  const requestClose = React.useCallback(() => {
    setOpen(false);
  }, []);

  const handleClosed = React.useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    onClose();
  }, [onClose]);

  return { open, requestClose, handleClosed };
}

/* ==========================================================================
   Bot Create / Edit Dialog
   ========================================================================== */

interface BotEditorDialogProps {
  editingBot: BotItem | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export function BotEditorDialog({ editingBot, onClose, onSaved }: BotEditorDialogProps) {
  const { open, requestClose, handleClosed } = useAnimatedClose(onClose);
  const formRef = React.useRef<HTMLFormElement | null>(null);

  const [botId, setBotId] = React.useState(editingBot?.id ?? "");
  const [botPlatform, setBotPlatform] = React.useState<Platform>(editingBot?.platform ?? "qq");
  const [botLabel, setBotLabel] = React.useState(editingBot?.label ?? "");
  const [botEnabled, setBotEnabled] = React.useState(editingBot?.enabled ?? true);
  const [qqAppId, setQqAppId] = React.useState(editingBot?.meta.appId ?? "");
  const [qqSecret, setQqSecret] = React.useState("");
  const [tgToken, setTgToken] = React.useState("");
  const [tgSecret, setTgSecret] = React.useState("");
  const [tgUsername, setTgUsername] = React.useState(editingBot?.meta.botUsername ?? "");
  const [saving, setSaving] = React.useState(false);
  const [errorText, setErrorText] = React.useState("");

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setErrorText("");
    setSaving(true);
    try {
      const credentials =
        botPlatform === "qq"
          ? {
              ...(qqAppId.trim() ? { appId: qqAppId.trim() } : {}),
              ...(qqSecret.trim() ? { clientSecret: qqSecret.trim() } : {}),
            }
          : {
              ...(tgToken.trim() ? { botToken: tgToken.trim() } : {}),
              ...(tgSecret.trim() ? { webhookSecret: tgSecret.trim() } : {}),
              ...(tgUsername.trim() ? { botUsername: tgUsername.trim() } : {}),
            };

      if (editingBot) {
        await apiFetch(`/admin/bots/${encodeURIComponent(editingBot.id)}`, {
          method: "PATCH",
          body: JSON.stringify({
            label: botLabel.trim() || null,
            enabled: botEnabled,
            ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
          }),
        });
        notify(`已更新 Bot「${editingBot.id}」`);
      } else {
        await apiFetch("/admin/bots", {
          method: "POST",
          body: JSON.stringify({
            id: botId.trim(),
            platform: botPlatform,
            label: botLabel.trim() || null,
            enabled: botEnabled,
            credentials,
          }),
        });
        notify(`已注册 ${botPlatform.toUpperCase()} Bot「${botId.trim()}」`);
      }
      requestClose();
      await onSaved();
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <GuardedDialog
      className="gw-dialog"
      open={open}
      dismissible={!saving}
      disableClose={saving}
      closeLabel="关闭"
      onClosed={handleClosed}
    >
      <span slot="header">{editingBot ? `编辑 Bot「${editingBot.id}」` : "新增 Bot"}</span>
      <form ref={formRef} id="gw-bot-form" className="gw-dialog-body" onSubmit={handleSubmit}>
        <button type="submit" className="gw-sr-only" tabIndex={-1} disabled={saving} aria-hidden="true" />

        <div className="gw-form-grid">
          {!editingBot ? (
            <div className="gw-form-row-2">
              <M3eTextField
                label="Bot ID"
                placeholder="如 qq-main / tg-main"
                required
                value={botId}
                onInput={(e) => setBotId((e.currentTarget as unknown as { value: string }).value)}
              />
              <M3eDropdown
                label="聊天平台"
                value={botPlatform}
                onChange={(e) => {
                  const v = (e.currentTarget as unknown as { value: string }).value;
                  if (v === "qq" || v === "telegram") setBotPlatform(v);
                }}
              >
                <M3eOption value="qq">
                  <M3eIcon slot="icon" variant="rounded" name="forum" />
                  QQ Official Bot
                </M3eOption>
                <M3eOption value="telegram">
                  <M3eIcon slot="icon" variant="rounded" name="send" />
                  Telegram Bot
                </M3eOption>
              </M3eDropdown>
            </div>
          ) : null}

          <M3eTextField
            label="显示名称（可选）"
            placeholder="如 主力 QQ 机器人"
            value={botLabel}
            onInput={(e) => setBotLabel((e.currentTarget as unknown as { value: string }).value)}
          />

          {botPlatform === "qq" ? (
            <React.Fragment key="qq">
              <M3eTextField
                label="QQ AppID"
                required={!editingBot}
                value={qqAppId}
                onInput={(e) => setQqAppId((e.currentTarget as unknown as { value: string }).value)}
              />
              <M3eTextField
                type="password"
                passwordToggle
                label="QQ ClientSecret"
                required={!editingBot}
                placeholder={editingBot ? "留空保持不变" : "输入开放平台机器人密钥"}
                value={qqSecret}
                onInput={(e) => setQqSecret((e.currentTarget as unknown as { value: string }).value)}
              />
            </React.Fragment>
          ) : (
            <React.Fragment key="telegram">
              <M3eTextField
                type="password"
                passwordToggle
                label="Telegram Bot Token"
                required={!editingBot}
                placeholder={editingBot ? "留空保持不变" : "123456:ABC-DEF..."}
                value={tgToken}
                onInput={(e) => setTgToken((e.currentTarget as unknown as { value: string }).value)}
              />
              <M3eTextField
                type="password"
                passwordToggle
                label="Webhook Secret Token"
                required={!editingBot}
                placeholder={editingBot ? "留空保持不变" : "8-256 位随机字符串"}
                value={tgSecret}
                onInput={(e) => setTgSecret((e.currentTarget as unknown as { value: string }).value)}
              />
              <M3eTextField
                label="Bot Username（可选）"
                placeholder="my_bot"
                hintText="群聊自动去除 @username 后缀"
                hideSubscript="never"
                value={tgUsername}
                onInput={(e) => setTgUsername((e.currentTarget as unknown as { value: string }).value)}
              />
            </React.Fragment>
          )}

          <div className="gw-switch-row">
            <div className="gw-switch-text">
              <strong>启用该 Bot</strong>
            </div>
            <M3eSwitch
              icons="both"
              checked={botEnabled}
              onChange={(e) => setBotEnabled((e.currentTarget as unknown as { checked: boolean }).checked)}
            />
          </div>

          {errorText ? (
            <M3eCallout variant="error">
              <M3eIcon slot="icon" variant="rounded" name="error" />
              {errorText}
            </M3eCallout>
          ) : null}
        </div>
      </form>
      <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", gap: 8, width: "100%" }}>
        <M3eButton variant="text" disabled={saving} onClick={requestClose}>
          取消
        </M3eButton>
        <M3eButton
          type="button"
          variant="filled"
          loading={saving}
          disabled={saving}
          onClick={() => formRef.current?.requestSubmit()}
        >
          {saving ? "保存中…" : "保存"}
        </M3eButton>
      </div>
    </GuardedDialog>
  );
}

/* ==========================================================================
   Worker Create / Edit Dialog
   ========================================================================== */

interface WorkerEditorDialogProps {
  editingWorker: WorkerItem | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onRevealSecret: (payload: RevealedSecretPayload) => void;
}

export function WorkerEditorDialog({
  editingWorker,
  onClose,
  onSaved,
  onRevealSecret,
}: WorkerEditorDialogProps) {
  const { open, requestClose, handleClosed } = useAnimatedClose(onClose);
  const formRef = React.useRef<HTMLFormElement | null>(null);

  const [workerId, setWorkerId] = React.useState(editingWorker?.id ?? "");
  const [workerName, setWorkerName] = React.useState(editingWorker?.name ?? "");
  const [workerDesc, setWorkerDesc] = React.useState(editingWorker?.description ?? "");
  const [workerUrl, setWorkerUrl] = React.useState(editingWorker?.endpointUrl ?? "");
  const [workerSignSecret, setWorkerSignSecret] = React.useState("");
  const [workerEnabled, setWorkerEnabled] = React.useState(editingWorker?.enabled ?? true);
  const [saving, setSaving] = React.useState(false);
  const [errorText, setErrorText] = React.useState("");

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setErrorText("");
    setSaving(true);
    try {
      if (editingWorker) {
        await apiFetch(`/admin/workers/${encodeURIComponent(editingWorker.id)}`, {
          method: "PATCH",
          body: JSON.stringify({
            name: workerName.trim(),
            description: workerDesc.trim() || null,
            endpointUrl: workerUrl.trim() || null,
            enabled: workerEnabled,
            ...(workerSignSecret.trim() ? { signingSecret: workerSignSecret.trim() } : {}),
          }),
        });
        notify(`已更新 Worker「${editingWorker.id}」`);
        requestClose();
        void onSaved();
      } else {
        const res = await apiFetch<{
          worker: WorkerItem;
          credentials: { apiToken: string; signingSecret: string };
        }>("/admin/workers", {
          method: "POST",
          body: JSON.stringify({
            id: workerId.trim(),
            name: workerName.trim(),
            description: workerDesc.trim() || null,
            endpointUrl: workerUrl.trim() || null,
            enabled: workerEnabled,
            ...(workerSignSecret.trim() ? { signingSecret: workerSignSecret.trim() } : {}),
          }),
        });
        // Close editor immediately before mounting one-time SecretRevealDialog to avoid overlapping top-layer dialogs.
        onClose();
        onRevealSecret({
          title: `Worker「${res.worker.id}」凭据`,
          workerId: res.worker.id,
          apiToken: res.credentials.apiToken,
          signingSecret: res.credentials.signingSecret,
        });
        notify(`已注册 Worker「${res.worker.id}」`);
        void onSaved();
      }
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <GuardedDialog
      className="gw-dialog"
      open={open}
      dismissible={!saving}
      disableClose={saving}
      closeLabel="关闭"
      onClosed={handleClosed}
    >
      <span slot="header">{editingWorker ? `编辑 Worker「${editingWorker.id}」` : "新增 Worker"}</span>
      <form ref={formRef} id="gw-worker-form" className="gw-dialog-body" onSubmit={handleSubmit}>
        <button type="submit" className="gw-sr-only" tabIndex={-1} disabled={saving} aria-hidden="true" />

        <div className="gw-form-grid">
          {!editingWorker ? (
            <M3eTextField
              label="Worker ID"
              placeholder="如 arconline / blog / ops"
              required
              value={workerId}
              onInput={(e) => setWorkerId((e.currentTarget as unknown as { value: string }).value)}
            />
          ) : null}

          <M3eTextField
            label="显示名称"
            placeholder="如 ArcOnline"
            required
            value={workerName}
            onInput={(e) => setWorkerName((e.currentTarget as unknown as { value: string }).value)}
          />

          <M3eTextField
            label="简介（显示在 /help 菜单）"
            placeholder="如 成绩同步与查询服务"
            value={workerDesc}
            onInput={(e) => setWorkerDesc((e.currentTarget as unknown as { value: string }).value)}
          />

          <M3eTextField
            label="Inbound Endpoint URL（纯推送可留空）"
            placeholder="https://worker.example.com/api/bot/gateway"
            value={workerUrl}
            onInput={(e) => setWorkerUrl((e.currentTarget as unknown as { value: string }).value)}
          />

          <M3eTextField
            type="password"
            passwordToggle
            label="Signing Secret（可选）"
            placeholder={editingWorker ? "留空保持原密钥不变" : "留空自动生成强随机密钥"}
            value={workerSignSecret}
            onInput={(e) => setWorkerSignSecret((e.currentTarget as unknown as { value: string }).value)}
          />

          <div className="gw-switch-row">
            <div className="gw-switch-text">
              <strong>启用该 Worker</strong>
            </div>
            <M3eSwitch
              icons="both"
              checked={workerEnabled}
              onChange={(e) => setWorkerEnabled((e.currentTarget as unknown as { checked: boolean }).checked)}
            />
          </div>

          {errorText ? (
            <M3eCallout variant="error">
              <M3eIcon slot="icon" variant="rounded" name="error" />
              {errorText}
            </M3eCallout>
          ) : null}
        </div>
      </form>
      <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", gap: 8, width: "100%" }}>
        <M3eButton variant="text" disabled={saving} onClick={requestClose}>
          取消
        </M3eButton>
        <M3eButton
          type="button"
          variant="filled"
          loading={saving}
          disabled={saving}
          onClick={() => formRef.current?.requestSubmit()}
        >
          {saving ? "保存中…" : "保存"}
        </M3eButton>
      </div>
    </GuardedDialog>
  );
}

/* ==========================================================================
   Grant Editor Dialog
   ========================================================================== */

interface GrantEditorDialogProps {
  bots: BotItem[];
  workers: WorkerItem[];
  grants: GrantItem[];
  existing?: GrantItem;
  presetPair?: { botId?: string; workerId?: string };
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export function GrantEditorDialog({
  bots,
  workers,
  grants,
  existing,
  presetPair,
  onClose,
  onSaved,
}: GrantEditorDialogProps) {
  const { open, requestClose, handleClosed } = useAnimatedClose(onClose);
  const formRef = React.useRef<HTMLFormElement | null>(null);

  const initialBot = existing?.botId ?? presetPair?.botId ?? bots[0]?.id ?? "";
  const initialWorker = existing?.workerId ?? presetPair?.workerId ?? workers[0]?.id ?? "";
  const initialMatched =
    existing ?? grants.find((g) => g.botId === initialBot && g.workerId === initialWorker);

  const [grantBotId, setGrantBotId] = React.useState(initialBot);
  const [grantWorkerId, setGrantWorkerId] = React.useState(initialWorker);
  const [grantMode, setGrantMode] = React.useState<InboundMode>(initialMatched?.inboundMode ?? "commands");
  const [grantPrefix, setGrantPrefix] = React.useState(initialMatched?.commandPrefix ?? "");
  const [grantExposeAliases, setGrantExposeAliases] = React.useState(initialMatched?.exposeAliases ?? true);
  const [grantAllowC2C, setGrantAllowC2C] = React.useState(
    initialMatched ? initialMatched.allowedScenes.includes("c2c") : true,
  );
  const [grantAllowGroup, setGrantAllowGroup] = React.useState(
    initialMatched ? initialMatched.allowedScenes.includes("group") : false,
  );
  const [grantProactive, setGrantProactive] = React.useState(initialMatched?.allowProactive ?? false);
  const [grantProactiveC2C, setGrantProactiveC2C] = React.useState(
    initialMatched ? initialMatched.proactiveScenes.includes("c2c") : true,
  );
  const [grantProactiveGroup, setGrantProactiveGroup] = React.useState(
    initialMatched ? initialMatched.proactiveScenes.includes("group") : false,
  );
  const [grantPriority, setGrantPriority] = React.useState<number | null>(initialMatched?.priority ?? 100);
  const [grantEnabled, setGrantEnabled] = React.useState(initialMatched?.enabled ?? true);
  const [saving, setSaving] = React.useState(false);
  const [errorText, setErrorText] = React.useState("");

  function applyPair(targetBotId: string, targetWorkerId: string) {
    const matched = grants.find((g) => g.botId === targetBotId && g.workerId === targetWorkerId);
    setGrantBotId(targetBotId);
    setGrantWorkerId(targetWorkerId);
    setGrantMode(matched?.inboundMode ?? "commands");
    setGrantPrefix(matched?.commandPrefix ?? "");
    setGrantExposeAliases(matched?.exposeAliases ?? true);
    setGrantAllowC2C(matched ? matched.allowedScenes.includes("c2c") : true);
    setGrantAllowGroup(matched ? matched.allowedScenes.includes("group") : false);
    setGrantProactive(matched?.allowProactive ?? false);
    setGrantProactiveC2C(matched ? matched.proactiveScenes.includes("c2c") : true);
    setGrantProactiveGroup(matched ? matched.proactiveScenes.includes("group") : false);
    setGrantPriority(matched?.priority ?? 100);
    setGrantEnabled(matched?.enabled ?? true);
    setErrorText("");
  }

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setErrorText("");
    if (!grantBotId || !grantWorkerId) {
      setErrorText("请先选择 Bot 与 Worker");
      return;
    }
    const allowedScenes: Scene[] = [];
    if (grantAllowC2C) allowedScenes.push("c2c");
    if (grantAllowGroup) allowedScenes.push("group");
    if (allowedScenes.length === 0) {
      setErrorText("入站允许场景至少选择私聊或群聊之一");
      return;
    }
    const proactiveScenes: Scene[] = [];
    if (grantProactiveC2C) proactiveScenes.push("c2c");
    if (grantProactiveGroup) proactiveScenes.push("group");
    if (grantProactive && proactiveScenes.length === 0) {
      setErrorText("启用主动推送时，至少选择私聊或群聊场景之一");
      return;
    }
    const resolvedPriority = grantPriority === null ? 100 : grantPriority;
    if (!Number.isSafeInteger(resolvedPriority) || resolvedPriority < 0 || resolvedPriority > 10000) {
      setErrorText("优先级必须是 0 到 10000 之间的整数");
      return;
    }

    setSaving(true);
    try {
      await apiFetch(
        `/admin/grants/${encodeURIComponent(grantBotId)}/${encodeURIComponent(grantWorkerId)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            enabled: grantEnabled,
            inboundMode: grantMode,
            commandPrefix: grantPrefix.trim() || null,
            exposeAliases: grantExposeAliases,
            allowedScenes,
            allowProactive: grantProactive,
            proactiveScenes: grantProactive ? proactiveScenes : ["c2c"],
            priority: resolvedPriority,
          }),
        },
      );
      requestClose();
      notify(`已保存可见性规则：${grantBotId} ↔ ${grantWorkerId}`);
      await onSaved();
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <GuardedDialog
      className="gw-dialog-wide"
      open={open}
      dismissible={!saving}
      disableClose={saving}
      closeLabel="关闭"
      onClosed={handleClosed}
    >
      <span slot="header">配置可见性策略</span>
      <form ref={formRef} id="gw-grant-form" className="gw-dialog-body" onSubmit={handleSubmit}>
        <button type="submit" className="gw-sr-only" tabIndex={-1} disabled={saving} aria-hidden="true" />

        <div className="gw-form-grid">
          <div className="gw-form-row-2">
            <M3eDropdown
              label="Bot 入口"
              value={grantBotId}
              onChange={(e) => {
                const nextBot = (e.currentTarget as unknown as { value: string }).value;
                if (nextBot && nextBot !== grantBotId) {
                  applyPair(nextBot, grantWorkerId);
                }
              }}
            >
              {bots.map((b) => (
                <M3eOption key={b.id} value={b.id}>
                  {b.label ? `${b.label} (${b.id})` : `${b.id} (${b.platform})`}
                </M3eOption>
              ))}
            </M3eDropdown>

            <M3eDropdown
              label="Worker 提供方"
              value={grantWorkerId}
              onChange={(e) => {
                const nextWorker = (e.currentTarget as unknown as { value: string }).value;
                if (nextWorker && nextWorker !== grantWorkerId) {
                  applyPair(grantBotId, nextWorker);
                }
              }}
            >
              {workers.map((w) => (
                <M3eOption key={w.id} value={w.id}>
                  {w.name} ({w.id})
                </M3eOption>
              ))}
            </M3eDropdown>
          </div>

          <div className="gw-field-group">
            <span className="gw-field-label">入站路由模式</span>
            <div className="gw-mode-grid" role="radiogroup" aria-label="入站路由模式">
              {ALL_MODES.map((m) => {
                const selected = grantMode === m;
                return (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`gw-mode-option${selected ? " selected" : ""}`}
                    onClick={() => setGrantMode(m)}
                  >
                    <span className="gw-mode-option-head">
                      <M3eIcon variant="rounded" name={MODE_ICONS[m]} filled={selected} />
                      {MODE_LABELS[m]}
                    </span>
                    <small>{MODE_DESCRIPTIONS[m]}</small>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="gw-form-row-2">
            <M3eTextField
              label="命令前缀覆盖（可选）"
              placeholder="/arc"
              hintText="留空沿用 Manifest namespace"
              hideSubscript="never"
              value={grantPrefix}
              onInput={(e) => setGrantPrefix((e.currentTarget as unknown as { value: string }).value)}
            />

            <M3eNumberField
              label="优先级（越小越优先）"
              hintText="0–10000，留空默认 100"
              hideSubscript="never"
              min={0}
              max={10000}
              step={1}
              value={grantPriority}
              onInput={(e) => {
                const val = (e.currentTarget as unknown as { value: number | null }).value;
                if (val === null) setGrantPriority(null);
                else if (typeof val === "number" && !Number.isNaN(val)) setGrantPriority(val);
              }}
              onChange={(e) => {
                const val = (e.currentTarget as unknown as { value: number | null }).value;
                if (val === null) setGrantPriority(null);
                else if (typeof val === "number" && !Number.isNaN(val)) setGrantPriority(val);
              }}
            />
          </div>

          <div className="gw-field-group">
            <span className="gw-field-label">入站允许场景</span>
            <M3eFilterChipSet multi aria-label="入站允许场景">
              <M3eFilterChip
                selected={grantAllowC2C}
                onChange={(e) =>
                  setGrantAllowC2C((e.currentTarget as unknown as { selected: boolean }).selected)
                }
              >
                <M3eIcon slot="icon" variant="rounded" name="person" />
                私聊 (c2c)
              </M3eFilterChip>
              <M3eFilterChip
                selected={grantAllowGroup}
                onChange={(e) =>
                  setGrantAllowGroup((e.currentTarget as unknown as { selected: boolean }).selected)
                }
              >
                <M3eIcon slot="icon" variant="rounded" name="group" />
                群聊 (group)
              </M3eFilterChip>
            </M3eFilterChipSet>
          </div>

          <div className="gw-switch-row">
            <div className="gw-switch-text">
              <strong>暴露顶层命令别名</strong>
              <small>关闭后仅允许前缀调用</small>
            </div>
            <M3eSwitch
              icons="both"
              checked={grantExposeAliases}
              onChange={(e) =>
                setGrantExposeAliases((e.currentTarget as unknown as { checked: boolean }).checked)
              }
            />
          </div>

          <div className="gw-switch-row">
            <div className="gw-switch-text">
              <strong>允许主动推送</strong>
              <small>允许调用 /v1/bots/:botId/messages</small>
            </div>
            <M3eSwitch
              icons="both"
              checked={grantProactive}
              onChange={(e) =>
                setGrantProactive((e.currentTarget as unknown as { checked: boolean }).checked)
              }
            />
          </div>

          {grantProactive ? (
            <div className="gw-field-group">
              <span className="gw-field-label">主动推送允许场景</span>
              <M3eFilterChipSet multi aria-label="主动推送允许场景">
                <M3eFilterChip
                  selected={grantProactiveC2C}
                  onChange={(e) =>
                    setGrantProactiveC2C((e.currentTarget as unknown as { selected: boolean }).selected)
                  }
                >
                  <M3eIcon slot="icon" variant="rounded" name="person" />
                  私聊推送
                </M3eFilterChip>
                <M3eFilterChip
                  selected={grantProactiveGroup}
                  onChange={(e) =>
                    setGrantProactiveGroup((e.currentTarget as unknown as { selected: boolean }).selected)
                  }
                >
                  <M3eIcon slot="icon" variant="rounded" name="group" />
                  群聊推送
                </M3eFilterChip>
              </M3eFilterChipSet>
            </div>
          ) : null}

          <div className="gw-switch-row">
            <div className="gw-switch-text">
              <strong>启用规则</strong>
            </div>
            <M3eSwitch
              icons="both"
              checked={grantEnabled}
              onChange={(e) => setGrantEnabled((e.currentTarget as unknown as { checked: boolean }).checked)}
            />
          </div>

          {errorText ? (
            <M3eCallout variant="error">
              <M3eIcon slot="icon" variant="rounded" name="error" />
              {errorText}
            </M3eCallout>
          ) : null}
        </div>
      </form>
      <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", gap: 8, width: "100%" }}>
        <M3eButton variant="text" disabled={saving} onClick={requestClose}>
          取消
        </M3eButton>
        <M3eButton
          type="button"
          variant="filled"
          loading={saving}
          disabled={saving}
          onClick={() => formRef.current?.requestSubmit()}
        >
          {saving ? "保存中…" : "保存规则"}
        </M3eButton>
      </div>
    </GuardedDialog>
  );
}

/* ==========================================================================
   One-time Worker Secret Reveal Dialog
   ========================================================================== */

interface SecretRevealDialogProps {
  payload: RevealedSecretPayload;
  onClose: () => void;
}

export function SecretRevealDialog({ payload, onClose }: SecretRevealDialogProps) {
  const { open, requestClose, handleClosed } = useAnimatedClose(onClose);
  const [apiSecretRevealed, setApiSecretRevealed] = React.useState(true);
  const [signSecretRevealed, setSignSecretRevealed] = React.useState(true);

  const envSnippetReal = React.useMemo(() => {
    const lines = [`BOT_GATEWAY_API_TOKEN=${payload.apiToken}`];
    if (payload.signingSecret) {
      lines.push(`BOT_GATEWAY_SIGNING_SECRET=${payload.signingSecret}`);
    }
    return lines.join("\n");
  }, [payload]);

  const envSnippetDisplay = React.useMemo(() => {
    const maskedApi = "gw_wrk_••••••••••••••••••••••••••••••••";
    const maskedSign = "gw_sec_••••••••••••••••••••••••••••••••";
    const lines = [
      `BOT_GATEWAY_API_TOKEN=${apiSecretRevealed ? payload.apiToken : maskedApi}`,
    ];
    if (payload.signingSecret) {
      lines.push(
        `BOT_GATEWAY_SIGNING_SECRET=${signSecretRevealed ? payload.signingSecret : maskedSign}`,
      );
    }
    return lines.join("\n");
  }, [payload, apiSecretRevealed, signSecretRevealed]);

  return (
    <GuardedDialog
      className="gw-dialog-wide"
      open={open}
      disableClose
      onClosed={handleClosed}
    >
      <span slot="header">{payload.title}</span>
      <div className="gw-dialog-body">
        <M3eCallout variant="tertiary">
          <M3eIcon slot="icon" variant="rounded" name="security" />
          <span slot="label">凭据仅展示一次</span>
          关闭此弹窗后网关不会再返回明文 API Token，请立即写入目标 Worker 的环境变量中。
        </M3eCallout>

        <div className="gw-secret-card">
          <div className="gw-secret-header">
            <span>BOT_GATEWAY_API_TOKEN（Worker → Gateway Bearer）</span>
            <div className="gw-action-row">
              <M3eButton variant="text" size="extra-small" toggle selected={apiSecretRevealed}>
                显示明文
                <span slot="selected">隐藏明文</span>
                <M3eSecretToggle htmlFor="gw-reveal-api-token" />
              </M3eButton>
              <M3eButton
                variant="tonal"
                size="extra-small"
                onClick={() => void copyToClipboard(payload.apiToken, "已复制 API Token")}
              >
                <M3eIcon slot="icon" variant="rounded" name="content_copy" />
                复制
              </M3eButton>
            </div>
          </div>
          <M3eSecret
            id="gw-reveal-api-token"
            className="gw-secret-value"
            revealed={apiSecretRevealed}
            onRevealed={() => setApiSecretRevealed(true)}
            onConcealed={() => setApiSecretRevealed(false)}
          >
            <span slot="placeholder">gw_wrk_••••••••••••••••••••••••••••••••</span>
            <span>{payload.apiToken}</span>
          </M3eSecret>
        </div>

        {payload.signingSecret ? (
          <div className="gw-secret-card">
            <div className="gw-secret-header">
              <span>BOT_GATEWAY_SIGNING_SECRET（Gateway → Worker HMAC）</span>
              <div className="gw-action-row">
                <M3eButton variant="text" size="extra-small" toggle selected={signSecretRevealed}>
                  显示明文
                  <span slot="selected">隐藏明文</span>
                  <M3eSecretToggle htmlFor="gw-reveal-sign-secret" />
                </M3eButton>
                <M3eButton
                  variant="tonal"
                  size="extra-small"
                  onClick={() =>
                    void copyToClipboard(payload.signingSecret!, "已复制 Signing Secret")
                  }
                >
                  <M3eIcon slot="icon" variant="rounded" name="content_copy" />
                  复制
                </M3eButton>
              </div>
            </div>
            <M3eSecret
              id="gw-reveal-sign-secret"
              className="gw-secret-value"
              revealed={signSecretRevealed}
              onRevealed={() => setSignSecretRevealed(true)}
              onConcealed={() => setSignSecretRevealed(false)}
            >
              <span slot="placeholder">gw_sec_••••••••••••••••••••••••••••••••</span>
              <span>{payload.signingSecret}</span>
            </M3eSecret>
          </div>
        ) : null}

        <div className="gw-field-group">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span className="gw-field-label">.env 快捷片段</span>
            <M3eButton
              variant="outlined"
              size="extra-small"
              onClick={() => void copyToClipboard(envSnippetReal, "已复制 .env 配置片段")}
            >
              <M3eIcon slot="icon" variant="rounded" name="content_copy" />
              一键复制 .env
            </M3eButton>
          </div>
          <pre className="gw-env-pre">{envSnippetDisplay}</pre>
        </div>
      </div>
      <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", width: "100%" }}>
        <M3eButton variant="filled" onClick={requestClose}>
          <M3eIcon slot="icon" variant="rounded" name="done_all" />
          我已妥善保存
        </M3eButton>
      </div>
    </GuardedDialog>
  );
}

/* ==========================================================================
   Destructive Confirm Dialog
   ========================================================================== */

interface ConfirmActionDialogProps {
  state: ConfirmDialogState;
  onClose: () => void;
}

export function ConfirmActionDialog({ state, onClose }: ConfirmActionDialogProps) {
  const { open, requestClose, handleClosed } = useAnimatedClose(onClose);
  const [pending, setPending] = React.useState(false);

  return (
    <GuardedDialog
      className="gw-dialog"
      alert
      open={open}
      disableClose={pending}
      onClosed={() => {
        if (!pending) handleClosed();
      }}
    >
      <span slot="header">{state.title}</span>
      <div className="gw-dialog-body">
        <M3eCallout variant="error">
          <M3eIcon slot="icon" variant="rounded" name="warning" />
          {state.description}
        </M3eCallout>
      </div>
      <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", gap: 8, width: "100%" }}>
        <M3eButton variant="text" disabled={pending} onClick={requestClose}>
          取消
        </M3eButton>
        <M3eButton
          variant="filled"
          loading={pending}
          disabled={pending}
          style={{
            "--m3e-filled-button-container-color": "var(--md-sys-color-error)",
            "--m3e-filled-button-label-text-color": "var(--md-sys-color-on-error)",
          } as React.CSSProperties}
          onClick={async () => {
            setPending(true);
            try {
              await state.onConfirm();
              requestClose();
            } catch (error) {
              notify(error instanceof Error ? error.message : "操作失败", 4200);
            } finally {
              setPending(false);
            }
          }}
        >
          {pending ? "处理中…" : state.actionLabel}
        </M3eButton>
      </div>
    </GuardedDialog>
  );
}

/* ==========================================================================
   Bot Effective Route Preview Dialog
   ========================================================================== */

interface RoutePreviewDialogProps {
  bot: BotItem;
  preview: RoutingPreview | null;
  workers: WorkerItem[];
  grants: GrantItem[];
  busyKey: string | null;
  onSyncBot: (bot: BotItem) => void;
  onOpenGrantFor: (botId: string, workerId?: string) => void;
  onClose: () => void;
}

export function RoutePreviewDialog({
  bot,
  preview,
  workers,
  grants,
  busyKey,
  onSyncBot,
  onOpenGrantFor,
  onClose,
}: RoutePreviewDialogProps) {
  const { open, requestClose, handleClosed } = useAnimatedClose(onClose);
  const [routeScene, setRouteScene] = React.useState<"all" | Scene>("all");

  const filteredRoutes = React.useMemo(() => {
    if (!preview) return [];
    if (routeScene === "all") return preview.routes;
    return preview.routes.filter((r) => r.scenes.includes(routeScene));
  }, [preview, routeScene]);

  const filteredConflicts = React.useMemo(() => {
    if (!preview) return [];
    if (routeScene === "all") return preview.conflicts;
    return preview.conflicts.filter((c) => !c.scene || c.scene === routeScene);
  }, [preview, routeScene]);

  const fallbackByScene = React.useMemo(() => {
    const activeWorkerIds = new Set(
      workers.filter((w) => w.enabled && Boolean(w.endpointUrl)).map((w) => w.id),
    );
    const botGrants = grants.filter(
      (g) =>
        g.botId === bot.id &&
        g.enabled &&
        g.inboundMode !== "disabled" &&
        activeWorkerIds.has(g.workerId),
    );
    const resolveScene = (scene: Scene): string | null => {
      const candidates = botGrants
        .filter((g) => g.allowedScenes.includes(scene))
        .sort((a, b) => a.priority - b.priority || a.workerId.localeCompare(b.workerId));
      const exclusive = candidates.find((g) => g.inboundMode === "exclusive");
      if (exclusive) return exclusive.workerId;
      const fallback = candidates.find((g) => g.inboundMode === "default");
      return fallback?.workerId ?? null;
    };
    return { c2c: resolveScene("c2c"), group: resolveScene("group") };
  }, [bot.id, grants, workers]);

  return (
    <M3eDialog
      className="gw-dialog-wide"
      open={open}
      dismissible
      closeLabel="关闭指令表"
      onClosed={handleClosed}
    >
      <span slot="header">Bot「{bot.label || bot.id}」生效指令表</span>
      <div className="gw-dialog-body">
        {!preview ? (
          <div style={{ display: "grid", placeItems: "center", padding: "32px 0", gap: 12 }}>
            <M3eLoadingIndicator variant="contained" />
            <span style={{ fontSize: 13, color: "var(--md-sys-color-on-surface-variant)" }}>
              正在计算路由表…
            </span>
          </div>
        ) : (
          <>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <M3eSegmentedButton>
                <M3eButtonSegment
                  checked={routeScene === "all"}
                  onClick={() => setRouteScene("all")}
                >
                  全部场景 ({preview.routes.length})
                </M3eButtonSegment>
                <M3eButtonSegment
                  checked={routeScene === "c2c"}
                  onClick={() => setRouteScene("c2c")}
                >
                  <M3eIcon slot="icon" variant="rounded" name="person" />
                  私聊 (c2c)
                </M3eButtonSegment>
                <M3eButtonSegment
                  checked={routeScene === "group"}
                  onClick={() => setRouteScene("group")}
                >
                  <M3eIcon slot="icon" variant="rounded" name="group" />
                  群聊 (group)
                </M3eButtonSegment>
              </M3eSegmentedButton>

              <div className="gw-meta-chips">
                {routeScene === "all" ? (
                  fallbackByScene.c2c && fallbackByScene.c2c === fallbackByScene.group ? (
                    <span className="gw-status-pill tertiary">
                      <M3eIcon variant="rounded" name="alt_route" />
                      全场景兜底：{fallbackByScene.c2c}
                    </span>
                  ) : (
                    <>
                      {fallbackByScene.c2c ? (
                        <span className="gw-status-pill tertiary">
                          <M3eIcon variant="rounded" name="alt_route" />
                          私聊兜底：{fallbackByScene.c2c}
                        </span>
                      ) : null}
                      {fallbackByScene.group ? (
                        <span className="gw-status-pill tertiary">
                          <M3eIcon variant="rounded" name="alt_route" />
                          群聊兜底：{fallbackByScene.group}
                        </span>
                      ) : null}
                    </>
                  )
                ) : fallbackByScene[routeScene] ? (
                  <span className="gw-status-pill tertiary">
                    <M3eIcon variant="rounded" name="alt_route" />
                    {SCENE_LABELS[routeScene]}兜底：{fallbackByScene[routeScene]}
                  </span>
                ) : null}
              </div>
            </div>

            {filteredConflicts.length > 0 ? (
              <M3eCallout variant="error">
                <M3eIcon slot="icon" variant="rounded" name="warning" />
                <span slot="label">检测到 {filteredConflicts.length} 处指令冲突（已按优先级仲裁）</span>
                <div style={{ display: "grid", gap: 8, marginTop: 6 }}>
                  {filteredConflicts.map((c, idx) => (
                    <div
                      key={`${c.trigger}-${c.scene ?? "all"}-${idx}`}
                      style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                    >
                      <span>
                        <code className="gw-mono">{c.trigger}</code>
                        {c.scene ? ` (${SCENE_LABELS[c.scene]})` : ""} → 胜出：<strong>{c.winnerWorkerId}</strong>，已遮蔽：<strong>{c.shadowedWorkerId}</strong>
                      </span>
                      <M3eButton
                        variant="filled"
                        size="extra-small"
                        className="gw-callout-error-btn"
                        onClick={() => {
                          const bid = bot.id;
                          onClose();
                          onOpenGrantFor(bid, c.shadowedWorkerId);
                        }}
                      >
                        调整授权
                      </M3eButton>
                    </div>
                  ))}
                </div>
              </M3eCallout>
            ) : null}

            {filteredRoutes.length === 0 ? (
              <M3eCallout variant="surface">
                <M3eIcon slot="icon" variant="rounded" name="info" />
                <span slot="label">当前场景无生效指令</span>
                请检查授权配置及 Worker Manifest。
              </M3eCallout>
            ) : (
              <div className="gw-route-list">
                {filteredRoutes.map((r) => (
                  <div key={`${r.trigger}:${r.workerId}:${r.kind}`} className="gw-route-item">
                    <div className="gw-route-top">
                      <div className="gw-meta-chips">
                        <span className={`gw-status-pill ${r.kind === "prefix" ? "primary" : "secondary"}`}>
                          <span className="gw-mono">{r.trigger}</span>
                        </span>
                        <span className="gw-status-pill off">
                          {r.kind === "prefix" ? "前缀路由" : "顶层别名"}
                        </span>
                        <span className="gw-status-pill tertiary">{r.workerName}</span>
                        {r.priority !== undefined ? (
                          <span className="gw-status-pill off gw-mono">P{r.priority}</span>
                        ) : null}
                      </div>
                      <div className="gw-meta-chips">
                        {r.scenes.map((s) => (
                          <span key={s} className="gw-status-pill on">
                            {SCENE_LABELS[s]}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div style={{ fontSize: 13, color: "var(--md-sys-color-on-surface)" }}>
                      {r.description}
                    </div>
                    {r.usage && r.usage !== r.trigger ? (
                      <div style={{ fontSize: 12, color: "var(--md-sys-color-on-surface-variant)" }}>
                        用法：<code className="gw-mono">{r.usage}</code>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <div slot="actions" style={{ display: "flex", justifyContent: "space-between", width: "100%", gap: 8 }}>
        <div>
          {bot.platform === "telegram" ? (
            <M3eButton
              variant="tonal"
              loading={busyKey === `sync:${bot.id}`}
              disabled={busyKey === `sync:${bot.id}`}
              onClick={() => onSyncBot(bot)}
            >
              <M3eIcon slot="icon" variant="rounded" name="sync" />
              同步到 Telegram
            </M3eButton>
          ) : null}
        </div>
        <M3eButton variant="filled" onClick={requestClose}>
          关闭
        </M3eButton>
      </div>
    </M3eDialog>
  );
}
