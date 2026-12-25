import type { ITheme } from "@xterm/xterm";

/** 支持的界面主题标识。 */
export type ThemeId = "clean-light" | "warm-paper" | "midnight-blue" | "charcoal-emerald";

/** 外观模式（含跟随系统）。 */
export type ThemeAppearanceMode = "light" | "dark" | "system";

/** 支持的独立强调色标识。 */
export type AccentColorId =
  | "cobalt"
  | "emerald"
  | "ink"
  | "slate"
  | "indigo"
  | "sky"
  | "teal"
  | "amber"
  | "orange"
  | "red"
  | "rose"
  | "violet"
  | "custom";

/** 强调色持久化规格。 */
export interface AccentSpec {
  id: AccentColorId;
  customHex?: string;
}

/** 强调色预设元数据。 */
export interface AccentPreset {
  id: Exclude<AccentColorId, "custom">;
  name: string;
  hex: string;
  hoverHex: string;
}

/** 导航栏布局模式。 */
export type NavLayout = "top" | "sidebar";

/** SQL 格式化关键字大小写策略。 */
export type SqlKeywordCase = "upper" | "lower" | "preserve";

/** 数据库编辑器、结果表与 AI 二次确认偏好。 */
export interface DbPreferences {
  // 表与查询结果
  showTableComments: boolean;
  showColumnTypes: boolean;
  // AI SQL 二次确认
  aiSqlConfirmSelect: boolean;
  aiSqlConfirmInsert: boolean;
  aiSqlConfirmUpdate: boolean;
  aiSqlConfirmDelete: boolean;
  // Redis 自动执行
  redisAutoReadOnly: boolean;
  // SQL 编辑器
  fontSize: number;
  showLineNumbers: boolean;
  highlightCurrentLine: boolean;
  wordWrap: boolean;
  autoComplete: boolean;
  // SQL 格式化
  formatKeywordCase: SqlKeywordCase;
  indentSpaces: 2 | 4;
}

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
export const APPEARANCE_STORAGE_KEY = "oxihelm.appearanceMode";
export const ACCENT_STORAGE_KEY = "oxihelm.accent";
export const LAYOUT_STORAGE_KEY = "oxihelm.layout";
export const DB_PREFS_STORAGE_KEY = "oxihelm.dbPrefs";
export const THEME_CHANGE_EVENT = "oxihelm-theme-change";
export const DB_PREFS_CHANGE_EVENT = "oxihelm-db-prefs-change";
export const DEFAULT_THEME_ID: ThemeId = "clean-light";
export const DEFAULT_APPEARANCE_MODE: ThemeAppearanceMode = "light";
export const DEFAULT_ACCENT: AccentSpec = { id: "teal" };
export const DEFAULT_NAV_LAYOUT: NavLayout = "sidebar";
export const DEFAULT_DB_PREFS: DbPreferences = {
  showTableComments: true,
  showColumnTypes: true,
  aiSqlConfirmSelect: false,
  aiSqlConfirmInsert: true,
  aiSqlConfirmUpdate: true,
  aiSqlConfirmDelete: true,
  redisAutoReadOnly: true,
  fontSize: 13,
  showLineNumbers: false,
  highlightCurrentLine: false,
  wordWrap: true,
  autoComplete: true,
  formatKeywordCase: "upper",
  indentSpaces: 2,
};

