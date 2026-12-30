/** 外部链接打开与内置 MCP Server 配置。 */
import { invoke } from "@tauri-apps/api/core";
import type {
  McpClientConfigInfo,
} from "../../types/oxihelm";
import { isTauriRuntime } from "./shared";

export const integrationBridge = {
  async openExternalUrl(url: string): Promise<void> {
    if (!isTauriRuntime()) {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    await invoke<void>("open_external_url", { url });
  },

  async mcpClientConfig(): Promise<McpClientConfigInfo> {
    if (!isTauriRuntime()) {
      return {
        binaryName: "oxihelm-mcp",
        dataDir: "[浏览器预览模式]",
        defaultReadOnly: true,
        configJson: JSON.stringify(
          {
            mcpServers: {
              oxihelm: {
                command: "oxihelm-mcp",
                args: ["--data-dir", "./oxihelm-data"],
                env: { OXIHELM_VAULT_PASSWORD: "<替换为你的保险库主密码>" },
              },
            },
          },
          null,
          2,
        ),
        tools: [],
      };
    }
    return invoke<McpClientConfigInfo>("mcp_client_config");
  },
};
