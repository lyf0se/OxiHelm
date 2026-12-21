import type { ITheme } from "@xterm/xterm";

/** 支持的界面主题标识。 */
export type ThemeId = "clean-light" | "warm-paper" | "midnight-blue" | "charcoal-emerald";

/** 主题定义元数据。 */
export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  shortName: string;
  mode: "light" | "dark";
  description: string;
  /** 依次为：画布背景色、面板/卡片色、主题强调色。 */
  previewColors: [string, string, string];
  xtermTheme: ITheme;
}

export const THEME_STORAGE_KEY = "oxihelm.theme";
export const THEME_CHANGE_EVENT = "oxihelm-theme-change";
export const DEFAULT_THEME_ID: ThemeId = "clean-light";

/** 4 套高对比度内置主题注册表（默认清爽浅色）。 */
export const APP_THEMES: ThemeDefinition[] = [
  {
    id: "clean-light",
    name: "清爽浅色",
    shortName: "浅色",
    mode: "light",
    description: "纯白高对比面板配科技蓝主色，文字锐利通透，适合日常办公",
    previewColors: ["#F4F6F9", "#FFFFFF", "#2563EB"],
    xtermTheme: {
      background: "#F8FAFC",
      foreground: "#0F172A",
      cursor: "#2563EB",
      selectionBackground: "rgba(37, 99, 235, 0.22)",
    },
  },
  {
    id: "warm-paper",
    name: "暖白护眼",
    shortName: "暖白",
    mode: "light",
    description: "柔和暖米白底配沉稳群青，降低长时间浏览 SQL 与日志的刺眼感",
    previewColors: ["#F6F4EF", "#FCFBF8", "#1D4ED8"],
    xtermTheme: {
      background: "#F5F2EB",
      foreground: "#1C1917",
      cursor: "#1D4ED8",
      selectionBackground: "rgba(29, 78, 216, 0.2)",
    },
  },
  {
    id: "midnight-blue",
    name: "极夜科技蓝",
    shortName: "深蓝",
    mode: "dark",
    description: "深邃灰蓝底配亮科技蓝强调色，适合低光或夜间开发运维",
    previewColors: ["#0B1120", "#0F172A", "#3B82F6"],
    xtermTheme: {
      background: "#080D1A",
      foreground: "#E2E8F0",
      cursor: "#3B82F6",
      selectionBackground: "rgba(59, 130, 246, 0.35)",
    },
  },
  {
    id: "charcoal-emerald",
    name: "炭灰翡翠绿",
    shortName: "炭灰",
    mode: "dark",
    description: "中性深炭灰配清爽翡翠青绿，低饱和度护眼暗色风格",
    previewColors: ["#111315", "#16191D", "#10B981"],
    xtermTheme: {
      background: "#0C0E10",
      foreground: "#E5E7EB",
      cursor: "#10B981",
      selectionBackground: "rgba(16, 185, 129, 0.32)",
    },
  },
];

/** 按 ID 查找主题定义，未知值回退默认主题。 */
export function getThemeDefinition(id: ThemeId): ThemeDefinition {
  return APP_THEMES.find((t) => t.id === id) ?? APP_THEMES[0];
}

/** 读取本地已保存的主题偏好（非法值回退清爽浅色）。 */
export function loadSavedTheme(): ThemeId {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (APP_THEMES.some((t) => t.id === raw)) {
      return raw as ThemeId;
    }
  } catch {
    // 忽略受限存储环境
  }
  return DEFAULT_THEME_ID;
}

/** 获取指定主题对应的 xterm.js 终端配色。 */
export function getTerminalTheme(id: ThemeId): ITheme {
  return getThemeDefinition(id).xtermTheme;
}

/** 将主题应用到根文档节点并广播自定义事件以同步终端等非 React 组件。 */
export function applyThemeToDocument(themeId: ThemeId): ThemeDefinition {
  const def = getThemeDefinition(themeId);
  const root = document.documentElement;
  root.dataset.theme = def.id;
  root.dataset.colorMode = def.mode;
  root.classList.toggle("dark", def.mode === "dark");
  root.style.colorScheme = def.mode;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, def.id);
  } catch {
    // 忽略受限存储环境
  }
  window.dispatchEvent(new CustomEvent<ThemeDefinition>(THEME_CHANGE_EVENT, { detail: def }));
  return def;
}
