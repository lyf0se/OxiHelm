/** HTTP API、cURL 与加密请求集合。 */
import { invoke } from "@tauri-apps/api/core";
import type {
  HttpRequestInput,
  HttpResponseResult,
  SaveHttpRequestInput,
  SavedHttpRequest,
} from "../../types/oxihelm";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const httpBridge = {
  async httpSendRequest(input: HttpRequestInput): Promise<HttpResponseResult> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<HttpResponseResult>("http_send_request", { input });
  },

  async httpParseCurl(raw: string): Promise<HttpRequestInput> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<HttpRequestInput>("http_parse_curl", { raw });
  },

  async httpExportCurl(input: HttpRequestInput): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("http_export_curl", { input });
  },

  async listHttpRequests(): Promise<SavedHttpRequest[]> {
    if (!isTauriRuntime()) return [];
    return invoke<SavedHttpRequest[]>("list_http_requests");
  },

  async saveHttpRequest(input: SaveHttpRequestInput): Promise<SavedHttpRequest> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<SavedHttpRequest>("save_http_request", { input });
  },

  async deleteHttpRequest(id: string): Promise<void> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<void>("delete_http_request", { id });
  },
};
