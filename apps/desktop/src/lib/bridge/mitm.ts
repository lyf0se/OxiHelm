/** 本地 MITM HTTPS 抓包与一键回放（Phase 2.4）。 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  CapturedHttpDetail,
  CapturedHttpSummary,
  MitmCaInfo,
  MitmListFilter,
  MitmProxyStatus,
  MitmStartInput,
} from "../../types/oxihelm";
import { DESKTOP_ONLY_MSG, isTauriRuntime } from "./shared";

export const mitmBridge = {
  async mitmStatus(): Promise<MitmProxyStatus> {
    if (!isTauriRuntime()) {
      return {
        running: false,
        listenAddr: "browser-preview",
        port: 0,
        capturedCount: 0,
        totalSeen: 0,
        allowInsecureUpstream: false,
        ca: {
          certPath: "",
          fingerprintSha256: "",
          subjectCn: "OxiHelm Local MITM Root CA",
          notBefore: "",
          notAfter: "",
          certPem: "",
        },
      };
    }
    return invoke<MitmProxyStatus>("mitm_status");
  },

  async mitmStart(input: MitmStartInput): Promise<MitmProxyStatus> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MitmProxyStatus>("mitm_start", { input });
  },

  async mitmStop(): Promise<MitmProxyStatus> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MitmProxyStatus>("mitm_stop");
  },

  async mitmRegenerateCa(): Promise<MitmCaInfo> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<MitmCaInfo>("mitm_regenerate_ca");
  },

  async mitmInstallCaCert(confirmed: boolean, confirmPhrase?: string | null): Promise<string> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<string>("mitm_install_ca_cert", {
      confirmed,
      confirmPhrase: confirmPhrase ?? null,
    });
  },

  async subscribeMitmCaptures(
    onEntry: (summary: CapturedHttpSummary) => void,
  ): Promise<() => void> {
    if (!isTauriRuntime()) return () => {};
    const unlisten = await listen<CapturedHttpSummary>("mitm-entry-captured", (event) => {
      onEntry(event.payload);
    });
    return () => {
      unlisten();
    };
  },

  async mitmListEntries(filter?: MitmListFilter): Promise<CapturedHttpSummary[]> {
    if (!isTauriRuntime()) return [];
    return invoke<CapturedHttpSummary[]>("mitm_list_entries", { filter: filter ?? null });
  },

  async mitmGetEntryDetail(id: string): Promise<CapturedHttpDetail> {
    if (!isTauriRuntime()) throw new Error(DESKTOP_ONLY_MSG);
    return invoke<CapturedHttpDetail>("mitm_get_entry_detail", { id });
  },

  async mitmClearEntries(): Promise<number> {
    if (!isTauriRuntime()) return 0;
    return invoke<number>("mitm_clear_entries");
  },
};
