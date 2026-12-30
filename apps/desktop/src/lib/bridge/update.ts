/** 应用内更新检查、下载与安装。 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AppUpdateCheckResult,
  AppUpdateDownloadResult,
  AppUpdateProgress,
} from "../../types/oxihelm";
import { isTauriRuntime } from "./shared";

export const updateBridge = {
  async checkAppUpdate(): Promise<AppUpdateCheckResult> {
    if (!isTauriRuntime()) {
      return {
        currentVersion: __APP_VERSION__,
        latestVersion: __APP_VERSION__,
        hasUpdate: false,
        releaseName: "",
        releaseNotes: "",
        publishedAt: null,
        downloadUrl: "https://github.com/lyf0se/OxiHelm/releases",
        installerUrl: null,
        installerName: null,
        checksumsUrl: null,
        message: `浏览器预览模式：当前已是最新版本（v${__APP_VERSION__}）`,
      };
    }
    return invoke<AppUpdateCheckResult>("check_app_update");
  },

  async downloadAppUpdate(
    input: {
      installerUrl: string;
      fileName?: string | null;
      checksumsUrl?: string | null;
    },
    onProgress?: (progress: AppUpdateProgress) => void,
  ): Promise<AppUpdateDownloadResult> {
    if (!isTauriRuntime()) {
      throw new Error("浏览器预览模式不支持应用内下载更新，请使用桌面客户端。");
    }
    // 先注册事件监听再发起 IPC，避免首帧进度事件丢失
    let unlisten: UnlistenFn | null = null;
    if (onProgress) {
      unlisten = await listen<AppUpdateProgress>("app-update-progress", (event) => {
        onProgress(event.payload);
      });
    }
    try {
      return await invoke<AppUpdateDownloadResult>("download_app_update", {
        installerUrl: input.installerUrl,
        fileName: input.fileName ?? null,
        checksumsUrl: input.checksumsUrl ?? null,
      });
    } finally {
      if (unlisten) {
        unlisten();
      }
    }
  },

  async cancelAppUpdateDownload(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("cancel_app_update_download");
  },

  async installAppUpdate(savedPath: string): Promise<string> {
    if (!isTauriRuntime()) {
      throw new Error("浏览器预览模式不支持启动安装程序，请使用桌面客户端。");
    }
    return invoke<string>("install_app_update", { savedPath });
  },
};
