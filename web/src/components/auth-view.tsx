import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCallout } from "@m3e/react/callout";
import { M3eHeading } from "@m3e/react/heading";
import { M3eIcon } from "@m3e/react/icon";
import { M3eIconButton } from "@m3e/react/icon-button";
import { M3eLoadingIndicator } from "@m3e/react/loading-indicator";
import { M3eShape } from "@m3e/react/shape";
import { M3eTextField } from "@m3e/react/text-field";
import { BrandMark } from "@/components/brand-mark";
import type { ColorScheme, ThemeSettings } from "@/lib/theme";

interface SessionLoadingViewProps {
  redirecting: boolean;
}

export function SessionLoadingView({ redirecting }: SessionLoadingViewProps) {
  return (
    <div className="gw-auth-page">
      <div className="gw-auth-loading" role="status" aria-live="polite">
        <M3eLoadingIndicator variant="contained" />
        <M3eHeading variant="title" size="medium" emphasized>
          {redirecting ? "正在前往 Cloudflare Access…" : "正在验证会话…"}
        </M3eHeading>
      </div>
    </div>
  );
}

interface LoginViewProps {
  secret: string;
  error: string;
  pending: boolean;
  theme: ThemeSettings;
  onSecretChange: (value: string) => void;
  onSubmit: (event: React.SubmitEvent<HTMLFormElement>) => void;
  onChangeTheme: (next: ThemeSettings) => void;
}

export function LoginView({
  secret,
  error,
  pending,
  theme,
  onSecretChange,
  onSubmit,
  onChangeTheme,
}: LoginViewProps) {
  const cycleScheme = () => {
    const order: ColorScheme[] = ["auto", "light", "dark"];
    const next = order[(order.indexOf(theme.scheme) + 1) % order.length];
    onChangeTheme({ ...theme, scheme: next });
  };

  const schemeIcon =
    theme.scheme === "dark" ? "dark_mode" : theme.scheme === "light" ? "light_mode" : "contrast";

  return (
    <div className="gw-auth-page">
      <section className="gw-auth-card" aria-label="管理员登录">
        {/* Expressive Brand Hero Pane */}
        <div className="gw-auth-hero">
          <div className="gw-auth-hero-shapes" aria-hidden="true">
            <M3eShape className="gw-auth-hero-shape-a" name="12-sided-cookie" />
            <M3eShape className="gw-auth-hero-shape-b" name="4-leaf-clover" />
          </div>

          <div className="gw-auth-hero-inner">
            <div className="gw-auth-brand-row">
              <BrandMark size={48} />
              <M3eHeading variant="headline" size="medium" emphasized level={1}>
                Bot Gateway
              </M3eHeading>
            </div>
          </div>

          <div className="gw-auth-pills">
            <span className="gw-auth-pill">
              <M3eIcon variant="rounded" name="smart_toy" />
              QQ · Telegram
            </span>
            <span className="gw-auth-pill">
              <M3eIcon variant="rounded" name="hub" />
              N:M 动态拓扑
            </span>
            <span className="gw-auth-pill">
              <M3eIcon variant="rounded" name="shield" />
              Protocol v1
            </span>
          </div>
        </div>

        {/* Form Pane */}
        <div className="gw-auth-form-pane">
          <M3eHeading variant="headline" size="small" emphasized level={2}>
            登录控制台
          </M3eHeading>

          <form className="gw-auth-form" onSubmit={onSubmit}>
            <M3eTextField
              type="password"
              passwordToggle
              label="ADMIN_SECRET"
              placeholder="输入部署配置的 ADMIN_SECRET"
              autocomplete="current-password"
              value={secret}
              required
              showPasswordLabel="显示密钥"
              hidePasswordLabel="隐藏密钥"
              onInput={(e) => onSecretChange((e.currentTarget as unknown as { value: string }).value)}
              onClear={() => onSecretChange("")}
            />

            {error ? (
              <M3eCallout variant="error">
                <M3eIcon slot="icon" variant="rounded" name="error" />
                {error}
              </M3eCallout>
            ) : null}

            <M3eButton
              type="submit"
              variant="filled"
              size="medium"
              className="gw-auth-submit"
              loading={pending}
              disabled={pending}
            >
              <M3eIcon slot="icon" variant="rounded" name="key" />
              {pending ? "正在验证会话…" : "进入控制台"}
            </M3eButton>
          </form>

          <div className="gw-auth-foot">
            <span>HttpOnly · SameSite=Strict</span>
            <M3eIconButton
              aria-label="切换浅色或深色主题"
              onClick={cycleScheme}
            >
              <M3eIcon variant="rounded" name={schemeIcon} />
            </M3eIconButton>
          </div>
        </div>
      </section>
    </div>
  );
}
