/** 本地与远端 SSH Docker 容器与镜像运维中心（Phase 2.2 / Wave 2）。 */
import { invoke } from "@tauri-apps/api/core";
import type {
  DockerContainerActionInput,
  DockerContainerLogsInput,
  DockerContainerLogsResult,
  DockerContainerSummary,
  DockerImageSummary,
  DockerOverview,
  DockerRemoveImageInput,
} from "../../types/oxihelm";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const dockerBridge = {
  async dockerOverview(connectionId?: string | null): Promise<DockerOverview> {
    if (!isTauriRuntime()) {
      return {
        available: false,
        endpoint: "browser-preview",
        serverVersion: "",
        osInfo: "",
        arch: "",
        containersRunning: 0,
        containersStopped: 0,
        imagesCount: 0,
        message: DESKTOP_ONLY_MSG,
      };
    }
    return invoke<DockerOverview>("docker_overview", {
      connectionId: connectionId ?? null,
    });
  },

  async dockerListContainers(
    includeAll = true,
    query?: string,
    connectionId?: string | null,
  ): Promise<DockerContainerSummary[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DockerContainerSummary[]>("docker_list_containers", {
      includeAll,
      query: query ?? null,
      connectionId: connectionId ?? null,
    });
  },

  async dockerInspectContainer(
    containerId: string,
    connectionId?: string | null,
  ): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("docker_inspect_container", {
      containerId,
      connectionId: connectionId ?? null,
    });
  },

  async dockerContainerLogs(
    input: DockerContainerLogsInput,
    connectionId?: string | null,
  ): Promise<DockerContainerLogsResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DockerContainerLogsResult>("docker_container_logs", {
      input,
      connectionId: connectionId ?? null,
    });
  },

  async dockerContainerAction(
    input: DockerContainerActionInput,
    connectionId?: string | null,
  ): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("docker_container_action", {
      input,
      connectionId: connectionId ?? null,
    });
  },

  async dockerListImages(
    query?: string,
    connectionId?: string | null,
  ): Promise<DockerImageSummary[]> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<DockerImageSummary[]>("docker_list_images", {
      query: query ?? null,
      connectionId: connectionId ?? null,
    });
  },

  async dockerRemoveImage(
    input: DockerRemoveImageInput,
    connectionId?: string | null,
  ): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("docker_remove_image", {
      input,
      connectionId: connectionId ?? null,
    });
  },
};
