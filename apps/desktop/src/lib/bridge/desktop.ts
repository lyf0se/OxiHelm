/** 桌面窗口与本地设置。 */
import { invoke } from "@tauri-apps/api/core";
import type {
  DesktopSettings,
} from "../../types/oxihelm";
import { isTauriRuntime } from "./shared";

export const desktopBridge = {
  async setWindowTheme(mode: "light" | "dark"): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("set_window_theme", { mode });
  },

  async showAppWindow(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("show_app_window");
  },

  async getDesktopSettings(): Promise<DesktopSettings> {
    if (!isTauriRuntime()) {
      try {
        const raw = window.localStorage.getItem("oxihelm.desktopSettings");
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<DesktopSettings>;
          return {
            trayEnabled: parsed.trayEnabled ?? true,
            closeToTray: parsed.closeToTray ?? true,
            autoStart: parsed.autoStart ?? false,
            readTimeoutMs: parsed.readTimeoutMs ?? 60000,
            writeTimeoutMs: parsed.writeTimeoutMs ?? 0,
          };
        }
      } catch {
        // 忽略受限存储环境
      }
      return {
        trayEnabled: true,
        closeToTray: true,
        autoStart: false,
        readTimeoutMs: 60000,
        writeTimeoutMs: 0,
      };
    }
    return invoke<DesktopSettings>("get_desktop_settings");
  },

  async saveDesktopSettings(input: DesktopSettings): Promise<DesktopSettings> {
    if (!isTauriRuntime()) {
      try {
        window.localStorage.setItem("oxihelm.desktopSettings", JSON.stringify(input));
      } catch {
        // 忽略受限存储环境
      }
      return input;
    }
    return invoke<DesktopSettings>("save_desktop_settings", { input });
  },
};