/** 4 套高对比度内置主题注册表（Graphite & Signal 精工色系，默认清爽冷瓷浅色）。 */
export const APP_THEMES: ThemeDefinition[] = [
  {
    id: "clean-light",
    name: "冷瓷浅色",
    shortName: "浅色",
    mode: "light",
    description: "中性冷灰底配纯净白表面与青黛信号色",
    previewColors: ["#F3F4F6", "#FFFFFF", "#0D9488"],
    xtermTheme: {
      background: "#0C0D10",
      foreground: "#E8EDF2",
      cursor: "#14B8A6",
      green: "#34D399",
      blue: "#60A5FA",
      selectionBackground: "rgba(20, 184, 166, 0.30)",
    },
  },
  {
    id: "warm-paper",
    name: "暖白护眼",
    shortName: "暖白",
    mode: "light",
    description: "温润暖石纸底，适合长时间阅读",
    previewColors: ["#F5F3EE", "#FCFBF8", "#15803D"],
    xtermTheme: {
      background: "#121412",
      foreground: "#E7EFEA",
      cursor: "#22C55E",
      green: "#4ADE80",
      blue: "#60A5FA",
      selectionBackground: "rgba(21, 128, 61, 0.28)",
    },
  },
  {
    id: "midnight-blue",
    name: "极夜科技蓝",
    shortName: "深蓝",
    mode: "dark",
    description: "深邃冷炭蓝底，低光环境高对比度",
    previewColors: ["#0A0E18", "#101624", "#3B82F6"],
    xtermTheme: {
      background: "#070A12",
      foreground: "#E2E8F0",
      cursor: "#3B82F6",
      selectionBackground: "rgba(59, 130, 246, 0.35)",
    },
  },
  {
    id: "charcoal-emerald",
    name: "深海夜幕",
    shortName: "深色",
    mode: "dark",
    description: "石墨黑精工底，中性低饱和护眼暗色",
    previewColors: ["#0C0D10", "#13151A", "#14B8A6"],
    xtermTheme: {
      background: "#0A0B0E",
      foreground: "#E6ECEB",
      cursor: "#14B8A6",
      selectionBackground: "rgba(20, 184, 166, 0.32)",
    },
  },
];

/** 12 种独立强调色色卡预设（默认海洋青黛）。 */
export const ACCENT_PRESETS: AccentPreset[] = [
  { id: "teal", name: "青黛", hex: "#0D9488", hoverHex: "#0F766E" },
  { id: "cobalt", name: "靛海蓝", hex: "#2563EB", hoverHex: "#1D4ED8" },
  { id: "emerald", name: "翠绿", hex: "#16A34A", hoverHex: "#15803D" },
  { id: "ink", name: "墨黑", hex: "#111827", hoverHex: "#030712" },
  { id: "slate", name: "石板", hex: "#475569", hoverHex: "#334155" },
  { id: "indigo", name: "靛蓝", hex: "#4F46E5", hoverHex: "#4338CA" },
  { id: "sky", name: "海蓝", hex: "#0284C7", hoverHex: "#0369A1" },
  { id: "amber", name: "琥珀", hex: "#D97706", hoverHex: "#B45309" },
  { id: "orange", name: "橙红", hex: "#EA580C", hoverHex: "#C2410C" },
  { id: "red", name: "朱红", hex: "#DC2626", hoverHex: "#B91C1C" },
  { id: "rose", name: "玫红", hex: "#E11D48", hoverHex: "#BE123C" },
  { id: "violet", name: "紫罗兰", hex: "#7C3AED", hoverHex: "#6D28D9" },
];

/** 按 ID 查找主题定义，未知值回退默认主题。 */
export function getThemeDefinition(id: ThemeId): ThemeDefinition {
  return APP_THEMES.find((t) => t.id === id) ?? APP_THEMES[0];
}

/** 检测系统当前是否处于暗色模式。 */
export function detectSystemPrefersDark(): boolean {
  try {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-color-scheme: dark)").matches;
    }
  } catch {
    // 忽略测试或受限环境
  }
  return false;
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

/** 读取外观模式偏好（亮色 / 暗色 / 跟随系统）。 */
export function loadSavedAppearanceMode(): ThemeAppearanceMode {
  try {
    const raw = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") {
      return raw;
    }
  } catch {
    // 忽略受限存储环境
  }
  return DEFAULT_APPEARANCE_MODE;
}

/** 根据外观模式与当前主题推导实际应生效的主题 ID。 */
export function resolveEffectiveTheme(
  mode: ThemeAppearanceMode,
  preferredTheme: ThemeId,
): ThemeId {
  if (mode === "system") {
    return detectSystemPrefersDark() ? "charcoal-emerald" : "clean-light";
  }
  const def = getThemeDefinition(preferredTheme);
  if (def.mode === mode) return def.id;
  return mode === "dark" ? "charcoal-emerald" : "clean-light";
}

