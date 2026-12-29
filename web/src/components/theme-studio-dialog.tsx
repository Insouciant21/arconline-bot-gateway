import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eFilterChip, M3eFilterChipSet } from "@m3e/react/chips";
import { M3eDialog } from "@m3e/react/dialog";
import { M3eDivider } from "@m3e/react/divider";
import { M3eIcon } from "@m3e/react/icon";
import { M3eButtonSegment, M3eSegmentedButton } from "@m3e/react/segmented-button";
import { M3eTextField } from "@m3e/react/text-field";
import { M3eThemeIcon } from "@m3e/react/theme";
import {
  DEFAULT_THEME,
  normalizeHex,
  SEED_PRESETS,
  VARIANT_OPTIONS,
  type ThemeSettings,
  type ThemeVariant,
} from "@/lib/theme";

interface ThemeStudioDialogProps {
  theme: ThemeSettings;
  onChangeTheme: (next: ThemeSettings) => void;
  onLogout: () => void;
  onClose: () => void;
}

export default function ThemeStudioDialog({
  theme,
  onChangeTheme,
  onLogout,
  onClose,
}: ThemeStudioDialogProps) {
  const [open, setOpen] = React.useState(true);
  const closedRef = React.useRef(false);
  const [hexDraft, setHexDraft] = React.useState(theme.color);
  const hexFocusedRef = React.useRef(false);
  const colorRafRef = React.useRef<number | null>(null);
  const pendingColorRef = React.useRef<string | null>(null);
  const themeRef = React.useRef(theme);
  themeRef.current = theme;

  React.useEffect(() => {
    if (!hexFocusedRef.current) {
      setHexDraft(theme.color);
    }
  }, [theme.color]);

  React.useEffect(() => {
    return () => {
      if (colorRafRef.current !== null) {
        window.cancelAnimationFrame(colorRafRef.current);
      }
    };
  }, []);

  const requestClose = () => setOpen(false);
  const handleClosed = () => {
    if (closedRef.current) return;
    closedRef.current = true;
    onClose();
  };

  const scheduleColorApply = (nextHex: string) => {
    pendingColorRef.current = nextHex;
    if (colorRafRef.current !== null) return;
    colorRafRef.current = window.requestAnimationFrame(() => {
      colorRafRef.current = null;
      const color = pendingColorRef.current;
      pendingColorRef.current = null;
      if (color && color !== themeRef.current.color) {
        onChangeTheme({ ...themeRef.current, color });
      }
    });
  };

  const handleHexInput = (raw: string) => {
    setHexDraft(raw);
    const trimmed = raw.trim();
    const withHash = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
    if (/^#[0-9a-fA-F]{6}$/.test(withHash)) {
      onChangeTheme({ ...theme, color: withHash.toUpperCase() });
    }
  };

  const handleHexBlur = () => {
    hexFocusedRef.current = false;
    const parsed = normalizeHex(hexDraft);
    if (parsed) {
      setHexDraft(parsed);
      if (parsed !== theme.color) {
        onChangeTheme({ ...theme, color: parsed });
      }
    } else {
      setHexDraft(theme.color);
    }
  };

  const hexInvalid =
    Boolean(hexDraft.trim()) &&
    !normalizeHex(hexDraft) &&
    !/^#?[0-9a-fA-F]{0,6}$/.test(hexDraft.trim());

  return (
    <M3eDialog
      className="gw-dialog"
      open={open}
      dismissible
      closeLabel="关闭外观设置"
      onClosed={handleClosed}
    >
      <span slot="header">外观与主题</span>
      <div className="gw-dialog-body">
        <div className="gw-field-group">
          <span className="gw-field-label">明暗外观</span>
          <M3eSegmentedButton>
            <M3eButtonSegment
              checked={theme.scheme === "auto"}
              onClick={() => onChangeTheme({ ...theme, scheme: "auto" })}
            >
              <M3eIcon slot="icon" variant="rounded" name="contrast" />
              跟随系统
            </M3eButtonSegment>
            <M3eButtonSegment
              checked={theme.scheme === "light"}
              onClick={() => onChangeTheme({ ...theme, scheme: "light" })}
            >
              <M3eIcon slot="icon" variant="rounded" name="light_mode" />
              浅色
            </M3eButtonSegment>
            <M3eButtonSegment
              checked={theme.scheme === "dark"}
              onClick={() => onChangeTheme({ ...theme, scheme: "dark" })}
            >
              <M3eIcon slot="icon" variant="rounded" name="dark_mode" />
              深色
            </M3eButtonSegment>
          </M3eSegmentedButton>
        </div>

        <div className="gw-field-group">
          <span className="gw-field-label">自定义种子色</span>
          <div className="gw-custom-seed-row">
            <label className="gw-color-picker-wrap" title="打开系统取色器">
              <input
                type="color"
                className="gw-color-picker-input"
                value={theme.color}
                aria-label="选择自定义种子色"
                onChange={(e) => {
                  const next = e.target.value.toUpperCase();
                  setHexDraft(next);
                  scheduleColorApply(next);
                }}
              />
            </label>
            <M3eTextField
              style={{ flex: 1 }}
              label="种子色 Hex"
              value={hexDraft}
              placeholder="#5B52D6"
              error={hexInvalid}
              errorText="请输入 6 位十六进制颜色，如 #5B52D6"
              onFocus={() => { hexFocusedRef.current = true; }}
              onBlur={handleHexBlur}
              onInput={(e) => handleHexInput((e.currentTarget as unknown as { value: string }).value)}
            />
          </div>
        </div>

        <div className="gw-field-group">
          <span className="gw-field-label">预设种子色</span>
          <div className="gw-seed-grid">
            {SEED_PRESETS.map((preset) => {
              const active = theme.color.toUpperCase() === preset.hex.toUpperCase();
              return (
                <button
                  key={preset.hex}
                  type="button"
                  className={`gw-seed-btn${active ? " active" : ""}`}
                  onClick={() => onChangeTheme({ ...theme, color: preset.hex })}
                >
                  <M3eThemeIcon color={preset.hex} scheme={theme.scheme} variant={theme.variant} />
                  <span>{preset.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="gw-field-group">
          <span className="gw-field-label">色板风格</span>
          <M3eFilterChipSet aria-label="选择色板派生风格">
            {VARIANT_OPTIONS.map((opt) => (
              <M3eFilterChip
                key={opt.value}
                selected={theme.variant === opt.value}
                onChange={(e) => {
                  const el = e.currentTarget as unknown as { selected: boolean };
                  if (el.selected) onChangeTheme({ ...theme, variant: opt.value as ThemeVariant });
                  else if (theme.variant === opt.value) el.selected = true;
                }}
              >
                {opt.label}
              </M3eFilterChip>
            ))}
          </M3eFilterChipSet>
        </div>

        <M3eDivider />

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <M3eButton
            variant="text"
            onClick={() => onChangeTheme(DEFAULT_THEME)}
          >
            <M3eIcon slot="icon" variant="rounded" name="restart_alt" />
            恢复默认
          </M3eButton>
          <M3eButton variant="tonal" onClick={onLogout}>
            <M3eIcon slot="icon" variant="rounded" name="logout" />
            退出登录
          </M3eButton>
        </div>
      </div>
      <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", width: "100%" }}>
        <M3eButton variant="filled" onClick={requestClose}>
          完成
        </M3eButton>
      </div>
    </M3eDialog>
  );
}
