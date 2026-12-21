import { useId } from "react";

interface OxiHelmLogoProps {
  className?: string;
}

/**
 * OxiHelm 统一品牌图标（深曜石圆角方块 + 极简纯白舵环与斜向导航指针）。
 * 与 `apps/src-tauri/icons/icon.svg`、`apps/desktop/public/favicon.svg` 保持像素级一致，不随主题强调色变化。
 */
export function OxiHelmLogo({ className = "h-8 w-8" }: OxiHelmLogoProps) {
  const gradientId = useId();

  return (
    <svg viewBox="0 0 128 128" aria-hidden="true" className={className}>
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#20242D" />
          <stop offset="100%" stopColor="#0D0F13" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="120" height="120" rx="28" fill={`url(#${gradientId})`} />
      <rect
        x="5"
        y="5"
        width="118"
        height="118"
        rx="27"
        fill="none"
        stroke="#FFFFFF"
        strokeOpacity="0.10"
        strokeWidth="2"
      />
      <circle cx="64" cy="64" r="34" fill="none" stroke="#FFFFFF" strokeWidth="10" />
      <polygon points="80.26,47.74 57.28,57.28 70.72,70.72" fill="#FFFFFF" />
      <polygon points="47.74,80.26 57.28,57.28 70.72,70.72" fill="#FFFFFF" fillOpacity="0.40" />
      <circle cx="64" cy="64" r="3.6" fill="#14171D" />
    </svg>
  );
}