/** 读取已保存的强调色规格。 */
export function loadSavedAccent(): AccentSpec {
  try {
    const raw = window.localStorage.getItem(ACCENT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AccentSpec>;
      if (parsed.id === "custom" && typeof parsed.customHex === "string" && /^#[0-9a-fA-F]{6}$/.test(parsed.customHex)) {
        return { id: "custom", customHex: parsed.customHex };
      }
      if (ACCENT_PRESETS.some((p) => p.id === parsed.id)) {
        return { id: parsed.id as AccentColorId };
      }
    }
  } catch {
    // 忽略受限或旧版数据
  }
  return DEFAULT_ACCENT;
}

/** 读取导航布局偏好。 */
export function loadSavedNavLayout(): NavLayout {
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (raw === "top" || raw === "sidebar") return raw;
  } catch {
    // 忽略受限存储环境
  }
  return DEFAULT_NAV_LAYOUT;
}

/** 读取数据库编辑器与格式化偏好（兼容旧版 formatUppercase 字段）。 */
export function loadDbPreferences(): DbPreferences {
  try {
    const raw = window.localStorage.getItem(DB_PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DbPreferences> & { formatUppercase?: boolean };
      const fontSize =
        typeof parsed.fontSize === "number" && parsed.fontSize >= 12 && parsed.fontSize <= 16
          ? parsed.fontSize
          : DEFAULT_DB_PREFS.fontSize;
      const indentSpaces: 2 | 4 = parsed.indentSpaces === 4 ? 4 : 2;
      const formatKeywordCase: SqlKeywordCase =
        parsed.formatKeywordCase === "upper" ||
        parsed.formatKeywordCase === "lower" ||
        parsed.formatKeywordCase === "preserve"
          ? parsed.formatKeywordCase
          : parsed.formatUppercase === false
            ? "lower"
            : DEFAULT_DB_PREFS.formatKeywordCase;
      const boolOr = (val: unknown, fallback: boolean) =>
        typeof val === "boolean" ? val : fallback;
      const prefsVersion =
        typeof (parsed as { prefsVersion?: unknown }).prefsVersion === "number"
          ? (parsed as { prefsVersion: number }).prefsVersion
          : 1;
      // v2 迁移：将早期默认 false 的 redisAutoReadOnly 升级为默认 true（用户此后手动关闭会按 v2 持久化）
      const redisAutoReadOnly =
        prefsVersion >= 2
          ? boolOr(parsed.redisAutoReadOnly, DEFAULT_DB_PREFS.redisAutoReadOnly)
          : true;
      return {
        showTableComments: boolOr(parsed.showTableComments, DEFAULT_DB_PREFS.showTableComments),
        showColumnTypes: boolOr(parsed.showColumnTypes, DEFAULT_DB_PREFS.showColumnTypes),
        aiSqlConfirmSelect: boolOr(parsed.aiSqlConfirmSelect, DEFAULT_DB_PREFS.aiSqlConfirmSelect),
        aiSqlConfirmInsert: boolOr(parsed.aiSqlConfirmInsert, DEFAULT_DB_PREFS.aiSqlConfirmInsert),
        aiSqlConfirmUpdate: boolOr(parsed.aiSqlConfirmUpdate, DEFAULT_DB_PREFS.aiSqlConfirmUpdate),
        aiSqlConfirmDelete: boolOr(parsed.aiSqlConfirmDelete, DEFAULT_DB_PREFS.aiSqlConfirmDelete),
        redisAutoReadOnly,
        fontSize,
        showLineNumbers: boolOr(parsed.showLineNumbers, DEFAULT_DB_PREFS.showLineNumbers),
        highlightCurrentLine: boolOr(
          parsed.highlightCurrentLine,
          DEFAULT_DB_PREFS.highlightCurrentLine,
        ),
        wordWrap: boolOr(parsed.wordWrap, DEFAULT_DB_PREFS.wordWrap),
        autoComplete: boolOr(parsed.autoComplete, DEFAULT_DB_PREFS.autoComplete),
        formatKeywordCase,
        indentSpaces,
      };
    }
  } catch {
    // 忽略受限存储环境
  }
  return { ...DEFAULT_DB_PREFS };
}

