import * as React from "react";
import { M3eShape } from "@m3e/react/shape";

interface BrandMarkProps {
  size?: number;
  className?: string;
}

/**
 * Dynamic MD3 Expressive Bot Gateway emblem.
 * Uses M3eShape (8-sided-cookie) and live --md-sys-color-* tokens so the brand mark
 * harmonizes automatically with any custom seed color and light/dark scheme.
 */
export function BrandMark({ size = 40, className }: BrandMarkProps) {
  return (
    <span
      className={className ? `gw-brand-mark ${className}` : "gw-brand-mark"}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <M3eShape
        name="9-sided-cookie"
        className="gw-brand-shape"
        style={{
          "--m3e-shape-size": `${size}px`,
          "--m3e-shape-container-color": "var(--md-sys-color-primary)",
        } as React.CSSProperties}
      >
        <svg viewBox="0 0 40 40" className="gw-brand-glyph" focusable="false">
          <g
            stroke="var(--md-sys-color-on-primary)"
            strokeOpacity="0.82"
            strokeWidth="2.3"
            strokeLinecap="round"
            fill="none"
          >
            <path d="M12.5 14 C16.5 14, 17 20, 20 20" />
            <path d="M12.5 26 C16.5 26, 17 20, 20 20" />
            <path d="M20 20 C23 20, 23.5 14, 27.5 14" />
            <path d="M20 20 C23 20, 23.5 26, 27.5 26" />
          </g>
          <circle cx="12" cy="14" r="2.8" fill="var(--md-sys-color-primary-container)" />
          <circle cx="12" cy="26" r="2.8" fill="var(--md-sys-color-primary-container)" />
          <circle cx="28" cy="14" r="2.8" fill="var(--md-sys-color-tertiary-container)" />
          <circle cx="28" cy="26" r="2.8" fill="var(--md-sys-color-tertiary-container)" />
          <rect x="16.4" y="16.4" width="7.2" height="7.2" rx="2.6" fill="var(--md-sys-color-on-primary)" />
        </svg>
      </M3eShape>
    </span>
  );
}
