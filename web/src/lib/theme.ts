import type { ColorScheme, ThemeVariant } from "@m3e/web/theme";

export type { ColorScheme, ThemeVariant };

export interface ThemeSettings {
  color: string;
  scheme: ColorScheme;
  variant: ThemeVariant;
}

export interface SeedPreset {
  name: string;
  hex: string;
}

export const THEME_STORAGE_KEY = "gw_m3e_theme_v1";

export const DEFAULT_THEME: ThemeSettings = {
  color: "#5B52D6",
  scheme: "auto",
  variant: "tonal-spot",
};

export const SEED_PRESETS: readonly SeedPreset[] = [
  { name: "Indigo Hub", hex: "#5B52D6" },
  { name: "Teal Pulse", hex: "#006B6B" },
  { name: "Cobalt Mesh", hex: "#1B6EF3" },
  { name: "Plum Expressive", hex: "#8B418F" },
  { name: "Sage Ops", hex: "#2E6B3E" },
  { name: "Amber Forge", hex: "#9E5A00" },
];

export const VARIANT_OPTIONS: ReadonlyArray<{ value: ThemeVariant; label: string; hint: string }> = [
  { value: "tonal-spot", label: "Tonal Spot", hint: "协调柔和 · 推荐默认" },
  { value: "expressive", label: "Expressive", hint: "撞色鲜活 · 补色强调" },
  { value: "vibrant", label: "Vibrant", hint: "高饱和活力" },
  { value: "fidelity", label: "Fidelity", hint: "忠实还原种子色" },
];

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export function normalizeHex(raw: string): string | null {
  const trimmed = raw.trim();
  const withHash = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  if (/^#[0-9a-fA-F]{3}$/.test(withHash)) {
    const [, r, g, b] = withHash;
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return HEX_RE.test(withHash) ? withHash.toUpperCase() : null;
}

export function loadThemeSettings(): ThemeSettings {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (!raw) return DEFAULT_THEME;
    const parsed = JSON.parse(raw) as Partial<ThemeSettings>;
    const color = typeof parsed.color === "string" ? (normalizeHex(parsed.color) ?? DEFAULT_THEME.color) : DEFAULT_THEME.color;
    const scheme: ColorScheme =
      parsed.scheme === "light" || parsed.scheme === "dark" || parsed.scheme === "auto"
        ? parsed.scheme
        : DEFAULT_THEME.scheme;
    const allowedVariants = new Set<ThemeVariant>(["expressive", "tonal-spot", "vibrant", "fidelity", "content", "neutral", "monochrome", "rainbow", "fruit-salad"]);
    const variant: ThemeVariant =
      typeof parsed.variant === "string" && allowedVariants.has(parsed.variant as ThemeVariant)
        ? (parsed.variant as ThemeVariant)
        : DEFAULT_THEME.variant;
    return { color, scheme, variant };
  } catch {
    return DEFAULT_THEME;
  }
}

export function applyThemeToRoot(settings: ThemeSettings): void {
  const el = document.getElementById("gw-m3e-theme");
  if (el) {
    // M3e reads the inline color-scheme when computing the automatic palette.
    document.documentElement.style.colorScheme = settings.scheme === "auto" ? "" : settings.scheme;
    el.setAttribute("color", settings.color);
    el.setAttribute("scheme", settings.scheme);
    el.setAttribute("variant", settings.variant);
    el.setAttribute("motion", "expressive");
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}