/** 保存并广播数据库编辑器偏好。 */
export function saveDbPreferences(prefs: DbPreferences): void {
  try {
    window.localStorage.setItem(
      DB_PREFS_STORAGE_KEY,
      JSON.stringify({ ...prefs, prefsVersion: 2 }),
    );
  } catch {
    // 忽略受限存储环境
  }
  window.dispatchEvent(new CustomEvent<DbPreferences>(DB_PREFS_CHANGE_EVENT, { detail: prefs }));
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((ch) => ch + ch)
          .join("")
      : clean;
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return [22, 163, 74];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function darkenHex(hex: string, factor = 0.84): string {
  const [r, g, b] = hexToRgb(hex);
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v * factor)));
  const toHex = (v: number) => v.toString(16).padStart(2, "0");
  return `#${toHex(clamp(r))}${toHex(clamp(g))}${toHex(clamp(b))}`;
}

/** 获取指定强调色规格对应的显示名称。 */
export function getAccentDisplayName(spec: AccentSpec): string {
  if (spec.id === "custom") return `自定义 ${spec.customHex ?? "#16A34A"}`;
  return ACCENT_PRESETS.find((p) => p.id === spec.id)?.name ?? "翠绿";
}

/** 计算强调色在给定深浅模式下的运行时 CSS 令牌。 */
export function computeAccentTokens(spec: AccentSpec, mode: "light" | "dark") {
  let hex = "#16A34A";
  let hover = "#15803D";
  if (spec.id === "custom" && spec.customHex && /^#[0-9a-fA-F]{6}$/.test(spec.customHex)) {
    hex = spec.customHex;
    hover = darkenHex(hex, 0.84);
  } else {
    const preset = ACCENT_PRESETS.find((p) => p.id === spec.id) ?? ACCENT_PRESETS[0];
    hex = preset.hex;
    hover = preset.hoverHex;
  }

  let fg = "#FFFFFF";
  // 深色模式下选择墨黑时自动提亮以保证高对比度
  if (mode === "dark" && spec.id === "ink") {
    hex = "#E5E7EB";
    hover = "#F9FAFB";
    fg = "#111827";
  }

  const [r, g, b] = hexToRgb(hex);
  const soft = mode === "dark" ? `rgba(${r}, ${g}, ${b}, 0.16)` : `rgba(${r}, ${g}, ${b}, 0.1)`;
  const border = mode === "dark" ? `rgba(${r}, ${g}, ${b}, 0.36)` : `rgba(${r}, ${g}, ${b}, 0.28)`;
  const ring = mode === "dark" ? `rgba(${r}, ${g}, ${b}, 0.38)` : `rgba(${r}, ${g}, ${b}, 0.32)`;

  return { hex, hover, soft, border, ring, fg };
}

/** 获取指定主题对应的 xterm.js 终端配色。 */
export function getTerminalTheme(id: ThemeId): ITheme {
  return getThemeDefinition(id).xtermTheme;
}

/** 将主题与强调色应用到根文档节点并广播自定义事件以同步终端等非 React 组件。 */
export function applyThemeToDocument(
  themeId: ThemeId,
  accentSpec?: AccentSpec,
): ThemeDefinition {
  const def = getThemeDefinition(themeId);
  const root = document.documentElement;
  root.dataset.theme = def.id;
  root.dataset.colorMode = def.mode;
  root.classList.toggle("dark", def.mode === "dark");
  root.style.colorScheme = def.mode;

  const activeAccent = accentSpec ?? loadSavedAccent();
  const tokens = computeAccentTokens(activeAccent, def.mode);
  root.style.setProperty("--oxi-accent", tokens.hex);
  root.style.setProperty("--oxi-accent-hover", tokens.hover);
  root.style.setProperty("--oxi-accent-soft", tokens.soft);
  root.style.setProperty("--oxi-accent-border", tokens.border);
  root.style.setProperty("--oxi-accent-ring", tokens.ring);
  root.style.setProperty("--oxi-accent-fg", tokens.fg);

  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, def.id);
    if (accentSpec) {
      window.localStorage.setItem(ACCENT_STORAGE_KEY, JSON.stringify(accentSpec));
    }
  } catch {
    // 忽略受限存储环境
  }
  window.dispatchEvent(new CustomEvent<ThemeDefinition>(THEME_CHANGE_EVENT, { detail: def }));
  return def;
}
