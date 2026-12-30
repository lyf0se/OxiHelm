/** BYOK AI 服务商配置与对话闭环（Phase 1.2）。 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AiChatInput,
  AiChatReply,
  AiChatStreamChunk,
  AiConfigView,
  SaveAiConfigInput,
} from "../../types/oxihelm";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const aiBridge = {
  async aiGetConfig(): Promise<AiConfigView> {
    if (!isTauriRuntime()) {
      return {
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        temperature: 0.2,
        hasApiKey: false,
        apiKeyMasked: null,
      };
    }
    return invoke<AiConfigView>("ai_get_config");
  },

  async aiSaveConfig(input: SaveAiConfigInput): Promise<AiConfigView> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<AiConfigView>("ai_save_config", { input });
  },

  async aiTestConfig(): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("ai_test_config");
  },

  async aiChat(input: AiChatInput): Promise<AiChatReply> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<AiChatReply>("ai_chat", { input });
  },

  async aiChatStream(
    input: AiChatInput,
    options: { streamId: string; onChunk: (chunk: AiChatStreamChunk) => void },
  ): Promise<AiChatReply> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    const unlisten = await listen<AiChatStreamChunk>(
      `ai-chat-stream://${options.streamId}`,
      (event) => options.onChunk(event.payload),
    );
    try {
      return await invoke<AiChatReply>("ai_chat_stream", {
        streamId: options.streamId,
        input,
      });
    } finally {
      unlisten();
    }
  },

  async aiChatCancelStream(streamId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("ai_chat_cancel_stream", { streamId });
  },
};
