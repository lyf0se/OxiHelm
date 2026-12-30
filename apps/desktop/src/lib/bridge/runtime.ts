/** 本地软件服务管理与本机环境巡检（Phase 3.1）。 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ConnectionSummary,
  LocalRuntimeInfo,
  ManagedServiceConfig,
  ManagedServiceStatus,
  RegisterServiceConnectionInput,
  RuntimeDeleteServiceInput,
  RuntimeServiceActionInput,
  RuntimeServiceLogsResult,
  SaveManagedServiceInput,
  ServiceTemplateItem,
  SoftwareCatalogItem,
  SoftwareConfigFile,
  SoftwareInstallDirInfo,
  SoftwareInstallInput,
  SoftwareInstallResult,
  SoftwareInstallTaskState,
  SoftwareLogsResult,
} from "../../types/oxihelm";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const runtimeBridge = {
  async runtimeDetectEnvironments(): Promise<LocalRuntimeInfo[]> {
    if (!isTauriRuntime()) return [];
    return invoke<LocalRuntimeInfo[]>("runtime_detect_environments");
  },

  async runtimeServiceTemplates(): Promise<ServiceTemplateItem[]> {
    if (!isTauriRuntime()) return [];
    return invoke<ServiceTemplateItem[]>("runtime_service_templates");
  },

  async runtimeListServices(): Promise<ManagedServiceStatus[]> {
    if (!isTauriRuntime()) return [];
    return invoke<ManagedServiceStatus[]>("runtime_list_services");
  },

  async runtimeSaveService(input: SaveManagedServiceInput): Promise<ManagedServiceConfig> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<ManagedServiceConfig>("runtime_save_service", { input });
  },

  async runtimeServiceAction(input: RuntimeServiceActionInput): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("runtime_service_action", { input });
  },

  async runtimeDeleteService(input: RuntimeDeleteServiceInput): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("runtime_delete_service", { input });
  },

  async runtimeServiceLogs(serviceId: string, tail = 200): Promise<RuntimeServiceLogsResult> {
    if (!isTauriRuntime()) return { serviceId, lines: [], truncated: false };
    return invoke<RuntimeServiceLogsResult>("runtime_service_logs", { serviceId, tail });
  },

  async runtimeRegisterConnection(
    input: RegisterServiceConnectionInput,
  ): Promise<ConnectionSummary> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<ConnectionSummary>("runtime_register_connection", { input });
  },

  async runtimeSoftwareCatalog(): Promise<SoftwareCatalogItem[]> {
    if (!isTauriRuntime()) return [];
    return invoke<SoftwareCatalogItem[]>("runtime_software_catalog");
  },

  async runtimeGetInstallDir(): Promise<SoftwareInstallDirInfo> {
    if (!isTauriRuntime()) {
      return {
        installDir: "./oxihelm-data/soft-services/apps",
        defaultInstallDir: "./oxihelm-data/soft-services/apps",
        exists: false,
      };
    }
    return invoke<SoftwareInstallDirInfo>("runtime_get_install_dir");
  },

  async runtimeSetInstallDir(installDir: string): Promise<SoftwareInstallDirInfo> {
    if (!isTauriRuntime()) {
      return {
        installDir,
        defaultInstallDir: "./oxihelm-data/soft-services/apps",
        exists: true,
      };
    }
    return invoke<SoftwareInstallDirInfo>("runtime_set_install_dir", { installDir });
  },

  async runtimeOpenInstallDir(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_open_install_dir");
  },

  async runtimeInstallSoftware(input: SoftwareInstallInput): Promise<SoftwareInstallResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SoftwareInstallResult>("runtime_install_software", { input });
  },

  async runtimeStartSoftwareInstall(
    input: SoftwareInstallInput,
  ): Promise<SoftwareInstallTaskState> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SoftwareInstallTaskState>("runtime_start_software_install", { input });
  },

  async runtimeCancelSoftwareInstall(softwareId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("runtime_cancel_software_install", { softwareId });
  },

  async runtimeListInstallTasks(): Promise<SoftwareInstallTaskState[]> {
    if (!isTauriRuntime()) return [];
    return invoke<SoftwareInstallTaskState[]>("runtime_list_install_tasks");
  },

  async runtimeDismissInstallTask(softwareId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_dismiss_install_task", { softwareId });
  },

  async subscribeSoftwareInstallProgress(
    onProgress: (task: SoftwareInstallTaskState) => void,
  ): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listen<SoftwareInstallTaskState>("software-install-progress", (evt) => {
      onProgress(evt.payload);
    });
  },

  async runtimeReadSoftwareConfig(softwareId: string): Promise<SoftwareConfigFile> {
    if (!isTauriRuntime()) {
      return {
        softwareId,
        filePath: `[浏览器预览模式] ${softwareId}`,
        exists: false,
        content: "",
        language: "ini",
      };
    }
    return invoke<SoftwareConfigFile>("runtime_read_software_config", { softwareId });
  },

  async runtimeWriteSoftwareConfig(
    softwareId: string,
    content: string,
  ): Promise<SoftwareConfigFile> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SoftwareConfigFile>("runtime_write_software_config", {
      softwareId,
      content,
    });
  },

  async runtimeOpenHomepage(softwareId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_open_homepage", { softwareId });
  },

  async runtimeOpenSoftwareDir(
    softwareId: string,
    scope: "install" | "config" | "logs",
  ): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_open_software_dir", { softwareId, scope });
  },

  async runtimeSoftwareLogs(softwareId: string): Promise<SoftwareLogsResult> {
    if (!isTauriRuntime()) {
      return { softwareId, logDir: "", stdoutLines: [], stderrLines: [] };
    }
    return invoke<SoftwareLogsResult>("runtime_software_logs", { softwareId });
  },

  async runtimeClearSoftwareLogs(softwareId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_clear_software_logs", { softwareId });
  },

  async runtimeUninstallSoftwareVersion(softwareId: string, version: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke<void>("runtime_uninstall_software_version", { softwareId, version });
  },

  async runtimeQuickStartSoftware(
    softwareId: string,
    version?: string | null,
    port?: number | null,
  ): Promise<ManagedServiceStatus> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<ManagedServiceStatus>("runtime_quick_start_software", {
      softwareId,
      version: version ?? null,
      port: port ?? null,
    });
  },

  async runtimeActivateSoftwareVersion(softwareId: string, version: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("runtime_activate_software_version", { softwareId, version });
  },

  async runtimePickDirectory(initialDir?: string | null): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>("runtime_pick_directory", { initialDir: initialDir ?? null });
  },
};
