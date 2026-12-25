import { useCallback, useEffect, useRef, useState } from "react";
import { oxiBridge } from "../lib/bridge";
import {
  APPEARANCE_STORAGE_KEY,
  LAYOUT_STORAGE_KEY,
  applyThemeToDocument,
  getThemeDefinition,
  loadSavedAccent,
  loadSavedAppearanceMode,
  loadSavedNavLayout,
  loadSavedTheme,
  resolveEffectiveTheme,
  type AccentSpec,
  type NavLayout,
  type ThemeAppearanceMode,
  type ThemeId,
} from "../lib/theme";

/**
 * 主题、外观模式、强调色与导航布局状态管理 Hook：统一持久化并同步原生窗口深浅色。
 */
export function useThemePrefs(onNotify: (msg: string) => void) {
  const [themeId, setThemeId] = useState<ThemeId>(() => loadSavedTheme());
  const [appearanceMode, setAppearanceMode] = useState<ThemeAppearanceMode>(() =>
    loadSavedAppearanceMode(),
  );
  const [accentSpec, setAccentSpec] = useState<AccentSpec>(() => loadSavedAccent());
  const [navLayout, setNavLayout] = useState<NavLayout>(() => loadSavedNavLayout());
  const themeSyncPromiseRef = useRef<Promise<void>>(Promise.resolve());

  // 同步文档 CSS 主题变量、独立强调色与原生 Windows 标题栏深浅色
  useEffect(() => {
    const def = applyThemeToDocument(themeId, accentSpec);
    themeSyncPromiseRef.current = oxiBridge.setWindowTheme(def.mode).catch(() => {});
  }, [themeId, accentSpec]);

  // 跟随系统明暗变化
  useEffect(() => {
    if (appearanceMode !== "system" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      setThemeId(resolveEffectiveTheme("system", themeId));
    };
    mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, [appearanceMode, themeId]);

  const handleChangeAppearanceMode = useCallback(
    (mode: ThemeAppearanceMode) => {
      setAppearanceMode(mode);
      try {
        window.localStorage.setItem(APPEARANCE_STORAGE_KEY, mode);
      } catch {
        // 忽略受限存储环境
      }
      const nextTheme = resolveEffectiveTheme(mode, themeId);
      setThemeId(nextTheme);
      onNotify(
        mode === "system"
          ? "已切换为跟随系统外观"
          : `已切换为${mode === "dark" ? "暗色" : "亮色"}模式`,
      );
    },
    [themeId, onNotify],
  );

  const handleChangeTheme = useCallback(
    (id: ThemeId) => {
      setThemeId(id);
      const nextMode = getThemeDefinition(id).mode;
      setAppearanceMode(nextMode);
      try {
        window.localStorage.setItem(APPEARANCE_STORAGE_KEY, nextMode);
      } catch {
        // 忽略受限存储环境
      }
      onNotify(`已切换主题：${getThemeDefinition(id).name}`);
    },
    [onNotify],
  );

  const handleChangeAccent = useCallback(
    (spec: AccentSpec) => {
      setAccentSpec(spec);
      onNotify("已更新强调色");
    },
    [onNotify],
  );

  const handleChangeNavLayout = useCallback(
    (layout: NavLayout) => {
      setNavLayout(layout);
      try {
        window.localStorage.setItem(LAYOUT_STORAGE_KEY, layout);
      } catch {
        // 忽略受限存储环境
      }
      onNotify(layout === "sidebar" ? "已切换为侧边导航布局" : "已切换为顶部导航布局");
    },
    [onNotify],
  );

  return {
    themeId,
    appearanceMode,
    accentSpec,
    navLayout,
    themeSyncPromiseRef,
    handleChangeAppearanceMode,
    handleChangeTheme,
    handleChangeAccent,
    handleChangeNavLayout,
  };
}
